import AppKit

// Linked exclusively into a separately signed, loopback-only test application.
private let settings = try! JSONSerialization.jsonObject(with:fixtureData) as! JSON
@MainActor func makeFixtureConsent() -> Consent {
    precondition(dropService.hasPrefix("io.cordiss.VaultUpload.v2.fixture.") && dropOrigin.host == "127.0.0.1")
    return NativeConsent()
}
@MainActor func driveFixtureSheet(_ alert:NSAlert, title:String, rows:[(String,NSView)]) {
    let root = URL(fileURLWithPath:settings["dir"] as! String)
    let mode = (try? String(contentsOf:root.appendingPathComponent("choice"),encoding:.utf8)) ?? "allow"
    let login = title == "登录 CordisS 账号"
    precondition(rows.contains { $0.1 is NSSecureTextField })
    precondition(alert.window.sharingType == .none)
    let preset = (rows.last?.1 as? NSComboBox)?.stringValue ?? ""
    let event = packed(["login":login,"preset":preset,"secure":true])
    let handle = try! FileHandle(forWritingTo:root.appendingPathComponent("prompts"))
    _ = try! handle.seekToEnd(); try! handle.write(contentsOf:event + Data([10])); try! handle.close()
    if login {
        (rows[0].1 as! NSTextField).stringValue = settings["user"] as! String
        (rows[1].1 as! NSSecureTextField).stringValue = settings["accountPassword"] as! String
    } else {
        let password = mode == "peer" ? settings["peerPassword"] as! String : settings["vaultPassword"] as! String
        (rows[0].1 as! NSSecureTextField).stringValue = mode == "wrong" ? "fixture-incorrect" : password
        if mode.hasPrefix("ttl:") { (rows[1].1 as! NSComboBox).stringValue = String(mode.dropFirst(4)) }
    }
    DispatchQueue.main.asyncAfter(deadline:.now()+0.15) {
        alert.buttons[mode == "cancel" && !login ? 1 : 0].performClick(nil)
    }
}
