import AppKit
import ScreenCaptureKit
import Vision

struct Failure: Error, CustomStringConvertible {
    let description: String
    init(_ message: String) { description = message }
}

// Keep a small crop of the first lines. OCR runs after the capture interval
// so recognition time cannot delay rendering or enter the reported latency.
final class Samples: NSObject, SCStreamOutput {
    let queue = DispatchQueue(label: "benchmark.open")
    var frames: [(UInt64, CGImage)] = []

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard let meta = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
                as? [[SCStreamFrameInfo: Any]])?.first,
              let status = meta[.status] as? Int,
              status == SCFrameStatus.complete.rawValue || status == SCFrameStatus.started.rawValue,
              let time = meta[.displayTime] as? UInt64, let image = sample.imageBuffer,
              CVPixelBufferLockBaseAddress(image, .readOnly) == kCVReturnSuccess else { return }
        defer { CVPixelBufferUnlockBaseAddress(image, .readOnly) }
        guard let address = CVPixelBufferGetBaseAddress(image) else { return }
        let width = min(CVPixelBufferGetWidth(image), 1050)
        let height = min(CVPixelBufferGetHeight(image), 375)
        let stride = CVPixelBufferGetBytesPerRow(image)
        let data = Data(bytes: address, count: stride * height)
        let info = CGBitmapInfo.byteOrder32Little.union(CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedFirst.rawValue))
        if let crop = CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32,
                              bytesPerRow: stride, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: info,
                              provider: CGDataProvider(data: data as CFData)!, decode: nil, shouldInterpolate: false, intent: .defaultIntent) {
            frames.append((time, crop))
        }
    }
}

func contains(_ image: CGImage, _ word: String) throws -> Bool {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .fast
    request.usesLanguageCorrection = false
    try VNImageRequestHandler(cgImage: image).perform([request])
    return request.results?.contains {
        $0.topCandidates(1).first?.string.uppercased().contains("\(word) \(word)") == true
    } ?? false
}

@MainActor
func run(_ app: String) async throws {
    guard ["iris", "zed"].contains(app), CGPreflightScreenCaptureAccess() else {
        throw Failure("Run with iris or zed and Screen Recording permission")
    }
    _ = NSApplication.shared
    let bundle = URL(fileURLWithPath: app == "iris" ? "ProbeIris.app" : "ProbeZed.app")
    let identifier = app == "iris" ? "com.iris.benchmark" : "dev.zed.benchmark"
    let instances = NSRunningApplication.runningApplications(withBundleIdentifier: identifier)
    guard instances.count == 1, let instance = instances.first, instance.bundleURL?.path == bundle.path else {
        throw Failure("Expected exactly one isolated instance of \(bundle.path)")
    }
    let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
    let windows = content.windows.filter { $0.owningApplication?.processID == instance.processIdentifier &&
        $0.windowLayer == 0 && $0.frame.width >= 600 }
    guard windows.count == 1, let window = windows.first else { throw Failure("Expected one test window") }
    let config = SCStreamConfiguration()
    config.width = Int(window.frame.width * 1.5)
    config.height = Int(window.frame.height * 1.5)
    config.ignoreShadowsSingleWindow = true
    config.showsCursor = false
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.minimumFrameInterval = CMTime(value: 1, timescale: 120)
    let samples = Samples()
    let stream = SCStream(filter: SCContentFilter(desktopIndependentWindow: window), configuration: config, delegate: nil)
    try stream.addStreamOutput(samples, type: .screen, sampleHandlerQueue: samples.queue)
    try await stream.startCapture()
    let launch = NSWorkspace.OpenConfiguration()
    launch.activates = true
    let suffix: String, fixture: String
    switch CommandLine.arguments.dropFirst(2).first {
    case "--markdown": (suffix, fixture) = (".md", "markdown-100k")
    case "--large": (suffix, fixture) = ("-large.txt", "text-1m")
    case nil: (suffix, fixture) = (".txt", "text-10k")
    default: throw Failure("Expected --large or --markdown")
    }
    let urls = ["probe/a", "probe/b"].map { URL(fileURLWithPath: $0 + suffix) }
    let markers = ["ALPHA", "BRAVO"]
    var scale = mach_timebase_info_data_t()
    mach_timebase_info(&scale)
    guard let runs = Int(ProcessInfo.processInfo.environment["IRIS_BENCH_RUNS"] ?? "20"),
          (1...100).contains(runs) else { throw Failure("Expected IRIS_BENCH_RUNS in 1...100") }
    for i in 0..<(runs + 3) {
        let index = i % 2
        try await Task.sleep(for: .milliseconds(150))
        let previous = samples.queue.sync { samples.frames.last?.1 }
        if i > 0 {
            guard let previous, try contains(previous, markers[1-index]), try !contains(previous, markers[index]) else {
                throw Failure("Incorrect baseline at iteration \(i)")
            }
        }
        samples.queue.sync { samples.frames.removeAll() }
        let start = mach_absolute_time()
        let opened = try await NSWorkspace.shared.open([urls[index]], withApplicationAt: bundle, configuration: launch)
        guard opened.processIdentifier == instance.processIdentifier else { throw Failure("Unexpected instance") }
        try await Task.sleep(for: .milliseconds(500))
        if i == 0 { continue }
        let frames = samples.queue.sync { samples.frames }
        guard let hit = try frames.first(where: { try $0.0 > start && (contains($0.1, markers[index])) }) else {
            throw Failure("Missing \(markers[index]) in \(frames.count) frames at iteration \(i)")
        }
        if i < 3 { continue }
        let ms = Double(hit.0 - start) * Double(scale.numer) / Double(scale.denom) / 1e6
        let row: [String: Any] = ["app": app, "scenario": "desktop.reopen.visibleText", "fixture": fixture,
                                 "ms": ms, "unit": "ms", "window": NSStringFromSize(window.frame.size)]
        print(String(decoding: try JSONSerialization.data(withJSONObject: row), as: UTF8.self))
        fflush(stdout)
    }
    try await stream.stopCapture()
}

do {
    try await run(CommandLine.arguments.dropFirst().first ?? "")
} catch {
    fputs("\(error)\n", stderr)
    exit(1)
}
