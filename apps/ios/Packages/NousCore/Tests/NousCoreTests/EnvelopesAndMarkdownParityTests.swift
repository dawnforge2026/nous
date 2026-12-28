import Foundation
import XCTest
@testable import NousCore

final class EnvelopesAndMarkdownParityTests: XCTestCase {
    // MARK: - 1. SystemTurnEnvelopeParser (All 7 Formats)

    func testScheduledWakeupEnvelopeWithControlTags() {
        let raw = """
        [TIER:L1] [turn:t_42]
        [SCHEDULED_WAKEUP id="wk_01" title="Daily PR Digest" scheduledAt="2026-12-28T09:00:00Z" firedAt="2026-12-28T09:00:02Z"]
        Review open pull requests and summarize blockers.
        """
        guard case .scheduledWakeup(let env) = SystemTurnEnvelopeParser.parse(raw) else {
            return XCTFail("Expected scheduledWakeup envelope")
        }
        XCTAssertEqual(env.id, "wk_01")
        XCTAssertEqual(env.title, "Daily PR Digest")
        XCTAssertEqual(env.scheduledAt, "2026-12-28T09:00:00Z")
        XCTAssertEqual(env.firedAt, "2026-12-28T09:00:02Z")
        XCTAssertEqual(env.promptBody, "Review open pull requests and summarize blockers.")
        XCTAssertEqual(env.rawAttributes["id"], "wk_01")
        XCTAssertTrue(SystemTurnEnvelopeParser.isSyntheticSystemTurn(raw))
    }

    func testLifecycleReportEnvelope() {
        let raw = """
        [LIFECYCLE_REPORT operationId=op_99 action=upgrade status=succeeded]
        Profile: home
        Version transition: 0.9.2 -> 0.9.3 (targetRef=v0.9.3, sourceKind=release)
        Rollback status: none
        Online nodes (2/2):
        - node-mac (online)
        - node-linux (online)

        Lifecycle summary:
        All services healthy after upgrade.

        Log excerpt (/var/log/nous/upgrade.log):
        ```
        [ok] hub restarted
        [ok] nodes reconciled
        ```
        Verify the running version, node status, and lifecycle outcome before continuing.
        """
        guard case .lifecycleReport(let env) = SystemTurnEnvelopeParser.parse(raw) else {
            return XCTFail("Expected lifecycleReport envelope")
        }
        XCTAssertEqual(env.operationId, "op_99")
        XCTAssertEqual(env.action, "upgrade")
        XCTAssertEqual(env.status, "succeeded")
        XCTAssertEqual(env.profile, "home")
        XCTAssertEqual(env.fromVersion, "0.9.2")
        XCTAssertEqual(env.toVersion, "0.9.3")
        XCTAssertEqual(env.ref, "v0.9.3")
        XCTAssertEqual(env.sourceKind, "release")
        XCTAssertEqual(env.rollback, "none")
        XCTAssertEqual(env.onlineNodesCount, 2)
        XCTAssertEqual(env.totalNodesCount, 2)
        XCTAssertEqual(env.nodes, ["node-mac (online)", "node-linux (online)"])
        XCTAssertEqual(env.summaryBody, "All services healthy after upgrade.")
        XCTAssertEqual(env.logPath, "/var/log/nous/upgrade.log")
        XCTAssertTrue(env.rawLog?.contains("[ok] nodes reconciled") == true)
    }

    func testDecisionAnsweredEnvelope() {
        let raw = """
        [DECISION_ANSWERED decisionId=dec_7]
        Title: Choose Release Strategy
        Question: How should we roll out v0.9.3?
        Selected option(s):
        - Staged Canary (opt_canary)
        - Keep Rollback Script
        Custom answer: Start with macOS first.
        Monitor for 24h.
        Answered by: owner
        Continue execution using the owner's decision above.
        """
        guard case .decisionAnswered(let env) = SystemTurnEnvelopeParser.parse(raw) else {
            return XCTFail("Expected decisionAnswered envelope")
        }
        XCTAssertEqual(env.decisionId, "dec_7")
        XCTAssertEqual(env.title, "Choose Release Strategy")
        XCTAssertEqual(env.question, "How should we roll out v0.9.3?")
        XCTAssertEqual(env.selectedOptions.count, 2)
        XCTAssertEqual(env.selectedOptions[0].label, "Staged Canary")
        XCTAssertEqual(env.selectedOptions[0].optionId, "opt_canary")
        XCTAssertEqual(env.selectedOptions[1].label, "Keep Rollback Script")
        XCTAssertEqual(env.customAnswer, "Start with macOS first.\nMonitor for 24h.")
        XCTAssertEqual(env.answeredBy, "owner")
    }

