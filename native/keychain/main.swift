// Volplane's keychain helper: it gives the password that protects Volplane's credential files, kept
// in the keychain item "Volplane Credentials Key", to the Volplane that started it and to no one else.
//
// Volplane is signed without an Apple Team ID, so macOS records keychain access by the exact code
// hash of the program that asked. Volplane's own code hash changes with every release; this
// helper's never does, because every release ships this same binary (build/keychain/, built by
// native/keychain/build.sh and checked by scripts/release.mjs). One approval of the helper
// therefore lasts across updates, and the binary must refuse, for years, callers nobody has
// thought of yet.
//
// Whom it answers. The password goes only down standard output, which must be one end of a Unix
// stream socket whose other end is a single descriptor in the whole system: one the helper's parent
// opened itself (close-on-exec, so not one it kept across an exec), with no copy in another process
// and none in flight in a message. This helper's own end must be its standard output alone, and it
// must be in its parent's session and process group. Node's spawnSync with a 'pipe' hands a child
// exactly that; every other program Volplane starts runs in a session of its own, so one of them
// that execs this helper (a login shell, a coding agent) is refused. A process ID names whatever
// runs under it now, and so does the socket's audit token: a program can fork, exec Volplane in its
// own place and keep the other end for itself, so neither is enough on its own. When another thread
// of the parent starts a process, the kernel copies its descriptors for a moment and the other end
// looks shared, so the channel is looked at again for up to half a second before it is refused;
// a program that kept the other end can't let go of it and still read. The parent, found by that
// token, must then be a Volplane release nothing else can run code in or drive:
//   - signed as com.edgetr.volplane with the Volplane certificate and the hardened runtime, with no
//     debugger attached, no get-task-allow and no entitlement that lets another program in, its
//     bundle intact on disk, and VolplaneRelease in the Info.plist its signature seals, which only
//     scripts/release.mjs puts there, in the main app's Info.plist only (a build for testing has
//     hooks a release doesn't). The marker and the version floor are also what refuse Electron's
//     nested helper apps, which `codesign --deep` signs as com.edgetr.volplane with the
//     certificate too: their Info.plist has neither;
//   - version 1.2.1 or later, from the Info.plist its signature seals. Earlier releases start with
//     switches that let another program drive them (the DevTools protocol), and stay signed forever;
//   - started with no option: Finder, the Dock, `open`, a login item, Squirrel.Mac's relaunch after
//     an update and app.relaunch all start it so. Only the process serial number macOS once added
//     is allowed. Chromium's child processes (`--type=`) and every switch, known or found later,
//     are refused, since a switch can name a program to start in Volplane's place or wrap it.
// Every check is made for the process image the token names; the token is read and checked again
// last, so an exec meanwhile fails it.
//
// Where the password lives. "Volplane Credentials Key", which only this helper reads. The helper of
// 0.5.1 to 1.2.0 kept it in "Volplane Credentials", which that binary still reads in every earlier
// release, and 0.5.0 and earlier in "Volplane Safe Storage". The first run moves it from the newest
// of those it finds (macOS asks the user once, as that item trusts the earlier program) and reads it
// back from the new item; an earlier item it cannot read stops the run, makes and deletes nothing,
// and is asked for again next time. Every run, once its password came from the new item, deletes
// every earlier item of either name without reading it, whatever it holds, so the public earlier
// helper never keeps a password. An earlier release then finds no password, makes an unrelated
// one and asks to Reconnect.
//
// Once Volplane is signed with a Developer ID, the Team ID keeps keychain access across updates
// and this helper goes away.
//
//   volplane-keychain read    the login keychain, for Volplane only
//
// The shipped helper has nothing else, and is signed as com.edgetr.volplane.keychain2: macOS lets
// a program read an item without asking by the item's designated requirement (identifier and
// certificate), so the helper of 1.2.0 and earlier, com.edgetr.volplane.keychain, can't read this
// one's item, even renamed. Tests build a separate binary from this file with
// -D VOLPLANE_KEYCHAIN_TEST, which adds `--keychain PATH --no-ui` (any caller, a keychain of its
// own, no prompt) and the caller checks alone, and answers only parents signed as
// com.edgetr.volplane.keychain-test-parent, so nothing a test signs is ever a caller the shipped
// helper answers. Its code hash and identifier differ, so it cannot read the user's item without
// macOS asking.
import Darwin
import Foundation
import Security

