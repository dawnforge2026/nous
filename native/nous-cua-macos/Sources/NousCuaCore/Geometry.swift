import Foundation
import CoreGraphics

/// Recorded coordinate metadata for a captured screenshot so subsequent `image_px` or `window_norm`
/// actions map accurately back to macOS global logical screen coordinates across Retina 2x displays
/// and `maxWidth`-downscaled screenshots.
public struct ScreenshotCoordinateSpace: Equatable, Sendable {
    public let screenshotId: String
    public let windowId: String
    public let windowBoundsLogical: Rect
    public let imageSizePx: ImageSize
    public let dpiScale: Double
    public let createdAt: Date

    public init(
        screenshotId: String,
        windowId: String,
        windowBoundsLogical: Rect,
        imageSizePx: ImageSize,
        dpiScale: Double,
        createdAt: Date = Date()
    ) {
        self.screenshotId = screenshotId
        self.windowId = windowId
        self.windowBoundsLogical = windowBoundsLogical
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
            let clampedX = min(max(point.x, 0.0), Double(space.imageSizePx.width))
            let clampedY = min(max(point.y, 0.0), Double(space.imageSizePx.height))
            let relX = (clampedX / Double(space.imageSizePx.width)) * bounds.width
            let relY = (clampedY / Double(space.imageSizePx.height)) * bounds.height
            return CGPoint(x: bounds.x + relX, y: bounds.y + relY)

        case .windowNorm:
            let normX = min(max(point.x, 0.0), 1.0)
            let normY = min(max(point.y, 0.0), 1.0)
            let relX = normX * bounds.width
            let relY = normY * bounds.height
            return CGPoint(x: bounds.x + relX, y: bounds.y + relY)
        }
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
