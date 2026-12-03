import Foundation
import Darwin

private let usage = """
cordiss-vault-upload put <local-file> [--folder <existing path in the selected space>] [--choose-space] [--ttl 30m] [--session <label>]
cordiss-vault-upload revoke [--folder <path>] [--session <label>]
cordiss-vault-upload health
The Mac assistant prompts privately. A new lifetime may shorten a grant; extending it requires owner approval.
Default session: CODEX_THREAD_ID. Outside Codex supply a distinct --session label.
"""
struct CLIOptions {
    let op: String
    var path: String?
    var folder = "/"
    var client = ProcessInfo.processInfo.environment["CODEX_THREAD_ID"] ?? ""
    var ttl: String?
    var chooseSpace = false
    init(_ args: [String]) throws {
        guard let first = args.first, ["health","revoke","put"].contains(first) else { throw DropError("usage") }
        op = first
        var i = 1
        if op == "put" { guard i < args.count else { throw DropError("usage") }; path = args[i]; i += 1 }
        var seen = Set<String>()
        while i < args.count {
            let key = args[i]; i += 1
            guard op != "health", seen.insert(key).inserted else { throw DropError("usage") }
            if key == "--choose-space", op == "put" { chooseSpace = true; continue }
            guard i < args.count else { throw DropError("usage") }
            let value = args[i]; i += 1
            switch key {
            case "--folder": folder = "/" + (try folderParts(value)).joined(separator:"/")
            case "--session": client = value
            case "--ttl": guard op == "put" else { throw DropError("usage") }; _ = try ttlSeconds(value); ttl = value
            default: throw DropError("usage")
            }
        }
        if op != "health" && !validClient(client) { throw DropError("session_label_required") }
    }
}
struct TokenCache {
    let file: URL
    init(_ options: CLIOptions) throws {
        let dir = try FileManager.default.url(for:.applicationSupportDirectory,in:.userDomainMask,appropriateFor:nil,create:true)
            .appendingPathComponent(dropService + ".tickets", isDirectory:true)
        if mkdir(dir.path,0o700) != 0 && errno != EEXIST { throw DropError("ticket_cache_unavailable") }
        var s = stat()
        guard lstat(dir.path,&s) == 0, s.st_uid == getuid(), (s.st_mode & S_IFMT) == S_IFDIR,
              (s.st_mode & 0o077) == 0 else { throw DropError("unsafe_ticket_cache") }
        file = dir.appendingPathComponent(digest(dropOrigin.absoluteString + "\n" + options.client + "\n" + options.folder))
    }
    func read() throws -> String {
        let fd = open(file.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK)
        if fd < 0 { if errno == ENOENT { return "" }; throw DropError("unsafe_ticket_cache") }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        var s = stat()
        guard fstat(fd,&s) == 0, s.st_uid == getuid(), s.st_nlink == 1, (s.st_mode & S_IFMT) == S_IFREG,
              (s.st_mode & 0o077) == 0, s.st_size == 64,
              let bytes = try handle.read(upToCount: 65), let token = String(data: bytes,encoding:.utf8), validToken(token)
        else { throw DropError("unsafe_ticket_cache") }
        return token
    }
    func synchronized<T>(_ operation: () throws -> T) throws -> T {
        let fd = open(file.path + ".lock", O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, 0o600)
        guard fd >= 0 else { throw DropError("unsafe_ticket_cache") }; defer { close(fd) }
        var s = stat()
        guard fstat(fd,&s) == 0, s.st_uid == getuid(), s.st_nlink == 1, (s.st_mode & S_IFMT) == S_IFREG,
              (s.st_mode & 0o077) == 0, flock(fd,LOCK_EX) == 0 else { throw DropError("unsafe_ticket_cache") }
        defer { flock(fd,LOCK_UN) }
        return try operation()
    }
    func save(_ token: String) throws {
        guard validToken(token) else { throw DropError("invalid_reply") }
        try Data(token.utf8).write(to:file,options:.atomic)
    }
    func clear() { try? FileManager.default.removeItem(at:file) }
}
final class RPCWait {
    private let lock = NSLock()
    private let signal = DispatchSemaphore(value:0)
    private var result: Data?
    func finish(_ data: Data) {
        lock.lock(); defer { lock.unlock() }
        if result == nil { result = data; signal.signal() }
    }
    func wait() throws -> JSON {
        signal.wait(); lock.lock(); defer { lock.unlock() }
        let value = try unpack(result ?? Data())
        if let code = value["error"] as? String { throw DropError(code) }
        return value
    }
}
func callRPC(_ connection: NSXPCConnection, _ send: (VaultDropRPC, @escaping (Data)->Void) -> Void) throws -> JSON {
    let waiter = RPCWait()
    guard let proxy = connection.remoteObjectProxyWithErrorHandler({ _ in waiter.finish(packed(["error":"helper_unavailable"])) }) as? VaultDropRPC else { throw DropError("helper_unavailable") }
    send(proxy,waiter.finish)
    return try waiter.wait()
}
func runClient(_ args: [String]) throws -> JSON {
    let opts = try CLIOptions(args)
    let conn = NSXPCConnection(machServiceName:dropService,options:[])
    conn.remoteObjectInterface = NSXPCInterface(with:VaultDropRPC.self)
    conn.setCodeSigningRequirement(try selfRequirement())
    conn.resume(); defer { conn.invalidate() }
    if opts.op == "health" { return try callRPC(conn) { $0.ping($1) } }
    let cache = try TokenCache(opts)
    var spec: JSON = ["folder":opts.folder,"client":opts.client,"name":"revoke"]
    if opts.op == "revoke" {
        return try cache.synchronized {
            spec["token"] = try cache.read()
            let result = try callRPC(conn) { $0.revoke(packed(spec),reply:$1) }
            cache.clear(); return result
        }
    }
    guard let path = opts.path else { throw DropError("usage") }
    let name = URL(fileURLWithPath:path).lastPathComponent
    guard safePart(name) else { throw DropError("invalid_file") }
    let fd = open(path,O_RDONLY | O_CLOEXEC | O_NONBLOCK)
    guard fd >= 0 else { throw DropError("file_unreadable") }
    let handle = FileHandle(fileDescriptor:fd,closeOnDealloc:true)
    defer { try? handle.close() }
    let source = try SourceFile(handle)
    spec["name"] = name
    if let ttl = opts.ttl { spec["ttl"] = ttl }
    var needsGrant = true
    var announced = false
    var boundToken: String?
    if opts.chooseSpace { spec["chooseSpace"] = true }
    while true {
        do {
            if needsGrant {
                try cache.synchronized {
                    let previous = try cache.read()
                    if let boundToken, boundToken != previous { throw DropError("authorization_changed") }
                    spec["token"] = previous
                    let grant: JSON
                    do { grant = try callRPC(conn) { $0.authorize(packed(spec),file:handle,interactive:false,reply:$1) } }
                    catch let error as DropError where error.code == "approval_required" {
                        if !announced {
                            FileHandle.standardError.write(packed(["event":"approval_required"]) + Data([10]))
                            announced = true
                        }
                        grant = try callRPC(conn) { $0.authorize(packed(spec),file:handle,interactive:true,reply:$1) }
                    }
                    guard let token = grant["token"] as? String, validToken(token) else { throw DropError("invalid_reply") }
                    if token != previous { try cache.save(token) }
                    boundToken = token
                    spec.removeValue(forKey:"chooseSpace")
                    spec["token"] = token; needsGrant = false
                }
            }
            try source.verify()
            return try callRPC(conn) { $0.upload(packed(spec),file:handle,reply:$1) }
        } catch let err as DropError where err.code == "busy" {
            Thread.sleep(forTimeInterval:0.5)
        } catch let err as DropError where err.code == "authorization_required" {
            // Nothing has been admitted. Never retry a dispatched/uncertain upload.
            needsGrant = true
        }
    }
}
func clientMain(_ args: [String]) -> Int32 {
    if args.isEmpty || args == ["--help"] || args == ["help"] { print(usage); return 0 }
    do {
        let result = try runClient(args)
        // The authorization response is consumed inside runClient, never printed.
        FileHandle.standardOutput.write(packed(result)); print()
        return 0
    } catch {
        let value = packed(["error":(error as? DropError)?.code ?? "unavailable"])
        FileHandle.standardError.write(value + Data([10]))
        return 1
    }
}
