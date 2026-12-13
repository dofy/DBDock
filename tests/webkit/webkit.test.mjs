import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createServer } from "vite";

// Run on macOS with node --test tests/webkit/webkit.test.mjs.
async function runFixture(filename) {
  const scratch = await mkdtemp(join(tmpdir(), "dbdock-webkit-"));
  const server = await createServer({ logLevel: "silent", server: { host: "127.0.0.1", port: 0, hmr: false, ws: false } });
  try {
    const runner = join(scratch, "WebKitTest.swift");
    await writeFile(runner, `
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
app.setActivationPolicy(.accessory)
let configuration = WKWebViewConfiguration()
configuration.websiteDataStore = .nonPersistent()
configuration.userContentController.add(ResultReceiver(), name: "result")
if CommandLine.arguments[1].hasSuffix("/vimInput.html") {
    configuration.userContentController.addScriptMessageHandler(MarkedTextInput(), contentWorld: .page, name: "ime")
}
let frame = NSRect(x: 0, y: 0, width: 800, height: 500)
let window = NSWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: false)
let webView = WKWebView(frame: frame, configuration: configuration)
window.contentView = webView
window.orderBack(nil)
webView.load(URLRequest(url: URL(string: CommandLine.arguments[1])!))
DispatchQueue.main.asyncAfter(deadline: .now() + 12) {
    fputs("Timed out waiting for the WebKit fixture", stderr)
    exit(1)
}
app.run()
`);
    await server.listen();
    const { port } = server.httpServer.address();
    const { stdout } = await promisify(execFile)("/usr/bin/swift", [
      runner, `http://127.0.0.1:${port}/tests/webkit/${filename}`,
    ], { timeout: 30_000 });
    assert.equal(stdout.trim(), "ok");
  } finally {
    await server.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

const macOSOnly = { skip: process.platform !== "darwin" };

test("WebKit keeps the environment badge on one line in narrow connection cards", macOSOnly, () => runFixture("workspaceLifecycle.html?case=card-badge"));

test("WebKit run options support mouse and keyboard ANALYZE confirmation", macOSOnly, () => runFixture("queryRunOptions.html"));

test("WebKit highlights the exact SQL execution range alongside the active line", macOSOnly, () => runFixture("workspaceLifecycle.html?case=statement-highlight"));

test("WebKit keeps native text input out of Vim command modes", macOSOnly, () => runFixture("vimInput.html"));

test("WebKit command palette lets the input method commit text before running a command", macOSOnly, () => runFixture("commandPalette.html"));

test("WebKit reconnect ignores a late result from the cancelled connection", macOSOnly, () => runFixture("workspaceLifecycle.html?case=reconnect"));

test("WebKit reconnects a failed table read in place and preserves the SQL draft", macOSOnly, () => runFixture("workspaceLifecycle.html?case=reconnect-table"));

test("WebKit validates custom page sizes and displays the filtered row total", macOSOnly, () => runFixture("workspaceLifecycle.html?case=table-pagination"));

test("WebKit closing a table tab cancels only its own reads", macOSOnly, () => runFixture("workspaceLifecycle.html?case=close-table"));

test("WebKit switching workspace tabs preserves SQL drafts, results and pending edits", macOSOnly, () => runFixture("workspaceLifecycle.html?case=switch-tabs"));

test("WebKit a failed imported connection does not reopen the import dialog", macOSOnly, () => runFixture("workspaceLifecycle.html?case=no-import-replay"));

test("WebKit a single URL fills a new connection and saves only on confirmation", macOSOnly, () => runFixture("workspaceLifecycle.html?case=new-url"));

test("WebKit routes native menu events and shortcuts and cleans up listeners", macOSOnly, () => runFixture("workspaceLifecycle.html?case=menu-shortcuts"));

test("WebKit restores palette focus on dismissal and executes commands after closing", macOSOnly, () => runFixture("workspaceLifecycle.html?case=palettes-focus"));

test("WebKit refreshes connections and groups and clears health after saving", macOSOnly, () => runFixture("workspaceLifecycle.html?case=save-reload"));

test("WebKit confirms quitting with open work and blocks it during commits", macOSOnly, () => runFixture("workspaceLifecycle.html?case=quit-guard"));

test("WebKit can disable automatic checks and still manually check, install and restart", macOSOnly, () => runFixture("workspaceLifecycle.html?case=app-update"));

test("WebKit applies AI assistance to the current query and keeps MCP drafts separate", macOSOnly, () => runFixture("workspaceLifecycle.html?case=external-drafts"));
test("WebKit keeps pinned AI assist open across query tabs without sharing prompts", macOSOnly, () => runFixture("workspaceLifecycle.html?case=assist-pin"));
test("WebKit retains background AI replies on their source query and cancels on close", macOSOnly, () => runFixture("workspaceLifecycle.html?case=assist-background"));
test("WebKit defers background AI review and isolates concurrent replies", macOSOnly, () => runFixture("workspaceLifecycle.html?case=assist-review"));
test("WebKit inserts an AI draft into an unchanged empty Query after editor updates", macOSOnly, () => runFixture("workspaceLifecycle.html?case=assist-document-snapshot"));

test("WebKit filters the independent debug console and inspects AI prompts and completed IPC outcomes", macOSOnly, () => runFixture("workspaceLifecycle.html?case=request-log"));

test("WebKit formats SQL with Cmd+I and inserts AI output in the current or a new Query with keyboard shortcuts", macOSOnly, () => runFixture("workspaceLifecycle.html?case=draft-shortcuts"));

test("WebKit settings navigation preserves SQL and syncs themes, language and editor preferences across windows", macOSOnly, () => runFixture("workspaceLifecycle.html?case=settings-layout"));
test("WebKit queues queries, protects busy tabs and restores SQL without stale results", macOSOnly, () => runFixture("workspaceLifecycle.html?case=query-ownership"));
test("WebKit keeps draft storage opt-in and reviews matching glossary terms", macOSOnly, () => runFixture("workspaceLifecycle.html?case=sql-preferences"));
test("WebKit pages and searches the catalog independently from AI references", macOSOnly, () => runFixture("workspaceLifecycle.html?case=catalog-pages"));
test("WebKit aligns workspace toolbar actions in both themes and all languages", macOSOnly, () => runFixture("workspaceLifecycle.html?case=toolbar-geometry"));
test("WebKit shares object metadata, pins AI validation and charts returned rows without executing SQL again", macOSOnly, () => runFixture("workspaceLifecycle.html?case=workbench"));
