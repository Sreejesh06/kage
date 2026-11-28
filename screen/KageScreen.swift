import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import QuartzCore
import ScreenCaptureKit
import UniformTypeIdentifiers

struct Job: Decodable { let action: String; let out: String?; let seconds: Double?; let app: String?; let fifo: String?; let longSide: Double?; let region: [Double]? }

func emit(_ d: [String: Any]) {
  var data = try! JSONSerialization.data(withJSONObject: d)
  data.append(0x0a)
  FileHandle.standardOutput.write(data)
}
func fail(_ why: String, _ code: Int32 = 1) -> Never { emit(["error": why]); exit(code) }

final class Recording: NSObject, SCRecordingOutputDelegate, SCStreamDelegate {
  var stream: SCStream?
  let started = Date()
  var stopping = false
  func stop() {
    if stopping { return }
    stopping = true
    Task { try? await stream?.stopCapture() }
    DispatchQueue.main.asyncAfter(deadline: .now() + 15) { fail("the recording did not finish saving") }
  }
  func recordingOutputDidFinishRecording(_ r: SCRecordingOutput) {
    emit(["state": "saved", "seconds": Int(Date().timeIntervalSince(started).rounded())]); exit(0)
  }
  func recordingOutput(_ r: SCRecordingOutput, didFailWithError e: Error) { fail("recording failed: \(e.localizedDescription)") }
  func stream(_ s: SCStream, didStopWithError e: Error) { stop() }
}

var recording: Recording?
var signals: [DispatchSourceSignal] = []

func run() async {
  let jobURL = Bundle.main.bundleURL.deletingLastPathComponent().appendingPathComponent("job.json")
  guard let raw = try? Data(contentsOf: jobURL), let job = try? JSONDecoder().decode(Job.self, from: raw) else { fail("no job") }
  try? FileManager.default.removeItem(at: jobURL)
  if job.action == "act" { startActing(job); return }
  guard let outPath = job.out else { fail("no out file") }
  if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess(); fail("permission", 2) }

  let content: SCShareableContent
  do { content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) } catch { fail("could not read the screen: \(error.localizedDescription)") }
  guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else { fail("no display") }
  let filter: SCContentFilter
  if let name = job.app {
    let n = name.lowercased()
    guard let app = content.applications.first(where: { $0.applicationName.lowercased() == n || $0.bundleIdentifier.lowercased() == n }) else { fail("no running app named \(name)") }
    filter = SCContentFilter(display: display, including: [app], exceptingWindows: [])
  } else {
    filter = SCContentFilter(display: display, excludingApplications: [], exceptingWindows: [])
  }
  let config = SCStreamConfiguration()
  let zoom = job.region.flatMap { r in r.count == 4 && r[2] > 0 && r[3] > 0 ? CGRect(x: r[0], y: r[1], width: r[2], height: r[3]) : nil }
  if let z = zoom { config.sourceRect = z }
  let seen = zoom?.size ?? filter.contentRect.size
  let px = CGSize(width: seen.width * CGFloat(filter.pointPixelScale), height: seen.height * CGFloat(filter.pointPixelScale))
  let fit = job.action == "record" ? min(1, 1920 / px.width, 1080 / px.height) : zoom != nil ? 1 : min(1, (job.longSide ?? .infinity) / max(px.width, px.height))
  config.width = Int(px.width * fit) / 2 * 2
  config.height = Int(px.height * fit) / 2 * 2
  config.showsCursor = true
  let out = URL(fileURLWithPath: outPath)

  if job.action == "shot" {
    do {
      let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
      guard let dest = CGImageDestinationCreateWithURL(out as CFURL, UTType.png.identifier as CFString, 1, nil) else { fail("cannot write \(outPath)") }
      CGImageDestinationAddImage(dest, image, nil)
      if !CGImageDestinationFinalize(dest) { fail("cannot write \(outPath)") }
      emit(["state": "saved", "width": image.width, "height": image.height, "pointsWide": Double(filter.contentRect.width), "pointsHigh": Double(filter.contentRect.height)]); exit(0)
    } catch { fail("screenshot failed: \(error.localizedDescription)") }
  }
  guard job.action == "record" else { fail("unknown action \(job.action)") }
  config.minimumFrameInterval = CMTime(value: 1, timescale: 30)
  let rec = Recording()
  let stream = SCStream(filter: filter, configuration: config, delegate: rec)
  rec.stream = stream
  let recConfig = SCRecordingOutputConfiguration()
  recConfig.outputURL = out
  recConfig.outputFileType = .mp4
  recConfig.videoCodecType = .h264
  do {
    try stream.addRecordingOutput(SCRecordingOutput(configuration: recConfig, delegate: rec))
    try await stream.startCapture()
  } catch { fail("could not start recording: \(error.localizedDescription)") }
  recording = rec
  for sig in [SIGINT, SIGTERM] {
    signal(sig, SIG_IGN)
    let s = DispatchSource.makeSignalSource(signal: sig, queue: .main)
    s.setEventHandler { recording?.stop() }
    s.resume()
    signals.append(s)
  }
  DispatchQueue.main.asyncAfter(deadline: .now() + min(job.seconds ?? 300, 600)) { recording?.stop() }
  emit(["state": "recording", "pid": Int(getpid())])
}