    func testBrowserTakeoverCompletedAndCancelledEnvelopes() {
        let completedRaw = """
        [BROWSER_TAKEOVER_COMPLETED takeoverId=tk_1 nodeId=node-mac profileId=default leaseId=none]
        - Lease ID: lease_42 (re-acquired)
        - Resolved URL: https://example.org/dashboard
        - SSO Status: healthy
        - Resolution Note: Signed in via hardware key.
        """
        guard case .browserTakeover(let comp) = SystemTurnEnvelopeParser.parse(completedRaw) else {
            return XCTFail("Expected completed browserTakeover")
        }
        XCTAssertEqual(comp.outcome, .completed)
        XCTAssertEqual(comp.takeoverId, "tk_1")
        XCTAssertEqual(comp.node, "node-mac")
        XCTAssertEqual(comp.profile, "default")
        XCTAssertEqual(comp.lease, "lease_42")
        XCTAssertTrue(comp.reacquiredLease)
        XCTAssertEqual(comp.resolvedUrl, "https://example.org/dashboard")
        XCTAssertEqual(comp.ssoStatus, "healthy")
        XCTAssertEqual(comp.note, "Signed in via hardware key.")

        let cancelledRaw = """
        [BROWSER_TAKEOVER_CANCELLED takeoverId=tk_2 nodeId=node-mac profileId=work]
        - Last URL: https://example.org/login
        - Resolution Note: User postponed login.
        """
        guard case .browserTakeover(let canc) = SystemTurnEnvelopeParser.parse(cancelledRaw) else {
            return XCTFail("Expected cancelled browserTakeover")
        }
        XCTAssertEqual(canc.outcome, .cancelled)
        XCTAssertEqual(canc.resolvedUrl, "https://example.org/login")
        XCTAssertEqual(canc.note, "User postponed login.")
    }

    func testExternalDelegationSingleBatchAndMinimal() {
        let singleRaw = """
        [EXTERNAL_DELEGATION_UPDATE]
        External delegation "Fix iOS Markdown" on "HomeHub" (bot=CoderBot, remoteSession=sess_ext1) finished with status "completed".
        - externalDelegationId: ext_101
        - stepCount: 14
        - branch: feat/ios-md
        - prUrl: https://github.com/example/repo/pull/88
        - summary: All unit tests passed.
        Ready for review.
        """
        guard case .externalDelegation(let single) = SystemTurnEnvelopeParser.parse(singleRaw) else {
            return XCTFail("Expected single externalDelegation")
        }
        XCTAssertEqual(single.mode, .single)
        XCTAssertEqual(single.title, "Fix iOS Markdown")
        XCTAssertEqual(single.targetHub, "HomeHub")
        XCTAssertEqual(single.targetBot, "CoderBot")
        XCTAssertEqual(single.status, "completed")
        XCTAssertEqual(single.stepCount, 14)
        XCTAssertEqual(single.branch, "feat/ios-md")
        XCTAssertEqual(single.prUrl, "https://github.com/example/repo/pull/88")
        XCTAssertEqual(single.summary, "All unit tests passed.\nReady for review.")

        let batchRaw = """
        [EXTERNAL_DELEGATION_UPDATE]
        External delegation batch "ios-wave" reached terminal state (2/2 completed, 0 failed, 0 cancelled):
        1. [completed] HubA / AlphaBot — Track 1 (id=e1, remoteSession=s1, steps=9, branch=feat/t1, pr=https://github.com/example/repo/pull/1)
        Summary: Track 1 green.
        2. [completed] HubB / BetaBot — Track 2 (id=e2, remoteSession=s2, steps=7, branch=feat/t2)
        Summary: Track 2 green.
        """
        guard case .externalDelegation(let batch) = SystemTurnEnvelopeParser.parse(batchRaw) else {
            return XCTFail("Expected batch externalDelegation")
        }
        XCTAssertEqual(batch.mode, .batch)
        XCTAssertEqual(batch.batchKey, "ios-wave")
        XCTAssertEqual(batch.completedCount, 2)
        XCTAssertEqual(batch.totalCount, 2)
        XCTAssertEqual(batch.batchItems.count, 2)
        XCTAssertEqual(batch.batchItems[0].targetBot, "AlphaBot")
        XCTAssertEqual(batch.batchItems[0].branch, "feat/t1")
        XCTAssertEqual(batch.batchItems[0].summary, "Track 1 green.")
        XCTAssertEqual(batch.batchItems[1].stepCount, 7)

        let minimalRaw = "[EXTERNAL_DELEGATION_UPDATE]\nExternal delegation status updated."
        guard case .externalDelegation(let minimal) = SystemTurnEnvelopeParser.parse(minimalRaw) else {
            return XCTFail("Expected minimal externalDelegation")
        }
        XCTAssertEqual(minimal.mode, .minimal)
        XCTAssertTrue(minimal.batchItems.isEmpty)
    }

