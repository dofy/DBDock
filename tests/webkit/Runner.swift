import AppKit
import WebKit

// Two-phase watchdog defaults: startup/load absorbs WebKit process launch and
// fixture module loading under system load without consuming the strict 12s test budget.
let defaultStartupTimeoutMs = 20_000
let defaultExecutionTimeoutMs = 12_000
let maxWatchdogTimeoutMs = 120_000

final class FixtureWatchdog: NSObject, WKNavigationDelegate {
    private enum Phase: Equatable {
        case idle
        case startupLoad
        case execution

        var label: String {
            switch self {
            case .idle: return "idle"
            case .startupLoad: return "startup/load"
            case .execution: return "test execution"
            }
        }
    }

    private let startupTimeoutMs: Int
    private let executionTimeoutMs: Int
    private var phase: Phase = .idle
    private var navState = "init"
    private var startupStartNs: UInt64 = 0
    private var startupDeadlineNs: UInt64 = 0
    private var executionStartNs: UInt64 = 0
    private var executionDeadlineNs: UInt64 = 0
    private var startupTimer: DispatchWorkItem?
    private var executionTimer: DispatchWorkItem?
    private var finished = false

    init(startupTimeoutMs: Int, executionTimeoutMs: Int) {
        self.startupTimeoutMs = startupTimeoutMs
        self.executionTimeoutMs = executionTimeoutMs
    }

    func start() {
        guard !finished, phase == .idle else { return }
        let start = DispatchTime.now()
        let deadline = start + .milliseconds(startupTimeoutMs)
        startupStartNs = start.uptimeNanoseconds
        startupDeadlineNs = deadline.uptimeNanoseconds
        phase = .startupLoad
        navState = "init"
        let item = DispatchWorkItem { [weak self] in
            self?.handleTimeout(expectedPhase: .startupLoad)
        }
        startupTimer = item
        DispatchQueue.main.asyncAfter(deadline: deadline, execute: item)
    }

    func markLoadRequested() {
        guard !finished, navState == "init" else { return }
        navState = "load-requested"
    }

    private func transitionToExecutionIfLoading() {
        guard !finished, phase == .startupLoad else { return }
        let now = DispatchTime.now()
        if startupDeadlineNs > 0 && now.uptimeNanoseconds >= startupDeadlineNs {
            handleTimeout(expectedPhase: .startupLoad, atNs: now.uptimeNanoseconds)
            return
        }
        startupTimer?.cancel()
        startupTimer = nil
        let deadline = now + .milliseconds(executionTimeoutMs)
        phase = .execution
        executionStartNs = now.uptimeNanoseconds
        executionDeadlineNs = deadline.uptimeNanoseconds
        let item = DispatchWorkItem { [weak self] in
            self?.handleTimeout(expectedPhase: .execution)
        }
        executionTimer = item
        DispatchQueue.main.asyncAfter(deadline: deadline, execute: item)
    }

    func complete(body: Any) {
        guard !finished else { return }
        let nowNs = DispatchTime.now().uptimeNanoseconds
        let activeDeadlineNs: UInt64
        switch phase {
        case .startupLoad: activeDeadlineNs = startupDeadlineNs
        case .execution: activeDeadlineNs = executionDeadlineNs
        case .idle: activeDeadlineNs = 0
        }
        if activeDeadlineNs > 0 && nowNs >= activeDeadlineNs {
            handleTimeout(expectedPhase: phase, atNs: nowNs)
            return
        }
        finished = true
        cancelTimers()
        print(body)
        fflush(stdout)
        exit(0)
    }

    private func cancelTimers() {
        startupTimer?.cancel()
        startupTimer = nil
        executionTimer?.cancel()
        executionTimer = nil
    }

    private func handleTimeout(expectedPhase: Phase, atNs: UInt64 = DispatchTime.now().uptimeNanoseconds) {
        guard !finished, phase == expectedPhase else { return }
        finished = true
        cancelTimers()
        let totalElapsed = Self.elapsedMs(from: startupStartNs, to: atNs)
        switch expectedPhase {
        case .startupLoad:
            fputs(
                "Timed out during WebKit startup/load phase after \(totalElapsed)ms (limit: \(startupTimeoutMs)ms, total: \(totalElapsed)ms, nav: \(navState))\n",
                stderr
            )
        case .execution:
            let phaseElapsed = Self.elapsedMs(from: executionStartNs, to: atNs)
            fputs(
                "Timed out during WebKit test execution phase after \(phaseElapsed)ms (limit: \(executionTimeoutMs)ms, total: \(totalElapsed)ms, nav: \(navState))\n",
                stderr
            )
        case .idle:
            fputs(
                "Timed out during WebKit idle phase (total: \(totalElapsed)ms, nav: \(navState))\n",
                stderr
            )
        }
        fflush(stderr)
        exit(1)
    }