struct Expect: Decodable { let app: String; let role: String?; let label: String? }
struct Command: Decodable {
  let id: Int; let op: String
  let x: Double?; let y: Double?; let path: [[Double]]?; let expect: Expect?
  let button: String?; let count: Int?; let dy: Int?; let dx: Int?; let text: String?; let keys: String?
  let app: String?; let max: Int?; let snapshot: Int?; let ref: Int?; let how: String?
}
struct Snapshot { let id: Int; let pid: pid_t; let window: AXUIElement; let refs: [AXUIElement] }
let fieldRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]
let usefulActions: Set<String> = ["AXPress", "AXConfirm", "AXPick", "AXIncrement", "AXDecrement", "AXOpen"]

let keyCodes: [String: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15,
  "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
  "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42,
  ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50, "delete": 51, "backspace": 51, "escape": 53, "esc": 53,
  "enter": 76, "home": 115, "pageup": 116, "forwarddelete": 117, "end": 119, "pagedown": 121, "left": 123, "right": 124, "down": 125, "up": 126,
  "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97, "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
  "f13": 105, "f14": 107, "f15": 113, "f16": 106, "f17": 64, "f18": 79, "f19": 80, "f20": 90,
]
let modifierFlags: [String: CGEventFlags] = ["ctrl": .maskControl, "alt": .maskAlternate, "shift": .maskShift, "cmd": .maskCommand]

final class CursorView: NSView {
  override func draw(_ dirtyRect: NSRect) {
    let tip = NSPoint(x: 4, y: bounds.height - 4)
    let arrow = NSBezierPath()
    arrow.move(to: tip)
    arrow.line(to: NSPoint(x: tip.x, y: tip.y - 26))
    arrow.line(to: NSPoint(x: tip.x + 7, y: tip.y - 20))
    arrow.line(to: NSPoint(x: tip.x + 12, y: tip.y - 30))
    arrow.line(to: NSPoint(x: tip.x + 16, y: tip.y - 28))
    arrow.line(to: NSPoint(x: tip.x + 11, y: tip.y - 18))
    arrow.line(to: NSPoint(x: tip.x + 20, y: tip.y - 18))
    arrow.close()
    NSColor(calibratedRed: 0.08, green: 0.08, blue: 0.1, alpha: 1).setFill()
    arrow.fill()
    NSColor.white.setStroke()
    arrow.lineWidth = 1.5
    arrow.stroke()
    let tag = NSAttributedString(string: "Kage", attributes: [.font: NSFont.monospacedSystemFont(ofSize: 10, weight: .medium), .foregroundColor: NSColor.white])
    let box = NSRect(x: tip.x + 14, y: tip.y - 44, width: tag.size().width + 10, height: 16)
    NSColor(calibratedRed: 0.8, green: 0.3, blue: 0.2, alpha: 0.95).setFill()
    NSBezierPath(roundedRect: box, xRadius: 4, yRadius: 4).fill()
    tag.draw(at: NSPoint(x: box.minX + 5, y: box.minY + 2))
  }
}

