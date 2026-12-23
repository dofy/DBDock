// Writes, compares or conditionally clears the general pasteboard. Never prints its contents.
//   count                 current changeCount
//   write [<count>]       (stdin: text) replace with text, read it back: "written <count>" | "mismatch";
//                         with <count>, only while changeCount still equals it, else "changed"
//   expect                (stdin: text) "match <count>" | "mismatch <count>" | "changed"
//   clear-if <count>      clear only while changeCount still equals <count>
import AppKit

let arguments = CommandLine.arguments
let board = NSPasteboard.general
let stdinText = { String(data: FileHandle.standardInput.readDataToEndOfFile(), encoding: .utf8) }

switch arguments.count > 1 ? arguments[1] : "" {
case "count" where arguments.count == 2:
    print(board.changeCount)
case "write" where arguments.count == 2 || arguments.count == 3:
    let expected = arguments.count == 3 ? Int(arguments[2]) : nil
    if arguments.count == 3 && expected == nil { exit(2) }
    guard let text = stdinText() else { exit(2) }
    // Compared after stdin is read, immediately before clearing: a writer in between wins.
    if let expected, board.changeCount != expected {
        print("changed")
        exit(0)
    }
    board.clearContents()
    guard board.setString(text, forType: .string) else {
        print("mismatch")
        exit(0)
    }
    // Count, content, count: a concurrent writer between the two reads makes this a mismatch.
    let before = board.changeCount
    let back = board.string(forType: .string)
    print(back == text && board.changeCount == before ? "written \(before)" : "mismatch")
case "expect" where arguments.count == 2:
    guard let text = stdinText() else { exit(2) }
    let before = board.changeCount
    let current = board.string(forType: .string)
    if board.changeCount != before {
        print("changed")
    } else {
        print(current == text ? "match \(before)" : "mismatch \(before)")
    }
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
    FileHandle.standardError.write("usage: pasteboard count | write [<changeCount>] | expect | clear-if <changeCount>\n".data(using: .utf8)!)
    exit(2)
}
