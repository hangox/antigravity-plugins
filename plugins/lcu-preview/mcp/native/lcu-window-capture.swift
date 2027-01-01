// lcu-window-capture: 纯无头 macOS ScreenCaptureKit 命令行截帧器
// - 使用 NSApplication.shared.setActivationPolicy(.prohibited) 仅初始化图形上下文，绝不创建任何窗口/弹窗或 Dock 图标
// - --list-windows: 输出当前可捕获窗口 JSON 列表
// - --stream: 使用 SCScreenshotManager.captureImage 按目标帧率捕获独立窗口（后台被遮挡也能透视），
//   压缩为 JPEG 后按 [4 字节大端长度][JPEG 字节] 持续写入 stdout
// - 收到 SIGTERM/SIGINT 或 stdout 断开（EPIPE）时立即退出，确保零残留

import Cocoa
import CoreGraphics
import CoreImage
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

// MARK: - 参数解析

struct CaptureOptions {
    var mode: String = "list" // list | stream
    var windowId: UInt32 = 0
    var bundleId: String = ""
    var appName: String = ""
    var titleHint: String = ""
    var fps: Int = 5
    var maxSide: Int = 1280
    var quality: Double = 0.78
}

func parseOptions() -> CaptureOptions {
    var opts = CaptureOptions()
    let args = CommandLine.arguments
    var i = 1
    while i < args.count {
        let arg = args[i]
        let next = (i + 1 < args.count) ? args[i + 1] : ""
        switch arg {
        case "--list-windows":
            opts.mode = "list"
        case "--stream":
            opts.mode = "stream"
        case "--window-id":
            opts.windowId = UInt32(next) ?? 0
            i += 1
        case "--bundle-id":
            opts.bundleId = next
            i += 1
        case "--app-name":
            opts.appName = next
            i += 1
        case "--title-hint":
            opts.titleHint = next
            i += 1
        case "--fps":
            if let v = Int(next) { opts.fps = max(1, min(12, v)) }
            i += 1
        case "--max-side":
            if let v = Int(next) { opts.maxSide = max(320, min(2560, v)) }
            i += 1
        case "--quality":
            if let v = Double(next) { opts.quality = max(0.35, min(0.95, v)) }
            i += 1
        default:
            break
        }
        i += 1
    }
    return opts
}

struct WindowInfo: Encodable {
    let windowId: UInt32
    let bundleId: String
    let appName: String
    let title: String
    let width: Int
    let height: Int
    let isOnScreen: Bool
}

let ignoredBundlePrefixes = [
    "com.apple.dock",
    "com.apple.controlcenter",
    "com.apple.notificationcenterui",
    "com.apple.spotlight",
    "com.apple.windowmanager",
    "com.apple.loginwindow",
    "com.apple.screencaptureui",
    "com.apple.systemuiserver",
    "com.apple.wallpaper",
    "com.apple.safariplatformsupport.helper",
    "com.apple.appkit.xpc.",
    "com.apple.screensharing",
]