let service = "Volplane Credentials Key"
// Where earlier builds kept the password, newest first.
let earlierServices = ["Volplane Credentials", "Volplane Safe Storage"]
let account = "Volplane Key"
#if VOLPLANE_KEYCHAIN_TEST
let callerIdentifier = "com.edgetr.volplane.keychain-test-parent"
#else
let callerIdentifier = "com.edgetr.volplane"
#endif
let callerRequirement =
  "identifier \"\(callerIdentifier)\" and certificate root = H\"4533d4b61edd43272f9985cf4223429f18a8d189\""
// The first release that refuses every switch letting another program drive it (refusedSwitch in
// src/main/startup.ts). scripts/release.mjs reads this line and releases nothing earlier.
let versionFloor = [1, 2, 1]
// Entitlements that would let another program run code inside the caller.
let openingEntitlements = [
  "com.apple.security.get-task-allow",
  "com.apple.security.cs.allow-dyld-environment-variables",
  "com.apple.security.cs.debugger",
]
// Code signing status bits (<kern/cs_blobs.h>).
let csRuntime: UInt32 = 0x0001_0000
let csDebugged: UInt32 = 0x1000_0000
let csGetTaskAllow: UInt32 = 0x0000_0004

// Exit codes, for Volplane's log: Volplane has the password only on 0 and treats the keychain as
// unavailable otherwise.
enum Status: Int32 {
  case usage = 64
  case caller = 3
  case unprotected = 6
  case keychain = 4
}

func fail(_ status: Status, _ message: String) -> Never {
  FileHandle.standardError.write(Data((message + "\n").utf8))
  exit(status.rawValue)
}

// A caller that stopped listening ends the write with an error, not this process with a signal.
signal(SIGPIPE, SIG_IGN)

// Writes to standard output, the channel the caller check approved, and nowhere else.
func send(_ data: Data) {
  data.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
    var offset = 0
    while offset < bytes.count {
      let written = write(1, bytes.baseAddress! + offset, bytes.count - offset)
      if written < 0 {
        if errno == EINTR { continue }
        fail(.caller, "The caller stopped listening.")
      }
      offset += written
    }
  }
}

func resolved(_ path: String) -> String {
  URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL.path
}

// A process's arguments, from the kernel (KERN_PROCARGS2: argc, the executable path, then argv).
func processArguments(_ pid: pid_t) -> [String]? {
  var name: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
  var size = 0
  guard sysctl(&name, 3, nil, &size, nil, 0) == 0, size > MemoryLayout<Int32>.size else { return nil }
  var buffer = [UInt8](repeating: 0, count: size)
  guard sysctl(&name, 3, &buffer, &size, nil, 0) == 0 else { return nil }
  let count = buffer.withUnsafeBytes { Int($0.load(as: Int32.self)) }
  var index = MemoryLayout<Int32>.size
  // The executable path, then the padding after it.
  while index < size && buffer[index] != 0 { index += 1 }
  while index < size && buffer[index] == 0 { index += 1 }
  var arguments: [String] = []
  while arguments.count < count && index < size {
    let start = index
    while index < size && buffer[index] != 0 { index += 1 }
    arguments.append(String(decoding: buffer[start..<index], as: UTF8.self))
    index += 1
  }
  return arguments.count == count ? arguments : nil
}

// The process serial number LaunchServices passed before OS X 10.9 (`-psn_0_1234`). Chromium reads
// no switch by that name, so it opens nothing.
func serialNumber(_ argument: String) -> Bool {
  guard argument.hasPrefix("-psn_") else { return false }
  let parts = argument.dropFirst(5).split(separator: "_", omittingEmptySubsequences: false)
  return parts.count == 2 && parts.allSatisfy { !$0.isEmpty && $0.allSatisfy { $0.isASCII && $0.isNumber } }
}

