// Nakreslí ikonu MDhist (modrý štvorec „MD hist“, rovnaká ako v artefakte) do PNG 1024×1024.
// Použitie: swift make_icon.swift vystup.png
import AppKit

let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "icon_1024.png"
let S: CGFloat = 1024
let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(S), pixelsHigh: Int(S), bitsPerSample: 8,
                           samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
                           bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)

// macOS mriežka ikon: telo 824 px, okraj 100 px
let body = NSRect(x: 100, y: 100, width: 824, height: 824)
let path = NSBezierPath(roundedRect: body, xRadius: 185, yRadius: 185)
NSGradient(starting: NSColor(srgbRed: 0x3b / 255, green: 0x6f / 255, blue: 0xc6 / 255, alpha: 1),
           ending: NSColor(srgbRed: 0x24 / 255, green: 0x4c / 255, blue: 0x93 / 255, alpha: 1))!
    .draw(in: path, angle: -90)

func draw(_ s: String, size: CGFloat, weight: NSFont.Weight, alpha: CGFloat, centerY: CGFloat) {
    let font = NSFont.monospacedSystemFont(ofSize: size, weight: weight)
    let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: NSColor(white: 1, alpha: alpha)]
    let a = NSAttributedString(string: s, attributes: attrs)
    let sz = a.size()
    a.draw(at: NSPoint(x: (S - sz.width) / 2, y: centerY - sz.height / 2))
}
draw("MD", size: 340, weight: .bold, alpha: 1, centerY: 575)
draw("hist", size: 150, weight: .regular, alpha: 0.75, centerY: 315)

NSGraphicsContext.restoreGraphicsState()
try! rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: out))
