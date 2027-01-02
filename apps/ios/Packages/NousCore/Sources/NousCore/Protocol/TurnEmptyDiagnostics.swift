import Foundation

public enum TurnEmptyDiagnosticKind: String, Equatable, Sendable {
    case policyRejection = "policy_rejection"
    case toolError = "tool_error"
    case empty = "empty"
}

public struct TurnEmptyDiagnosticResult: Equatable, Sendable {
    public let hasVisibleText: Bool
    public let isEmptyTurn: Bool
    public let kind: TurnEmptyDiagnosticKind?
    public let stopReason: String?

    public init(
        hasVisibleText: Bool,
        isEmptyTurn: Bool,
        kind: TurnEmptyDiagnosticKind?,
        stopReason: String?
    ) {
        self.hasVisibleText = hasVisibleText
        self.isEmptyTurn = isEmptyTurn
        self.kind = kind
        self.stopReason = stopReason
    }
}

/// Pure diagnostic classifier for empty or whitespace-only settled assistant turns,
/// aligned with Web's `resolveTurnRenderDiagnostics` and `TurnEmptyDiagnosticCard`.
public enum TurnEmptyDiagnostics {
    public static func extractStopReason(from event: SessionEvent) -> String? {
        guard let raw = event.payload["stopReason"]?.stringValue else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    public static func isErroredToolResult(_ event: SessionEvent) -> Bool {
        guard event.isToolEvent,
              event.kind != "tool_start",
              event.kind != "tool_call" else {
            return false
        }
        return (event.payload["ok"]?.boolValue == false)
            || (event.payload["isError"]?.boolValue == true)
            || (event.payload["error"]?.stringValue != nil)
    }

    public static func turnsWithErroredTools(in events: [SessionEvent]) -> Set<Int> {
        var turns = Set<Int>()
        for ev in events where ev.payload["superseded"]?.boolValue != true {
            if isErroredToolResult(ev) {
                turns.insert(ev.turnIndex)
            }
        }
        return turns
    }

    public static func resolve(
        displayMarkdown: String,
        artifactsCount: Int,
        policyRejectionsCount: Int,
        hasErroredTools: Bool,
        stopReason: String?
    ) -> TurnEmptyDiagnosticResult {
        let hasVisibleText = !displayMarkdown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let normalizedStopReason: String? = {
            guard let raw = stopReason else { return nil }
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed.isEmpty ? nil : trimmed
        }()

        let isEmptyTurn = !hasVisibleText && artifactsCount == 0
        guard isEmptyTurn else {
            return TurnEmptyDiagnosticResult(
                hasVisibleText: hasVisibleText,
                isEmptyTurn: false,
                kind: nil,
                stopReason: normalizedStopReason
            )
        }

        let kind: TurnEmptyDiagnosticKind
        if policyRejectionsCount > 0 {
            kind = .policyRejection
        } else if hasErroredTools {
            kind = .toolError
        } else {
            kind = .empty
        }

        return TurnEmptyDiagnosticResult(
            hasVisibleText: false,
            isEmptyTurn: true,
            kind: kind,
            stopReason: normalizedStopReason
        )
    }

    public static func resolve(
        event: SessionEvent,
        displayMarkdown: String,
        hasErroredTools: Bool
    ) -> TurnEmptyDiagnosticResult {
        let policyCount = event.payload["policyRejections"]?.arrayValue?.count ?? 0
        return resolve(
            displayMarkdown: displayMarkdown,
            artifactsCount: event.artifacts.count,
            policyRejectionsCount: policyCount,
            hasErroredTools: hasErroredTools,
            stopReason: extractStopReason(from: event)
        )
    }
}