    func testBatchOverrideAndGenericSystemEnvelopes() {
        let overrideRaw = """
        [BATCH_OVERRIDE batch=batch_9 completed=2/3 remaining_uncompleted=sess_c3(Tester:running)]
        Owner manually flushed this delegation batch before all children finished.
        """
        guard case .batchOverride(let ov) = SystemTurnEnvelopeParser.parse(overrideRaw) else {
            return XCTFail("Expected batchOverride envelope")
        }
        XCTAssertEqual(ov.batchId, "batch_9")
        XCTAssertEqual(ov.completedCount, 2)
        XCTAssertEqual(ov.expectedCount, 3)
        XCTAssertEqual(ov.remainingUncompleted, ["sess_c3(Tester:running)"])
        XCTAssertTrue(ov.note.contains("Owner manually flushed"))

        let cronRaw = "[CRON_HEARTBEAT title=\"Nightly Check\" jobId=c1]\nRun diagnostics."
        guard case .genericSystem(let cron) = SystemTurnEnvelopeParser.parse(cronRaw) else {
            return XCTFail("Expected generic cron envelope")
        }
        XCTAssertEqual(cron.category, .cron)
        XCTAssertEqual(cron.tag, "CRON_HEARTBEAT")
        XCTAssertEqual(cron.attributes["title"], "Nightly Check")
        XCTAssertEqual(cron.body, "Run diagnostics.")

        let sysRaw = "[SYSTEM_NOTICE level=warn]\nDisk usage at 85%."
        guard case .genericSystem(let sys) = SystemTurnEnvelopeParser.parse(sysRaw) else {
            return XCTFail("Expected generic system envelope")
        }
        XCTAssertEqual(sys.category, .system)
        XCTAssertEqual(sys.tag, "SYSTEM_NOTICE")
        XCTAssertEqual(sys.body, "Disk usage at 85%.")

        XCTAssertNil(SystemTurnEnvelopeParser.parse("Hello, please review my Swift PR!"))
    }

    // MARK: - 2. ChannelMessageParser

    func testChannelMessageParserStripsFeishuWrappersQuotesAndInstructions() {
        let raw = """
        [TIER:L1]
        【来自主人飞书私聊 · Alice】
        [turn:turn_88]
        【引用的上一条消息】
        <card title="部署通知" subtitle="prod">服务 v0.9.3 已发布</card>
        ---
        帮我检查下 **回滚脚本** 是否可用
        （执行说明：请先只读核对，勿直接执行）
        """
        let parsed = ChannelMessageParser.parse(raw)
        guard case .channel(let label, let sender, let chatType) = parsed.source else {
            return XCTFail("Expected channel source, got \(parsed.source)")
        }
        XCTAssertEqual(label, "飞书私聊")
        XCTAssertEqual(sender, "来自主人飞书私聊 · Alice")
        XCTAssertEqual(chatType, "dm")
        XCTAssertEqual(parsed.body, "帮我检查下 **回滚脚本** 是否可用")
        XCTAssertTrue(parsed.hasMarkdownSyntax)
        XCTAssertEqual(parsed.quotedBlocks.count, 1)
        XCTAssertEqual(parsed.quotedBlocks[0].title, "部署通知")
        XCTAssertEqual(parsed.quotedBlocks[0].subtitle, "prod")
        XCTAssertEqual(parsed.quotedBlocks[0].body, "服务 v0.9.3 已发布")
        XCTAssertTrue(parsed.bridgeInstructions?.contains("执行说明") == true)
    }

