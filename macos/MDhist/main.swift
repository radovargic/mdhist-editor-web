// MDhist – natívna macOS aplikácia.
// Okno s WKWebView, ktoré zobrazuje ten istý webový editor (index.html, js/, style.css),
// a most (window.webkit.messageHandlers.mdhist) na prácu so súbormi na disku:
// otvorenie z Findera / „Open With“, drag & drop, ⌘S zapíše .md aj .mdhist (Quarto: .qmd aj .qmdhist).

import Cocoa
import UniformTypeIdentifiers
import WebKit

let appVersion = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "?"

// MARK: - Webové súbory z balíka aplikácie (schéma mdhist://app/…)

final class SchemeHandler: NSObject, WKURLSchemeHandler {
    let root: URL
    init(root: URL) { self.root = root.standardizedFileURL }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return }
        var path = url.path
        if path.isEmpty || path == "/" { path = "/index.html" }
        let file = root.appendingPathComponent(String(path.dropFirst())).standardizedFileURL
        guard file.path.hasPrefix(root.path), let data = try? Data(contentsOf: file) else {
            task.didFailWithError(NSError(domain: NSURLErrorDomain, code: NSURLErrorFileDoesNotExist))
            return
        }
        let mime: String
        switch file.pathExtension.lowercased() {
        case "html": mime = "text/html; charset=utf-8"
        case "js": mime = "text/javascript; charset=utf-8"
        case "css": mime = "text/css; charset=utf-8"
        case "png": mime = "image/png"
        case "svg": mime = "image/svg+xml"
        default: mime = "application/octet-stream"
        }
        let resp = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1",
                                   headerFields: ["Content-Type": mime, "Cache-Control": "no-cache"])!
        task.didReceive(resp)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

// MARK: - WKWebView: skratky aplikácie a pretiahnutie súborov

let docExtensions: Set<String> = ["md", "markdown", "qmd", "mdhist", "qmdhist", "txt"]

final class EditorWebView: WKWebView {
    var onDropPaths: (([String]) -> Void)?

    // Skratky, ktoré patria menu aplikácie (⌘S, ⌘O, …), idú najprv do menu, nie do stránky.
    static let menuKeys: Set<String> = ["s", "o", "n", "w", "q", "h", "m", ","]
    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
        if flags.contains(.command), !flags.contains(.option), !flags.contains(.control),
           let ch = event.charactersIgnoringModifiers?.lowercased(), EditorWebView.menuKeys.contains(ch),
           NSApp.mainMenu?.performKeyEquivalent(with: event) == true {
            return true
        }
        return super.performKeyEquivalent(with: event)
    }

    private func droppedDocs(_ info: NSDraggingInfo) -> [String] {
        let urls = info.draggingPasteboard.readObjects(forClasses: [NSURL.self],
                                                       options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
        return urls.filter { docExtensions.contains($0.pathExtension.lowercased()) }.map { $0.path }
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        if !droppedDocs(sender).isEmpty { return .copy }
        return super.draggingEntered(sender)
    }
    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        if !droppedDocs(sender).isEmpty { return .copy }
        return super.draggingUpdated(sender)
    }
    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        let paths = droppedDocs(sender)
        if !paths.isEmpty { onDropPaths?(paths); return true }
        return super.performDragOperation(sender)
    }
}

// MARK: - Most JS <-> Swift

final class Bridge: NSObject, WKScriptMessageHandlerWithReply {
    weak var app: AppDelegate?
    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard let body = message.body as? [String: Any], let cmd = body["cmd"] as? String else {
            replyHandler(nil, "EINVAL: bad message"); return
        }
        app?.handle(cmd, body, replyHandler)
    }
}