// "1.2.10" as [1, 2, 10], each part from its leading digits ("1.3.0-beta.1" is 1.3.0), missing
// parts 0; nothing for a version that has no number where one belongs.
func atLeastFloor(_ version: String) -> Bool {
  let parts = version.split(separator: ".", omittingEmptySubsequences: false).map {
    Int(String($0.prefix { $0.isASCII && $0.isNumber }))
  }
  guard (1...4).contains(parts.count), parts.allSatisfy({ $0 != nil }) else { return false }
  var numbers = parts.map { $0! }
  while numbers.count < versionFloor.count { numbers.append(0) }
  return !numbers.lexicographicallyPrecedes(versionFloor)
}

func socketInfo(_ pid: pid_t, _ fd: Int32) -> socket_fdinfo? {
  var info = socket_fdinfo()
  let size = Int32(MemoryLayout<socket_fdinfo>.size)
  return proc_pidfdinfo(pid, fd, PROC_PIDFDSOCKETINFO, &info, size) == size ? info : nil
}

// The status of each of `pid`'s descriptors on the socket `pcb`, or nothing when they can't be read.
func holders(_ pid: pid_t, _ pcb: UInt64) -> [UInt32]? {
  let stride = MemoryLayout<proc_fdinfo>.stride
  let bytes = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, nil, 0)
  guard bytes > 0 else { return nil }
  // Room for descriptors opened meanwhile; one still missing leaves the caller refused.
  var descriptors = [proc_fdinfo](repeating: proc_fdinfo(), count: Int(bytes) / stride + 64)
  let filled = proc_pidinfo(pid, PROC_PIDLISTFDS, 0, &descriptors, Int32(descriptors.count * stride))
  guard filled > 0 else { return nil }
  return descriptors.prefix(Int(filled) / stride).compactMap { descriptor in
    guard descriptor.proc_fdtype == UInt32(PROX_FDTYPE_SOCKET),
      let info = socketInfo(pid, descriptor.proc_fd), info.psi.soi_pcb == pcb
    else { return nil }
    return info.pfi.fi_status
  }
}

// The audit token of the process at the other end of standard output, as the kernel names it now.
func peerToken() -> audit_token_t? {
  var token = audit_token_t()
  var size = socklen_t(MemoryLayout<audit_token_t>.size)
  return getsockopt(1, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &size) == 0 ? token : nil
}

func guest(_ token: audit_token_t) -> SecCode? {
  var code: SecCode?
  let attributes = [kSecGuestAttributeAudit: withUnsafeBytes(of: token) { Data($0) }] as CFDictionary
  return SecCodeCopyGuestWithAttributes(nil, attributes, [], &code) == errSecSuccess ? code : nil
}

// The caller: the process the channel's token names, found before anything about it is believed.
struct Caller {
  let token: audit_token_t
  let pid: pid_t
  let otherEnd: UInt64
}