final class Hands {
  let window: NSWindow
  var lastCommand = Date()
  var snapshot: Snapshot?
  var looks = Int.random(in: 1_000..<1_000_000_000)
  init() {
    window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 80, height: 56), styleMask: .borderless, backing: .buffered, defer: false)
    window.isOpaque = false
    window.backgroundColor = .clear
    window.hasShadow = false
    window.ignoresMouseEvents = true
    window.level = .screenSaver
    window.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]
    window.contentView = CursorView(frame: window.contentRect(forFrameRect: window.frame))
    window.contentView?.wantsLayer = true
    let now = CGEvent(source: nil)?.location ?? .zero
    place(at: now, animated: false)
    window.orderFrontRegardless()
  }
  func point(_ x: Double, _ y: Double) -> CGPoint { CGPoint(x: x, y: y) }
  func place(at p: CGPoint, animated: Bool) {
    let height = NSScreen.screens.first?.frame.height ?? 0
    let origin = NSPoint(x: p.x - 4, y: height - p.y - window.frame.height + 4)
    if !animated { window.setFrameOrigin(origin); return }
    NSAnimationContext.runAnimationGroup { ctx in
      ctx.duration = 0.18
      ctx.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
      window.animator().setFrameOrigin(origin)
    }
  }
  func glide(to p: CGPoint) {
    DispatchQueue.main.sync { place(at: p, animated: true) }
    usleep(190_000)
    CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(60_000)
  }
  func pulse() {
    DispatchQueue.main.async {
      guard let layer = self.window.contentView?.layer else { return }
      let a = CABasicAnimation(keyPath: "opacity")
      a.fromValue = 0.35
      a.toValue = 1
      a.duration = 0.25
      layer.add(a, forKey: "pulse")
    }
  }
  func click(_ p: CGPoint, right: Bool, count: Int) {
    let (down, up, button): (CGEventType, CGEventType, CGMouseButton) = right ? (.rightMouseDown, .rightMouseUp, .right) : (.leftMouseDown, .leftMouseUp, .left)
    for n in 1...max(1, count) {
      for type in [down, up] {
        let e = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: p, mouseButton: button)
        e?.setIntegerValueField(.mouseEventClickState, value: Int64(n))
        e?.post(tap: .cghidEventTap)
        usleep(12_000)
      }
    }
    pulse()
  }
  func drag(_ from: CGPoint, through path: [CGPoint]) {
    glide(to: from)
    CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: from, mouseButton: .left)?.post(tap: .cghidEventTap)
    var last = from, length = 0.0
    for to in path { length += hypot(to.x - last.x, to.y - last.y); last = to }
    let stride = max(8, length / 1000)
    last = from
    for to in path {
      let steps = max(1, Int((hypot(to.x - last.x, to.y - last.y) / stride).rounded(.up)))
      for i in 1...steps {
        let t = Double(i) / Double(steps)
        let p = CGPoint(x: last.x + (to.x - last.x) * t, y: last.y + (to.y - last.y) * t)
        CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
        DispatchQueue.main.sync { place(at: p, animated: false) }
        usleep(8_000)
      }
      last = to
    }
    CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: last, mouseButton: .left)?.post(tap: .cghidEventTap)
  }
  func scroll(_ p: CGPoint, dy: Int, dx: Int) {
    glide(to: p)
    CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: Int32(dy), wheel2: Int32(dx), wheel3: 0)?.post(tap: .cghidEventTap)
  }
  func type(_ text: String) {
    let characters = Array(text)
    for start in stride(from: 0, to: characters.count, by: 8) {
      var chunk = Array(String(characters[start..<min(start + 8, characters.count)]).utf16)
      for down in [true, false] {
        let e = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)
        e?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: &chunk)
        e?.post(tap: .cghidEventTap)
      }
      usleep(8_000)
    }
  }
  func key(_ combo: String) -> String? {
    let parts = combo.split(separator: "+").map(String.init)
    guard let last = parts.last, let code = keyCodes[last] else { return "no key named \(combo)" }
    var flags: CGEventFlags = []
    for m in parts.dropLast() { guard let f = modifierFlags[m] else { return "no modifier named \(m)" }; flags.insert(f) }
    for down in [true, false] {
      let e = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)
      e?.flags = flags
      e?.post(tap: .cghidEventTap)
    }
    return nil
  }
  func describe(_ el: AXUIElement?) -> [String: Any] {
    let front = NSWorkspace.shared.frontmostApplication
    var app = front?.localizedName ?? ""
    guard let el else { return ["app": app, "role": "", "label": "", "pid": front?.processIdentifier ?? 0] }
    func attr(_ name: String) -> String? {
      var v: CFTypeRef?
      guard AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success else { return nil }
      return v as? String
    }
    var pid: pid_t = 0
    if AXUIElementGetPid(el, &pid) == .success, let owner = NSRunningApplication(processIdentifier: pid)?.localizedName { app = owner } else { pid = front?.processIdentifier ?? 0 }
    let label = [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute, kAXHelpAttribute].lazy.compactMap { attr($0 as String) }.first { !$0.isEmpty } ?? ""
    return ["app": app, "role": attr(kAXRoleAttribute as String) ?? "", "label": String(label.prefix(200)), "pid": pid]
  }
  func under(_ p: CGPoint) -> [String: Any] {
    var el: AXUIElement?
    AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(), Float(p.x), Float(p.y), &el)
    var seen = describe(el)
    if (seen["pid"] as? pid_t) == getpid() { return ["error": "Kage's own cursor is in the way of that point"] }
    for _ in 0..<4 where (seen["label"] as? String ?? "").isEmpty {
      var parent: CFTypeRef?
      guard let child = el, AXUIElementCopyAttributeValue(child, kAXParentAttribute as CFString, &parent) == .success, let up = parent else { break }
      el = (up as! AXUIElement)
      seen = describe(el)
    }
    return seen
  }
  func focused() -> [String: Any] {
    let system = AXUIElementCreateSystemWide()
    var v: CFTypeRef?
    guard AXUIElementCopyAttributeValue(system, kAXFocusedUIElementAttribute as CFString, &v) == .success, let raw = v else { return describe(nil) }
    let el = raw as! AXUIElement
    let seen = describe(el)
    if (seen["role"] as? String) == (kAXButtonRole as String) { return seen }
    var win: CFTypeRef?, button: CFTypeRef?
    if AXUIElementCopyAttributeValue(el, kAXWindowAttribute as CFString, &win) == .success, let w = win,
       AXUIElementCopyAttributeValue(w as! AXUIElement, kAXDefaultButtonAttribute as CFString, &button) == .success, let b = button {
      var d = describe(b as! AXUIElement)
      d["role"] = kAXButtonRole as String
      return d
    }
    return seen
  }
  func settled(_ look: () -> [String: Any]) -> [String: Any] {
    var last = look()
    for _ in 0..<10 {
      usleep(60_000)
      let now = look()
      if ["app", "role", "label", "pid", "error"].allSatisfy({ String(describing: now[$0] ?? "") == String(describing: last[$0] ?? "") }) { return now }
      last = now
    }
    return last
  }
  func changed(_ seen: [String: Any], _ e: Expect) -> String? {
    if let why = seen["error"] as? String { return why }
    for (name, want) in [("app", e.app as String?), ("role", e.role), ("label", e.label)] {
      guard let want else { continue }
      let now = seen[name] as? String ?? ""
      if now != want { return "the screen changed after the check (\(name) is now \"\(now)\", not \"\(want)\"), so nothing was done. Look again, then send the step again" }
    }
    return nil
  }
  func pressKeys(_ c: Command, _ e: Expect) -> [String: Any] {
    if let why = changed(settled(focused), e) { return ["error": why] }
    if c.op == "type" { type(c.text ?? ""); return ["done": true] }
    if let why = key(c.keys ?? "") { return ["error": why] }
    return ["done": true]
  }
  func run(_ c: Command) -> [String: Any] {
    lastCommand = Date()
    defer { lastCommand = Date() }
    DispatchQueue.main.sync { NSAnimationContext.runAnimationGroup { ctx in ctx.duration = 0; window.animator().alphaValue = 1 } }
    let p = c.x.map { point($0, c.y ?? 0) }
    switch c.op {
    case "under": guard let p else { return ["error": "under needs x and y"] }; return under(p)
    case "focused": return focused()
    case "look": return look(c)
    case "ref": return onRef(c)
    case "click":
      guard let p, let e = c.expect else { return ["error": "click needs x, y and what the check saw"] }
      glide(to: p)
      if let why = changed(settled { under(p) }, e) { return ["error": why] }
      click(p, right: c.button == "right", count: c.count ?? 1); return ["done": true]
    case "move": guard let p else { return ["error": "move needs x and y"] }; glide(to: p); return ["done": true]
    case "drag":
      let path = (c.path ?? []).compactMap { $0.count == 2 ? point($0[0], $0[1]) : nil }
      guard let p, !path.isEmpty, path.count == c.path?.count else { return ["error": "drag needs x, y and a path of points"] }
      drag(p, through: path); return ["done": true]
    case "scroll": guard let p else { return ["error": "scroll needs x and y"] }; scroll(p, dy: c.dy ?? 0, dx: c.dx ?? 0); return ["done": true]
    case "type", "key":
      guard let e = c.expect else { return ["error": "\(c.op) needs what the check saw"] }
      return pressKeys(c, e)
    default: return ["error": "unknown command \(c.op)"]
    }
  }
}

