import Foundation
import CoreGraphics
import CoreText
import ImageIO
import UniformTypeIdentifiers

public struct AnnotationBox: Equatable, Sendable {
    public let ref: String
    public let rectLogical: Rect

    public init(ref: String, rectLogical: Rect) {
        self.ref = ref
        self.rectLogical = rectLogical
    }
}

public struct ProcessedScreenshot: Sendable {
    public let data: Data
    public let mimeType: String
    public let imageSizePx: ImageSize
    public let redactedRegionsCount: Int

    public init(
        data: Data,
        mimeType: String,
        imageSizePx: ImageSize,
        redactedRegionsCount: Int
    ) {
        self.data = data
        self.mimeType = mimeType
        self.imageSizePx = imageSizePx
        self.redactedRegionsCount = redactedRegionsCount
    }
}

public enum PasswordRedactor {
    /// Returns `true` when an A11y node represents a secure/password input control.
    public static func isPasswordNode(_ node: A11yNode) -> Bool {
        if node.isPassword == true {
            return true
        }
        let lowerRole = node.role.lowercased()
        return lowerRole == "secure_text_field" || lowerRole == "axsecuretextfield"
    }

    /// Recursively scrubs password field values to `[REDACTED_PASSWORD]`, counts redacted fields,
    /// and collects their window-relative logical bounds for bitmap-level redaction.
    public static func redactTree(
        _ nodes: [A11yNode]
    ) -> (nodes: [A11yNode], redactedPasswordCount: Int, passwordRects: [Rect]) {
        var count = 0
        var rects: [Rect] = []

        func walk(_ list: [A11yNode]) -> [A11yNode] {
            list.map { original in
                var node = original
                if isPasswordNode(node) {
                    node.isPassword = true
                    node.value = desktopCuaPasswordRedacted
                    count += 1
                    if let bounds = node.bounds, bounds.width > 0 && bounds.height > 0 {
                        rects.append(bounds)
                    }
                }
                if let children = node.children {
                    node.children = walk(children)
                }
                return node
            }
        }

        let redactedNodes = walk(nodes)
        return (redactedNodes, count, rects)
    }

    /// Collects interactive annotation boxes from a snapshot tree.
    public static func extractAnnotations(from nodes: [A11yNode], maxBoxes: Int = 200) -> [AnnotationBox] {
        var boxes: [AnnotationBox] = []
        let flat = SnapshotCache.flattenNodes(nodes)
        for node in flat {
            if boxes.count >= maxBoxes { break }
            guard node.interactive == true,
                  let bounds = node.bounds,
                  bounds.width >= 2,
                  bounds.height >= 2 else {
                continue
            }
            boxes.append(AnnotationBox(ref: node.ref, rectLogical: bounds))
        }
        return boxes
    }

