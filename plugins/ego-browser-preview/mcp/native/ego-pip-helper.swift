// ego-pip-helper: macOS 原生右下角置顶悬浮小窗（NSPanel + WKWebView）
// - nonactivatingPanel：置顶全桌面可见，绝不抢占编辑器或聊天输入焦点
// - 记住拖动/缩放后的窗口位置，支持以右下角为锚点缩放与一键复位
// - 定时检测 --parent-pid 存活状态，父进程退出时自动退出避免残留僵尸浮窗

import Cocoa
import WebKit

struct HelperConfig {
    var url: String = ""
    var stateFile: String = ""
    var parentPid: Int32 = 0
    var width: CGFloat = 400
    var height: CGFloat = 270
}

struct WindowState: Codable {
    var x: Double
    var y: Double
    var width: Double
    var height: Double
}

func parseArgs() -> HelperConfig {
    var cfg = HelperConfig()
    let args = CommandLine.arguments
    var i = 1
    while i < args.count {
        let arg = args[i]
        let next = (i + 1 < args.count) ? args[i + 1] : ""
        switch arg {
        case "--url":
            cfg.url = next
            i += 1
        case "--state-file":
            cfg.stateFile = next
            i += 1
        case "--parent-pid":
            cfg.parentPid = Int32(next) ?? 0
            i += 1
        case "--width":
            if let v = Double(next), v >= 220 { cfg.width = CGFloat(v) }
            i += 1
        case "--height":
            if let v = Double(next), v >= 150 { cfg.height = CGFloat(v) }
            i += 1
        default:
            break
        }
        i += 1
    }
    return cfg
}

final class PipPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

final class PipAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler {
    private let config: HelperConfig
    private var panel: PipPanel!
    private var webView: WKWebView!
    private var parentWatchTimer: Timer?
    private var saveWorkItem: DispatchWorkItem?
    private var currentOpacity: CGFloat = 1.0

    init(config: HelperConfig) {
        self.config = config
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)

        let initialFrame = loadInitialFrame()
        let style: NSWindow.StyleMask = [.borderless, .nonactivatingPanel, .resizable]
        panel = PipPanel(
            contentRect: initialFrame,
            styleMask: style,
            backing: .buffered,
            defer: false
        )
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.hidesOnDeactivate = false
        panel.isFloatingPanel = true
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isMovableByWindowBackground = true
        panel.minSize = NSSize(width: 280, height: 185)
        panel.maxSize = NSSize(width: 1200, height: 900)
        panel.delegate = self

        let container = NSView(frame: NSRect(origin: .zero, size: initialFrame.size))
        container.autoresizingMask = [.width, .height]
        container.wantsLayer = true
        container.layer?.cornerRadius = 12
        container.layer?.masksToBounds = true
        container.layer?.backgroundColor = NSColor(calibratedRed: 0.06, green: 0.08, blue: 0.12, alpha: 0.96).cgColor
        container.layer?.borderWidth = 1
        container.layer?.borderColor = NSColor(white: 1.0, alpha: 0.14).cgColor

        let webCfg = WKWebViewConfiguration()
        webCfg.userContentController.add(self, name: "pipControl")
        webCfg.preferences.setValue(true, forKey: "developerExtrasEnabled")

        webView = WKWebView(frame: container.bounds, configuration: webCfg)
        webView.autoresizingMask = [.width, .height]
        webView.setValue(false, forKey: "drawsBackground")

        container.addSubview(webView)
        panel.contentView = container

        if let targetUrl = URL(string: config.url) {
            webView.load(URLRequest(url: targetUrl))
        }

