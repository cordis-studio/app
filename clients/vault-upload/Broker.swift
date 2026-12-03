import AppKit

struct UploadSpec {
    let client, folder, name, token: String
    let seconds: Int?
    let chooseSpace: Bool
    init(_ data: Data) throws {
        let input = try unpack(data)
        guard Set(input.keys).isSubset(of: ["client","folder","name","token","ttl","chooseSpace"]),
              let client = input["client"] as? String, validClient(client),
              let name = input["name"] as? String, safePart(name),
              let path = input["folder"] as? String, let token = input["token"] as? String,
              token.isEmpty || validToken(token) else { throw DropError("invalid_request") }
        self.client = client; self.name = name
        folder = "/" + (try folderParts(path)).joined(separator: "/")
        self.token = token
        chooseSpace = input["chooseSpace"] as? Bool ?? false
        if let value = input["ttl"] {
            guard let text = value as? String else { throw DropError("invalid_ttl") }
            seconds = try ttlSeconds(text)
        } else { seconds = nil }
    }
}
final class Lease {
    let key, token, owner, client, folder: String
    let accountGeneration: UUID
    private(set) var deadline = ContinuousClock.now
    private(set) var expires = Date()
    private(set) var seconds = 0
    private var requested: Int?
    var index = ""
    enum OpeningStep { case start, root, route, head, index }
    var step = OpeningStep.start
    var revoked = false
    var closedForAdmission = false
    init(key: String, token: String, owner: String, generation: UUID, spec: UploadSpec) {
        self.key = key; self.token = token; self.owner = owner; client = spec.client; folder = spec.folder
        accountGeneration = generation
        requested = spec.seconds
    }
    func start(seconds: Int) {
        self.seconds = seconds
        deadline = .now.advanced(by: .seconds(seconds)); expires = Date().addingTimeInterval(Double(seconds))
    }
    func covers(_ desired: Int?) -> Bool {
        guard let desired else { return true }
        // Replaying the same CLI command must never turn a fixed grant into a
        // sliding one, including when the owner edited the original suggestion.
        if seconds == desired || requested == desired { return true }
        if ContinuousClock.now.advanced(by: .seconds(desired)) <= deadline &&
            Date().addingTimeInterval(Double(desired)) <= expires {
            start(seconds: desired); requested = desired
            return true
        }
        return false
    }
    var valid: Bool { !revoked && !closedForAdmission && ContinuousClock.now < deadline && Date() < expires }
    func matches(_ spec: UploadSpec) -> Bool { client == spec.client && folder == spec.folder }
}
final class IncomingFile {
    let id = UUID().uuidString
    let lease: Lease
    let source: SourceFile
    let peer: UUID
    var offset: Int64 = 0
    var transaction: String?
    var cancelled = false
    var failure: String?
    init(_ lease: Lease, _ source: SourceFile, _ peer: UUID) { self.lease=lease; self.source=source; self.peer=peer }
}

@MainActor final class Broker {
    let account = Account()
    let consent: Consent
    private var engine = VaultEngine()
    private var leases = [String: Lease]()       // presentation token -> grant
    private var opening: Lease?                 // may only read envelope and index
    private var admissionPeer: UUID?
    private var abandoned = false
    private var job: IncomingFile?              // single writer; queued callers must recheck TTL
    private var rate: Double = 1_048_576
    private var timer: Timer?