func asElement(_ v: CFTypeRef?) -> AXUIElement? {
  guard let v, CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
  return (v as! AXUIElement)
}
func ax(_ el: AXUIElement, _ name: String) -> CFTypeRef? {
  var v: CFTypeRef?
  return AXUIElementCopyAttributeValue(el, name as CFString, &v) == .success ? v : nil
}
func axText(_ el: AXUIElement, _ name: String) -> String { (ax(el, name) as? String) ?? "" }
func actionsOf(_ el: AXUIElement) -> [String] {
  var names: CFArray?
  return AXUIElementCopyActionNames(el, &names) == .success ? (names as? [String] ?? []) : []
}
func frameOf(_ el: AXUIElement) -> CGRect? {
  guard let p = ax(el, kAXPositionAttribute as String), let z = ax(el, kAXSizeAttribute as String), CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(z) == AXValueGetTypeID() else { return nil }
  var at = CGPoint.zero, size = CGSize.zero
  guard AXValueGetValue(p as! AXValue, .cgPoint, &at), AXValueGetValue(z as! AXValue, .cgSize, &size), size.width > 0, size.height > 0 else { return nil }
  return CGRect(origin: at, size: size)
}
func labelOf(_ el: AXUIElement) -> String {
  [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute, kAXPlaceholderValueAttribute].lazy.map { axText(el, $0 as String) }.first { !$0.isEmpty } ?? ""
}