// The caller's code: a Volplane no other program can run code in or drive.
func verifyCode(_ caller: Caller) {
  guard let code = guest(caller.token) else { fail(.caller, "The caller could not be identified.") }
  var requirement: SecRequirement?
  guard SecRequirementCreateWithString(callerRequirement as CFString, [], &requirement) == errSecSuccess,
    let requirement
  else { fail(.caller, "The caller requirement is invalid.") }
  guard SecCodeCheckValidity(code, [], requirement) == errSecSuccess else {
    fail(.caller, "Only Volplane can use this helper.")
  }
  var information: CFDictionary?
  guard
    // A running code object is accepted where a static one is declared (SecCode.h).
    SecCodeCopySigningInformation(
      unsafeBitCast(code, to: SecStaticCode.self),
      SecCSFlags(rawValue: kSecCSDynamicInformation | kSecCSSigningInformation), &information)
      == errSecSuccess, let information = information as? [String: Any],
    let status = (information[kSecCodeInfoStatus as String] as? NSNumber)?.uint32Value
  else { fail(.unprotected, "The caller's signature could not be read.") }
  let entitlements = information[kSecCodeInfoEntitlementsDict as String] as? [String: Any] ?? [:]
  guard status & csRuntime != 0, status & (csDebugged | csGetTaskAllow) == 0,
    !openingEntitlements.contains(where: { (entitlements[$0] as? Bool) == true })
  else { fail(.unprotected, "This Volplane is not protected from other programs.") }
  // The Info.plist as the signature seals it, not as the bundle on disk may say.
  let plist = information[kSecCodeInfoPList as String] as? [String: Any]
  guard let version = plist?["CFBundleShortVersionString"] as? String, atLeastFloor(version) else {
    fail(.unprotected, "This Volplane is too old to be protected from other programs.")
  }
  guard (plist?["VolplaneRelease"] as? Bool) == true else {
    fail(.unprotected, "Only a Volplane release can use this helper.")
  }
  // Its bundle on disk must be the one signed, every resource and nested framework included.
  var staticCode: SecStaticCode?
  guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticCode,
    SecStaticCodeCheckValidity(
      staticCode, SecCSFlags(rawValue: kSecCSCheckNestedCode | kSecCSStrictValidate), requirement)
      == errSecSuccess
  else { fail(.unprotected, "This Volplane was changed after it was signed.") }
  // Chromium starts its child processes from the same executable with `--type=...`, and another
  // Electron app can start Volplane's that way to run its own script in it; any other switch may
  // name a program to run in Volplane's place, wrap it or open it to a debugger. Only Volplane's
  // main process, as the system starts it, runs nothing but Volplane's own sealed app (see the
  // fuses in package.json).
  guard let arguments = processArguments(caller.pid) else {
    fail(.unprotected, "The caller's arguments could not be read.")
  }
  guard !arguments.dropFirst().contains(where: { $0.hasPrefix("--type=") }) else {
    fail(.unprotected, "Only Volplane's main process can use this helper.")
  }
  guard arguments.dropFirst().allSatisfy({ !$0.hasPrefix("-") || serialNumber($0) }) else {
    fail(.unprotected, "Volplane was started with an option that opens it to other programs.")
  }
}

// What keeps the channel from being the caller's alone, or nothing: the other end is the caller's
// only, this helper's end is its standard output only, and the caller started this helper, itself.
func channelProblem(_ caller: Caller, _ ownEnd: UInt64) -> String? {
  // Exactly one descriptor in the caller, close-on-exec (opened by the image running now, since an
  // exec closes such descriptors), not shared with another descriptor, process or message in flight.
  guard let held = holders(caller.pid, caller.otherEnd), held.count == 1,
    held[0] & UInt32(PROC_FP_SHARED) == 0, held[0] & UInt32(PROC_FP_CLEXEC) != 0
  else { return "Only the caller may hold the other end of the channel." }
  // This end: standard output alone, so no program that started this helper with `1>&2`, or that
  // still holds the descriptor it handed on, shares what is written here.
  guard let mine = holders(getpid(), ownEnd), mine.count == 1, mine[0] & UInt32(PROC_FP_SHARED) == 0
  else { return "Only this helper may hold its end of the channel." }
  // Its own child, not one of its other children's (a program Volplane runs inherits sockets
  // Volplane made, and could hand one to this helper).
  guard getppid() == caller.pid else { return "Only the Volplane that started this helper can use it." }
  // In its session and process group: every other program Volplane starts has a session of its own,
  // so one of them that execs this helper in its own place is not Volplane starting it.
  guard getsid(0) == getsid(caller.pid), getpgrp() == getpgid(caller.pid) else {
    return "Only a helper Volplane started itself can be used."
  }
  return nil
}

// How long the channel took to pass, and in how many looks: tests report it.
var channelLooks = 0
var channelMilliseconds = 0.0

// The caller, once its channel passes. Another thread of the caller starting a process makes the
// other end look shared for a moment, so the whole channel is read again for up to half a second.
func channelCaller() -> Caller {
  let started = Date()
  while true {
    channelLooks += 1
    guard let channel = socketInfo(getpid(), 1), channel.psi.soi_kind == SOCKINFO_UN,
      channel.psi.soi_type == SOCK_STREAM
    else { fail(.caller, "The caller's channel is not a socket.") }
    let otherEnd = channel.psi.soi_proto.pri_un.unsi_conn_pcb
    guard otherEnd != 0, let token = peerToken() else { fail(.caller, "The caller could not be identified.") }
    let caller = Caller(token: token, pid: pid_t(bitPattern: token.val.5), otherEnd: otherEnd)
    guard let problem = channelProblem(caller, channel.psi.soi_pcb) else {
      channelMilliseconds = Date().timeIntervalSince(started) * 1000
      return caller
    }
    if Date().timeIntervalSince(started) > 0.5 { fail(.caller, problem) }
    usleep(2000)
  }
}