    func testChannelMessageParserHandlesNonOwnerForwardedQuotedAndHandoff() {
        let nonOwner = "[NON-OWNER READ-ONLY L0 CONTEXT from guest_bob]\n> Quoted (alice): Check latency\n\nWhat is the p99?"
        let parsedNonOwner = ChannelMessageParser.parse(nonOwner)
        guard case .channel(let label, let sender, let chatType) = parsedNonOwner.source else {
            return XCTFail("Expected readonly channel")
        }
        XCTAssertEqual(label, "访客只读 · guest_bob")
        XCTAssertEqual(sender, "guest_bob")
        XCTAssertEqual(chatType, "readonly")
        XCTAssertEqual(parsedNonOwner.body, "What is the p99?")
        XCTAssertEqual(parsedNonOwner.quotedBlocks.first?.body, "Check latency")
        XCTAssertFalse(parsedNonOwner.hasMarkdownSyntax)

        let forwarded = "<forwarded_message from=\"ops\">Alert: CPU spike</forwarded_message>\nPlease investigate."
        let parsedFwd = ChannelMessageParser.parse(forwarded)
        XCTAssertEqual(parsedFwd.body, "Please investigate.")
        XCTAssertEqual(parsedFwd.quotedBlocks.first?.header, "转发自 ops")
        XCTAssertEqual(parsedFwd.quotedBlocks.first?.body, "Alert: CPU spike")

        let handoff = """
        [Nous Cross-Provider Handoff Context — continue seamlessly without repeating already completed work]

        ### Continuity Brief
        Finished step 1.

        ### Current User Request
        Continue with step 2.
        """
        let parsedHandoff = ChannelMessageParser.parse(handoff)
        XCTAssertEqual(parsedHandoff.body, "Continue with step 2.")
        XCTAssertTrue(parsedHandoff.bridgeInstructions?.contains("Continuity Brief") == true)

        let delegated = "【来自 Bot Planner 的委派】\nImplement the parser suite."
        let parsedDel = ChannelMessageParser.parse(delegated)
        XCTAssertEqual(parsedDel.source, .delegation(fromBot: "Planner"))
        XCTAssertEqual(parsedDel.body, "Implement the parser suite.")
    }

    // MARK: - 3. ChildReportParser & Heartbeat Folding

