import Foundation

/// Deep link route parsed from `nous://open?hub=<id>&session=<sid>&kind=<kind>`.
public struct DeepLinkRoute: Sendable, Equatable {
    public let hubId: String?
    public let sessionId: String?
    public let kind: String?

    public init(hubId: String?, sessionId: String?, kind: String?) {
        self.hubId = hubId
        self.sessionId = sessionId
        self.kind = kind
    }

    public static func parse(_ url: URL) -> DeepLinkRoute? {
        guard let scheme = url.scheme?.lowercased(), scheme == "nous" else {
            return nil
        }
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return nil
        }
        let host = (components.host ?? "").lowercased()
        let path = components.path.lowercased()
        guard host == "open" || path == "/open" else {
            return nil
        }
        let items = components.queryItems ?? []
        func value(_ name: String) -> String? {
            let v = items.first(where: { $0.name == name })?.value?.trimmingCharacters(in: .whitespacesAndNewlines)
            return (v?.isEmpty == false) ? v : nil
        }
        let hubId = value("hub")
        let sessionId = value("session")
        let kind = value("kind")
        if hubId == nil && sessionId == nil && kind == nil {
            return nil
        }
        return DeepLinkRoute(hubId: hubId, sessionId: sessionId, kind: kind)
    }

    public var prefersNeedsYouTab: Bool {
        kind == "approval_req" || kind == "decision_requested"
    }
}

/// Unified deep link parser for all `nous://` URLs:
/// - `nous://open?hub=<id>&session=<sid>&kind=<kind>` (push / session navigation)
/// - `nous://pair?v=1&data=<base64url>` (native iOS Camera QR pairing handoff)
public enum NousDeepLink: Sendable, Equatable {
    case open(DeepLinkRoute)
    case pair(uri: String, payload: PairingQrPayload)

    public static func parse(_ url: URL) -> NousDeepLink? {
        if let openRoute = DeepLinkRoute.parse(url) {
            return .open(openRoute)
        }
        let raw = url.absoluteString
        if raw.lowercased().hasPrefix("nous://"),
           let payload = try? PairingQrPayload.parse(from: raw) {
            return .pair(uri: raw, payload: payload)
        }
        return nil
    }
}
