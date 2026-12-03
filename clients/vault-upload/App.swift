import AppKit
import Darwin

// Each connection gets its own cancellation identity. NSXPC decodes only the
// typed data and read-only file handle declared by VaultDropRPC.
final class Endpoint: NSObject, VaultDropRPC {
    let peer = UUID()
    let broker: Broker
    var live = true                // main actor only
    init(_ broker: Broker) { self.broker = broker }
    private func answer(_ reply: @escaping (Data)->Void, _ run: @escaping @MainActor () async throws -> JSON) {
        Task { @MainActor in
            guard live else { reply(packed(["error":"cancelled"])); return }
            do { reply(packed(try await run())) }
            catch { reply(packed(["error":(error as? DropError)?.code ?? "unavailable"])) }
        }
    }
    func authorize(_ spec: Data, file: FileHandle, interactive: Bool, reply: @escaping (Data)->Void) {
        answer(reply) { [self] in try await broker.authorize(try UploadSpec(spec),source:try SourceFile(file),peer:peer,interactive:interactive) }
    }
    func upload(_ spec: Data, file: FileHandle, reply: @escaping (Data)->Void) {
        answer(reply) { [self] in try await broker.upload(try UploadSpec(spec),source:try SourceFile(file),peer:peer) }
    }
    func revoke(_ spec: Data, reply: @escaping (Data)->Void) {
        answer(reply) { [self] in try broker.revoke(UploadSpec(spec)) }
    }
    func ping(_ reply: @escaping (Data)->Void) { answer(reply) { [self] in try await broker.health() } }
}
final class Channel: NSObject, NSXPCListenerDelegate {
    let broker: Broker
    let requirement: String
    init(_ broker: Broker,_ requirement: String) { self.broker = broker; self.requirement = requirement }
    func listener(_ listener: NSXPCListener, shouldAcceptNewConnection conn: NSXPCConnection) -> Bool {
        guard conn.effectiveUserIdentifier == getuid() else { return false }
        conn.setCodeSigningRequirement(requirement)
        let endpoint = Endpoint(broker)
        conn.exportedInterface = NSXPCInterface(with:VaultDropRPC.self)
        conn.exportedObject = endpoint
        conn.invalidationHandler = { [weak endpoint] in
            guard let endpoint else { return }
            Task { @MainActor in endpoint.live = false; endpoint.broker.disconnected(endpoint.peer) }
        }
        conn.resume()
        return true
    }
}
@MainActor final class Agent: NSObject, NSApplicationDelegate {
    private var channel: Channel?
    private var listener: NSXPCListener?
    private var item: NSStatusItem?
    func applicationDidFinishLaunching(_ notification: Notification) {
        do {
            #if VAULT_DROP_FIXTURE
            let broker = Broker(consent: makeFixtureConsent())
            #else
            let broker = Broker(consent: NativeConsent())
            #endif
            channel = try Channel(broker,selfRequirement())
            let service = NSXPCListener(machServiceName:dropService)
            service.delegate = channel; listener = service; service.resume()
            #if !VAULT_DROP_FIXTURE
            let item = NSStatusBar.system.statusItem(withLength:NSStatusItem.squareLength)
            item.button?.image = NSImage(systemSymbolName:"lock.shield",accessibilityDescription:"CordisS 私密空间上传")
            let menu = NSMenu()
            let revoke = menu.addItem(withTitle:"撤销全部上传授权",action:#selector(revokeAll),keyEquivalent:""); revoke.target = self
            let quit = menu.addItem(withTitle:"退出上传助手",action:#selector(quitAgent),keyEquivalent:""); quit.target = self
            item.menu = menu; self.item = item
            #endif
        } catch { NSApp.terminate(nil) }
    }
    @objc func revokeAll() { channel?.broker.revokeAll() }
    @objc func quitAgent() { revokeAll(); NSApp.terminate(nil) }
}
@main struct Main {
    @MainActor static func main() {
        umask(0o077)
        var coreLimit = rlimit(rlim_cur:0,rlim_max:0)
        _ = setrlimit(RLIMIT_CORE,&coreLimit)
        let args = Array(CommandLine.arguments.dropFirst())
        if args == ["--agent"] {
            let app = NSApplication.shared
            app.setActivationPolicy(.accessory)
            let delegate = Agent()
            app.delegate = delegate
            withExtendedLifetime(delegate) { app.run() }
        } else { exit(clientMain(args)) }
    }
}
