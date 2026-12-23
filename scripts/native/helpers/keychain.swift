// Synthetic vault items in one explicitly named keychain file. Secrets arrive on
// stdin, never in arguments, and are never printed.
//   add <keychain> <service> <account> <label> [trusted-app]   (stdin: value)
//   verify <keychain> <service> <account> <label>              (stdin: expected value)
//   delete <keychain> <service> <account> <label>
//   exists <keychain> <service> <account> <label>              (attributes only, no secret read)
// DBDOCK_KEYCHAIN_DEV / DBDOCK_KEYCHAIN_INO pin the file; any other file prints "unverified".
import Foundation
import Security

func fail(_ message: String) -> Never {
    FileHandle.standardError.write("\(message)\n".data(using: .utf8)!)
    exit(2)
}

func openKeychain(_ path: String) -> SecKeychain {
    let env = ProcessInfo.processInfo.environment
    guard let dev = env["DBDOCK_KEYCHAIN_DEV"].flatMap(Int64.init), let ino = env["DBDOCK_KEYCHAIN_INO"].flatMap(UInt64.init) else {
        fail("the keychain file identity is not pinned")
    }
    var st = stat()
    guard lstat(path, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, Int64(st.st_dev) == dev, UInt64(st.st_ino) == ino else {
        print("unverified")
        exit(0)
    }
    var keychain: SecKeychain?
    let status = SecKeychainOpen(path, &keychain)
    guard status == errSecSuccess, let keychain else { fail("cannot open keychain (\(status))") }
    return keychain
}

func trusted(_ path: String?) -> SecTrustedApplication {
    var app: SecTrustedApplication?
    let status = path.map { SecTrustedApplicationCreateFromPath($0, &app) } ?? SecTrustedApplicationCreateFromPath(nil, &app)
    guard status == errSecSuccess, let app else { fail("cannot create trusted application (\(status))") }
    return app
}

let a = CommandLine.arguments
guard a.count >= 6 else { fail("usage: add|verify|delete <keychain> <service> <account> <label> [trusted-app]") }
let keychain = openKeychain(a[2])
let match: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: a[3],
    kSecAttrAccount as String: a[4],
    kSecAttrLabel as String: a[5],
    kSecMatchSearchList as String: [keychain],
]

switch a[1] {
case "add" where a.count == 6 || a.count == 7:
    // This helper is always trusted so it can verify and delete without a prompt;
    // the app under test is trusted only when named.
    var apps = [trusted(nil)]
    if a.count == 7 { apps.append(trusted(a[6])) }
    var access: SecAccess?
    guard SecAccessCreate(a[5] as CFString, apps as CFArray, &access) == errSecSuccess, let access else { fail("cannot create access") }
    let item: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: a[3],
        kSecAttrAccount as String: a[4],
        kSecAttrLabel as String: a[5],
        kSecValueData as String: FileHandle.standardInput.readDataToEndOfFile(),
        kSecUseKeychain as String: keychain,
        kSecAttrAccess as String: access,
    ]
    let status = SecItemAdd(item as CFDictionary, nil)
    print(status == errSecSuccess ? "added" : "error:\(status)")
case "verify" where a.count == 6:
    var query = match
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    if status == errSecItemNotFound {
        print("absent")
    } else if status != errSecSuccess {
        print("error:\(status)")
    } else {
        print((result as? Data) == FileHandle.standardInput.readDataToEndOfFile() ? "match" : "mismatch")
    }
case "delete" where a.count == 6:
    let status = SecItemDelete(match as CFDictionary)
    print(status == errSecSuccess ? "deleted" : status == errSecItemNotFound ? "absent" : "error:\(status)")
case "exists" where a.count == 6:
    var query = match
    query[kSecReturnAttributes as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    print(status == errSecSuccess ? "present" : status == errSecItemNotFound ? "absent" : "error:\(status)")
default:
    fail("usage: add|verify|delete|exists <keychain> <service> <account> <label> [trusted-app]")
}
