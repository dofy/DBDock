// Prints one process's on-screen window IDs (front to back) and whether it is
// frontmost. Other processes' windows are filtered out before any field is read.
import AppKit
import CoreGraphics

let arguments = CommandLine.arguments
guard arguments.count == 2, let pid = Int32(arguments[1]), pid > 0 else {
    FileHandle.standardError.write("usage: windows <pid>\n".data(using: .utf8)!)
    exit(2)
}
let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
let own = all.filter { ($0[kCGWindowOwnerPID as String] as? Int32) == pid }
let ids = own
    .filter { ($0[kCGWindowLayer as String] as? Int) == 0 }
    .compactMap { $0[kCGWindowNumber as String] as? Int }
let frontmost = NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
print("{\"windows\":\(ids.count),\"ids\":\(ids),\"frontmost\":\(frontmost)}")