// Last: the channel still names the same process image, which an exec or exit since would change.
func verifyUnchanged(_ caller: Caller) {
  guard let now = peerToken(),
    withUnsafeBytes(of: now, { a in withUnsafeBytes(of: caller.token) { a.elementsEqual($0) } }),
    guest(caller.token) != nil
  else { fail(.caller, "The caller exited.") }
}

func verifyCaller() {
  let caller = channelCaller()
  verifyCode(caller)
  verifyUnchanged(caller)
}

#if VOLPLANE_KEYCHAIN_TEST
// A test keychain must not be one the user's programs use.
func testKeychain(_ path: String) -> SecKeychain {
  let target = resolved(path)
  var list: CFArray?
  var used: [String] = []
  if SecKeychainCopySearchList(&list) == errSecSuccess, let keychains = list as? [SecKeychain] {
    for keychain in keychains {
      var length: UInt32 = 1024
      var buffer = [CChar](repeating: 0, count: 1024)
      if SecKeychainGetPath(keychain, &length, &buffer) == errSecSuccess {
        used.append(resolved(String(cString: buffer)))
      }
    }
  }
  var fallback: SecKeychain?
  if SecKeychainCopyDefault(&fallback) == errSecSuccess, let fallback {
    var length: UInt32 = 1024
    var buffer = [CChar](repeating: 0, count: 1024)
    if SecKeychainGetPath(fallback, &length, &buffer) == errSecSuccess {
      used.append(resolved(String(cString: buffer)))
    }
  }
  if used.contains(target) { fail(.usage, "Only a keychain outside the search list can be named.") }
  var keychain: SecKeychain?
  guard SecKeychainOpen(target, &keychain) == errSecSuccess, let keychain else {
    fail(.keychain, "The keychain could not be opened.")
  }
  return keychain
}
#endif

var arguments = Array(CommandLine.arguments.dropFirst())
#if VOLPLANE_KEYCHAIN_TEST
// `verify`: the whole caller check, which tests run from parents signed in different ways.
if arguments == ["verify"] {
  verifyCaller()
  send(Data("caller ok\n".utf8))
  exit(0)
}
// `channel`: the channel alone, for a parent that is not signed (Electron's own spawnSync).
if arguments == ["channel"] {
  let caller = channelCaller()
  verifyUnchanged(caller)
  FileHandle.standardError.write(Data("\(channelLooks) looks, \(Int(channelMilliseconds)) ms\n".utf8))
  send(Data("channel ok\n".utf8))
  exit(0)
}
#endif
guard arguments.first == "read" else { fail(.usage, "usage: volplane-keychain read") }
arguments.removeFirst()
var keychain: SecKeychain?
#if VOLPLANE_KEYCHAIN_TEST
var interactive = true
while !arguments.isEmpty {
  let option = arguments.removeFirst()
  switch option {
  case "--keychain":
    guard !arguments.isEmpty else { fail(.usage, "--keychain needs a path.") }
    keychain = testKeychain(arguments.removeFirst())
  case "--no-ui":
    interactive = false
  default:
    fail(.usage, "Unknown option \(option).")
  }
}
if keychain == nil {
  guard interactive else { fail(.usage, "--no-ui needs --keychain.") }
  verifyCaller()
  // A test app with this build in place of the shipped one: the caller check, and no keychain.
  if ProcessInfo.processInfo.environment["VOLPLANE_KEYCHAIN_VERIFY_ONLY"] == "1" {
    let took = "\(channelLooks) looks, \(Int(channelMilliseconds)) ms"
    FileHandle.standardError.write(Data("caller ok (\(took))\n".utf8))
    send(Data("caller-ok-not-a-password".utf8))
    exit(0)
  }
}
SecKeychainSetUserInteractionAllowed(interactive)
#else
guard arguments.isEmpty else { fail(.usage, "usage: volplane-keychain read") }
verifyCaller()
#endif

