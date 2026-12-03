import Foundation
import Security

// One pinned instance, one in-memory CordisS account session. Never open a
// browser cookie store or pass an account cookie to the upload client.
final class NetworkPolicy: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
              let trust = challenge.protectionSpace.serverTrust, challenge.protectionSpace.host == dropOrigin.host else {
            completionHandler(.cancelAuthenticationChallenge, nil); return
        }
        if let raw = Data(base64Encoded: dropCA64), !raw.isEmpty {
            guard let ca = SecCertificateCreateWithData(nil, raw as CFData),
                  SecTrustSetAnchorCertificates(trust, [ca] as CFArray) == errSecSuccess,
                  SecTrustSetAnchorCertificatesOnly(trust, true) == errSecSuccess else {
                completionHandler(.cancelAuthenticationChallenge, nil); return
            }
        }
        guard SecTrustSetPolicies(trust, SecPolicyCreateSSL(true, dropOrigin.host! as CFString)) == errSecSuccess,
              SecTrustEvaluateWithError(trust, nil) else { completionHandler(.cancelAuthenticationChallenge, nil); return }
        completionHandler(.useCredential, URLCredential(trust: trust))
    }
}
@MainActor final class Account {
    private let session: URLSession
    private let healthSession: URLSession
    private var cookie: String?
    private(set) var owner: String?
    private(set) var generation = UUID()
    init() {
        let config = URLSessionConfiguration.ephemeral
        config.urlCache = nil; config.httpCookieStorage = nil; config.urlCredentialStorage = nil
        config.httpShouldSetCookies = false; config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.connectionProxyDictionary = ["HTTPEnable": false, "HTTPSEnable": false, "SOCKSEnable": false, "ProxyAutoConfigEnable": false]
        session = URLSession(configuration: config, delegate: NetworkPolicy(), delegateQueue: nil)
        // The first LAN connection can wait for the owner's macOS privacy prompt.
        config.waitsForConnectivity = true
        config.timeoutIntervalForResource = 35
        healthSession = URLSession(configuration: config, delegate: NetworkPolicy(), delegateQueue: nil)
    }
    private func send(_ path: String, _ payload: JSON?, useCookie: Bool) async throws -> (JSON, HTTPURLResponse) {
        var request = URLRequest(url: dropOrigin.appendingPathComponent(path))
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let payload {
            request.httpMethod = "POST"; request.httpBody = try JSONSerialization.data(withJSONObject: payload)
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.setValue(dropOrigin.absoluteString, forHTTPHeaderField: "Origin")
        }
        if useCookie, let cookie { request.setValue(cookie, forHTTPHeaderField: "Cookie") }
        let data: Data
        let response: URLResponse
        do {
            let transport = path == "v1/status" ? healthSession : session
            (data, response) = try await transport.data(for: request)
        } catch let error as URLError {
            switch error.code {
            case .notConnectedToInternet, .timedOut, .cannotConnectToHost, .cannotFindHost:
                throw DropError("network_unavailable")
            case .secureConnectionFailed, .serverCertificateUntrusted, .serverCertificateHasBadDate,
                 .serverCertificateHasUnknownRoot, .serverCertificateNotYetValid:
                throw DropError("tls_failed")
            default: throw DropError("connection_failed")
            }
        }
        guard let http = response as? HTTPURLResponse, http.url == request.url else { throw DropError("connection_failed") }
        guard (200..<300).contains(http.statusCode) else {
            if http.statusCode == 401 || http.statusCode == 403 { throw DropError("account_denied") }
            throw DropError("connection_failed")
        }
        guard data.count <= 3*1024*1024, let json = try JSONSerialization.jsonObject(with: data) as? JSON else { throw DropError("invalid_response") }
        return (json, http)
    }
    func validate() async throws -> Bool {
        guard owner != nil, cookie != nil else { return false }
        let result: JSON
        do {
            (result, _) = try await send("v1/plugins/identity/me", nil, useCookie: true)
        } catch let error as DropError where error.code == "account_denied" {
            forget()
            return false
        }
        guard let p = result["principal"] as? JSON, p["id"] as? String == owner,
              p["kind"] as? String == "user", (p["credential"] as? JSON)?["kind"] as? String == "session" else {
            forget(); return false
        }
        return true
    }
    func health() async throws {
        let (result, _) = try await send("v1/status", nil, useCookie: false)
        guard result["status"] as? String == "ok" else { throw DropError("connection_failed") }
    }
    func login(name: String, password: String) async throws {
        let (result, http) = try await send("v1/plugins/identity/login", ["username": name, "password": password, "rememberDevice": false], useCookie: false)
        let expected = dropOrigin.scheme == "https" ? "__Host-cordiss-session" : "cordiss-session"
        guard let pair = http.value(forHTTPHeaderField: "Set-Cookie")?.components(separatedBy: ";").first,
              pair.hasPrefix(expected+"="), validClient(String(pair.dropFirst(expected.count+1))),
              let p = result["principal"] as? JSON, p["kind"] as? String == "user",
              (p["credential"] as? JSON)?["kind"] as? String == "session", let id = p["id"] as? String else { throw DropError("account_denied") }
        cookie = pair; owner = id; generation = UUID()
    }
    func object(_ input: JSON, owner expected: String, generation stamp: UUID) async throws -> JSON {
        guard owner == expected, cookie != nil, generation == stamp else { throw DropError("account_denied") }
        var body = input; body["expectedPrincipalId"] = expected
        let (result, _) = try await send("v1/plugins/private-vault/objects", body, useCookie: true)
        guard generation == stamp, result["error"] as? String != "forbidden" else { throw DropError("account_denied") }
        return result
    }
    func forget() { owner = nil; cookie = nil; generation = UUID() }
}
