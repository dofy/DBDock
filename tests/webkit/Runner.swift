import AppKit
import WebKit

final class ResultReceiver: NSObject, WKScriptMessageHandler {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        print(message.body)
        exit(0)
    }
}

final class MarkedTextInput: NSObject, WKScriptMessageHandlerWithReply {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard let web = message.webView, let args = message.body as? [String: String],
              let client = web as? NSTextInputClient, let text = args["text"] else {
            replyHandler(nil, "Missing WebKit text input client"); return
        }
        let current = NSRange(location: NSNotFound, length: 0)
        if args["action"] == "mark" {
            client.setMarkedText(text, selectedRange: NSRange(location: text.utf16.count, length: 0), replacementRange: current)
        } else {
            client.insertText(text, replacementRange: current)
        }
        replyHandler(true, nil)
    }
}

let app = NSApplication.shared
// Tests may focus DOM elements, but must never activate an app or key window.
guard app.activationPolicy() == .prohibited || app.setActivationPolicy(.prohibited) else {
    fputs("Cannot run WebKit tests without activation", stderr)
    exit(1)
}
let configuration = WKWebViewConfiguration()
configuration.websiteDataStore = .nonPersistent()
if #available(macOS 14.0, *) {
    configuration.preferences.inactiveSchedulingPolicy = .none
}
// Windowless WebKit suspends animation frames. Let the fixtures and
// CodeMirror schedule layout work without making a window visible.
configuration.userContentController.addUserScript(WKUserScript(source: """
    if (document.hidden) {
        window.requestAnimationFrame = callback => setTimeout(() => callback(performance.now()), 16);
        window.cancelAnimationFrame = id => clearTimeout(id);
    }
    """, injectionTime: .atDocumentStart, forMainFrameOnly: false))
configuration.userContentController.add(ResultReceiver(), name: "result")
if CommandLine.arguments[1].hasSuffix("/vimInput.html") || CommandLine.arguments[1].hasSuffix("?case=group-ime") {
    configuration.userContentController.addScriptMessageHandler(MarkedTextInput(), contentWorld: .page, name: "ime")
}
var width: Double = 800
var height: Double = 500
var idx = 2
while idx + 1 < CommandLine.arguments.count {
    if CommandLine.arguments[idx] == "--width", let parsed = Double(CommandLine.arguments[idx + 1]), parsed > 0 {
        width = parsed
        idx += 2
    } else if CommandLine.arguments[idx] == "--height", let parsed = Double(CommandLine.arguments[idx + 1]), parsed > 0 {
        height = parsed
        idx += 2
    } else {
        idx += 1
    }
}
let frame = NSRect(x: 0, y: 0, width: width, height: height)
let webView = WKWebView(frame: frame, configuration: configuration)
webView.load(URLRequest(url: URL(string: CommandLine.arguments[1])!))
DispatchQueue.main.asyncAfter(deadline: .now() + 12) {
    fputs("Timed out waiting for the WebKit fixture", stderr)
    exit(1)
}
app.run()
