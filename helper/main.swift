// mail-reader-helper: the only process of mail-reader-mcp that talks to Apple Mail.
//
// Usage: mail-reader-helper <command>      (arguments as JSON {"args":[...]} on stdin, one JSON object on stdout)
//
// Everything that decides what this program may do is part of the signed executable:
//   - the AppleScript (Resources/MailScripts.applescript, put into Generated.swift by the build),
//   - the policy (accounts, attachment folder and types, whether mail may be checked, whether security mails are
//     withheld), taken from the MAIL_READER_* variables AT BUILD TIME,
//   - the security-mail word list.
// Nothing of that is read from a file, the environment or the arguments at run time. So a program that starts this
// helper directly (instead of going through the server) gets no more than the server would give: only the allowed
// accounts, no security mails, attachments only into the fixed folder. Changing the policy means rebuilding, and
// macOS then asks for the Mail permission again.
//
// Each command calls one handler of the script and passes the arguments as Apple event parameters, so no value ever
// becomes script text. There is no command that sends, deletes, moves or flags mail.
//
// macOS attaches the Automation permission for Mail to the "responsible process". The helper therefore starts
// itself once more as its own responsible process (the same technique as redpop/apple-mail-mcp's helper apps), so
// the grant belongs to this app bundle and not to node, osascript or the program that started the server.

import AppKit
import Foundation

let mailBundleID = "com.apple.mail"
let disclaimMarker = "MAIL_READER_HELPER_DISCLAIMED"
let onMyMac = "On My Mac"

// MARK: - Output

func emit(_ object: [String: Any]) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: object, options: [])) ?? Data("{\"ok\":false,\"code\":\"ENCODE_FAILED\"}".utf8)
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
    exit(0)
}

func fail(_ code: String, number: Int? = nil) -> Never {
    var out: [String: Any] = ["ok": false, "code": code]
    if let number { out["number"] = number }
    emit(out)
}

// MARK: - Built-in policy and script (see Generated.swift, written by build.sh)

struct Policy: Decodable {
    /// Lower-cased account names; nil = every account.
    let accounts: [String]?
    let allowCheck: Bool
    let withholdSecurity: Bool
    let saveAttachments: Bool
    let attachmentDir: String
    let attachmentTypes: [String]

    func allows(account: String) -> Bool {
        guard let accounts else { return true }
        return accounts.contains(account.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())
    }
}

func builtIn<T: Decodable>(_ base64: String, as type: T.Type) -> T {
    guard let data = Data(base64Encoded: base64), let value = try? JSONDecoder().decode(type, from: data) else { fail("BUILD_BROKEN") }
    return value
}

let policy = builtIn(generatedPolicyBase64, as: Policy.self)
let security = SecurityMatcher(words: builtIn(generatedSecurityWordsBase64, as: SecurityWords.self))

// MARK: - Responsible process

@_silgen_name("responsibility_spawnattrs_setdisclaim")
func responsibility_spawnattrs_setdisclaim(_ attrs: UnsafeMutablePointer<posix_spawnattr_t?>, _ disclaim: Int32) -> Int32

/// Starts this executable again with "disclaim" set, hands over stdin/stdout, and exits with its status.
/// The second process gets a minimal environment: nothing the caller set (DYLD_*, proxies, ...) is passed on.
func respawnAsResponsibleProcess() -> Never {
    guard let path = Bundle.main.executablePath else { fail("RESPAWN_FAILED") }
    var attr: posix_spawnattr_t? = nil
    posix_spawnattr_init(&attr)
    _ = responsibility_spawnattrs_setdisclaim(&attr, 1)
    let caller = ProcessInfo.processInfo.environment
    var environment = [disclaimMarker: "1"]
    for key in ["HOME", "USER", "LOGNAME", "TMPDIR", "__CF_USER_TEXT_ENCODING"] {
        if let value = caller[key] { environment[key] = value }
    }
    var envp: [UnsafeMutablePointer<CChar>?] = environment.map { strdup("\($0.key)=\($0.value)") } + [nil]
    var argv: [UnsafeMutablePointer<CChar>?] = CommandLine.arguments.map { strdup($0) } + [nil]
    nonisolated(unsafe) var pid: pid_t = 0
    let rc = posix_spawn(&pid, path, nil, &attr, &argv, &envp)
    posix_spawnattr_destroy(&attr)
    if rc != 0 { fail("RESPAWN_FAILED", number: Int(rc)) }
    exitWhenParentDies { kill(pid, SIGKILL) }
    var status: Int32 = 0
    while waitpid(pid, &status, 0) == -1 && errno == EINTR {}
    let signalled = (status & 0x7f) != 0
    exit(signalled ? 1 : (status >> 8) & 0xff)
}