        // 不抢焦点弹出悬浮小窗
        panel.orderFrontRegardless()
        startParentWatcher()
    }

    func applicationWillTerminate(_ notification: Notification) {
        parentWatchTimer?.invalidate()
        saveStateImmediately()
    }

    private func defaultBottomRightFrame(width: CGFloat, height: CGFloat) -> NSRect {
        let screenFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let margin: CGFloat = 20
        let x = screenFrame.maxX - width - margin
        let y = screenFrame.minY + margin
        return NSRect(x: x, y: y, width: width, height: height)
    }

    private func isRectVisibleOnAnyScreen(_ rect: NSRect) -> Bool {
        for screen in NSScreen.screens {
            let inter = screen.visibleFrame.intersection(rect)
            if inter.width >= 100 && inter.height >= 80 {
                return true
            }
        }
        return false
    }

    private func loadInitialFrame() -> NSRect {
        if !config.stateFile.isEmpty,
           let data = try? Data(contentsOf: URL(fileURLWithPath: config.stateFile)),
           let saved = try? JSONDecoder().decode(WindowState.self, from: data) {
            let rect = NSRect(
                x: saved.x,
                y: saved.y,
                width: max(280, min(1200, saved.width)),
                height: max(185, min(900, saved.height))
            )
            if isRectVisibleOnAnyScreen(rect) {
                return rect
            }
        }
        return defaultBottomRightFrame(width: config.width, height: config.height)
    }

    private func scheduleSaveState() {
        saveWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            self?.saveStateImmediately()
        }
        saveWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35, execute: work)
    }

    private func saveStateImmediately() {
        guard !config.stateFile.isEmpty, panel != nil else { return }
        let f = panel.frame
        let state = WindowState(x: f.origin.x, y: f.origin.y, width: f.size.width, height: f.size.height)
        guard let data = try? JSONEncoder().encode(state) else { return }
        let url = URL(fileURLWithPath: config.stateFile)
        try? FileManager.default.createDirectory(
            at: url.deletingLastPathComponent(),
            withIntermediateDirectories: true
        )
        try? data.write(to: url, options: .atomic)
    }

    func windowDidMove(_ notification: Notification) {
        scheduleSaveState()
    }

    func windowDidResize(_ notification: Notification) {
        scheduleSaveState()
    }

    func windowWillClose(_ notification: Notification) {
        saveStateImmediately()
        NSApp.terminate(nil)
    }

    private func startParentWatcher() {
        guard config.parentPid > 0 else { return }
        let pid = config.parentPid
        parentWatchTimer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { _ in
            if kill(pid, 0) != 0 && errno == ESRCH {
                NSApp.terminate(nil)
            }
        }
    }

    /// 以右下角为锚点平滑调整窗口尺寸，避免右下角漂移
    private func resizeAnchoredBottomRight(width: CGFloat, height: CGFloat) {
        let cur = panel.frame
        let right = cur.maxX
        let bottom = cur.minY
        var next = NSRect(x: right - width, y: bottom, width: width, height: height)
        if let screen = panel.screen ?? NSScreen.main {
            let vf = screen.visibleFrame
            if next.minX < vf.minX + 8 { next.origin.x = vf.minX + 8 }
            if next.maxX > vf.maxX - 8 { next.origin.x = vf.maxX - width - 8 }
            if next.maxY > vf.maxY - 8 { next.origin.y = vf.maxY - height - 8 }
            if next.minY < vf.minY + 8 { next.origin.y = vf.minY + 8 }
        }
        panel.setFrame(next, display: true, animate: true)
        scheduleSaveState()
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "pipControl", let body = message.body as? [String: Any] else { return }
        let action = body["action"] as? String ?? ""

        switch action {
        case "close":
            saveStateImmediately()
            NSApp.terminate(nil)
        case "setSize":
            let mode = body["mode"] as? String ?? "compact"
            if mode == "expanded" {
                resizeAnchoredBottomRight(width: 640, height: 420)
            } else {
                resizeAnchoredBottomRight(width: 380, height: 255)
            }
        case "setOpacity":
            let value = body["value"] as? Double ?? 1.0
            currentOpacity = CGFloat(max(0.45, min(1.0, value)))
            panel.alphaValue = currentOpacity
        case "dockBottomRight":
            let target = defaultBottomRightFrame(width: panel.frame.width, height: panel.frame.height)
            panel.setFrame(target, display: true, animate: true)
            scheduleSaveState()
        case "startDrag":
            if let event = NSApp.currentEvent {
                panel.performDrag(with: event)
            }
        default:
            break
        }
    }
}

let config = parseArgs()
if config.url.isEmpty {
    fputs("ego-pip-helper 缺少必填参数 --url\n", stderr)
    exit(1)
}

let app = NSApplication.shared
let delegate = PipAppDelegate(config: config)
app.delegate = delegate
app.run()
