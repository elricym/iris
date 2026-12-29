import AppKit
import ScreenCaptureKit

private struct Failure: Error, CustomStringConvertible {
    let description: String
    init(_ message: String) { description = message }
}

private let usage = """
Usage: measure --check | --self-test
  measure --app iris|zed --action open|switch|type|scroll --fixture NAME
          --roi x,y,width,height [--at x,y] [--back x,y] [--count N] [--pixels N]
Coordinates are main display points from top left. Focus the prepared test window
during the 5 second countdown. Type inserts W into the focused document.
"""

private struct Options {
    let app, action, fixture: String
    let roi: CGRect
    let at, back: CGPoint?
    let count, pixels: Int

    init(_ args: [String]) throws {
        var values = [String: String]()
        for i in stride(from: 0, to: args.count, by: 2) {
            guard i + 1 < args.count,
                  ["--app", "--action", "--fixture", "--roi", "--at", "--back", "--count", "--pixels"].contains(args[i]),
                  values.updateValue(args[i + 1], forKey: args[i]) == nil else { throw Failure(usage) }
        }
        func numbers(_ key: String, _ n: Int) throws -> [Int] {
            let parts = values[key]?.split(separator: ",", omittingEmptySubsequences: false) ?? []
            let nums = parts.compactMap { Int($0) }
            guard parts.count == n, nums.count == n, nums.allSatisfy({ (0...32768).contains($0) }) else {
                throw Failure("Invalid \(key). \(usage)")
            }
            return nums
        }
        func point(_ key: String) throws -> CGPoint? {
            guard values[key] != nil else { return nil }
            let xy = try numbers(key, 2)
            return CGPoint(x: xy[0], y: xy[1])
        }
        app = values["--app"] ?? ""
        action = values["--action"] ?? ""
        fixture = values["--fixture"] ?? ""
        count = Int(values["--count"] ?? "1") ?? 0
        pixels = Int(values["--pixels"] ?? (action == "type" ? "40" : "150")) ?? 0
        let r = try numbers("--roi", 4)
        roi = CGRect(x: r[0], y: r[1], width: r[2], height: r[3])
        at = try point("--at")
        back = try point("--back")
        guard ["iris", "zed"].contains(app), ["open", "switch", "type", "scroll"].contains(action),
              !fixture.isEmpty, (1...100).contains(count), (1...2_000_000).contains(r[2] * r[3]),
              (1...(r[2] * r[3])).contains(pixels), (action == "type") == (at == nil),
              (action == "switch" && count > 1) == (back != nil), action != "open" || count == 1
        else { throw Failure(usage) }
    }
}

// BGRA8. Ignore alpha and small color fluctuations. One output pixel per point.
private func changed(_ current: [UInt8], from base: [UInt8], threshold: Int) -> Bool {
    guard base.count == current.count else { return false }
    var pixels = 0
    for i in stride(from: 0, to: current.count, by: 4) {
        if abs(Int(current[i]) - Int(base[i])) >= 32 ||
           abs(Int(current[i+1]) - Int(base[i+1])) >= 32 ||
           abs(Int(current[i+2]) - Int(base[i+2])) >= 32 {
            pixels += 1
            if pixels >= threshold { return true }
        }
    }
    return false
}

private func elapsed(_ start: UInt64, _ end: UInt64) -> Double {
    var scale = mach_timebase_info_data_t()
    mach_timebase_info(&scale)
    return Double(end - start) * Double(scale.numer) / Double(scale.denom) / 1e6
}

// All access runs on the SCStream output queue, including the input timestamp.
private final class Frames: NSObject, SCStreamOutput {
    let queue = DispatchQueue(label: "iris.bench.frames")
    var latest = [UInt8]()
    var base = [UInt8]()
    var threshold = 0
    var sent: UInt64?
    var result: Double?

    func record(_ frame: [UInt8], _ time: UInt64) {
        latest = frame
        if let sent, time > sent, result == nil, changed(frame, from: base, threshold: threshold) {
            result = elapsed(sent, time)
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard let meta = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
                  as? [[SCStreamFrameInfo: Any]])?.first,
              let status = meta[.status] as? Int,
              status == SCFrameStatus.complete.rawValue || status == SCFrameStatus.started.rawValue,
              let time = meta[.displayTime] as? UInt64, let image = sample.imageBuffer,
              CVPixelBufferLockBaseAddress(image, .readOnly) == kCVReturnSuccess else { return }
        defer { CVPixelBufferUnlockBaseAddress(image, .readOnly) }
        guard let address = CVPixelBufferGetBaseAddress(image) else { return }
        let width = CVPixelBufferGetWidth(image) * 4, height = CVPixelBufferGetHeight(image)
        let stride = CVPixelBufferGetBytesPerRow(image)
        var frame = [UInt8](repeating: 0, count: width * height)
        frame.withUnsafeMutableBytes { dest in
            for y in 0..<height {
                memcpy(dest.baseAddress! + y * width, address + y * stride, width)
            }
        }
        record(frame, time)
    }
}

