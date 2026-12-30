import Foundation
import CoreGraphics

/// Recorded coordinate metadata for a captured screenshot so subsequent `image_px` or `window_norm`
/// actions map accurately back to macOS global logical screen coordinates across Retina 2x displays
/// and `maxWidth`-downscaled screenshots.
public struct ScreenshotCoordinateSpace: Equatable, Sendable {
    public let screenshotId: String
    public let windowId: String
    public let windowBoundsLogical: Rect
    public let cropBoundsLogical: Rect?
    public let imageSizePx: ImageSize
    public let dpiScale: Double
    public let createdAt: Date

    public init(
        screenshotId: String,
        windowId: String,
        windowBoundsLogical: Rect,
        cropBoundsLogical: Rect? = nil,
        imageSizePx: ImageSize,
        dpiScale: Double,
        createdAt: Date = Date()
    ) {
        self.screenshotId = screenshotId
        self.windowId = windowId
        self.windowBoundsLogical = windowBoundsLogical
        self.cropBoundsLogical = cropBoundsLogical
        self.imageSizePx = imageSizePx
        self.dpiScale = dpiScale
        self.createdAt = createdAt
    }
}

public enum Geometry {
    /// Maps an `image_px` or `window_norm` point back to macOS global logical screen coordinates
    /// (origin top-left of primary display), eliminating Retina 2x and `maxWidth` resize drift.
    public static func mapPointToGlobalLogical(
        point: Point,
        space: ScreenshotCoordinateSpace
    ) throws -> CGPoint {
        guard point.x.isFinite && point.y.isFinite else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Point coordinates must be finite numbers.",
                retryable: false,
                windowId: space.windowId
            )
        }
        let bounds = space.windowBoundsLogical
        guard bounds.width > 0 && bounds.height > 0 else {
            throw DesktopCuaFailure(
                code: .windowNotFound,
                message: "Target window has zero logical bounds.",
                retryable: true,
                windowId: space.windowId
            )
        }

        switch point.space {
        case .imagePx:
            guard space.imageSizePx.width > 0 && space.imageSizePx.height > 0 else {
                throw DesktopCuaFailure(
                    code: .helperUnavailable,
                    message: "Recorded screenshot image dimensions are invalid.",
                    retryable: false,
                    windowId: space.windowId
                )
            }
            // When the screenshot was cropped, `image_px` coordinates refer to pixels inside the
            // cropped image (`cropBoundsLogical`), whereas `window_norm` always refers to full window.
            let activeBounds = space.cropBoundsLogical ?? bounds
            guard activeBounds.width > 0 && activeBounds.height > 0 else {
                throw DesktopCuaFailure(
                    code: .windowNotFound,
                    message: "Recorded screenshot crop bounds are empty.",
                    retryable: true,
                    windowId: space.windowId
                )
            }
            let clampedX = min(max(point.x, 0.0), Double(space.imageSizePx.width))
            let clampedY = min(max(point.y, 0.0), Double(space.imageSizePx.height))
            let relX = (clampedX / Double(space.imageSizePx.width)) * activeBounds.width
            let relY = (clampedY / Double(space.imageSizePx.height)) * activeBounds.height
            return CGPoint(x: activeBounds.x + relX, y: activeBounds.y + relY)

        case .windowNorm:
            let normX = min(max(point.x, 0.0), 1.0)
            let normY = min(max(point.y, 0.0), 1.0)
            let relX = normX * bounds.width
            let relY = normY * bounds.height
            return CGPoint(x: bounds.x + relX, y: bounds.y + relY)
        }
    }

    /// Resolves a `CropRect` (`window_norm` or `image_px`, supporting nested crops via `referenceSpace`)
    /// into both window-relative logical bounds and global screen logical bounds (`cropBoundsLogical`).
    public static func resolveCropRect(
        crop: CropRect,
        windowBoundsLogical: Rect,
        referenceSpace: ScreenshotCoordinateSpace? = nil,
        fallbackImageSizePx: ImageSize? = nil,
        windowId: String
    ) throws -> (relativeLogical: Rect, globalLogical: Rect) {
        guard crop.x.isFinite && crop.y.isFinite && crop.width.isFinite && crop.height.isFinite,
              crop.width > 0 && crop.height > 0 else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Crop coordinates must be finite numbers with positive width and height.",
                retryable: false,
                windowId: windowId
            )
        }
        guard windowBoundsLogical.width > 0 && windowBoundsLogical.height > 0 else {
            throw DesktopCuaFailure(
                code: .windowNotFound,
                message: "Target window has zero logical bounds.",
                retryable: true,
                windowId: windowId
            )
        }

        let rawMinX: Double
        let rawMinY: Double
        let rawMaxX: Double
        let rawMaxY: Double

        switch crop.space {
        case .windowNorm:
            rawMinX = crop.x * windowBoundsLogical.width
            rawMinY = crop.y * windowBoundsLogical.height
            rawMaxX = (crop.x + crop.width) * windowBoundsLogical.width
            rawMaxY = (crop.y + crop.height) * windowBoundsLogical.height

        case .imagePx:
            let refSpace: ScreenshotCoordinateSpace
            if let recorded = referenceSpace {
                refSpace = recorded
            } else if let fallbackSize = fallbackImageSizePx, fallbackSize.width > 0, fallbackSize.height > 0 {
                refSpace = ScreenshotCoordinateSpace(
                    screenshotId: crop.screenshotId ?? "fallback",
                    windowId: windowId,
                    windowBoundsLogical: windowBoundsLogical,
                    imageSizePx: fallbackSize,
                    dpiScale: 1.0
                )
            } else {
                throw DesktopCuaFailure(
                    code: .helperUnavailable,
                    message: "image_px crop requires screenshotId or known image dimensions.",
                    retryable: false,
                    windowId: windowId
                )
            }
            let p0 = try mapPointToGlobalLogical(
                point: Point(x: crop.x, y: crop.y, space: .imagePx, screenshotId: crop.screenshotId),
                space: refSpace
            )
            let p1 = try mapPointToGlobalLogical(
                point: Point(
                    x: crop.x + crop.width,
                    y: crop.y + crop.height,
                    space: .imagePx,
                    screenshotId: crop.screenshotId
                ),
                space: refSpace
            )
            rawMinX = Double(p0.x) - windowBoundsLogical.x
            rawMinY = Double(p0.y) - windowBoundsLogical.y
            rawMaxX = Double(p1.x) - windowBoundsLogical.x
            rawMaxY = Double(p1.y) - windowBoundsLogical.y
        }

        let clampedMinX = min(max(rawMinX, 0.0), windowBoundsLogical.width)
        let clampedMinY = min(max(rawMinY, 0.0), windowBoundsLogical.height)
        let clampedMaxX = min(max(rawMaxX, 0.0), windowBoundsLogical.width)
        let clampedMaxY = min(max(rawMaxY, 0.0), windowBoundsLogical.height)
        let relW = clampedMaxX - clampedMinX
        let relH = clampedMaxY - clampedMinY

        guard relW >= 1.0 && relH >= 1.0 else {
            throw DesktopCuaFailure(
                code: .helperUnavailable,
                message: "Resolved crop region falls outside target window bounds or is smaller than 1pt.",
                retryable: false,
                windowId: windowId
            )
        }

        let relRect = Rect(x: clampedMinX, y: clampedMinY, width: relW, height: relH)
        let globalRect = Rect(
            x: windowBoundsLogical.x + clampedMinX,
            y: windowBoundsLogical.y + clampedMinY,
            width: relW,
            height: relH
        )
        return (relRect, globalRect)
    }

    /// Maps a window-relative logical rectangle into top-left pixel coordinates inside a target bitmap.
    public static func windowRelativeLogicalToImagePx(
        rect: Rect,
        windowBoundsLogical: Rect,
        imageSizePx: ImageSize
    ) -> Rect? {
        guard windowBoundsLogical.width > 0,
              windowBoundsLogical.height > 0,
              imageSizePx.width > 0,
              imageSizePx.height > 0 else {
            return nil
        }

        let scaleX = Double(imageSizePx.width) / windowBoundsLogical.width
        let scaleY = Double(imageSizePx.height) / windowBoundsLogical.height

        let minX = max(0.0, rect.x * scaleX)
        let minY = max(0.0, rect.y * scaleY)
        let maxX = min(Double(imageSizePx.width), (rect.x + rect.width) * scaleX)
        let maxY = min(Double(imageSizePx.height), (rect.y + rect.height) * scaleY)

        let clippedW = maxX - minX
        let clippedH = maxY - minY
        guard clippedW > 0.5 && clippedH > 0.5 else {
            return nil
        }
        return Rect(x: minX, y: minY, width: clippedW, height: clippedH)
    }

    /// Converts a top-left pixel rectangle into CoreGraphics bottom-left `CGContext` coordinates.
    public static func topLeftPxToCGContextRect(_ rect: Rect, imageHeightPx: Int) -> CGRect {
        let cgY = Double(imageHeightPx) - rect.y - rect.height
        return CGRect(x: rect.x, y: cgY, width: rect.width, height: rect.height)
    }

    /// Computes the intersection of `otherBounds` with `targetBounds` (both in global logical coords)
    /// and returns it in target-window-relative logical coordinates (or `nil` if disjoint).
    public static func overlappingWindowRectInTargetWindow(
        targetBounds: Rect,
        otherBounds: Rect
    ) -> Rect? {
        let interMinX = max(targetBounds.x, otherBounds.x)
        let interMinY = max(targetBounds.y, otherBounds.y)
        let interMaxX = min(targetBounds.x + targetBounds.width, otherBounds.x + otherBounds.width)
        let interMaxY = min(targetBounds.y + targetBounds.height, otherBounds.y + otherBounds.height)

        let width = interMaxX - interMinX
        let height = interMaxY - interMinY
        guard width > 0.5 && height > 0.5 else {
            return nil
        }
        return Rect(
            x: interMinX - targetBounds.x,
            y: interMinY - targetBounds.y,
            width: width,
            height: height
        )
    }
}
