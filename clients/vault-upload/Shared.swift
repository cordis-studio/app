import Foundation
import CryptoKit
import Security
import Darwin

struct DropError: Error {
    let code: String
    init(_ code: String) { self.code = code }
}
typealias JSON = [String: Any]

func packed(_ value: JSON) -> Data {
    (try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])) ?? Data("{}".utf8)
}
func unpack(_ data: Data) throws -> JSON {
    guard data.count <= 16_384, let object = try? JSONSerialization.jsonObject(with: data) as? JSON else {
        throw DropError("invalid_request")
    }
    return object
}
func secret() throws -> String {
    var bytes = [UInt8](repeating: 0, count: 32)
    guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else { throw DropError("random_unavailable") }
    return bytes.map { String(format: "%02x", $0) }.joined()
}
func digest(_ value: String) -> String { SHA256.hash(data: Data(value.utf8)).map { String(format: "%02x", $0) }.joined() }

func ttlSeconds(_ text: String) throws -> Int {
    let units: [Character: Int] = ["s": 1, "m": 60, "h": 3600, "d": 86400]
    guard let unit = text.last, let multiplier = units[unit] else { throw DropError("invalid_ttl") }
    let digits = text.dropLast()
    guard !digits.isEmpty, digits.allSatisfy({ $0 >= "0" && $0 <= "9" }), let n = Int(digits), n > 0,
          n <= Int(253402300799 - Date().timeIntervalSince1970) / multiplier else { throw DropError("invalid_ttl") }
    return n * multiplier
}
func recommendedSeconds(bytes: Int64, rate: Double) -> Int {
    // 30 minutes minimum, with 25% transfer headroom and two minutes for setup.
    max(1800, Int(ceil((Double(bytes) / rate * 1.25 + 120) / 60)) * 60)
}
func safePart(_ value: String) -> Bool {
    !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && value != "." && value != ".." &&
    value.utf8.count <= 1024 && !value.contains("/") && !value.contains("\\") &&
    !value.unicodeScalars.contains { [.control, .format, .lineSeparator, .paragraphSeparator].contains($0.properties.generalCategory) }
}
func folderParts(_ value: String) throws -> [String] {
    if value == "/" || value.isEmpty { return [] }
    let s = value.hasPrefix("/") ? String(value.dropFirst()) : value
    let parts = s.split(separator: "/", omittingEmptySubsequences: false).map { String($0).precomposedStringWithCanonicalMapping }
    guard value.utf8.count <= 4096, parts.allSatisfy(safePart) else { throw DropError("invalid_folder") }
    return parts
}
func validClient(_ text: String) -> Bool {
    !text.isEmpty && text.utf8.count <= 128 && text.utf8.allSatisfy {
        (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || [45,46,95].contains($0)
    }
}
func validToken(_ value: String) -> Bool {
    value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
}
struct SourceFile {
    let handle: FileHandle
    let snapshot: stat
    var size: Int64 { snapshot.st_size }
    init(_ handle: FileHandle) throws {
        var s = stat()
        let flags = fcntl(handle.fileDescriptor, F_GETFL)
        guard flags >= 0, (flags & O_ACCMODE) == O_RDONLY, fstat(handle.fileDescriptor, &s) == 0,
              (s.st_mode & S_IFMT) == S_IFREG, s.st_size >= 0, s.st_size <= 9_007_199_254_740_991 else { throw DropError("invalid_file") }
        self.handle = handle; self.snapshot = s
    }
    func verify() throws {
        var s = stat()
        guard fstat(handle.fileDescriptor, &s) == 0, s.st_dev == snapshot.st_dev, s.st_ino == snapshot.st_ino,
              s.st_size == size, s.st_mtimespec.tv_sec == snapshot.st_mtimespec.tv_sec,
              s.st_mtimespec.tv_nsec == snapshot.st_mtimespec.tv_nsec, s.st_ctimespec.tv_sec == snapshot.st_ctimespec.tv_sec,
              s.st_ctimespec.tv_nsec == snapshot.st_ctimespec.tv_nsec else { throw DropError("source_changed") }
    }
    func bytes(from: Int64, to: Int64) throws -> Data {
        guard from >= 0, to > from, to <= size, to - from <= 1_048_576 else { throw DropError("invalid_slice") }
        try verify()
        var data = Data(count: Int(to - from))
        try data.withUnsafeMutableBytes { (buf: UnsafeMutableRawBufferPointer) in
            var filled = 0
            while filled < buf.count {
                let n = pread(handle.fileDescriptor, buf.baseAddress!.advanced(by: filled), buf.count-filled, from+Int64(filled))
                if n < 0 && errno == EINTR { continue }
                guard n > 0 else { throw DropError("source_changed") }
                filled += n
            }
        }
        return data
    }
}
@objc protocol VaultDropRPC {
    func authorize(_ spec: Data, file: FileHandle, interactive: Bool, reply: @escaping (Data) -> Void)
    func upload(_ spec: Data, file: FileHandle, reply: @escaping (Data) -> Void)
    func revoke(_ spec: Data, reply: @escaping (Data) -> Void)
    func ping(_ reply: @escaping (Data) -> Void)
}
func selfRequirement() throws -> String {
    var code: SecCode?
    var staticCode: SecStaticCode?
    var info: CFDictionary?
    guard SecCodeCopySelf([], &code) == errSecSuccess, let code,
          SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode,
          SecCodeCopySigningInformation(staticCode, [], &info) == errSecSuccess,
          let hash = (info as NSDictionary?)?[kSecCodeInfoUnique] as? Data, !hash.isEmpty else { throw DropError("signature_unavailable") }
    return "cdhash H\"" + hash.map { String(format: "%02x", $0) }.joined() + "\""
}