/// Ends this process when the process that started it is gone (the server was stopped or crashed), so no helper
/// keeps talking to Mail on nobody's behalf. `cleanup` runs first.
func exitWhenParentDies(cleanup: @escaping @Sendable () -> Void = {}) {
    let parent = getppid()
    if parent <= 1 { return }
    Thread.detachNewThread {
        while getppid() == parent { Thread.sleep(forTimeInterval: 1) }
        cleanup()
        exit(1)
    }
}

// MARK: - Mail process

func mailIsRunning() -> Bool {
    !NSRunningApplication.runningApplications(withBundleIdentifier: mailBundleID).isEmpty
}

/// Starts Mail hidden and without activating it, if it is not running. Never brings a window to the front.
func ensureMailRunning() {
    if mailIsRunning() { return }
    guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: mailBundleID) else { fail("MAIL_NOT_FOUND") }
    let config = NSWorkspace.OpenConfiguration()
    config.activates = false
    config.hides = true
    config.addsToRecentItems = false
    let done = DispatchSemaphore(value: 0)
    nonisolated(unsafe) var launchFailed = false
    NSWorkspace.shared.openApplication(at: url, configuration: config) { _, error in
        launchFailed = error != nil
        done.signal()
    }
    if done.wait(timeout: .now() + 30) == .timedOut || launchFailed { fail("MAIL_LAUNCH_FAILED") }
    for _ in 0..<60 where !mailIsRunning() { Thread.sleep(forTimeInterval: 0.5) }
    if !mailIsRunning() { fail("MAIL_LAUNCH_FAILED") }
    Thread.sleep(forTimeInterval: 3) // let Mail open its accounts before the first question
}

/// "granted" | "denied" | "not_determined" | "mail_not_running" | "error:<n>"
func automationPermission(ask: Bool) -> String {
    let target = NSAppleEventDescriptor(bundleIdentifier: mailBundleID)
    let status = AEDeterminePermissionToAutomateTarget(target.aeDesc, typeWildCard, typeWildCard, ask)
    switch Int(status) {
    case 0: return "granted"
    case -1743: return "denied"
    case -1744: return "not_determined"
    case -600: return "mail_not_running"
    default: return "error:\(status)"
    }
}

// MARK: - AppleScript bridge

func fourCC(_ s: String) -> FourCharCode {
    s.utf8.reduce(0) { ($0 << 8) | FourCharCode($1) }
}

/// JSON value -> Apple event parameter. Only strings, integers and lists of strings exist in this protocol.
func descriptor(_ value: Any, kind: Character) -> NSAppleEventDescriptor? {
    switch kind {
    case "s":
        guard let s = value as? String else { return nil }
        return NSAppleEventDescriptor(string: s)
    case "i":
        guard let n = value as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
              n.doubleValue == n.doubleValue.rounded(), n.int64Value >= 0, n.int64Value <= Int64(Int32.max) else { return nil }
        return NSAppleEventDescriptor(int32: n.int32Value)
    case "l":
        guard let items = value as? [String] else { return nil }
        let list = NSAppleEventDescriptor.list()
        for (i, item) in items.enumerated() { list.insert(NSAppleEventDescriptor(string: item), at: i + 1) }
        return list
    default:
        return nil
    }
}

/// Apple event result -> JSON value.
func jsonValue(_ d: NSAppleEventDescriptor) -> Any {
    switch d.descriptorType {
    case typeAEList:
        if d.numberOfItems == 0 { return [Any]() }
        return (1...d.numberOfItems).map { d.atIndex($0).map(jsonValue) ?? NSNull() }
    case typeTrue: return true
    case typeFalse: return false
    case typeBoolean: return d.booleanValue
    case typeSInt16, typeSInt32, typeUInt16: return Int(d.int32Value)
    case typeUInt32, typeSInt64, typeUInt64, typeIEEE32BitFloatingPoint, typeIEEE64BitFloatingPoint:
        return d.coerce(toDescriptorType: typeIEEE64BitFloatingPoint)?.doubleValue ?? NSNull()
    case typeLongDateTime:
        guard let date = d.dateValue else { return NSNull() }
        return ISO8601DateFormatter().string(from: date)
    case typeNull, typeType: // "missing value" arrives as typeType
        return NSNull()
    default:
        if let s = d.stringValue { return s }
        return d.coerce(toDescriptorType: typeUnicodeText)?.stringValue ?? NSNull()
    }
}

