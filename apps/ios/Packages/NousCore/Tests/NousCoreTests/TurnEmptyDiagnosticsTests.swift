import Foundation
import XCTest
@testable import NousCore

final class TurnEmptyDiagnosticsTests: XCTestCase {
    private func makeEvent(
        seq: Int,
        turnIndex: Int = 1,
        kind: String,
        payload: [String: JSONValue]
    ) -> SessionEvent {
        SessionEvent(
            seq: seq,
            eventId: "ev-\(seq)",
            sessionId: "sess-1",
            turnIndex: turnIndex,
            generation: 1,
            kind: kind,
            payload: .object(payload),
            createdAt: 1_700_000_000_000 + Int64(seq)
        )
    }

    func testWhitespaceOnlyFinalClassifiedAsEmptyAndExtractsStopReason() {
        let ev = makeEvent(
            seq: 10,
            kind: "assistant_final",
            payload: [
                "finalText": .string("\n  \t \n"),
                "stopReason": .string(" end_turn "),
            ]
        )

        XCTAssertEqual(TurnEmptyDiagnostics.extractStopReason(from: ev), "end_turn")

        let diag = TurnEmptyDiagnostics.resolve(
            event: ev,
            displayMarkdown: "\n  \t \n",
            hasErroredTools: false
        )
        XCTAssertFalse(diag.hasVisibleText)
        XCTAssertTrue(diag.isEmptyTurn)
        XCTAssertEqual(diag.kind, .empty)
        XCTAssertEqual(diag.stopReason, "end_turn")
    }

    func testBlankOrMissingStopReasonReturnsNil() {
        let evBlank = makeEvent(
            seq: 11,
            kind: "assistant_final",
            payload: ["finalText": .string(""), "stopReason": .string("   ")]
        )
        let evMissing = makeEvent(
            seq: 12,
            kind: "assistant_final",
            payload: ["finalText": .string("")]
        )

        XCTAssertNil(TurnEmptyDiagnostics.extractStopReason(from: evBlank))
        XCTAssertNil(TurnEmptyDiagnostics.extractStopReason(from: evMissing))
    }

    func testDiagnosticKindPriorityPolicyRejectionOverToolErrorOverEmpty() {
        let policyEvent = makeEvent(
            seq: 20,
            kind: "assistant_final",
            payload: [
                "finalText": .string(""),
                "stopReason": .string("policy_rejected"),
                "policyRejections": .array([
                    .object(["reason": .string("l0_write_or_exec_denied"), "toolName": .string("run_command")]),
                ]),
            ]
        )

        let diagPolicy = TurnEmptyDiagnostics.resolve(
            event: policyEvent,
            displayMarkdown: "",
            hasErroredTools: true
        )
        XCTAssertTrue(diagPolicy.isEmptyTurn)
        XCTAssertEqual(diagPolicy.kind, .policyRejection)
        XCTAssertEqual(diagPolicy.stopReason, "policy_rejected")

        let toolErrorEvent = makeEvent(
            seq: 21,
            kind: "assistant_final",
            payload: ["finalText": .string("\n"), "stopReason": .string("end_turn")]
        )
        let diagToolErr = TurnEmptyDiagnostics.resolve(
            event: toolErrorEvent,
            displayMarkdown: "\n",
            hasErroredTools: true
        )
        XCTAssertTrue(diagToolErr.isEmptyTurn)
        XCTAssertEqual(diagToolErr.kind, .toolError)
        XCTAssertEqual(diagToolErr.stopReason, "end_turn")
    }

    func testVisibleTextOrArtifactsSuppressesEmptyTurnDiagnostic() {
        let visibleRes = TurnEmptyDiagnostics.resolve(
            displayMarkdown: "Hello world",
            artifactsCount: 0,
            policyRejectionsCount: 1,
            hasErroredTools: true,
            stopReason: "end_turn"
        )
        XCTAssertTrue(visibleRes.hasVisibleText)
        XCTAssertFalse(visibleRes.isEmptyTurn)
        XCTAssertNil(visibleRes.kind)
        XCTAssertEqual(visibleRes.stopReason, "end_turn")

        let artifactOnlyRes = TurnEmptyDiagnostics.resolve(
            displayMarkdown: "\n",
            artifactsCount: 1,
            policyRejectionsCount: 0,
            hasErroredTools: false,
            stopReason: "end_turn"
        )
        XCTAssertFalse(artifactOnlyRes.hasVisibleText)
        XCTAssertFalse(artifactOnlyRes.isEmptyTurn)
        XCTAssertNil(artifactOnlyRes.kind)
    }

    func testTurnsWithErroredToolsDetectsErrorsAndIgnoresSupersededOrHealthyCalls() {
        let events: [SessionEvent] = [
            makeEvent(seq: 1, turnIndex: 1, kind: "tool_start", payload: ["name": .string("read_file")]),
            makeEvent(seq: 2, turnIndex: 1, kind: "tool_end", payload: ["name": .string("read_file"), "isError": .bool(false)]),
            makeEvent(seq: 3, turnIndex: 2, kind: "tool_end", payload: ["name": .string("run_command"), "isError": .bool(true)]),
            makeEvent(seq: 4, turnIndex: 3, kind: "tool_result", payload: ["name": .string("edit"), "ok": .bool(false)]),
            makeEvent(seq: 5, turnIndex: 4, kind: "tool_end", payload: ["name": .string("fetch"), "error": .string("timeout")]),
            makeEvent(seq: 6, turnIndex: 5, kind: "tool_end", payload: ["name": .string("old"), "isError": .bool(true), "superseded": .bool(true)]),
            makeEvent(seq: 7, turnIndex: 6, kind: "tool_start", payload: ["name": .string("cmd"), "isError": .bool(true)]),
        ]

        let erroredTurns = TurnEmptyDiagnostics.turnsWithErroredTools(in: events)
        XCTAssertEqual(erroredTurns, Set([2, 3, 4]))
    }
}
