import AppKit
import WebKit

// Only signed, bundled code runs in this world. There is no network/HTML
// supplied by the NAS, inspector, remote navigation or caller-provided script.
@MainActor final class VaultEngine: NSObject, WKNavigationDelegate, WKScriptMessageHandlerWithReply {
    private(set) var web: WKWebView!
    var receive: ((JSON) async throws -> Any)?
    var onLoss: (() -> Void)?
    private var ready = false
    private var failed = false
    private let page = Bundle.main.url(forResource: "engine", withExtension: "html")!
    override init() {
        super.init()
        let c = WKWebViewConfiguration()
        c.websiteDataStore = .nonPersistent()
        c.defaultWebpagePreferences.allowsContentJavaScript = false
        c.preferences.javaScriptCanOpenWindowsAutomatically = false
        c.userContentController.addScriptMessageHandler(self, contentWorld: .defaultClient, name: "cordissVault")
        c.userContentController.addUserScript(WKUserScript(source: dropRuntime, injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: .defaultClient))
        web = WKWebView(frame: .zero, configuration: c)
        web.navigationDelegate = self
        if #available(macOS 13.3, *) { web.isInspectable = false }
        web.loadFileURL(page, allowingReadAccessTo: page)
    }
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(action.request.url == page && action.targetFrame?.isMainFrame == true ? .allow : .cancel)
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { ready = webView.url == page }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { failed = true }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed = true }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { ready = false; failed = true; onLoss?() }
    func call(_ body: String, _ args: JSON = [:]) async throws -> Any {
        let before = ContinuousClock.now
        while !ready && !failed && before.duration(to: .now) < .seconds(15) { try await Task.sleep(nanoseconds: 20_000_000) }
        guard ready && !failed else { throw DropError("crypto_unavailable") }
        do { return try await web.callAsyncJavaScript(body, arguments: args, in: nil, contentWorld: .defaultClient) as Any }
        catch { throw DropError("crypto_unavailable") }
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.webView === web, message.frameInfo.isMainFrame, message.frameInfo.request.url == page,
              let data = message.body as? JSON, let receive else { replyHandler(nil, "forbidden"); return }
        Task { @MainActor in
            do { let value = try await receive(data); replyHandler(value, nil) }
            catch { replyHandler(nil, (error as? DropError)?.code ?? "unavailable") }
        }
    }
}