/// Compiles the script that is built into this executable.
func loadScript() -> NSAppleScript {
    guard let data = Data(base64Encoded: generatedScriptBase64), let source = String(data: data, encoding: .utf8),
          let script = NSAppleScript(source: source) else { fail("BUILD_BROKEN") }
    var error: NSDictionary?
    if !script.compileAndReturnError(&error) {
        fail("SCRIPT_COMPILE_FAILED", number: error?[NSAppleScript.errorNumber] as? Int)
    }
    return script
}

func callHandler(_ script: NSAppleScript, _ handler: String, _ params: [NSAppleEventDescriptor]) -> Any {
    let list = NSAppleEventDescriptor.list()
    for (i, p) in params.enumerated() { list.insert(p, at: i + 1) }
    let event = NSAppleEventDescriptor(
        eventClass: fourCC("ascr"), eventID: fourCC("psbr"), targetDescriptor: nil,
        returnID: AEReturnID(kAutoGenerateReturnID), transactionID: AETransactionID(kAnyTransactionID))
    event.setDescriptor(NSAppleEventDescriptor(string: handler), forKeyword: fourCC("snam"))
    event.setDescriptor(list, forKeyword: keyDirectObject)
    var error: NSDictionary?
    let result = script.executeAppleEvent(event, error: &error)
    if let error {
        // Only the number leaves the helper: an AppleScript error text can quote what it was working on.
        let number = error[NSAppleScript.errorNumber] as? Int ?? 0
        switch number {
        case -1743: fail("AUTOMATION_NOT_GRANTED", number: number)
        case -1728, -1719: fail("NOT_FOUND", number: number)
        case -1712: fail("TIMEOUT", number: number)
        case -600, -609: fail("MAIL_NOT_RUNNING", number: number)
        default: fail("SCRIPT_ERROR", number: number)
        }
    }
    return jsonValue(result)
}

// MARK: - Commands

struct Command {
    /// Handler in MailScripts.applescript.
    let handler: String
    /// Parameter kinds: s = text, i = integer >= 0, l = list of text. The first parameter is the account unless noted.
    let kinds: String
    /// Parameters 0...2 are account, mailbox, message id of one message: security mails are refused.
    var oneMessage = false
    /// Index of an integer parameter with an upper limit, and the limit.
    var limit: (index: Int, max: Int)? = nil
}

let commands: [String: Command] = [
    "accounts": Command(handler: "list_accounts", kinds: ""),
    "mailboxes": Command(handler: "list_mailboxes", kinds: "s"),
    "list": Command(handler: "list_messages", kinds: "ssii", limit: (3, 100)),
    "search": Command(handler: "search_messages", kinds: "ssssi", limit: (4, 500)),
    "locate": Command(handler: "locate", kinds: "il"), // parameter 1 is the list of accounts to look in
    "source": Command(handler: "get_source", kinds: "ssii", oneMessage: true),
    "fallback": Command(handler: "get_fallback", kinds: "ssi", oneMessage: true),
    "attachments": Command(handler: "list_attachments", kinds: "ssi", oneMessage: true),
    "save-attachment": Command(handler: "save_attachment", kinds: "ssiiss", oneMessage: true),
    "check": Command(handler: "check_mail", kinds: "s"),
]

/// save-attachment may only create a new file of an allowed type, directly inside a fresh "incoming-XXXXXX" folder
/// that lies directly inside the built-in attachment folder. The slot must be a real folder (not a symbolic link),
/// owned by this user, with mode 0700: whoever can write the attachment folder cannot point a slot somewhere else.
func savePathAllowed(_ path: String) -> Bool {
    guard policy.saveAttachments, path.hasPrefix("/"), !path.contains("/../") else { return false }
    let url = URL(fileURLWithPath: path)
    let slot = url.deletingLastPathComponent()
    let name = url.lastPathComponent
    guard !name.isEmpty, !name.hasPrefix("."), policy.attachmentTypes.contains(url.pathExtension.lowercased()) else { return false }
    guard slot.lastPathComponent.range(of: "^incoming-[A-Za-z0-9]{6}$", options: .regularExpression) != nil else { return false }
    var info = stat()
    guard lstat(slot.path, &info) == 0, (info.st_mode & S_IFMT) == S_IFDIR, info.st_uid == getuid(), (info.st_mode & 0o7777) == 0o700 else { return false }
    let base = URL(fileURLWithPath: policy.attachmentDir).resolvingSymlinksInPath()
    let realSlot = slot.resolvingSymlinksInPath()
    guard realSlot.deletingLastPathComponent().path == base.path, realSlot.lastPathComponent == slot.lastPathComponent else { return false }
    return lstat(path, &info) != 0 && errno == ENOENT // nothing there yet, not even a dangling link
}