extension Hands {
  func target(_ name: String?) -> NSRunningApplication? {
    guard let n = name?.lowercased() else { return NSWorkspace.shared.frontmostApplication }
    return NSWorkspace.shared.runningApplications.first { $0.localizedName?.lowercased() == n || $0.bundleIdentifier?.lowercased() == n }
  }
  func look(_ c: Command) -> [String: Any] {
    guard let app = target(c.app) else { return ["error": "no running app named \(c.app ?? "")"] }
    let pid = app.processIdentifier, appEl = AXUIElementCreateApplication(pid), name = app.localizedName ?? ""
    AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    guard let win = asElement(ax(appEl, kAXFocusedWindowAttribute as String)) ?? asElement(ax(appEl, kAXMainWindowAttribute as String)) else { return ["error": "\(name) has no window open"] }
    let title = axText(win, kAXTitleAttribute as String), most = max(1, min(c.max ?? 60, 500))
    var found: [(rank: Int, el: AXUIElement, row: [String: Any])] = [], stack: [(AXUIElement, Int)] = [(win, 0)]
    let deadline = Date().addingTimeInterval(1.5), find = (c.text ?? "").lowercased()
    while let (el, depth) = stack.popLast(), Date() < deadline, found.count < 3000 {
      let role = axText(el, kAXRoleAttribute as String), actions = actionsOf(el).filter { usefulActions.contains($0) }
      let value = ax(el, kAXValueAttribute as String) as? String ?? "", label = labelOf(el)
      let rank = fieldRoles.contains(role) ? 0 : !actions.isEmpty ? 1 : role == "AXStaticText" && !value.isEmpty ? 2 : -1
      if rank >= 0, el != win, frameOf(el) != nil, find.isEmpty || "\(role) \(label) \(value)".lowercased().contains(find) {
        var row: [String: Any] = ["role": role, "label": String(label.prefix(200)), "enabled": (ax(el, kAXEnabledAttribute as String) as? Bool) ?? true, "actions": actions]
        if !value.isEmpty { row["value"] = String(value.prefix(300)) }
        found.append((rank, el, row))
      }
      if depth < 40, let kids = ax(el, kAXChildrenAttribute as String) as? [AXUIElement] { stack.append(contentsOf: kids.reversed().map { ($0, depth + 1) }) }
    }
    let kept = found.indices.sorted { (found[$0].rank, $0) < (found[$1].rank, $1) }.prefix(most).sorted()
    let refs = kept.map { found[$0].el }, total = found.count
    let rows = kept.enumerated().map { n, i in found[i].row.merging(["ref": n + 1]) { a, _ in a } }
    looks += 1
    snapshot = Snapshot(id: looks, pid: pid, window: win, refs: refs)
    let focus = asElement(ax(appEl, kAXFocusedUIElementAttribute as String)).map { describe($0) } ?? describe(nil)
    return ["snapshot": looks, "app": name, "pid": Int(pid), "window": title, "focused": ["role": focus["role"] ?? "", "label": focus["label"] ?? ""], "elements": rows, "total": total, "complete": stack.isEmpty]
  }
  func scene(_ pid: pid_t) -> [String: String] {
    let front = NSWorkspace.shared.frontmostApplication, appEl = AXUIElementCreateApplication(pid)
    let win = asElement(ax(appEl, kAXFocusedWindowAttribute as String))
    let focus = asElement(ax(appEl, kAXFocusedUIElementAttribute as String))
    let count = (ax(appEl, kAXWindowsAttribute as String) as? [AXUIElement])?.count ?? 0
    let sheet = win.flatMap { w in (ax(w, kAXChildrenAttribute as String) as? [AXUIElement])?.contains { axText($0, kAXRoleAttribute as String) == "AXSheet" } } ?? false
    return ["app": front?.localizedName ?? "", "window": win.map { axText($0, kAXTitleAttribute as String) } ?? "", "focus": focus.map { "\(axText($0, kAXRoleAttribute as String)) \"\(labelOf($0))\"" } ?? "", "windows": String(count), "sheet": sheet ? "yes" : "no"]
  }
  func whatChanged(_ a: [String: String], _ b: [String: String]) -> String {
    var lines: [String] = []
    if a["app"] != b["app"] { lines.append("the front app is now \(b["app"] ?? "")") }
    if a["window"] != b["window"] { lines.append("the window is now \"\(b["window"] ?? "")\"") }
    if Int(b["windows"] ?? "0") ?? 0 > Int(a["windows"] ?? "0") ?? 0 || (a["sheet"] == "no" && b["sheet"] == "yes") { lines.append("a new window or dialog opened") }
    if a["focus"] != b["focus"] { lines.append("focus moved to \(b["focus"] ?? "")") }
    return lines.isEmpty ? "nothing in the window's title, focus or dialogs changed" : lines.joined(separator: "; ")
  }
  func onRef(_ c: Command) -> [String: Any] {
    guard let s = snapshot, let id = c.snapshot, let r = c.ref, let how = c.how else { return ["error": "a ref act needs snapshot, ref and how"] }
    guard id == s.id else { return ["error": "r\(r) is from an older look, so nothing was done. Look again and use a ref from that look"] }
    guard r >= 1, r <= s.refs.count else { return ["error": "the last look has no r\(r)"] }
    let appEl = AXUIElementCreateApplication(s.pid)
    if how != "set", NSWorkspace.shared.frontmostApplication?.processIdentifier != s.pid {
      NSRunningApplication(processIdentifier: s.pid)?.activate()
      usleep(400_000)
    }
    guard let now = asElement(ax(appEl, kAXFocusedWindowAttribute as String)), CFEqual(now, s.window)
    else { return ["error": "the app's front window is not the one the look read, so nothing was done. Look again"] }
    if how != "set", NSWorkspace.shared.frontmostApplication?.processIdentifier != s.pid { return ["error": "the app did not come to the front, so nothing was done"] }
    let el = s.refs[r - 1]
    let seen: [String: Any] = ["app": NSRunningApplication(processIdentifier: s.pid)?.localizedName ?? "", "role": axText(el, kAXRoleAttribute as String), "label": labelOf(el)]
    if let e = c.expect, let why = changed(seen, e) { return ["error": why] }
    let before = scene(s.pid), box = frameOf(el)
    if let b = box { glide(to: CGPoint(x: b.midX, y: b.midY)) }
    switch how {
    case "press":
      if AXUIElementPerformAction(el, kAXPressAction as CFString) != .success {
        return ["error": "r\(r) cannot be pressed, so nothing was done. Look with picture true and click it by coordinate"]
      }
    case "set":
      if AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, (c.text ?? "") as CFString) != .success { return ["error": "r\(r) takes no value. Use how type"] }
    case "type":
      AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
      usleep(80_000)
      type(c.text ?? "")
    default: return ["error": "how is press, set or type"]
    }
    usleep(300_000)
    return ["done": true, "changed": whatChanged(before, scene(s.pid))]
  }
}

