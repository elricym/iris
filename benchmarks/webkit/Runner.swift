import AppKit
import WebKit

// Isolated, offscreen WebKit. No user profile, network or screen capture.
@MainActor final class Runner: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    let view: WKWebView
    let count: Int
    var data = [String: String]()

    init(directory: URL, count: Int, paths: [String]) throws {
        self.count = count
        for path in paths {
            let url = URL(fileURLWithPath: path)
            data[url.lastPathComponent] = try String(contentsOf: url, encoding: .utf8)
        }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        view = WKWebView(frame: NSRect(x: 0, y: 0, width: 900, height: 820), configuration: config)
        super.init()
        config.userContentController.add(self, name: "result")
        view.navigationDelegate = self
        view.loadFileURL(directory.appendingPathComponent("index.html"), allowingReadAccessTo: directory)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        view.callAsyncJavaScript("await window.run(data, count)", arguments: ["data": data, "count": count],
                                 in: nil, in: .page) { result in
            if case .failure(let error) = result { fail(error.localizedDescription) }
        }
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { fail("WebContent exited") }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.body as? String == "done" { exit(0) }
        guard let bytes = try? JSONSerialization.data(withJSONObject: message.body) else { fail("Invalid sample") }
        FileHandle.standardOutput.write(bytes + Data([10]))
    }
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

@main struct Main {
    @MainActor static func main() throws {
        let args = CommandLine.arguments
        guard args.count >= 4, let count = Int(args[2]), (1...100).contains(count) else {
            fail("runner DIR COUNT FILE...")
        }
        let app = NSApplication.shared
        let runner = try Runner(directory: URL(fileURLWithPath: args[1], isDirectory: true),
                                count: count, paths: Array(args.dropFirst(3)))
        DispatchQueue.main.asyncAfter(deadline: .now() + 600) { fail("Timed out") }
        withExtendedLifetime(runner) { app.run() }
    }
}