    func testChildReportParserPrefersStructuredPayloadAndFoldsHeartbeats() {
        let event = SessionEvent(
            seq: 12,
            eventId: "evt_cr_1",
            sessionId: "sess_parent",
            turnIndex: 3,
            generation: 1,
            kind: "child_report",
            payload: .object([
                "text": .string("[BATCH_OVERRIDE batch=b_1 completed=1/2 remaining_uncompleted=s2(QA:running)]\nFlushed early.\n\n[CHILD_REPORT from Fallback (session=s1, status=completed)]\nFallback body"),
                "reports": .array([
                    .object([
                        "childSessionId": .string("sess_child_1"),
                        "botName": .string("CoderBot"),
                        "status": .string("progress"),
                        "summaryText": .string("[进度] 正在编译 SwiftPM 包"),
                    ]),
                    .object([
                        "childSessionId": .string("sess_child_1"),
                        "botName": .string("CoderBot"),
                        "status": .string("completed"),
                        "batchId": .string("b_1"),
                        "summaryText": .string("正在运行单元测试\n\n### 结论\n全部 42 项测试通过。"),
                        "meta": .object([
                            "branchName": .string("feat/ios-parsers"),
                            "checkpointOid": .string("abcdef1234567890"),
                            "filesChangedCount": .number(6),
                            "tokensUsed": .number(12400),
                            "durationMs": .number(18500),
                        ]),
                    ]),
                ]),
            ]),
            createdAt: 1_700_000_000_000
        )

        let batch = ChildReportParser.parse(event: event)
        XCTAssertEqual(batch.batchOverride?.batchId, "b_1")
        XCTAssertEqual(batch.batchOverride?.completedCount, 1)
        XCTAssertEqual(batch.batchOverride?.expectedCount, 2)
        XCTAssertEqual(batch.reports.count, 1, "Consecutive reports for same childSessionId must be grouped")

        let rep = batch.reports[0]
        XCTAssertEqual(rep.botName, "CoderBot")
        XCTAssertEqual(rep.status, "completed")
        XCTAssertEqual(rep.meta?.branchName, "feat/ios-parsers")
        XCTAssertEqual(rep.meta?.filesChangedCount, 6)
        XCTAssertEqual(rep.meta?.tokensUsed, 12400)
        XCTAssertEqual(rep.meta?.durationSeconds ?? 0, 18.5, accuracy: 0.01)
        XCTAssertEqual(rep.finalBody, "### 结论\n全部 42 项测试通过。")
        XCTAssertEqual(rep.heartbeats.count, 2)
        XCTAssertTrue(rep.heartbeats[0].contains("正在编译"))
        XCTAssertTrue(rep.heartbeats[1].contains("正在运行单元测试"))
    }

    func testChildReportParserTextFallbackWithMetaAndSafeTruncation() {
        let raw = """
        [CHILD_REPORT from WorkerBot (session=sess_w9, status=completed)]
        Meta: branch=feat/parity | checkpoint=1234567890ab (3 files) | tokens=4200 | duration=9.5s
        ⏱ 正在拉取依赖
        [进度] 编译完成
        ### 验收结果
        - 全部通过
        """
        let batch = ChildReportParser.parse(rawText: raw)
        XCTAssertEqual(batch.reports.count, 1)
        let rep = batch.reports[0]
        XCTAssertEqual(rep.botName, "WorkerBot")
        XCTAssertEqual(rep.childSessionId, "sess_w9")
        XCTAssertEqual(rep.meta?.branchName, "feat/parity")
        XCTAssertEqual(rep.meta?.checkpointOid, "1234567890ab")
        XCTAssertEqual(rep.meta?.filesChangedCount, 3)
        XCTAssertEqual(rep.meta?.tokensUsed, 4200)
        XCTAssertEqual(rep.meta?.durationSeconds ?? 0, 9.5, accuracy: 0.01)
        XCTAssertEqual(rep.heartbeats.count, 2)
        XCTAssertEqual(rep.finalBody, "### 验收结果\n- 全部通过")

        // Safe truncation closes unbalanced code fences cleanly
        let longCodeMd = "Intro\n```swift\n" + (1...30).map { "let line\($0) = \($0)" }.joined(separator: "\n") + "\n```"
        let trunc = ChildReportParser.truncateMarkdownSafely(longCodeMd, maxChars: 180, maxLines: 6)
        XCTAssertTrue(trunc.truncated)
        let fenceCount = trunc.preview.components(separatedBy: "```").count - 1
        XCTAssertEqual(fenceCount % 2, 0, "Truncated preview MUST keep fenced code blocks balanced")
    }

    // MARK: - 4. AssistantDirectiveParser