var hands: Hands?
let work = DispatchQueue(label: "dev.kage.screen.act")

func startActing(_ job: Job) { DispatchQueue.main.async { startActingOnMain(job) } }

func startActingOnMain(_ job: Job) {
  guard let fifo = job.fifo else { fail("no fifo") }
  if !AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary) { fail("accessibility", 3) }
  AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 0.5)
  let a = Hands()
  hands = a
  emit(["state": "acting", "pid": Int(getpid())])
  Thread.detachNewThread {
    guard let input = FileHandle(forReadingAtPath: fifo) else { fail("cannot read \(fifo)") }
    var buffer = Data()
    while true {
      let chunk = input.availableData
      if chunk.isEmpty { emit(["state": "stopped"]); exit(0) }
      buffer.append(chunk)
      while let nl = buffer.firstIndex(of: 0x0a) {
        let line = buffer[buffer.startIndex..<nl]
        buffer.removeSubrange(buffer.startIndex...nl)
        struct Numbered: Decodable { let id: Int }
        guard let c = try? JSONDecoder().decode(Command.self, from: line) else {
          if let n = try? JSONDecoder().decode(Numbered.self, from: line) { emit(["id": n.id, "error": "bad command"]) } else { emit(["error": "bad command"]) }
          continue
        }
        work.sync {
          var answer = a.run(c)
          answer["id"] = c.id
          emit(answer)
        }
      }
    }
  }
  Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in
    work.async {
      let idle = Date().timeIntervalSince(a.lastCommand)
      if idle > 300 { emit(["state": "stopped"]); exit(0) }
      if idle > 4 { DispatchQueue.main.async { if a.window.alphaValue == 1 { NSAnimationContext.runAnimationGroup { ctx in ctx.duration = 0.4; a.window.animator().alphaValue = 0 } } } }
    }
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
DispatchQueue.main.asyncAfter(deadline: .now() + 30) { if recording == nil && hands == nil { fail("timed out") } }
Task { await run() }
app.run()
