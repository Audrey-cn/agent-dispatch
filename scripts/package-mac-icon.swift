// Run from the repository root on macOS to export the desktop and web icons.
import AppKit

let base = URL(fileURLWithPath: "apps/desktop/branding", isDirectory: true)
let master = base.appendingPathComponent("source/Dispatch.png")
let source = NSBitmapImageRep(data: try Data(contentsOf: master))!

// Some transparent PNGs encode a solid plate at alpha 252. macOS can then
// shrink the whole tile into a white backing. Snap near-opaque source alpha
// before resampling so edge coverage remains antialiased at every size.
precondition(source.bitsPerSample == 8 && source.samplesPerPixel == 4 && !source.isPlanar)
precondition(source.bitmapFormat.contains(.alphaNonpremultiplied) && !source.bitmapFormat.contains(.alphaFirst))
for row in 0..<source.pixelsHigh {
    let bytes = source.bitmapData!.advanced(by: row * source.bytesPerRow)
    for a in stride(from: 3, to: source.pixelsWide * 4, by: 4) where bytes[a] >= 248 {
        bytes[a] = 255
    }
}

// Measure the solid plate along its axes. Counting the transparent canvas as
// part of the artwork would give the Dock a second, unintended set of margins.
func span(_ length: Int, alpha: (Int) -> CGFloat) -> Range<Int> {
    let solid = (0..<length).filter { alpha($0) >= 0.5 }
    guard let first = solid.first, let last = solid.last, last - first + 1 == solid.count else {
        fatalError("Expected a continuous opaque icon plate")
    }
    return first..<(last + 1)
}
let x = span(source.pixelsWide) { source.colorAt(x: $0, y: source.pixelsHigh / 2)!.alphaComponent }
let y = span(source.pixelsHigh) { source.colorAt(x: source.pixelsWide / 2, y: $0)!.alphaComponent }
precondition(abs(x.count - y.count) <= 4 && min(x.count, y.count) >= 1024)
let plate = CGRect(x: x.lowerBound, y: y.lowerBound, width: x.count, height: y.count)
// Use the same continuous corners as the V2 proof. The raster master has
// stray pixels outside the plate, so never resample its outer fringe.
let artwork = source.cgImage!.cropping(to: plate.insetBy(dx: 5, dy: 5))!
let outline = CGMutablePath()
outline.move(to: CGPoint(x: 0.32, y: 0))
for quadrant in 0..<4 {
    let rotation = CGAffineTransform(translationX: 0.5, y: 0.5)
        .rotated(by: CGFloat(quadrant) * .pi / 2)
        .translatedBy(x: -0.5, y: -0.5)
    func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: x, y: y).applying(rotation) }
    outline.addLine(to: point(0.68, 0))
    outline.addCurve(to: point(0.92, 0.08), control1: point(0.80, 0), control2: point(0.85, 0.018))
    outline.addCurve(to: point(1, 0.32), control1: point(0.982, 0.15), control2: point(1, 0.20))
}
outline.closeSubpath()

func raster(_ px: Int, draw: (NSGraphicsContext) -> Void) -> NSBitmapImageRep {
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px,
        bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
        colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    let ctx = NSGraphicsContext(bitmapImageRep: bitmap)!
    ctx.imageInterpolation = .high
    draw(ctx)
    return bitmap
}

func png(_ px: Int, dock: Bool = false) -> Data {
    let inset = dock ? Int((Double(px) * 100 / 1024).rounded()) : 0
    let side = px - 2 * inset
    let bitmap = raster(px) { context in
        let cg = context.cgContext
        cg.translateBy(x: CGFloat(inset), y: CGFloat(inset))
        cg.scaleBy(x: CGFloat(side), y: CGFloat(side))
        cg.addPath(outline)
        cg.clip()
        cg.draw(artwork, in: CGRect(x: 0, y: 0, width: 1, height: 1))
    }
    precondition(bitmap.colorAt(x: 0, y: 0)!.alphaComponent < 0.02)
    precondition(span(px) { bitmap.colorAt(x: $0, y: px / 2)!.alphaComponent } == inset..<(px - inset))
    return bitmap.representation(using: .png, properties: [:])!
}

let set = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".iconset")
try FileManager.default.createDirectory(at: set, withIntermediateDirectories: true)
defer { try? FileManager.default.removeItem(at: set) }
for size in [16, 32, 128, 256, 512] {
    for scale in [1, 2] {
        let px = size * scale
        let name = "icon_\(size)x\(size)" + (scale == 2 ? "@2x" : "") + ".png"
        let data = png(px, dock: true)
        try data.write(to: set.appendingPathComponent(name))
        if size == 256 && scale == 2 {
            try data.write(to: base.appendingPathComponent("DispatchDock.png"))
        }
    }
}
let tool = Process()
tool.executableURL = URL(fileURLWithPath: "/usr/bin/iconutil")
tool.arguments = ["-c", "icns", "-o", base.appendingPathComponent("icon.icns").path, set.path]
try tool.run()
tool.waitUntilExit()
guard tool.terminationStatus == 0 else { exit(tool.terminationStatus) }

try png(512).write(to: base.appendingPathComponent("icon.png"))
let ui = URL(fileURLWithPath: "packages/ui/public/assets/dispatch.png")
try png(128).write(to: ui)

// ICO directory entries point to PNG frames. Width/height zero encodes 256.
let sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256]
var ico = Data([0, 0, 1, 0, UInt8(sizes.count), 0])
var frames = Data()
for size in sizes {
    let data = png(size)
    let dimension = UInt8(size % 256)
    ico.append(contentsOf: [dimension, dimension, 0, 0, 1, 0, 32, 0])
    for value in [data.count, 6 + 16 * sizes.count + frames.count] {
        withUnsafeBytes(of: UInt32(value).littleEndian) { ico.append(contentsOf: $0) }
    }
    frames.append(data)
}
ico.append(frames)
try ico.write(to: base.appendingPathComponent("icon.ico"))

// AppKit tints the single-colour status item for each menu bar appearance.
let template = NSImage(contentsOf: base.appendingPathComponent("DispatchTemplate.svg"))!
for (name, size) in [("DispatchTemplate.png", 18), ("DispatchTemplate@2x.png", 36)] {
    let bitmap = raster(size) { context in
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = context
        template.draw(in: NSRect(x: 0, y: 0, width: size, height: size))
        NSGraphicsContext.restoreGraphicsState()
    }
    precondition(bitmap.colorAt(x: size / 4, y: size / 3)!.alphaComponent > 0.5)
    try bitmap.representation(using: .png, properties: [:])!.write(to: base.appendingPathComponent(name))
}
