import AppKit

struct GrantForm { let password: String; let seconds: Int }
@MainActor protocol Consent {
    func login(origin: String) async throws -> (String, String)
    func allow(origin: String, owner: String, client: String, folder: String, name: String, size: Int64, seconds: Int) async throws -> GrantForm
}
@MainActor final class NativeConsent: Consent {
    private var panel: NSPanel?
    func cancel() { panel?.endEditing(for: nil); if let sheet = panel?.attachedSheet { panel?.endSheet(sheet, returnCode: .cancel) } }
    private func field(_ secure: Bool) -> NSTextField {
        let f: NSTextField = secure ? NSSecureTextField() : NSTextField()
        f.isEditable = true; f.isSelectable = true; f.lineBreakMode = .byTruncatingTail
        f.setAccessibilityLabel(secure ? "密码" : "账号")
        return f
    }
    private func show(_ title: String, _ detail: String, _ rows: [(String, NSView)], _ button: String) async -> Bool {
        let window = NSPanel(contentRect: NSRect(x: 0,y: 0,width: 440,height: 160), styleMask: [.titled], backing: .buffered, defer: false)
        window.title = "CordisS · 私密空间上传"; window.sharingType = .none
        window.isReleasedWhenClosed = false
        let alert = NSAlert()
        alert.messageText = title; alert.informativeText = detail
        alert.addButton(withTitle: button); alert.addButton(withTitle: "取消").keyEquivalent = "\u{1b}"
        let grid = NSGridView(views: rows.map { [NSTextField(labelWithString: $0.0), $0.1] })
        grid.rowSpacing = 8; grid.columnSpacing = 12
        grid.column(at: 0).xPlacement = .trailing; grid.column(at: 1).xPlacement = .fill
        grid.frame = NSRect(x: 0, y: 0, width: 360, height: rows.count * 34)
        alert.accessoryView = grid
        alert.window.initialFirstResponder = rows.first?.1
        alert.window.sharingType = .none
        panel = window; window.center()
        #if VAULT_DROP_FIXTURE
        window.alphaValue = 0; alert.window.alphaValue = 0; window.orderBack(nil)
        #else
        NSApp.activate(ignoringOtherApps: true); window.makeKeyAndOrderFront(nil)
        #endif
        let result: NSApplication.ModalResponse = await withCheckedContinuation { continuation in
            alert.beginSheetModal(for: window) { response in continuation.resume(returning: response) }
            alert.window.makeFirstResponder(rows.first?.1)
            #if VAULT_DROP_FIXTURE
            driveFixtureSheet(alert, title: title, rows: rows)
            #endif
        }
        window.orderOut(nil); window.close(); panel = nil
        return result == .alertFirstButtonReturn
    }
    func login(origin: String) async throws -> (String, String) {
        let user = field(false), password = field(true)
        defer { password.stringValue = "" }
        guard await show("登录 CordisS 账号", "站点：" + origin + "\n首次使用或账号会话失效时需要登录。这里输入 CordisS 账号密码。",
                         [("账号",user),("账号密码",password)], "登录") else { throw DropError("cancelled") }
        return (user.stringValue,password.stringValue)
    }
    func allow(origin: String, owner: String, client: String, folder: String, name: String, size: Int64, seconds: Int) async throws -> GrantForm {
        let password = field(true), ttl = NSComboBox()
        defer { password.stringValue = "" }
        ttl.addItems(withObjectValues: ["15m","30m","1h","4h","8h","1d"])
        ttl.isEditable = true; ttl.stringValue = seconds % 60 == 0 ? "\(seconds/60)m" : "\(seconds)s"
        ttl.setAccessibilityLabel("有效期")
        let detail = "站点：\(origin)\n账号：\(owner)\n请求会话：\(client)\n空间内目录：\(folder)\n本次文件：\(name)（\(ByteCountFormatter.string(fromByteCount: size, countStyle: .file))）\n输入目标空间的密码。此授权仅允许在该空间的指定目录新增文件。到期只收完已开始的文件。"
        guard await show("允许此会话上传到私密空间？", detail,
                         [("私密空间密码",password),("有效期（s / m / h / d）",ttl)], "允许新增文件") else { throw DropError("cancelled") }
        return GrantForm(password: password.stringValue, seconds: try ttlSeconds(ttl.stringValue))
    }
}
