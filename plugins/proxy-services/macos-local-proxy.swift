import Foundation
import ServiceManagement
import SystemConfiguration

private let proxyKeys = [
    "HTTPEnable", "HTTPProxy", "HTTPPort", "HTTPSEnable", "HTTPSProxy", "HTTPSPort", "ExceptionsList",
]

private enum Failure: Int32, Error {
    case invalid = 64
    case unavailable = 69
    case conflict = 73
    case permission = 77
}

private func proxySnapshot(_ settings: [String: Any]) -> [String: Any] {
    Dictionary(uniqueKeysWithValues: proxyKeys.map { ($0, settings[$0] ?? NSNull()) })
}

private func anyProxyEnabled(_ settings: [String: Any]) -> Bool {
    settings.contains { name, value in
        name.hasSuffix("Enable") && (value as? NSNumber)?.boolValue == true
    }
}

private func readInput() throws -> [String: Any] {
    var data = Data()
    while let part = try FileHandle.standardInput.read(upToCount: 4096), !part.isEmpty {
        data.append(part)
        guard data.count <= 192 * 1024 else { throw Failure.invalid }
    }
    guard let input = try JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { throw Failure.invalid }
    return input
}

private func validSnapshot(_ snapshot: [String: Any]) -> Bool {
    guard Set(snapshot.keys) == Set(proxyKeys) else { return false }
    return snapshot.allSatisfy { name, value in
        if value is NSNull { return true }
        switch name {
        case "HTTPEnable", "HTTPSEnable":
            guard let number = value as? NSNumber else { return false }
            return number.doubleValue == 0 || number.doubleValue == 1
        case "HTTPPort", "HTTPSPort":
            guard let number = value as? NSNumber else { return false }
            return number.doubleValue == Double(number.intValue) && (0...65_535).contains(number.intValue)
        case "ExceptionsList":
            guard let patterns = value as? [String] else { return false }
            return patterns.count <= 256 && patterns.allSatisfy { $0.utf8.count <= 512 }
        default:
            guard let host = value as? String else { return false }
            return host.utf8.count <= 1024
        }
    }
}

private func writeOutput(_ value: [String: Any]) throws {
    let data = try JSONSerialization.data(withJSONObject: value)
    FileHandle.standardOutput.write(data)
}

private func preferencesFailure() -> Failure {
    SCError() == kSCStatusAccessError ? .permission : .unavailable
}

private func systemProxy(_ command: String, serviceID: String) throws {
    guard UUID(uuidString: serviceID) != nil else { throw Failure.invalid }
    let changing = command == "system-exchange"
    let input = try changing ? readInput() : [:]
    if changing && geteuid() != 0 { throw Failure.permission }
    guard let preferences = SCPreferencesCreate(nil, "CordisS proxy" as CFString, nil)
    else { throw preferencesFailure() }
    if changing && !SCPreferencesLock(preferences, false) { throw preferencesFailure() }
    defer {
        if changing { SCPreferencesUnlock(preferences) }
    }
    guard let service = SCNetworkServiceCopy(preferences, serviceID as CFString),
          let proxies = SCNetworkServiceCopyProtocol(service, kSCNetworkProtocolTypeProxies)
    else { throw Failure.unavailable }

    let original = SCNetworkProtocolGetConfiguration(proxies) as? [String: Any] ?? [:]
    let snapshot = proxySnapshot(original)
    guard validSnapshot(snapshot) else { throw Failure.unavailable }
    let services = (SCNetworkSetCopyCurrent(preferences).flatMap(SCNetworkSetCopyServices) as? [SCNetworkService]) ?? []
    let active = SCNetworkServiceGetEnabled(service) && SCNetworkProtocolGetEnabled(proxies) &&
        services.contains { (SCNetworkServiceGetServiceID($0) as String?) == serviceID }

    if !changing {
        try writeOutput([
            "snapshot": snapshot,
            "blocked": anyProxyEnabled(original),
            "active": active,
            "writable": geteuid() == 0,
        ])
        return
    }
    guard let expected = input["before"] as? [String: Any], validSnapshot(expected),
          let desired = input["after"] as? [String: Any], validSnapshot(desired),
          let requireFree = input["requireFree"] as? Bool
    else { throw Failure.invalid }
    guard NSDictionary(dictionary: snapshot).isEqual(to: expected),
          !requireFree || (active && !anyProxyEnabled(original))
    else { throw Failure.conflict }

    var replacement = original
    for key in proxyKeys {
        replacement[key] = desired[key] is NSNull ? nil : desired[key]
    }
    guard SCNetworkProtocolSetConfiguration(proxies, replacement as CFDictionary),
          SCPreferencesCommitChanges(preferences)
    else { throw preferencesFailure() }
    guard SCPreferencesApplyChanges(preferences) else {
        let failure = preferencesFailure()
        if SCNetworkProtocolSetConfiguration(proxies, original as CFDictionary) &&
            SCPreferencesCommitChanges(preferences) {
            SCPreferencesApplyChanges(preferences)
        }
        throw failure
    }
    try writeOutput(["applied": true])
}

private func loginStatus(_ file: String) throws {
    guard file.hasPrefix("/"), #available(macOS 13.0, *) else { throw Failure.unavailable }
    let status: String
    switch SMAppService.statusForLegacyPlist(at: URL(fileURLWithPath: file)) {
    case .enabled: status = "enabled"
    case .requiresApproval: status = "permissionDenied"
    case .notRegistered: status = "pending"
    case .notFound: status = "unavailable"
    @unknown default: status = "unavailable"
    }
    try writeOutput(["state": status])
}

do {
    let args = CommandLine.arguments
    guard args.count == 3 else { throw Failure.invalid }
    switch args[1] {
    case "system-read", "system-exchange": try systemProxy(args[1], serviceID: args[2])
    case "login-status": try loginStatus(args[2])
    default: throw Failure.invalid
    }
} catch let failure as Failure {
    exit(failure.rawValue)
} catch {
    exit(Failure.unavailable.rawValue)
}