/// Checks that need no contact with Mail. Each refusal ends the process.
func enforcePolicy(_ name: String, _ args: [Any]) {
    switch name {
    case "accounts":
        break
    case "locate":
        guard let accounts = args[1] as? [String], !accounts.isEmpty, accounts.allSatisfy(policy.allows(account:)) else { fail("ACCOUNT_NOT_ALLOWED") }
    case "check":
        if !policy.allowCheck { fail("CHECK_DISABLED") }
        guard let account = args[0] as? String, account != onMyMac, policy.allows(account: account) else { fail("ACCOUNT_NOT_ALLOWED") }
    default:
        guard let account = args[0] as? String, policy.allows(account: account) else { fail("ACCOUNT_NOT_ALLOWED") }
    }
    if name == "save-attachment" {
        guard let path = args[5] as? String, savePathAllowed(path) else { fail("SAVE_PATH_REFUSED") }
    }
}

/// Hides what belongs to security mails in a list result {total, rows}; a row is {id, subject, ...}.
/// A subject search must not confirm that a withheld mail matches, so there such rows are dropped and counted out.
func filterRows(_ result: Any, dropMatches: Bool) -> Any {
    guard policy.withholdSecurity, let pair = result as? [Any], pair.count == 2, let rows = pair[1] as? [[Any]] else { return result }
    var out: [[Any]] = []
    for var row in rows {
        guard row.count > 1, let subject = row[1] as? String, security.isSecurityMail(subject: subject) else {
            out.append(row)
            continue
        }
        if dropMatches { continue }
        row[1] = withheldSubject
        out.append(row)
    }
    return [dropMatches ? out.count : pair[0], out] as [Any]
}

func readArgs() -> [Any] {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    if data.isEmpty { return [] }
    guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let args = object["args"] as? [Any] else { fail("BAD_REQUEST") }
    return args
}

// MARK: - Main

if ProcessInfo.processInfo.environment[disclaimMarker] == nil { respawnAsResponsibleProcess() }
exitWhenParentDies()

let name = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : ""
switch name {
case "hello":
    let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?"
    emit(["ok": true, "result": [
        "name": "mail-reader-helper", "version": version, "commands": commands.keys.sorted(),
        "policy": [
            "accounts": policy.accounts.map { $0 as Any } ?? "all", "allowCheck": policy.allowCheck, "withholdSecurity": policy.withholdSecurity,
            "saveAttachments": policy.saveAttachments, "attachmentDir": policy.attachmentDir, "attachmentTypes": policy.attachmentTypes,
        ] as [String: Any],
    ] as [String: Any]])
case "permission", "request-permission":
    let ask = name == "request-permission"
    if ask { ensureMailRunning() }
    emit(["ok": true, "result": ["automation": automationPermission(ask: ask), "mailRunning": mailIsRunning()]])
case "classify":
    // Self-test of the security matcher on the given text. Never contacts Mail.
    let args = readArgs()
    guard args.count == 2, let subject = args[0] as? String else { fail("BAD_REQUEST") }
    emit(["ok": true, "result": security.isSecurityMail(subject: subject, text: args[1] as? String)])
default:
    guard let command = commands[name] else { fail("UNKNOWN_COMMAND") }
    let args = readArgs()
    let kinds = Array(command.kinds)
    guard args.count == kinds.count else { fail("BAD_REQUEST") }
    var params: [NSAppleEventDescriptor] = []
    for (value, kind) in zip(args, kinds) {
        guard let d = descriptor(value, kind: kind) else { fail("BAD_REQUEST") }
        params.append(d)
    }
    if let limit = command.limit, let n = args[limit.index] as? NSNumber, n.intValue > limit.max { fail("BAD_REQUEST") }
    enforcePolicy(name, args)

    let script = loadScript()
    ensureMailRunning()
    if command.oneMessage && policy.withholdSecurity {
        // Subject and text as Mail has them decide, before anything of the message leaves this process.
        let gate = callHandler(script, "get_gate", Array(params[0...2])) as? [Any] ?? []
        guard gate.count == 2 else { fail("NOT_FOUND") }
        if security.isSecurityMail(subject: gate[0] as? String ?? "", text: gate[1] as? String) { fail("WITHHELD") }
    }
    var result = callHandler(script, command.handler, params)
    if name == "list" { result = filterRows(result, dropMatches: false) }
    if name == "search" { result = filterRows(result, dropMatches: (args[2] as? String) == "subject") }
    emit(["ok": true, "result": result])
}
