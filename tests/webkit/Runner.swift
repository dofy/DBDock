import AppKit
import WebKit

final class ResultReceiver: NSObject, WKScriptMessageHandler {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        print(message.body)
        exit(0)
    }
}

final class UnthrottledTimer: NSObject, WKScriptMessageHandlerWithReply {
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        let ms = max(0, min(5_000, (message.body as? NSNumber)?.intValue ?? 0))
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(ms)) {
            replyHandler(true, nil)
        }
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

final class MouseInput: NSObject, WKScriptMessageHandlerWithReply {
    private var nextEventNumber = 1
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame else {
            replyHandler(nil, "Mouse input is restricted to the main frame"); return
        }
        guard let web = message.webView, let args = message.body as? [String: Any],
              let action = args["action"] as? String,
              let x = (args["x"] as? NSNumber)?.doubleValue,
              let y = (args["y"] as? NSNumber)?.doubleValue else {
            replyHandler(nil, "Invalid mouse input arguments"); return
        }
        let shift = (args["shift"] as? Bool) ?? false
        let meta = (args["meta"] as? Bool) ?? false
        let ctrl = (args["ctrl"] as? Bool) ?? false
        let clickCount = (args["clickCount"] as? NSNumber)?.intValue ?? 1
        let pt = NSPoint(x: x, y: web.bounds.height - y)
        var flags: NSEvent.ModifierFlags = []
        if shift { flags.insert(.shift) }
        if meta { flags.insert(.command) }
        if ctrl { flags.insert(.control) }
        let eventType: NSEvent.EventType
        switch action {
        case "down": eventType = .leftMouseDown
        case "drag": eventType = .leftMouseDragged
        case "up": eventType = .leftMouseUp
        default:
            replyHandler(nil, "Unknown mouse action: \(action)"); return
        }
        let eventNum = nextEventNumber
        if action == "up" { nextEventNumber += 1 }
        guard let ev = NSEvent.mouseEvent(
            with: eventType,
            location: pt,
            modifierFlags: flags,
            timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: 0,
            context: nil,
            eventNumber: eventNum,
            clickCount: clickCount,
            pressure: action == "up" ? 0 : 1
        ) else {
            replyHandler(nil, "Failed to construct NSEvent"); return
        }
        switch eventType {
        case .leftMouseDown: web.mouseDown(with: ev)
        case .leftMouseDragged: web.mouseDragged(with: ev)
        case .leftMouseUp: web.mouseUp(with: ev)
        default: break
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
// Windowless WebKit suspends animation frames and clamps hidden-page DOM timers
// to 1000ms after a short grace window. Keep short timers and rAF faithful to a
// visible window without making a window visible or altering the 12s test limit.
configuration.userContentController.addScriptMessageHandler(UnthrottledTimer(), contentWorld: .page, name: "timer")
configuration.userContentController.addUserScript(WKUserScript(source: """
    if (document.hidden) {
        const timer = window.webkit?.messageHandlers?.timer;
        if (timer) {
            const nativeSet = window.setTimeout.bind(window);
            const nativeClear = window.clearTimeout.bind(window);
            const active = new Map();
            let nextId = 1000000;
            window.setTimeout = (fn, delay = 0, ...args) => {
                const ms = Math.max(0, Number(delay) || 0);
                if (ms > 2500 || typeof fn !== "function") return nativeSet(fn, delay, ...args);
                const id = nextId++;
                active.set(id, () => fn(...args));
                timer.postMessage(Math.ceil(ms)).then(() => {
                    const cb = active.get(id);
                    if (cb) { active.delete(id); cb(); }
                }, () => { active.delete(id); });
                return id;
            };
            window.clearTimeout = id => {
                if (active.delete(id)) return;
                nativeClear(id);
            };
        }
        window.requestAnimationFrame = callback => window.setTimeout(() => callback(performance.now()), 16);
        window.cancelAnimationFrame = id => window.clearTimeout(id);
    }
    """, injectionTime: .atDocumentStart, forMainFrameOnly: false))
configuration.userContentController.add(ResultReceiver(), name: "result")
if CommandLine.arguments[1].hasSuffix("/vimInput.html") || CommandLine.arguments[1].hasSuffix("?case=group-ime") {
    configuration.userContentController.addScriptMessageHandler(MarkedTextInput(), contentWorld: .page, name: "ime")
}
if let url = URL(string: CommandLine.arguments[1]),
   let host = url.host,
   (host == "127.0.0.1" || host == "localhost"),
   (url.path == "/tests/webkit/dataGridShiftSelect.html"
    || url.path == "/dataGridShiftSelect.html"
    || url.path == "/tests/webkit/dataGridMultiSelect.html"
    || url.path == "/dataGridMultiSelect.html") {
    configuration.userContentController.addScriptMessageHandler(MouseInput(), contentWorld: .page, name: "mouse")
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