func isUsefulWindow(_ win: SCWindow) -> Bool {
    guard let app = win.owningApplication else { return false }
    if win.windowLayer != 0 { return false }
    if win.frame.width < 160 || win.frame.height < 120 { return false }
    let bid = app.bundleIdentifier.lowercased()
    if bid.isEmpty { return false }
    if ignoredBundlePrefixes.contains(where: { bid.hasPrefix($0) }) { return false }
    let title = (win.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if title.isEmpty && !win.isOnScreen { return false }
    if title.isEmpty && (bid.contains(".extension") || bid.contains("incallservice")) {
        return false
    }
    return true
}

func selectWindow(from windows: [SCWindow], opts: CaptureOptions) -> SCWindow? {
    if opts.windowId > 0 {
        if let exact = windows.first(where: { $0.windowID == opts.windowId }) {
            return exact
        }
    }

    let wantBundle = opts.bundleId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let wantApp = opts.appName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let wantTitle = opts.titleHint.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

    if wantBundle.isEmpty && wantApp.isEmpty {
        return nil
    }

    let candidates = windows.filter { win in
        guard let app = win.owningApplication else { return false }
        if win.windowLayer != 0 { return false }
        if win.frame.width < 160 || win.frame.height < 120 { return false }
        let bid = app.bundleIdentifier.lowercased()
        let name = app.applicationName.lowercased()
        if !wantBundle.isEmpty && bid == wantBundle { return true }
        if !wantApp.isEmpty && (name == wantApp || name.contains(wantApp) || bid.contains(wantApp)) {
            return true
        }
        return false
    }

    if candidates.isEmpty { return nil }

    func score(_ win: SCWindow) -> Double {
        var s = 0.0
        let title = (win.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !wantTitle.isEmpty && title.lowercased().contains(wantTitle) {
            s += 1_000_000_000
        }
        if !title.isEmpty { s += 10_000_000 }
        if win.isOnScreen { s += 5_000_000 }
        s += Double(win.frame.width * win.frame.height)
        return s
    }

    return candidates.max { score($0) < score($1) }
}

func writeStderr(_ msg: String) {
    if let data = (msg + "\n").data(using: .utf8) {
        FileHandle.standardError.write(data)
    }
}

func writeAll(fd: Int32, bytes: UnsafeRawPointer, count: Int) -> Bool {
    var written = 0
    while written < count {
        let n = Darwin.write(fd, bytes.advanced(by: written), count - written)
        if n > 0 {
            written += n
        } else if n == -1 && errno == EINTR {
            continue
        } else {
            return false
        }
    }
    return true
}

func emitFrame(_ jpegData: Data) -> Bool {
    var len = UInt32(jpegData.count).bigEndian
    let headerOk = withUnsafeBytes(of: &len) { raw in
        writeAll(fd: STDOUT_FILENO, bytes: raw.baseAddress!, count: raw.count)
    }
    if !headerOk { return false }
    return jpegData.withUnsafeBytes { raw in
        guard let base = raw.baseAddress else { return false }
        return writeAll(fd: STDOUT_FILENO, bytes: base, count: raw.count)
    }
}

func encodeJPEG(cgImage: CGImage, quality: Double) -> Data? {
    let mutable = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(mutable, UTType.jpeg.identifier as CFString, 1, nil) else {
        return nil
    }
    let props: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: quality]
    CGImageDestinationAddImage(dest, cgImage, props as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { return nil }
    return mutable as Data
}

// MARK: - 列表模式

func runListMode() async {
    do {
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
        let list = content.windows
            .filter(isUsefulWindow)
            .map { win in
                WindowInfo(
                    windowId: win.windowID,
                    bundleId: win.owningApplication?.bundleIdentifier ?? "",
                    appName: win.owningApplication?.applicationName ?? "",
                    title: (win.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
                    width: Int(win.frame.width.rounded()),
                    height: Int(win.frame.height.rounded()),
                    isOnScreen: win.isOnScreen
                )
            }
            .sorted { lhs, rhs in
                if lhs.isOnScreen != rhs.isOnScreen { return lhs.isOnScreen }
                let lt = !lhs.title.isEmpty
                let rt = !rhs.title.isEmpty
                if lt != rt { return lt }
                return (lhs.width * lhs.height) > (rhs.width * rhs.height)
            }

        let data = try JSONEncoder().encode(list)
        FileHandle.standardOutput.write(data)
        FileHandle.standardOutput.write(Data([0x0A]))
        exit(0)
    } catch {
        writeStderr("枚举窗口失败: \(error.localizedDescription)")
        exit(1)
    }
}

// MARK: - 线程安全进度时间戳（供独立看门狗检测永久挂起）

final class ProgressTracker: @unchecked Sendable {
    private let lock = NSLock()
    private var timestamp: TimeInterval = Date().timeIntervalSince1970

    func touch() {
        lock.lock()
        timestamp = Date().timeIntervalSince1970
        lock.unlock()
    }

    func elapsed() -> TimeInterval {
        lock.lock()
        let diff = Date().timeIntervalSince1970 - timestamp
        lock.unlock()
        return diff
    }
}

// MARK: - 截图循环模式（比 SCStream 更稳定且支持后台遮挡透视）

func runStreamMode(opts: CaptureOptions) async {
    let frameIntervalNs = UInt64((1.0 / Double(opts.fps)) * 1_000_000_000.0)
    let progress = ProgressTracker()
    let watchdogQueue = DispatchQueue(label: "lcu.capture.watchdog", qos: .utility)
    let watchdog = DispatchSource.makeTimerSource(queue: watchdogQueue)
    watchdog.schedule(deadline: .now() + 1.0, repeating: 1.0)
    watchdog.setEventHandler {
        if progress.elapsed() > 4.0 {
            writeStderr("截帧看门狗超时，主动退出等待重建")
            _exit(3)
        }
    }
    watchdog.resume()

    var cachedWindowId: CGWindowID = 0
    var lastResolveAt: TimeInterval = 0
    var cachedFilter: SCContentFilter?
    var cachedWidth = 960
    var cachedHeight = 540
    var announced = false

    while true {
        let cycleStart = Date().timeIntervalSince1970

        // 每 2 秒重新解析一次目标窗口以应对窗口关闭/尺寸变更
        if cachedFilter == nil || (cycleStart - lastResolveAt) >= 2.0 {
            lastResolveAt = cycleStart
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: false)
                guard let win = selectWindow(from: content.windows, opts: opts) else {
                    if !announced {
                        writeStderr("未找到匹配的目标窗口")
                        watchdog.cancel()
                        exit(2)
                    }
                    cachedFilter = nil
                    progress.touch()
                    try? await Task.sleep(nanoseconds: 500_000_000)
                    continue
                }
                let w = max(160.0, win.frame.width)
                let h = max(120.0, win.frame.height)
                let scale = min(1.0, CGFloat(opts.maxSide) / max(w, h))
                let outW = max(160, Int((w * scale).rounded()) & ~1)
                let outH = max(120, Int((h * scale).rounded()) & ~1)

                if win.windowID != cachedWindowId || outW != cachedWidth || outH != cachedHeight || cachedFilter == nil {
                    cachedWindowId = win.windowID
                    cachedWidth = outW
                    cachedHeight = outH
                    cachedFilter = SCContentFilter(desktopIndependentWindow: win)
                }
                if !announced {
                    announced = true
                    writeStderr("STREAMING windowId=\(win.windowID) app=\(win.owningApplication?.applicationName ?? "") size=\(outW)x\(outH)")
                }
            } catch {
                writeStderr("刷新窗口失败: \(error.localizedDescription)")
                if !announced {
                    watchdog.cancel()
                    exit(1)
                }
                try? await Task.sleep(nanoseconds: 500_000_000)
                continue
            }
        }

        if let filter = cachedFilter {
            let cfg = SCStreamConfiguration()
            cfg.width = cachedWidth
            cfg.height = cachedHeight
            cfg.showsCursor = true
            do {
                let cgImage = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
                if let jpeg = encodeJPEG(cgImage: cgImage, quality: opts.quality) {
                    if !emitFrame(jpeg) {
                        watchdog.cancel()
                        exit(0)
                    }
                    progress.touch()
                }
            } catch {
                // 窗口可能临时失效，下一轮强制重解析
                cachedFilter = nil
                lastResolveAt = 0
                if !announced {
                    writeStderr("捕获窗口帧失败: \(error.localizedDescription)")
                    watchdog.cancel()
                    exit(1)
                }
            }
        }

        let elapsedNs = UInt64(max(0.0, (Date().timeIntervalSince1970 - cycleStart) * 1_000_000_000.0))
        if elapsedNs < frameIntervalNs {
            try? await Task.sleep(nanoseconds: frameIntervalNs - elapsedNs)
        }
    }
}

// 忽略 SIGPIPE，让 write 返回 -1 优雅退出
signal(SIGPIPE, SIG_IGN)
// prohibited 策略仅初始化图形服务，绝不创建 Dock 图标或任何窗口
NSApplication.shared.setActivationPolicy(.prohibited)
_ = CGMainDisplayID()

let opts = parseOptions()

let sigTerm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
signal(SIGTERM, SIG_IGN)
sigTerm.setEventHandler { exit(0) }
sigTerm.resume()

let sigInt = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
signal(SIGINT, SIG_IGN)
sigInt.setEventHandler { exit(0) }
sigInt.resume()

if opts.mode == "list" {
    // 兜底防挂死：列表模式最多存活 4 秒
    DispatchQueue.global().asyncAfter(deadline: .now() + 4.0) {
        writeStderr("枚举窗口超时")
        exit(1)
    }
    Task { await runListMode() }
} else {
    Task { await runStreamMode(opts: opts) }
}

NSApplication.shared.run()
