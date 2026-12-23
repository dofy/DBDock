// Reports or conditionally clears the general pasteboard. Never prints its contents.
import AppKit

let arguments = CommandLine.arguments
let board = NSPasteboard.general
switch arguments.count > 1 ? arguments[1] : "" {
case "count" where arguments.count == 2:
    print(board.changeCount)
case "clear-if" where arguments.count == 3:
    guard let expected = Int(arguments[2]) else { exit(2) }
    // Clear only while the pasteboard still holds what the run last verified.
    if board.changeCount == expected {
        board.clearContents()
        print("cleared")
    } else {
        print("changed")
    }
default:
    FileHandle.standardError.write("usage: pasteboard count | clear-if <changeCount>\n".data(using: .utf8)!)
    exit(2)
}