    init(consent: Consent) {
        self.consent = consent; connectEngine()
        timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.expire() }
        }
    }
    private func connectEngine() {
        engine.receive = { [weak self] message in
            guard let self else { throw DropError("locked") }
            return try await self.receive(message)
        }
        engine.onLoss = { [weak self] in
            guard let self else { return }
            self.leases.removeAll(); self.opening?.revoked = true; self.job?.cancelled = true
            self.engine = VaultEngine(); self.connectEngine()
        }
    }
    func health() async throws -> JSON {
        let ready = try await engine.call("return Boolean(globalThis.vaultDrop && crypto.subtle && globalThis.isSecureContext)")
        guard (ready as? NSNumber)?.boolValue == true else { throw DropError("crypto_unavailable") }
        try await account.health()
        return ["ready":true, "origin":dropOrigin.absoluteString, "protocol":2]
    }
    private func release(_ lease: Lease) {
        if leases[lease.token] === lease { leases.removeValue(forKey: lease.token) }
        let currentEngine = engine
        Task { _ = try? await currentEngine.call("return vaultDrop.lock(key)", ["key":lease.key]) }
    }
    func expire() {
        for lease in Array(leases.values) where !lease.valid && job?.lease !== lease { release(lease) }
    }
    private func cancel(_ lease: Lease) {
        lease.revoked = true
        if job?.lease === lease { job?.cancelled = true }
        release(lease)
    }
    func revokeAll() {
        abandoned = true
        (consent as? NativeConsent)?.cancel()
        if let opening { cancel(opening) }
        for lease in Array(leases.values) { cancel(lease) }
    }
    func disconnected(_ peer: UUID) {
        if admissionPeer == peer {
            abandoned = true; (consent as? NativeConsent)?.cancel()
            if let opening { cancel(opening) }
        }
        if let job, job.peer == peer { cancel(job.lease) }
    }
    func revoke(_ spec: UploadSpec) -> JSON {
        if let lease = leases[spec.token], lease.matches(spec) { cancel(lease) }
        return ["revoked":true]
    }
    func authorize(_ spec: UploadSpec, source: SourceFile, peer: UUID, interactive: Bool) async throws -> JSON {
        expire()
        if !spec.chooseSpace, let existing = leases[spec.token], existing.matches(spec), existing.valid,
           existing.accountGeneration == account.generation, existing.covers(spec.seconds) {
            return grantReceipt(existing)
        }
        guard admissionPeer == nil else { throw DropError("busy") }
        guard interactive else { throw DropError("approval_required") }
        if spec.chooseSpace, let previous = leases[spec.token], previous.matches(spec) {
            previous.closedForAdmission = true
            if job?.lease !== previous { release(previous) }
        }
        admissionPeer = peer; abandoned = false
        defer { opening = nil; admissionPeer = nil }
        if try await !account.validate() {
            for value in Array(leases.values) { cancel(value) }
            guard !abandoned else { throw DropError("cancelled") }
            let (username, password) = try await consent.login(origin: dropOrigin.absoluteString)
            guard !abandoned else { throw DropError("cancelled") }
            try await account.login(name: username, password: password)
        }
        guard !abandoned, let owner = account.owner else { throw DropError("cancelled") }
        let duration = spec.seconds ?? recommendedSeconds(bytes: source.size, rate: rate)
        let form = try await consent.allow(origin: dropOrigin.absoluteString, owner: owner, client: spec.client,
                                           folder: spec.folder, name: spec.name, size: source.size, seconds: duration)
        guard !abandoned else { throw DropError("cancelled") }
        let lease = try Lease(key: secret(), token: secret(), owner: owner, generation: account.generation, spec: spec)
        opening = lease
        do {
            let result = try await engine.call("return await vaultDrop.unlock(key,password,folders)", [
                "key": lease.key, "password": form.password, "folders": try folderParts(spec.folder)])
            try checkResult(result)
            guard !abandoned && !lease.revoked && account.owner == owner && account.generation == lease.accountGeneration else { throw DropError("cancelled") }
            lease.start(seconds: form.seconds)
            for prior in Array(leases.values) where prior.owner == owner && prior.matches(spec) {
                prior.closedForAdmission = true
                if job?.lease !== prior { release(prior) }
            }
            leases[lease.token] = lease
            return grantReceipt(lease)
        } catch { cancel(lease); throw error }
    }
    private func grantReceipt(_ lease: Lease) -> JSON {
        ["token": lease.token, "expires": Int64(lease.expires.timeIntervalSince1970)]
    }
    private func checkResult(_ result: Any) throws {
        let obj = result as? JSON
        if obj?["ok"] as? Bool == true { return }
        let code = obj?["error"] as? String ?? ""
        let allowed = ["credentials","ambiguous_password","folder_missing","duplicate","limit","conflict","locked","integrity","source_changed","forbidden","crypto_unavailable"]
        throw DropError(allowed.contains(code) ? code : "unavailable")
    }
    func upload(_ spec: UploadSpec, source: SourceFile, peer: UUID) async throws -> JSON {
        expire()
        guard let lease = leases[spec.token], lease.matches(spec), lease.valid, lease.accountGeneration == account.generation else { throw DropError("authorization_required") }
        guard job == nil else { throw DropError("busy") }
        try source.verify()
        let incoming = IncomingFile(lease,source,peer)
        // Admission is atomic on the main actor. Expiry later only prevents
        // admission; this particular descriptor and exact byte budget may drain.
        job = incoming
        let started = ContinuousClock.now
        defer { job = nil; if !lease.valid { release(lease) } }
        let info: JSON = ["name":spec.name,"size":source.size,"type":"application/octet-stream",
                          "lastModified":max(0,Int64(source.snapshot.st_mtimespec.tv_sec)*1000 + Int64(source.snapshot.st_mtimespec.tv_nsec/1_000_000))]
        let result = try await engine.call("return await vaultDrop.put(key,job,info)", ["key":lease.key,"job":incoming.id,"info":info])
        if let cause = incoming.failure { throw DropError(cause) }
        try checkResult(result)
        guard !incoming.cancelled && incoming.offset == source.size else { throw DropError("outcome_unknown") }
        let elapsed = started.duration(to: .now).components
        let time = Double(elapsed.seconds) + Double(elapsed.attoseconds) / 1e18
        if source.size >= 1_048_576 && time > 0 {
            rate = max(1, rate*0.5 + Double(source.size)/time*0.5)
        }
        return ["uploaded":true, "bytes":source.size, "folder":spec.folder, "name":spec.name,
                "expires":Int64(lease.expires.timeIntervalSince1970)]
    }
    private func forward(_ input: JSON, for lease: Lease) async throws -> JSON {
        do { return try await account.object(input, owner: lease.owner, generation: lease.accountGeneration) }
        catch let error as DropError where error.code == "account_denied" {
            if lease.accountGeneration == account.generation {
                account.forget()
                if job?.lease.accountGeneration == lease.accountGeneration { job?.failure = error.code }
                revokeAll()
            }
            throw error
        }
    }
    private func receive(_ message: JSON) async throws -> Any {
        guard let key = message["key"] as? String, let op = message["op"] as? String else { throw DropError("forbidden") }
        if op == "slice" {
            guard let job, !job.cancelled, job.lease.key == key, job.id == message["job"] as? String,
                  let from = (message["from"] as? NSNumber)?.int64Value, let to = (message["to"] as? NSNumber)?.int64Value,
                  from == job.offset else { throw DropError("forbidden") }
            let data: Data
            do { data = try job.source.bytes(from: from, to: to) }
            catch { job.failure = "source_changed"; throw error }
            job.offset = to
            return data.base64EncodedString()
        }
        guard op == "object", let input = message["input"] as? JSON, let verb = input["op"] as? String else { throw DropError("forbidden") }
        if let lease = opening, lease.key == key && !abandoned && !lease.revoked {
            guard verb == "get", let id = input["id"] as? String else { throw DropError("forbidden") }
            switch (lease.step, message["readKind"] as? String) {
            case (.start, "root") where id == "root": lease.step = .root
            case (.root, "route") where validToken(id): lease.step = .route
            case (.route, "head") where validToken(id): lease.step = .head
            case (.route, "index"), (.head, "index"):
                guard validToken(id) else { throw DropError("forbidden") }
                lease.index = id; lease.step = .index
            case (.index, "index") where id == lease.index: break
            default: throw DropError("forbidden")
            }
            return try await forward(input, for: lease)
        }
        guard let job, job.lease.key == key else { throw DropError("forbidden") }
        let transaction = input["transaction"] as? String
        if verb == "abort", transaction != nil, transaction == job.transaction {
            return try await forward(input, for: job.lease)
        }
        guard !job.cancelled && !job.lease.revoked else { throw DropError("locked") }
        switch verb {
        case "get":
            guard input["id"] as? String == job.lease.index else { throw DropError("forbidden") }
        case "begin":
            guard job.transaction == nil else { throw DropError("forbidden") }
        case "stage":
            guard transaction != nil, job.transaction == transaction, let id = input["id"] as? String,
                  validToken(id), id != job.lease.index else { throw DropError("forbidden") }
        case "commit":
            guard transaction != nil, job.transaction == transaction, input["id"] as? String == job.lease.index,
                  input["expected"] is String, let removes = input["remove"] as? [Any], removes.isEmpty,
                  job.offset == job.source.size else { throw DropError("forbidden") }
            do { try job.source.verify() } catch { job.failure = "source_changed"; throw error }
        default: throw DropError("forbidden")
        }
        let result = try await forward(input, for: job.lease)
        if verb == "begin" { job.transaction = result["transaction"] as? String }
        return result
    }
}