    /// Processes a captured `CGImage` headlessly via CoreGraphics + ImageIO:
    /// 1. Draws opaque `[REDACTED]` masks over all password rects & overlapping hard-denylisted windows
    ///    strictly BEFORE optional `@uN` annotation boxes, region crop, downscale, or encoding.
    /// 2. Optionally draws `@uN` bounding boxes + tags when `annotated == true`.
    /// 3. Optionally slices the already-redacted image to `cropRelLogical` (region zoom).
    /// 4. Resizes proportionally when `maxWidth` is provided and smaller than working width.
    /// 5. Encodes to JPEG or PNG via `CGImageDestination`, enforcing `<= 512 KiB` progressive
    ///    JPEG compaction when `inlineImage == true` (default) or 4 MiB ceiling otherwise.
    public static func processScreenshot(
        cgImage: CGImage,
        windowBoundsLogical: Rect,
        redactionRectsLogical: [Rect],
        annotations: [AnnotationBox] = [],
        annotated: Bool = false,
        format: DesktopCuaScreenshotFormat = .jpeg,
        quality: Int = 82,
        maxWidth: Int? = nil,
        cropRelLogical: Rect? = nil,
        inlineImage: Bool = true
    ) throws -> ProcessedScreenshot {
        let srcWidth = cgImage.width
        let srcHeight = cgImage.height
        guard srcWidth > 0 && srcHeight > 0 else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Captured screenshot image has invalid dimensions.",
                retryable: true
            )
        }

        // When no crop is requested, resize directly during initial draw; when cropping,
        // keep full native source resolution for redaction & crop so zoomed region stays crisp.
        let canvasWidth: Int
        let canvasHeight: Int
        if cropRelLogical == nil, let requestedMaxWidth = maxWidth {
            let clampedMax = min(max(requestedMaxWidth, 320), 1920)
            if srcWidth > clampedMax {
                let ratio = Double(clampedMax) / Double(srcWidth)
                canvasWidth = clampedMax
                canvasHeight = max(1, Int((Double(srcHeight) * ratio).rounded()))
            } else {
                canvasWidth = srcWidth
                canvasHeight = srcHeight
            }
        } else {
            canvasWidth = srcWidth
            canvasHeight = srcHeight
        }

        let canvasSize = ImageSize(width: canvasWidth, height: canvasHeight)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue

        guard let context = CGContext(
            data: nil,
            width: canvasWidth,
            height: canvasHeight,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Failed to allocate CoreGraphics bitmap context for screenshot redaction.",
                retryable: true
            )
        }

        context.interpolationQuality = .high
        context.draw(cgImage, in: CGRect(x: 0, y: 0, width: canvasWidth, height: canvasHeight))

        // Step 1 (CRITICAL SECURITY ORDER): Draw opaque [REDACTED] masks BEFORE annotations, crop & encoding.
        var redactedCount = 0
        let maskFillColor = CGColor(red: 0.07, green: 0.07, blue: 0.09, alpha: 1.0)
        let maskStrokeColor = CGColor(red: 0.85, green: 0.18, blue: 0.18, alpha: 1.0)
        let whiteColor = CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 1.0)

        for logicalRect in redactionRectsLogical {
            guard let pxRect = Geometry.windowRelativeLogicalToImagePx(
                rect: logicalRect,
                windowBoundsLogical: windowBoundsLogical,
                imageSizePx: canvasSize
            ) else {
                continue
            }
            let cgRect = Geometry.topLeftPxToCGContextRect(pxRect, imageHeightPx: canvasHeight)
            context.saveGState()
            context.setFillColor(maskFillColor)
            context.fill(cgRect)
            context.setStrokeColor(maskStrokeColor)
            context.setLineWidth(1.5)
            context.stroke(cgRect.insetBy(dx: 0.75, dy: 0.75))

            if cgRect.width >= 36 && cgRect.height >= 12 {
                let fontSize: CGFloat = min(12.0, max(8.0, cgRect.height * 0.45))
                drawCenteredLabel(
                    "[REDACTED]",
                    in: cgRect,
                    fontSize: fontSize,
                    textColor: whiteColor,
                    context: context
                )
            }
            context.restoreGState()
            redactedCount += 1
        }

        // Step 2: Optional @uN interactive element annotation overlay.
        if annotated {
            let boxStrokeColor = CGColor(red: 0.96, green: 0.45, blue: 0.08, alpha: 0.92)
            let badgeFillColor = CGColor(red: 0.96, green: 0.45, blue: 0.08, alpha: 0.95)

            for box in annotations {
                guard let pxRect = Geometry.windowRelativeLogicalToImagePx(
                    rect: box.rectLogical,
                    windowBoundsLogical: windowBoundsLogical,
                    imageSizePx: canvasSize
                ) else {
                    continue
                }
                let cgRect = Geometry.topLeftPxToCGContextRect(pxRect, imageHeightPx: canvasHeight)
                context.saveGState()
                context.setStrokeColor(boxStrokeColor)
                context.setLineWidth(1.5)
                context.stroke(cgRect)

                let badgeWidth: CGFloat = max(24.0, CGFloat(box.ref.count) * 6.5 + 8.0)
                let badgeHeight: CGFloat = 14.0
                let maxBadgeX: CGFloat = max(0.0, CGFloat(canvasWidth) - badgeWidth)
                let maxBadgeY: CGFloat = max(0.0, CGFloat(canvasHeight) - badgeHeight)
                let badgeX: CGFloat = min(max(0.0, cgRect.minX), maxBadgeX)
                let badgeY: CGFloat = min(max(0.0, cgRect.maxY - badgeHeight), maxBadgeY)
                let badgeRect = CGRect(x: badgeX, y: badgeY, width: badgeWidth, height: badgeHeight)
                context.setFillColor(badgeFillColor)
                context.fill(badgeRect)
                drawCenteredLabel(
                    box.ref,
                    in: badgeRect,
                    fontSize: 9.5,
                    textColor: whiteColor,
                    context: context
                )
                context.restoreGState()
            }
        }

        guard var workingImage = context.makeImage() else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Failed to finalize redacted CGImage.",
                retryable: true
            )
        }

        // Step 3: Optional region crop (strictly AFTER password bitmap redaction).
        if let cropRect = cropRelLogical {
            guard let cropPx = Geometry.windowRelativeLogicalToImagePx(
                rect: cropRect,
                windowBoundsLogical: windowBoundsLogical,
                imageSizePx: canvasSize
            ) else {
                throw DesktopCuaFailure(
                    code: .helperUnavailable,
                    message: "Crop region maps to zero pixels.",
                    retryable: false
                )
            }
            let cropX = max(0, min(canvasWidth - 1, Int(cropPx.x.rounded(.down))))
            let cropY = max(0, min(canvasHeight - 1, Int(cropPx.y.rounded(.down))))
            let cropW = max(1, min(canvasWidth - cropX, Int(cropPx.width.rounded(.up))))
            let cropH = max(1, min(canvasHeight - cropY, Int(cropPx.height.rounded(.up))))
            let topLeftCropRect = CGRect(x: cropX, y: cropY, width: cropW, height: cropH)
            guard let sliced = workingImage.cropping(to: topLeftCropRect) else {
                throw DesktopCuaFailure(
                    code: .helperUnavailable,
                    message: "Failed to crop redacted screenshot bitmap.",
                    retryable: true
                )
            }
            workingImage = sliced

            if let requestedMaxWidth = maxWidth {
                let clampedMax = min(max(requestedMaxWidth, 320), 1920)
                if workingImage.width > clampedMax {
                    let ratio = Double(clampedMax) / Double(workingImage.width)
                    let scaledH = max(1, Int((Double(workingImage.height) * ratio).rounded()))
                    workingImage = try resizeCGImage(workingImage, width: clampedMax, height: scaledH)
                }
            }
        }

        // Step 4: Encode via ImageIO CGImageDestination with progressive <=512 KiB inline JPEG compaction.
        let clampedQuality = min(max(quality, 30), 95)
        let targetMaxBytes = (format == .jpeg && inlineImage)
            ? desktopCuaInlineImageMaxBytes
            : desktopCuaMaxPayloadBytes
        let (encodedData, finalSize) = try encodeImage(
            workingImage,
            format: format,
            quality: clampedQuality,
            targetMaxBytes: targetMaxBytes
        )

        let mimeType = (format == .png) ? "image/png" : "image/jpeg"
        return ProcessedScreenshot(
            data: encodedData,
            mimeType: mimeType,
            imageSizePx: finalSize,
            redactedRegionsCount: redactedCount
        )
    }

    private static func resizeCGImage(_ image: CGImage, width: Int, height: Int) throws -> CGImage {
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue
        guard let ctx = CGContext(
            data: nil,
            width: max(1, width),
            height: max(1, height),
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Failed to allocate CoreGraphics bitmap context for resize.",
                retryable: true
            )
        }
        ctx.interpolationQuality = .high
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: max(1, width), height: max(1, height)))
        guard let resized = ctx.makeImage() else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Failed to produce resized CGImage.",
                retryable: true
            )
        }
        return resized
    }

    private static func drawCenteredLabel(
        _ text: String,
        in rect: CGRect,
        fontSize: CGFloat,
        textColor: CGColor,
        context: CGContext
    ) {
        let font = CTFontCreateWithName("Helvetica-Bold" as CFString, fontSize, nil)
        let attributes: [CFString: Any] = [
            kCTFontAttributeName: font,
            kCTForegroundColorAttributeName: textColor
        ]
        guard let attrString = CFAttributedStringCreate(nil, text as CFString, attributes as CFDictionary) else {
            return
        }
        let line = CTLineCreateWithAttributedString(attrString)
        let textBounds = CTLineGetImageBounds(line, context)
        let x = rect.midX - textBounds.width / 2.0 - textBounds.minX
        let y = rect.midY - textBounds.height / 2.0 - textBounds.minY
        context.textMatrix = .identity
        context.textPosition = CGPoint(x: x, y: y)
        CTLineDraw(line, context)
    }

    private static func encodeImage(
        _ image: CGImage,
        format: DesktopCuaScreenshotFormat,
        quality: Int,
        targetMaxBytes: Int = desktopCuaMaxPayloadBytes
    ) throws -> (Data, ImageSize) {
        if format == .png {
            let data = try encodeSinglePass(image, uti: UTType.png.identifier, quality: nil)
            if data.count <= desktopCuaMaxPayloadBytes {
                return (data, ImageSize(width: image.width, height: image.height))
            }
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Encoded PNG screenshot exceeds 4 MiB limit (\(data.count) bytes); request jpeg or smaller maxWidth.",
                retryable: false
            )
        }

        let ceiling = max(1, min(targetMaxBytes, desktopCuaMaxPayloadBytes))
        let qualitySteps = [quality, min(quality, 70), min(quality, 55), min(quality, 42), 30]
        var lastData = Data()
        var lastSize = ImageSize(width: image.width, height: image.height)

        var seenQ = Set<Int>()
        for q in qualitySteps where seenQ.insert(q).inserted {
            let data = try encodeSinglePass(image, uti: UTType.jpeg.identifier, quality: Double(q) / 100.0)
            lastData = data
            if data.count <= ceiling {
                return (data, lastSize)
            }
        }

        // If still larger than the inline budget (e.g. dense 1920px image > 512 KiB),
        // progressively downscale dimensions while staying >= 320px wide.
        if ceiling < desktopCuaMaxPayloadBytes && image.width > 320 {
            let scaleSteps: [Double] = [0.8, 0.65, 0.5, 0.35]
            for factor in scaleSteps {
                let nextW = max(320, Int((Double(image.width) * factor).rounded()))
                if nextW >= lastSize.width { continue }
                let nextH = max(1, Int((Double(image.height) * Double(nextW) / Double(image.width)).rounded()))
                let scaled = try resizeCGImage(image, width: nextW, height: nextH)
                lastSize = ImageSize(width: scaled.width, height: scaled.height)
                for q in [min(quality, 60), 42, 30] {
                    let data = try encodeSinglePass(scaled, uti: UTType.jpeg.identifier, quality: Double(q) / 100.0)
                    lastData = data
                    if data.count <= ceiling {
                        return (data, lastSize)
                    }
                }
                if nextW == 320 { break }
            }
        }

        if lastData.count <= desktopCuaMaxPayloadBytes {
            return (lastData, lastSize)
        }
        throw DesktopCuaFailure(
            code: .helperUnavailable,
            message: "Encoded JPEG screenshot exceeds 4 MiB limit (\(lastData.count) bytes); request smaller maxWidth.",
            retryable: false
        )
    }

    private static func encodeSinglePass(
        _ image: CGImage,
        uti: String,
        quality: Double?
    ) throws -> Data {
        guard let mutableData = CFDataCreateMutable(nil, 0),
              let destination = CGImageDestinationCreateWithData(mutableData, uti as CFString, 1, nil) else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Failed to create CGImageDestination for \(uti).",
                retryable: true
            )
        }

        if let quality = quality {
            let properties: [CFString: Any] = [
                kCGImageDestinationLossyCompressionQuality: quality
            ]
            CGImageDestinationAddImage(destination, image, properties as CFDictionary)
        } else {
            CGImageDestinationAddImage(destination, image, nil)
        }

        guard CGImageDestinationFinalize(destination) else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Failed to finalize encoded screenshot image.",
                retryable: true
            )
        }
        return mutableData as Data
    }
}