    func testAssistantDirectiveOptionsAndOutboundDrafts() {
        let md = """
        I drafted the message for you:

        <!-- OUTBOUND_DRAFT {"channel": "feishu", "recipient": "Release Group", "subject": "v0.9.3 Ready", "body": "All checks are green.", "status": "draft"} -->

        Example syntax in docs should be ignored: `<!-- OUTBOUND_DRAFT {"body": "ignored"} -->`

        [OPTIONS: Send Now | Edit Draft | Cancel]
        """
        let parsed = AssistantDirectiveParser.parse(md)
        XCTAssertEqual(parsed.quickReplyOptions, ["Send Now", "Edit Draft", "Cancel"])
        XCTAssertEqual(parsed.outboundDrafts.count, 1)
        XCTAssertEqual(parsed.outboundDrafts[0].channel, "feishu")
        XCTAssertEqual(parsed.outboundDrafts[0].recipient, "Release Group")
        XCTAssertEqual(parsed.outboundDrafts[0].subject, "v0.9.3 Ready")
        XCTAssertEqual(parsed.outboundDrafts[0].body, "All checks are green.")
        XCTAssertEqual(parsed.outboundDrafts[0].status, "draft")
        XCTAssertFalse(parsed.cleanedMarkdown.contains("[OPTIONS:"))
        XCTAssertTrue(parsed.cleanedMarkdown.contains("`<!-- OUTBOUND_DRAFT"))

        // Fenced code protection for [OPTIONS:]
        let insideFence = "Example:\n```text\n[OPTIONS: A | B]\n```"
        let fencedRes = AssistantDirectiveParser.extractQuickReplyOptions(insideFence)
        XCTAssertTrue(fencedRes.options.isEmpty)

        // Placeholder draft ignored
        let placeholder = "Note <!-- OUTBOUND_DRAFT {...} -->"
        let placeholderRes = AssistantDirectiveParser.extractOutboundDrafts(placeholder)
        XCTAssertTrue(placeholderRes.drafts.isEmpty)
    }

    // MARK: - 5. SessionTitleSanitizer