func query(_ name: String) -> [CFString: Any] {
  var value: [CFString: Any] = [
    kSecClass: kSecClassGenericPassword,
    kSecAttrService: name,
    kSecAttrAccount: account,
  ]
  if let keychain { value[kSecMatchSearchList] = [keychain] }
  return value
}

// An item's password and the item itself.
func read(_ name: String) -> (OSStatus, Data?, SecKeychainItem?) {
  var search = query(name)
  search[kSecReturnData] = true
  search[kSecReturnRef] = true
  search[kSecMatchLimit] = kSecMatchLimitOne
  var result: CFTypeRef?
  let status = SecItemCopyMatching(search as CFDictionary, &result)
  guard status == errSecSuccess, let found = result as? [CFString: Any] else { return (status, nil, nil) }
  return (status, found[kSecValueData] as? Data, found[kSecValueRef].map { $0 as! SecKeychainItem })
}

// Stores `password` in this helper's item and reads it back: on anything else nothing is deleted.
func store(_ password: Data) {
  var item: [CFString: Any] = [
    kSecClass: kSecClassGenericPassword,
    kSecAttrService: service,
    kSecAttrAccount: account,
    kSecAttrLabel: service,
    kSecValueData: password,
  ]
  if let keychain { item[kSecUseKeychain] = keychain }
  let added = SecItemAdd(item as CFDictionary, nil)
  guard added == errSecSuccess || added == errSecDuplicateItem else {
    fail(.keychain, "The password could not be stored (\(added)).")
  }
  let (status, copy, _) = read(service)
  guard status == errSecSuccess, copy == password else {
    fail(.keychain, "The password could not be stored (\(status)).")
  }
}

func remove(_ item: SecKeychainItem) {
  let removed = SecKeychainItemDelete(item)
  if removed != errSecSuccess && removed != errSecItemNotFound {
    FileHandle.standardError.write(Data("An earlier keychain item could not be deleted (\(removed)).\n".utf8))
  }
}

// The password every credential file was written with, from the newest earlier item, stored in the
// item only this helper reads and read back (store). An earlier item that is there but can't be
// read (the user chose Deny, the keychain is locked) stops here, so no second password is ever made
// beside it and nothing is deleted; the next start asks again.
func moved() -> Data? {
  for name in earlierServices {
    let (status, earlier, _) = read(name)
    if status == errSecItemNotFound { continue }
    guard status == errSecSuccess, let earlier, !earlier.isEmpty else {
      fail(.keychain, "The earlier password could not be read (\(status)).")
    }
    store(earlier)
    return earlier
  }
  return nil
}

// Every earlier item of either name, unread: deleting needs no access to its password. Called only
// once this run has the password from this helper's own item, so whatever an earlier item holds is
// either that password (a move stopped before the deletion, after the user allowed it only once) or
// one an earlier release made after the move, which opens nothing this helper's password doesn't
// replace; left, either stays readable by the public earlier helper. One that can't be deleted is
// said in Volplane's log.
func removeEarlier() {
  SecKeychainSetUserInteractionAllowed(false)
  for name in earlierServices {
    var search = query(name)
    search[kSecReturnRef] = true
    search[kSecMatchLimit] = kSecMatchLimitAll
    var result: CFTypeRef?
    guard SecItemCopyMatching(search as CFDictionary, &result) == errSecSuccess,
      let items = result as? [AnyObject]
    else { continue }
    for item in items.map({ $0 as! SecKeychainItem }) { remove(item) }
  }
}

var (status, password, _) = read(service)
if status == errSecItemNotFound {
  if let earlier = moved() {
    password = earlier
  } else {
    // A new Mac: the same kind of password Chromium would have made, 16 random bytes in base64.
    var bytes = [UInt8](repeating: 0, count: 16)
    guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
      fail(.keychain, "No random bytes for a new password.")
    }
    let made = Data(Data(bytes).base64EncodedString().utf8)
    store(made)
    password = made
  }
  status = errSecSuccess
}
guard status == errSecSuccess, let password, !password.isEmpty else {
  fail(.keychain, "The password could not be read (\(status)).")
}
// Only now: this helper's own item exists and gave this run its password.
removeEarlier()
send(password)