    private func fail(reason: String, error: Error?) {
        guard !finished else { return }
        finished = true
        cancelTimers()
        let now = DispatchTime.now().uptimeNanoseconds
        let totalElapsed = Self.elapsedMs(from: startupStartNs, to: now)
        let phaseStart = phase == .execution ? executionStartNs : startupStartNs
        let phaseElapsed = Self.elapsedMs(from: phaseStart, to: now)
        if let error = error {
            let nsError = error as NSError
            fputs(
                "WebKit fixture \(reason) during \(phase.label) phase after \(phaseElapsed)ms (total: \(totalElapsed)ms, nav: \(navState)): \(nsError.domain)(\(nsError.code)) \(nsError.localizedDescription)\n",
                stderr
            )
        } else {
            fputs(
                "WebKit fixture \(reason) during \(phase.label) phase after \(phaseElapsed)ms (total: \(totalElapsed)ms, nav: \(navState))\n",
                stderr
            )
        }
        fflush(stderr)
        exit(1)
    }

    private static func elapsedMs(from startNs: UInt64, to endNs: UInt64) -> Int {
        guard startNs > 0, endNs >= startNs else { return 0 }
        return Int((endNs - startNs) / 1_000_000)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        guard !finished else { return }
        navState = "provisional-started"
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        guard !finished else { return }
        navState = "committed"
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard !finished else { return }
        navState = "finished"
        transitionToExecutionIfLoading()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        guard !finished else { return }
        navState = "failed"
        fail(reason: "navigation failed", error: error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard !finished else { return }
        navState = "provisional-failed"
        fail(reason: "provisional navigation failed", error: error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard !finished else { return }
        navState = "content-process-terminated"
        fail(reason: "WebContent process terminated", error: nil)
    }
}

final class ResultReceiver: NSObject, WKScriptMessageHandler {
    private let watchdog: FixtureWatchdog

    init(watchdog: FixtureWatchdog) {
        self.watchdog = watchdog
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        watchdog.complete(body: message.body)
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

func parseTimeoutMs(name: String, raw: String) -> Int {
    guard let value = Int(raw), value > 0, value <= maxWatchdogTimeoutMs else {
        fputs("Invalid \(name): \(raw) (expected integer in 1...\(maxWatchdogTimeoutMs))\n", stderr)
        fflush(stderr)
        exit(2)
    }
    return value
}

guard CommandLine.arguments.count >= 2,
      let fixtureURL = URL(string: CommandLine.arguments[1]),
      fixtureURL.scheme != nil else {
    fputs("Usage: WebKitTest <fixture-url> [--width <n>] [--height <n>] [--startup-timeout-ms <ms>] [--execution-timeout-ms <ms>]\n", stderr)
    fflush(stderr)
    exit(2)
}
let fixtureArg = CommandLine.arguments[1]
var width: Double = 800
var height: Double = 500
var startupTimeoutMs = defaultStartupTimeoutMs
var executionTimeoutMs = defaultExecutionTimeoutMs
var idx = 2
while idx < CommandLine.arguments.count {
    let arg = CommandLine.arguments[idx]
    guard idx + 1 < CommandLine.arguments.count else {
        if arg == "--width" || arg == "--height" || arg == "--startup-timeout-ms" || arg == "--execution-timeout-ms" {
            fputs("Missing value for \(arg)\n", stderr)
            fflush(stderr)
            exit(2)
        }
        break
    }
    let value = CommandLine.arguments[idx + 1]
    switch arg {
    case "--width":
        if let parsed = Double(value), parsed > 0 { width = parsed }
        idx += 2
    case "--height":
        if let parsed = Double(value), parsed > 0 { height = parsed }
        idx += 2
    case "--startup-timeout-ms":
        startupTimeoutMs = parseTimeoutMs(name: arg, raw: value)
        idx += 2
    case "--execution-timeout-ms":
        executionTimeoutMs = parseTimeoutMs(name: arg, raw: value)
        idx += 2
    default:
        idx += 1
    }
}

let app = NSApplication.shared
// Tests may focus DOM elements, but must never activate an app or key window.
guard app.activationPolicy() == .prohibited || app.setActivationPolicy(.prohibited) else {
    fputs("Cannot run WebKit tests without activation", stderr)
    exit(1)
}
let watchdog = FixtureWatchdog(
    startupTimeoutMs: startupTimeoutMs,
    executionTimeoutMs: executionTimeoutMs
)
let resultReceiver = ResultReceiver(watchdog: watchdog)
watchdog.start()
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
configuration.userContentController.add(resultReceiver, name: "result")
if fixtureArg.hasSuffix("/vimInput.html") || fixtureArg.hasSuffix("?case=group-ime") {
    configuration.userContentController.addScriptMessageHandler(MarkedTextInput(), contentWorld: .page, name: "ime")
}
if let host = fixtureURL.host,
   (host == "127.0.0.1" || host == "localhost"),
   (fixtureURL.path == "/tests/webkit/dataGridShiftSelect.html"
    || fixtureURL.path == "/dataGridShiftSelect.html"
    || fixtureURL.path == "/tests/webkit/dataGridMultiSelect.html"
    || fixtureURL.path == "/dataGridMultiSelect.html") {
    configuration.userContentController.addScriptMessageHandler(MouseInput(), contentWorld: .page, name: "mouse")
}
let frame = NSRect(x: 0, y: 0, width: width, height: height)
let webView = WKWebView(frame: frame, configuration: configuration)
webView.navigationDelegate = watchdog
watchdog.markLoadRequested()
webView.load(URLRequest(url: fixtureURL))
app.run()