    func testSessionTitleSanitizerStripsWrappersAndProtectsSnakeCase() {
        XCTAssertEqual(
            SessionTitleSanitizer.sanitize(#"<forwarded_message from="alice">排查 nous_bot_delegate 延迟</forwarded_message>"#),
            "排查 nous_bot_delegate 延迟"
        )
        XCTAssertEqual(
            SessionTitleSanitizer.sanitize(#"<forwarded_message id="msg_1" />"#, maxChars: 64, fallbackSessionId: "sess_9a8b7c6d5e"),
            "未命名会话 · 9a8b7c6d"
        )
        XCTAssertEqual(
            SessionTitleSanitizer.sanitize("[TIER:L1] 【来自主人飞书私聊】 修复 `MarkdownBlockParser` 表格管道符（执行说明：勿推送）"),
            "修复 MarkdownBlockParser 表格管道符"
        )
        XCTAssertEqual(
            SessionTitleSanitizer.sanitize("[SCHEDULED_WAKEUP id=\"w1\" title=\"早报巡检\"]\n检查在线节点"),
            "早报巡检"
        )
        XCTAssertEqual(
            SessionTitleSanitizer.sanitize("[EXTERNAL_DELEGATION_UPDATE]\nExternal delegation \"Sync iOS UI\" on \"Hub\" (bot=Coder, remoteSession=s1) finished with status \"completed\"."),
            "Sync iOS UI"
        )
    }

    // MARK: - 6. MarkdownBlockParser & CodeSyntaxTokenizer Upgrades

    func testMarkdownHeadingsH1ToH6TrailingHashesAndHtmlBlocks() {
        let md = """
        # Heading 1 #
        ##### Heading 5 ###
        ###### Heading 6 C#

        <!-- internal comment should be stripped -->

        <!-- OUTBOUND_DRAFT {"channel": "telegram", "recipient": "Ops", "subject": "Deploy", "body": "Ready to ship"} -->

        <details>
        <summary>Diagnostic Output</summary>

        - Line 1<br/>Line 2
        - Preserved `<br>` in code

        </details>

        Watch <mark>critical latency</mark> spike.
        """
        let blocks = MarkdownBlockParser.parse(md)
        XCTAssertEqual(blocks.count, 6)

        guard case .heading(1, "Heading 1") = blocks[0].kind else { return XCTFail("Expected H1") }
        guard case .heading(5, "Heading 5") = blocks[1].kind else { return XCTFail("Expected H5") }
        guard case .heading(6, "Heading 6 C#") = blocks[2].kind else { return XCTFail("Expected H6 preserving C#") }

        guard case .outboundDraft(let draft) = blocks[3].kind else { return XCTFail("Expected outboundDraft") }
        XCTAssertEqual(draft.channel, "telegram")
        XCTAssertEqual(draft.body, "Ready to ship")

        guard case .details(let summary, let innerBlocks) = blocks[4].kind else { return XCTFail("Expected details") }
        XCTAssertEqual(summary, "Diagnostic Output")
        guard case .list(let items) = innerBlocks.first?.kind else { return XCTFail("Expected list inside details") }
        XCTAssertEqual(items[0].text, "Line 1\nLine 2")
        XCTAssertEqual(items[1].text, "Preserved `<br>` in code")

        guard case .paragraph(let para) = blocks[5].kind else { return XCTFail("Expected paragraph") }
        XCTAssertTrue(para.contains("<mark>critical latency</mark>"))
    }

    func testRecursiveBlockquotesAndNestedMultiLineLists() {
        let md = """
        > ## Quoted Section
        > - Bullet A
        > > Deep nested quote
        > ```swift
        > let ok = true
        > ```

        - Parent item
          continuation line
          - Child item level 1
            - Grandchild item level 2
            ```bash
            echo "nested"
            ```

        - Loose second parent
        """
        let blocks = MarkdownBlockParser.parse(md)
        XCTAssertEqual(blocks.count, 2)

        guard case .blockquoteBlocks(let qBlocks) = blocks[0].kind else {
            return XCTFail("Expected recursive blockquoteBlocks")
        }
        XCTAssertEqual(qBlocks.count, 4)
        guard case .heading(2, "Quoted Section") = qBlocks[0].kind else { return XCTFail("Expected nested H2") }
        guard case .list = qBlocks[1].kind else { return XCTFail("Expected nested list") }
        guard case .blockquote(let deep) = qBlocks[2].kind else { return XCTFail("Expected nested >> quote") }
        XCTAssertEqual(deep, "Deep nested quote")
        guard case .codeBlock("swift", "let ok = true") = qBlocks[3].kind else { return XCTFail("Expected nested codeBlock") }

        guard case .list(let items) = blocks[1].kind else { return XCTFail("Expected list") }
        XCTAssertEqual(items.count, 4)
        XCTAssertEqual(items[0].marker, "•")
        XCTAssertEqual(items[0].indentLevel, 0)
        XCTAssertEqual(items[0].text, "Parent item\ncontinuation line")
        XCTAssertEqual(items[1].marker, "◦")
        XCTAssertEqual(items[1].indentLevel, 1)
        XCTAssertEqual(items[2].marker, "▪")
        XCTAssertEqual(items[2].indentLevel, 2)
        XCTAssertEqual(items[2].nestedBlocks.count, 1)
        if case .codeBlock("bash", let code) = items[2].nestedBlocks[0].kind {
            XCTAssertEqual(code, #"echo "nested""#)
        } else {
            XCTFail("Expected nested bash code block under list item")
        }
        XCTAssertEqual(items[3].indentLevel, 0)
        XCTAssertEqual(items[3].text, "Loose second parent")
    }

    func testGfmTableBacktickEscapedPipesSingleColumnAndBrCells() {
        let md = """
        | Expression | Notes |
        | --- | --- |
        | `a | b` | Line 1<br />Line 2 |

        | Solo |
        | :---: |
        | Value |
        """
        let blocks = MarkdownBlockParser.parse(md)
        XCTAssertEqual(blocks.count, 2)

        guard case .table(let headers, _, let rows) = blocks[0].kind else { return XCTFail("Expected 2-col table") }
        XCTAssertEqual(headers, ["Expression", "Notes"])
        XCTAssertEqual(rows.count, 1)
        XCTAssertEqual(rows[0][0], "`a | b`")
        XCTAssertEqual(rows[0][1], "Line 1\nLine 2")

        guard case .table(let soloHeaders, let soloAligns, let soloRows) = blocks[1].kind else {
            return XCTFail("Expected 1-col flanked table")
        }
        XCTAssertEqual(soloHeaders, ["Solo"])
        XCTAssertEqual(soloAligns, [.center])
        XCTAssertEqual(soloRows, [["Value"]])
    }

    func testCodeSyntaxTokenizerHexBugFixDiffAndNewLanguages() {
        // 1. Hex bug fix: `10em` and `12ab` must NOT consume trailing letters as hex digits!
        let cssTokens = CodeSyntaxTokenizer.tokenize(code: "width: 10em; margin: 12ab;", language: "css")
        XCTAssertTrue(cssTokens.contains(where: { $0.kind == .number && $0.text == "10" }))
        XCTAssertFalse(cssTokens.contains(where: { $0.kind == .number && $0.text == "10e" }))
        XCTAssertTrue(cssTokens.contains(where: { $0.kind == .number && $0.text == "12" }))
        XCTAssertFalse(cssTokens.contains(where: { $0.kind == .number && $0.text == "12ab" }))

        // Real 0x hex literal still tokenizes as one number
        let swiftHex = CodeSyntaxTokenizer.tokenize(code: "let mask = 0xFF_A0", language: "swift")
        XCTAssertTrue(swiftHex.contains(where: { $0.kind == .number && $0.text == "0xFF_A0" }))

        // 2. Diff mode
        let diffCode = """
        --- a/file.swift
        +++ b/file.swift
        @@ -1,2 +1,2 @@
        -let old = 1
        +let new = 2
         let same = 3
        """
        let diffTokens = CodeSyntaxTokenizer.tokenize(code: diffCode, language: "diff")
        XCTAssertTrue(CodeSyntaxTokenizer.isDiffLanguage("diff"))
        XCTAssertTrue(diffTokens.contains(where: { $0.kind == .comment && $0.text.hasPrefix("--- a/") }))
        XCTAssertTrue(diffTokens.contains(where: { $0.kind == .diffHunk && $0.text.hasPrefix("@@") }))
        XCTAssertTrue(diffTokens.contains(where: { $0.kind == .diffRemoved && $0.text.hasPrefix("-let old") }))
        XCTAssertTrue(diffTokens.contains(where: { $0.kind == .diffAdded && $0.text.hasPrefix("+let new") }))

        // 3. Expanded languages: YAML, TOML, HTML, C++, Kotlin
        let yamlTokens = CodeSyntaxTokenizer.tokenize(code: "enabled: true\n# comment", language: "yaml")
        XCTAssertTrue(yamlTokens.contains(where: { $0.kind == .property && $0.text == "enabled" }))
        XCTAssertTrue(yamlTokens.contains(where: { $0.kind == .keyword && $0.text.contains("true") }))
        XCTAssertTrue(yamlTokens.contains(where: { $0.kind == .comment }))

        let tomlTokens = CodeSyntaxTokenizer.tokenize(code: "[package]\nname = \"nous\"", language: "toml")
        XCTAssertTrue(tomlTokens.contains(where: { $0.kind == .typeName && $0.text.contains("[package]") }))
        XCTAssertTrue(tomlTokens.contains(where: { $0.kind == .property && $0.text.contains("name") }))

        let htmlTokens = CodeSyntaxTokenizer.tokenize(code: "<div class=\"card\">hi</div>", language: "html")
        XCTAssertTrue(htmlTokens.contains(where: { $0.kind == .keyword && $0.text == "<div" }))
        XCTAssertTrue(htmlTokens.contains(where: { $0.kind == .property && $0.text == "class" }))
        XCTAssertTrue(htmlTokens.contains(where: { $0.kind == .string && $0.text == "\"card\"" }))

        let cppTokens = CodeSyntaxTokenizer.tokenize(code: "#include <vector>\nconstexpr int x = 5;", language: "cpp")
        XCTAssertTrue(cppTokens.contains(where: { $0.kind == .keyword && $0.text == "#include" }))
        XCTAssertTrue(cppTokens.contains(where: { $0.kind == .keyword && $0.text == "constexpr" }))

        let ktTokens = CodeSyntaxTokenizer.tokenize(code: "suspend fun load(): String", language: "kotlin")
        XCTAssertTrue(ktTokens.contains(where: { $0.kind == .keyword && $0.text == "suspend" }))
        XCTAssertTrue(ktTokens.contains(where: { $0.kind == .keyword && $0.text == "fun" }))

        // 4. Trim leading blank lines in fenced code blocks
        let leadingBlankMd = "```swift\n\n\n    let indented = 1\n```"
        let parsed = MarkdownBlockParser.parse(leadingBlankMd)
        guard case .codeBlock("swift", let code) = parsed.first?.kind else {
            return XCTFail("Expected codeBlock")
        }
        XCTAssertEqual(code, "    let indented = 1")
    }
}