// MARK: - Aplikácia

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    var window: NSWindow!
    var webView: EditorWebView!
    let bridge = Bridge()
    var pageReady = false
    var pendingOpen: String?
    var allowClose = false
    var closing = false
    var docPath: String?

    // ---------- štart ----------
    func applicationWillFinishLaunching(_ notification: Notification) {
        buildMenu()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let webRoot = Bundle.main.resourceURL!.appendingPathComponent("web")
        let cfg = WKWebViewConfiguration()
        cfg.setURLSchemeHandler(SchemeHandler(root: webRoot), forURLScheme: "mdhist")
        bridge.app = self
        cfg.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: "mdhist")
        let boot = "window.MDHIST_NATIVE = { platform: 'macos', version: '\(appVersion)' };"
        cfg.userContentController.addUserScript(WKUserScript(source: boot, injectionTime: .atDocumentStart, forMainFrameOnly: true))

        webView = EditorWebView(frame: .zero, configuration: cfg)
        if #available(macOS 13.3, *) { webView.isInspectable = true }
        webView.onDropPaths = { [weak self] paths in self?.openPath(paths[0]) }

        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 820),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "MDhist"
        window.contentView = webView
        window.delegate = self
        window.minSize = NSSize(width: 640, height: 400)
        window.center()
        window.setFrameAutosaveName("MDhistMain")
        window.makeKeyAndOrderFront(nil)

        webView.load(URLRequest(url: URL(string: "mdhist://app/index.html")!))
        NSApp.activate(ignoringOtherApps: true)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }

    // Finder: dvojklik / Open With / pretiahnutie na ikonu v Docku
    func application(_ application: NSApplication, open urls: [URL]) {
        guard let url = urls.first(where: { $0.isFileURL }) else { return }
        openPath(url.path)
    }

    func openPath(_ path: String) {
        NSApp.activate(ignoringOtherApps: true)
        window?.makeKeyAndOrderFront(nil)
        if pageReady { callJS("MDhistApp.openPath(p)", ["p": path]) } else { pendingOpen = path }
    }

    // ---------- volanie JS ----------
    func callJS(_ body: String, _ args: [String: Any] = [:], done: ((Any?) -> Void)? = nil) {
        guard let webView = webView else { done?(nil); return }
        webView.callAsyncJavaScript("return await " + body, arguments: args, in: nil, in: .page) { result in
            switch result {
            case .success(let v): done?(v)
            case .failure(let e): NSLog("MDhist JS error: \(e)"); done?(nil)
            }
        }
    }

    func command(_ name: String) { if pageReady { callJS("MDhistApp.command(n)", ["n": name]) } }

    // ---------- príkazy zo stránky ----------
    func handle(_ cmd: String, _ a: [String: Any], _ reply: @escaping (Any?, String?) -> Void) {
        let path = (a["path"] as? String).map { ($0 as NSString).expandingTildeInPath }
        let fm = FileManager.default
        func mtime(_ p: String) -> Double? {
            guard let d = (try? fm.attributesOfItem(atPath: p))?[.modificationDate] as? Date else { return nil }
            return (d.timeIntervalSince1970 * 1000).rounded()
        }
        func fail(_ e: Error) {
            let ns = e as NSError
            let code = (ns.domain == NSCocoaErrorDomain && (ns.code == NSFileReadNoSuchFileError || ns.code == NSFileNoSuchFileError)) ? "ENOENT" : "EIO"
            reply(nil, code + ": " + ns.localizedDescription)
        }

        switch cmd {
        case "ready":
            pageReady = true
            let p = pendingOpen
            pendingOpen = nil
            reply(["open": (p as Any?) ?? NSNull(), "version": appVersion], nil)

        case "read":
            guard let p = path else { reply(nil, "EINVAL: path"); return }
            do {
                let data = try Data(contentsOf: URL(fileURLWithPath: p))
                let text = String(data: data, encoding: .utf8) ?? String(decoding: data, as: UTF8.self)
                reply(["text": text, "mtime": mtime(p) ?? 0], nil)
            } catch { fail(error) }

        case "stat":
            guard let p = path else { reply(nil, "EINVAL: path"); return }
            if let m = mtime(p) { reply(["mtime": m], nil) } else { reply(NSNull(), nil) }

        case "write":
            guard let p = path, let text = a["text"] as? String else { reply(nil, "EINVAL: path/text"); return }
            do {
                try Data(text.utf8).write(to: URL(fileURLWithPath: p), options: .atomic)
                reply(["mtime": mtime(p) ?? 0], nil)
            } catch { fail(error) }

        case "copy":
            guard let p = path, let to = (a["to"] as? String).map({ ($0 as NSString).expandingTildeInPath }) else {
                reply(nil, "EINVAL: path/to"); return
            }
            do {
                if fm.fileExists(atPath: to) { try fm.removeItem(atPath: to) }
                try fm.copyItem(atPath: p, toPath: to)
                reply(true, nil)
            } catch { fail(error) }

        case "pickOpen":
            let panel = NSOpenPanel()
            panel.message = "Open a Markdown / Quarto file (.md, .qmd) or its history (.mdhist, .qmdhist)"
            panel.allowedContentTypes = AppDelegate.openTypes
            panel.allowsMultipleSelection = false
            if let dir = a["dir"] as? String { panel.directoryURL = URL(fileURLWithPath: dir, isDirectory: true) }
            panel.beginSheetModal(for: window) { r in
                reply(r == .OK ? ((panel.url?.path as Any?) ?? NSNull()) : NSNull(), nil)
            }

        case "pickSave":
            let panel = NSSavePanel()
            let qmd = (a["ext"] as? String) == "qmd"
            panel.message = qmd ? "Save the Quarto text (.qmd); its history is saved next to it as .qmdhist"
                                : "Save the text (.md or .qmd); its history is saved next to it as .mdhist / .qmdhist"
            panel.allowedContentTypes = qmd ? [AppDelegate.qmdType, AppDelegate.mdType] : [AppDelegate.mdType, AppDelegate.qmdType]
            panel.nameFieldStringValue = (a["name"] as? String) ?? "Untitled.md"
            if let dir = a["dir"] as? String { panel.directoryURL = URL(fileURLWithPath: dir, isDirectory: true) }
            panel.beginSheetModal(for: window) { r in
                reply(r == .OK ? ((panel.url?.path as Any?) ?? NSNull()) : NSNull(), nil)
            }

        case "state":
            let dirty = (a["dirty"] as? Bool) ?? false
            let p = a["path"] as? String
            docPath = p
            window.isDocumentEdited = dirty
            window.title = (a["title"] as? String) ?? "MDhist"
            window.representedURL = p.map { URL(fileURLWithPath: $0) }
            if let p = p { NSDocumentController.shared.noteNewRecentDocumentURL(URL(fileURLWithPath: p)) }
            reply(true, nil)

        case "reveal":
            guard let p = path else { reply(nil, "EINVAL: path"); return }
            NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: p)])
            reply(true, nil)

        default:
            reply(nil, "EINVAL: unknown command " + cmd)
        }
    }

    static let mdType = UTType(filenameExtension: "md") ?? .plainText
    static let qmdType = UTType(filenameExtension: "qmd") ?? UTType(exportedAs: "org.quarto.qmarkdown")
    static let openTypes: [UTType] = {
        var t: [UTType] = [mdType, qmdType]
        for e in ["markdown", "mdhist", "qmdhist", "txt"] { if let u = UTType(filenameExtension: e) { t.append(u) } }
        return t
    }()

    // ---------- zatvorenie s neuloženými zmenami ----------
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if allowClose || !pageReady { return true }
        confirmClose { ok in
            if ok { self.allowClose = true; self.window.close() }
        }
        return false
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if allowClose || !pageReady || window == nil || !window.isVisible { return .terminateNow }
        confirmClose { ok in
            if ok { self.allowClose = true }
            NSApp.reply(toApplicationShouldTerminate: ok)
        }
        return .terminateLater
    }

    // dokončí rozpísanú revíziu; pri neuložených zmenách sa opýta Save / Don't Save / Cancel
    func confirmClose(_ done: @escaping (Bool) -> Void) {
        if closing { done(false); return }
        closing = true
        callJS("MDhistApp.prepareClose()") { res in
            let st = res as? [String: Any]
            guard (st?["dirty"] as? Bool) == true else { self.closing = false; done(true); return }
            let alert = NSAlert()
            alert.messageText = "Do you want to save the changes made to “\((st?["name"] as? String) ?? "Untitled")”?"
            let ext = (st?["ext"] as? String) ?? "md"
            alert.informativeText = "The text (.\(ext)) and its history (.\(ext)hist) will be saved. Your changes will be lost if you don’t save them."
            alert.addButton(withTitle: "Save")
            alert.addButton(withTitle: "Cancel")
            alert.addButton(withTitle: "Don’t Save")
            alert.beginSheetModal(for: self.window) { r in
                switch r {
                case .alertFirstButtonReturn:
                    self.callJS("MDhistApp.command('save')") { ok in
                        self.closing = false
                        done((ok as? Bool) == true)
                    }
                case .alertThirdButtonReturn:
                    self.callJS("MDhistApp.discard()") { _ in self.closing = false; done(true) }
                default:
                    self.closing = false
                    done(false)
                }
            }
        }
    }

    // ---------- menu ----------
    @objc func menuNew(_ s: Any?) { command("new") }
    @objc func menuOpen(_ s: Any?) { command("open") }
    @objc func menuSave(_ s: Any?) { command("save") }
    @objc func menuSaveAs(_ s: Any?) { command("saveAs") }
    @objc func menuReveal(_ s: Any?) { command("reveal") }
    @objc func menuUndo(_ s: Any?) { command("undo") }
    @objc func menuRedo(_ s: Any?) { command("redo") }
    @objc func menuHist(_ s: Any?) { command("toggleHist") }
    @objc func menuDiff(_ s: Any?) { command("toggleDiff") }
    @objc func menuRw(_ s: Any?) { command("toggleRw") }
    @objc func menuHistFocus(_ s: Any?) { command("focusHistory") }
    @objc func menuWeb(_ s: Any?) {
        NSWorkspace.shared.open(URL(string: "https://github.com/radovargic/mdhist-editor-web")!)
    }

    func buildMenu() {
        let main = NSMenu()
        func item(_ title: String, _ action: Selector?, _ key: String = "", _ mods: NSEvent.ModifierFlags = .command) -> NSMenuItem {
            let it = NSMenuItem(title: title, action: action, keyEquivalent: key)
            it.keyEquivalentModifierMask = mods
            return it
        }
        func submenu(_ title: String, _ items: [NSMenuItem]) -> NSMenuItem {
            let m = NSMenu(title: title)
            items.forEach { m.addItem($0) }
            let it = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            it.submenu = m
            main.addItem(it)
            return it
        }

        _ = submenu("MDhist", [
            item("About MDhist", #selector(NSApplication.orderFrontStandardAboutPanel(_:))),
            .separator(),
            item("Hide MDhist", #selector(NSApplication.hide(_:)), "h"),
            item("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
            item("Show All", #selector(NSApplication.unhideAllApplications(_:))),
            .separator(),
            item("Quit MDhist", #selector(NSApplication.terminate(_:)), "q"),
        ])
        _ = submenu("File", [
            item("New", #selector(menuNew(_:)), "n"),
            item("Open…", #selector(menuOpen(_:)), "o"),
            .separator(),
            item("Close", #selector(NSWindow.performClose(_:)), "w"),
            item("Save", #selector(menuSave(_:)), "s"),
            item("Save As…", #selector(menuSaveAs(_:)), "s", [.command, .shift]),
            .separator(),
            item("Show in Finder", #selector(menuReveal(_:))),
        ])
        _ = submenu("Edit", [
            item("Undo", #selector(menuUndo(_:)), "z"),
            item("Redo", #selector(menuRedo(_:)), "z", [.command, .shift]),
            .separator(),
            item("Cut", #selector(NSText.cut(_:)), "x"),
            item("Copy", #selector(NSText.copy(_:)), "c"),
            item("Paste", #selector(NSText.paste(_:)), "v"),
            item("Select All", #selector(NSText.selectAll(_:)), "a"),
        ])
        _ = submenu("View", [
            item("History Bar", #selector(menuHist(_:)), "h", [.command, .shift]),
            item("Clean / Base Diff", #selector(menuDiff(_:)), "m", [.command, .shift]),
            item("View / R/W Mode", #selector(menuRw(_:))),
            item("Editor ⇄ History (Esc)", #selector(menuHistFocus(_:))),
            .separator(),
            item("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control]),
        ])
        let win = submenu("Window", [
            item("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
            item("Zoom", #selector(NSWindow.performZoom(_:))),
        ])
        _ = submenu("Help", [item("MDhist on GitHub", #selector(menuWeb(_:)))])
        NSApp.mainMenu = main
        NSApp.windowsMenu = win.submenu
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