private func events(_ action: String, _ point: CGPoint?) throws -> [CGEvent] {
    let inputs: [CGEvent?]
    switch action {
    case "type":
        inputs = [true, false].map { down in
            let event = CGEvent(keyboardEventSource: nil, virtualKey: 13, keyDown: down)
            var character: UniChar = 87
            event?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &character)
            return event
        }
    case "scroll":
        let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: -360, wheel2: 0, wheel3: 0)
        event?.location = point!
        inputs = [event]
    default:
        inputs = [CGEventType.leftMouseDown, .leftMouseUp].map {
            CGEvent(mouseEventSource: nil, mouseType: $0, mouseCursorPosition: point!, mouseButton: .left)
        }
    }
    return try inputs.map {
        guard let event = $0 else { throw Failure("Could not create input") }
        event.flags = []
        return event
    }
}

@MainActor
private func target(_ opts: Options, _ point: CGPoint?) throws -> pid_t {
    let bundle = opts.app == "iris" ? "com.iris.nsh.rust" : "dev.zed.Zed"
    guard let app = NSWorkspace.shared.frontmostApplication, app.bundleIdentifier == bundle,
          let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
              as? [[String: Any]] else { throw Failure("Expected foreground app \(bundle)") }
    for window in windows {
        guard let dict = window[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: dict),
              rect.intersects(opts.roi) || point.map(rect.contains) == true else { continue }
        guard window[kCGWindowOwnerPID as String] as? pid_t == app.processIdentifier,
              window[kCGWindowLayer as String] as? Int == 0,
              rect.contains(opts.roi), point.map(rect.contains) != false else { break }
        return app.processIdentifier
    }
    throw Failure("Place both region and input inside one unobstructed \(bundle) window")
}

@MainActor
private func measure(_ opts: Options) async throws {
    guard CGPreflightPostEventAccess(), CGPreflightScreenCaptureAccess() else {
        throw Failure("Missing permission. Check Accessibility and Screen Recording in System Settings.")
    }
    _ = NSApplication.shared
    let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
    guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }),
          display.frame.contains(opts.roi), [opts.at, opts.back].compactMap({ $0 }).allSatisfy(display.frame.contains)
    else { throw Failure("Use main display coordinates") }
    fputs("Focus the prepared \(opts.app) window within 5 seconds. Change apps to abort.\n", stderr)
    try await Task.sleep(for: .seconds(5))
    let pid = try target(opts, opts.at)
    let config = SCStreamConfiguration()
    config.sourceRect = opts.roi
    config.width = Int(opts.roi.width)
    config.height = Int(opts.roi.height)
    config.showsCursor = false
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.minimumFrameInterval = CMTime(value: 1, timescale: 120)
    let frames = Frames()
    let stream = SCStream(filter: SCContentFilter(display: display, excludingWindows: []), configuration: config, delegate: nil)
    try stream.addStreamOutput(frames, type: .screen, sampleHandlerQueue: frames.queue)
    try await stream.startCapture()
    do {
        for i in 0..<opts.count {
            try await Task.sleep(for: .milliseconds(800))
            let point = i % 2 == 1 ? opts.back ?? opts.at : opts.at
            let inputs = try events(opts.action, point)
            guard try target(opts, point) == pid else { throw Failure("Target changed") }
            try frames.queue.sync {
                guard !frames.latest.isEmpty else { throw Failure("No baseline frame") }
                frames.base = frames.latest
                frames.threshold = opts.pixels
                frames.result = nil
                frames.sent = mach_absolute_time()
                for event in inputs { event.postToPid(pid) }
            }
            let deadline = ContinuousClock.now + .seconds(3)
            while frames.queue.sync(execute: { frames.result == nil }), ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(5))
            }
            guard let ms = frames.queue.sync(execute: { frames.result }), try target(opts, point) == pid else {
                throw Failure("No visible change or focus lost at sample \(i + 1). Check ROI, threshold and focus.")
            }
            let row: [String: Any] = ["app": opts.app, "scenario": "desktop.\(opts.action).firstChange",
                                     "fixture": opts.fixture, "ms": ms, "unit": "ms"]
            print(String(decoding: try JSONSerialization.data(withJSONObject: row), as: UTF8.self))
            fflush(stdout)
        }
    } catch {
        try? await stream.stopCapture()
        throw error
    }
    try await stream.stopCapture()
}

@main
private enum Measure {
    @MainActor static func main() async {
        let args = Array(CommandLine.arguments.dropFirst())
        do {
            if args == ["--check"] {
                print("Screen Recording: \(CGPreflightScreenCaptureAccess()), Post Events: \(CGPreflightPostEventAccess())")
            } else if args == ["--self-test"] {
                let frames = Frames()
                frames.base = [0,0,0,0, 0,0,0,0]
                frames.threshold = 2
                frames.sent = 100
                let visible: [UInt8] = [32,0,0,0, 0,0,255,0]
                frames.record(visible, 90)
                frames.record([31,31,31,255, 0,0,255,0], 110)
                precondition(frames.result == nil)
                frames.record(visible, 120)
                frames.record(visible, 130)
                precondition(frames.result == elapsed(100, 120))
                print("Pixel threshold and first post-input timestamp passed.")
            } else {
                try await measure(Options(args))
            }
        } catch {
            fputs("\(error)\n", stderr)
            exit(1)
        }
    }
}
