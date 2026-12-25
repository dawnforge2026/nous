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
    /// 1. Resizes proportionally when `maxWidth` is provided and smaller than source width.
    /// 2. Draws opaque `[REDACTED]` masks over all password rects & overlapping hard-denylisted windows
    ///    BEFORE any `@uN` annotation boxes or image encoding.
    /// 3. Optionally draws `@uN` bounding boxes + tags when `annotated == true`.
    /// 4. Encodes to JPEG or PNG via `CGImageDestination`, respecting the 4 MiB payload ceiling.
    public static func processScreenshot(
        cgImage: CGImage,
        windowBoundsLogical: Rect,
        redactionRectsLogical: [Rect],
        annotations: [AnnotationBox] = [],
        annotated: Bool = false,
        format: DesktopCuaScreenshotFormat = .jpeg,
        quality: Int = 82,
        maxWidth: Int? = nil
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

        let targetWidth: Int
        let targetHeight: Int
        if let requestedMaxWidth = maxWidth {
            let clampedMax = min(max(requestedMaxWidth, 320), 1920)
            if srcWidth > clampedMax {
                let ratio = Double(clampedMax) / Double(srcWidth)
                targetWidth = clampedMax
                targetHeight = max(1, Int((Double(srcHeight) * ratio).rounded()))
            } else {
                targetWidth = srcWidth
                targetHeight = srcHeight
            }
        } else {
            targetWidth = srcWidth
            targetHeight = srcHeight
        }

        let imageSize = ImageSize(width: targetWidth, height: targetHeight)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue

        guard let context = CGContext(
            data: nil,
            width: targetWidth,
            height: targetHeight,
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
        context.draw(cgImage, in: CGRect(x: 0, y: 0, width: targetWidth, height: targetHeight))

        // Step 1 (CRITICAL SECURITY ORDER): Draw opaque [REDACTED] masks BEFORE annotations & encoding.
        var redactedCount = 0
        let maskFillColor = CGColor(red: 0.07, green: 0.07, blue: 0.09, alpha: 1.0)
        let maskStrokeColor = CGColor(red: 0.85, green: 0.18, blue: 0.18, alpha: 1.0)
        let whiteColor = CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 1.0)

        for logicalRect in redactionRectsLogical {
            guard let pxRect = Geometry.windowRelativeLogicalToImagePx(
                rect: logicalRect,
                windowBoundsLogical: windowBoundsLogical,
                imageSizePx: imageSize
            ) else {
                continue
            }
            let cgRect = Geometry.topLeftPxToCGContextRect(pxRect, imageHeightPx: targetHeight)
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
                    imageSizePx: imageSize
                ) else {
                    continue
                }
                let cgRect = Geometry.topLeftPxToCGContextRect(pxRect, imageHeightPx: targetHeight)
                context.saveGState()
                context.setStrokeColor(boxStrokeColor)
                context.setLineWidth(1.5)
                context.stroke(cgRect)

                let badgeWidth: CGFloat = max(24.0, CGFloat(box.ref.count) * 6.5 + 8.0)
                let badgeHeight: CGFloat = 14.0
                let maxBadgeX: CGFloat = max(0.0, CGFloat(targetWidth) - badgeWidth)
                let maxBadgeY: CGFloat = max(0.0, CGFloat(targetHeight) - badgeHeight)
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

        guard let finalImage = context.makeImage() else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Failed to finalize redacted CGImage.",
                retryable: true
            )
        }

        // Step 3: Encode via ImageIO CGImageDestination with 4 MiB ceiling protection.
        let clampedQuality = min(max(quality, 30), 95)
        let encodedData = try encodeImage(
            finalImage,
            format: format,
            quality: clampedQuality
        )

        let mimeType = (format == .png) ? "image/png" : "image/jpeg"
        return ProcessedScreenshot(
            data: encodedData,
            mimeType: mimeType,
            imageSizePx: imageSize,
            redactedRegionsCount: redactedCount
        )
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
        quality: Int
    ) throws -> Data {
        if format == .png {
            let data = try encodeSinglePass(image, uti: UTType.png.identifier, quality: nil)
            if data.count <= desktopCuaMaxPayloadBytes {
                return data
            }
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Encoded PNG screenshot exceeds 4 MiB limit (\(data.count) bytes); request jpeg or smaller maxWidth.",
                retryable: false
            )
        }

        let candidates = [quality, min(quality, 60), min(quality, 40), 30]
        var lastSize = 0
        for q in candidates {
            let data = try encodeSinglePass(image, uti: UTType.jpeg.identifier, quality: Double(q) / 100.0)
            lastSize = data.count
            if data.count <= desktopCuaMaxPayloadBytes {
                return data
            }
        }
        throw DesktopCuaFailure(
            code: .helperUnavailable,
            message: "Encoded JPEG screenshot exceeds 4 MiB limit (\(lastSize) bytes); request smaller maxWidth.",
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
