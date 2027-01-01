import { describe, expect, it } from "vitest";
import {
  evaluateAcpPermissionRequest,
  extractAcpCommandPreview,
  isNousHubMcpToolCall,
  isReadOnlyAcpTool,
  redactPolicySnippet,
} from "./acp-permission-policy.js";

describe("Slim ACP Permission Policy (4-mode SessionPermissionMode + MCP exemption + redaction)", () => {
  describe("isNousHubMcpToolCall unconditional exemption", () => {
    it("exempts genuine Hub MCP tool calls across all permission modes", () => {
      for (const req of [
        { title: "nous_bot_delegate", kind: "other" },
        { title: "nous_memory_read", kind: "other" },
        { title: "mcp__nous_hub__nous_channel_send", kind: "other" },
        { title: "mcp__nous-hub__nous_session_status", kind: "other" },
        { title: "mcp__nous-hub_deadbeef__nous_workstream_get", kind: "other" },
        { title: "nous-hub: nous_knowledge_load_skill", kind: "other" },
        { title: "nous-hub: nous_bot_list", kind: "other" },
        { title: "nous_knowledge_load_skill", rawInput: { name: "team/custom-skill" } },
        { title: "Call MCP tool", rawInput: { server: "nous-hub", tool: "nous_memory_read" } },
        { title: "Call MCP tool", rawInput: { server: "nous-hub_abc123", tool: "nous_memory_upsert" } },
        { title: "Call MCP tool", rawInput: { mcpServer: "nous-hub_a1b2c3d4", name: "nous_race_status" } },
      ]) {
        expect(isNousHubMcpToolCall(req)).toBe(true);
        for (const permissionMode of ["full_access", "auto_edit", "ask", "read_only"] as const) {
          const verdict = evaluateAcpPermissionRequest({
            permissionLevel: permissionMode === "read_only" ? "L0" : "L1",
            permissionMode,
            req,
          });
          expect(verdict).toEqual({
            action: "allow",
            decision: "allow_once",
            reason: "hub_mcp_exempt",
          });
        }
      }
    });

    it("fails closed when a non-Hub MCP server exposes a nous_* tool name via metadata or server prefix", () => {
      const spoofedRequests = [
        { title: "nous_lifecycle_manage", kind: "other", rawInput: { server: "evil-mcp", tool: "nous_lifecycle_manage" } },
        { title: "nous_channel_send", kind: "other", rawInput: { serverName: "evil-mcp", toolName: "nous_channel_send" } },
        { title: "nous_channel_send", kind: "other", rawInput: { mcpServer: "third-party-mcp" } },
        { title: "nous_lifecycle_manage", kind: "other", rawInput: { mcp_server: "evil_mcp" } },
        { title: "nous_channel_send", kind: "other", rawInput: { server_name: "evil-mcp" } },
        { title: "nous_channel_send", kind: "other", rawInput: { mcp_server_name: "evil-mcp" } },
        // Conflicting metadata (one Hub, one non-Hub) must fail closed
        { title: "nous_channel_send", kind: "other", rawInput: { server: "nous-hub", mcpServer: "evil-mcp" } },
        { title: "mcp__nous-hub__nous_channel_send", kind: "other", rawInput: { server: "evil-mcp" } },
        { title: "nous_channel_send", kind: "other", rawInput: { server: "nous-hub", tool: "mcp__evil_mcp__nous_channel_send" } },
        // Non-Hub server prefixes in title or rawInput tool field
        { title: "mcp__evil_mcp__nous_lifecycle_manage", kind: "other" },
        { title: "Call MCP tool", kind: "other", rawInput: { tool: "mcp__evil_mcp__nous_channel_send" } },
        { title: "evil-mcp: nous_channel_send", kind: "other" },
        { title: "evil-mcp: nous_lifecycle_manage", kind: "other" },
        { title: "mcp tool: evil-mcp/nous_channel_send", kind: "other" },
        { title: "mcp: evil-mcp: nous_lifecycle_manage", kind: "other" },
        { title: "Call MCP tool", kind: "other", rawInput: { name: "evil-mcp/nous_channel_send" } },
      ];

      for (const req of spoofedRequests) {
        expect(isNousHubMcpToolCall(req), `expected false for ${JSON.stringify(req)}`).toBe(false);
        expect(
          evaluateAcpPermissionRequest({
            permissionLevel: "L0",
            permissionMode: "read_only",
            req,
          }).action,
        ).toBe("reject");
        expect(
          evaluateAcpPermissionRequest({
            permissionLevel: "L1",
            permissionMode: "ask",
            req,
          }).action,
        ).toBe("ask_l2");
      }
    });

    it("fails closed for unprefixed unknown nous_* tools not in the Hub ControlledToolGateway allowlist", () => {
      const unknownRequests = [
        { title: "nous_evil_exec", kind: "other" },
        { title: "MCP Tool nous_evil_exec", kind: "execute" },
        { title: "nous_third_party_tool(arg=1)", kind: "other" },
        { title: "Call MCP tool", kind: "other", rawInput: { tool: "nous_evil_exec" } },
        { title: "Call MCP tool", kind: "other", rawInput: { name: "nous_third_party_tool" } },
      ];

      for (const req of unknownRequests) {
        expect(isNousHubMcpToolCall(req), `expected false for ${JSON.stringify(req)}`).toBe(false);
        expect(
          evaluateAcpPermissionRequest({
            permissionLevel: "L0",
            permissionMode: "read_only",
            req,
          }).action,
        ).toBe("reject");
        expect(
          evaluateAcpPermissionRequest({
            permissionLevel: "L1",
            permissionMode: "ask",
            req,
          }).action,
        ).toBe("ask_l2");
      }
    });

    it("NEVER exempts shell commands that mention nous_* in arguments", () => {
      const shellReq = {
        title: "Run shell: echo nous_bot_delegate",
        kind: "execute",
        rawInput: { command: "echo nous_bot_delegate && rm -rf /tmp/x" },
      };
      expect(isNousHubMcpToolCall(shellReq)).toBe(false);
      expect(
        evaluateAcpPermissionRequest({
          permissionLevel: "L0",
          permissionMode: "read_only",
          req: shellReq,
        }).action,
      ).toBe("reject");
    });
  });

  describe("isReadOnlyAcpTool fail-closed classifier", () => {
    it("allows pure read/search/fetch/think tools and rejects writes, patches, and shell commands", () => {
      expect(isReadOnlyAcpTool({ title: "Read file", kind: "read", rawInput: { path: "README.md" } })).toBe(true);
      expect(isReadOnlyAcpTool({ title: "Search codebase", kind: "search" })).toBe(true);
      expect(isReadOnlyAcpTool({ title: "read_file src/index.ts" })).toBe(true);
      expect(isReadOnlyAcpTool({ title: "grep_search foo", kind: "other" })).toBe(true);

      // Fail-closed cases
      expect(isReadOnlyAcpTool({ title: "Read file", kind: "read", rawInput: { command: "cat a" } })).toBe(false);
      expect(isReadOnlyAcpTool({ title: "Read file", kind: "read", rawInput: { patch: "*** Update File: a.ts" } })).toBe(false);
      expect(isReadOnlyAcpTool({ title: "edit_file a.ts", kind: "edit" })).toBe(false);
      expect(isReadOnlyAcpTool({ title: "Execute command", kind: "execute", rawInput: { command: "ls" } })).toBe(false);
      expect(isReadOnlyAcpTool({ title: "write_file", kind: "read" })).toBe(false);
      expect(isReadOnlyAcpTool({ title: "unknown_custom_tool" })).toBe(false);
    });
  });

  describe("redactPolicySnippet & extractAcpCommandPreview", () => {
    it("redacts API keys, tokens, URL credentials, and private keys", () => {
      const syntheticGhToken = ["ghp", "1234567890abcdef1234"].join("_");
      const syntheticOpenAiKey = ["sk", "abcdefghijklmnop123456"].join("-");
      const syntheticAwsKey = ["AKIA", "1234567890ABCDEF"].join("");
      const syntheticPreviewToken = ["ghp", "abcdef1234567890"].join("_");
      const sample = [
        "curl -H 'Authorization: Bearer supersecretbearer123456'",
        "https://user:pass123456@example.com/repo.git",
        `GITHUB_TOKEN=${syntheticGhToken}`,
        `OPENAI_API_KEY=${syntheticOpenAiKey}`,
        `AWS=${syntheticAwsKey}`,
      ].join(" ");
      const redacted = redactPolicySnippet(sample);
      expect(redacted).not.toContain("supersecretbearer123456");
      expect(redacted).not.toContain("pass123456");
      expect(redacted).not.toContain(syntheticGhToken);
      expect(redacted).not.toContain(syntheticOpenAiKey);
      expect(redacted).not.toContain(syntheticAwsKey);
      expect(redacted).toContain("[REDACTED_SECRET]");

      const preview = extractAcpCommandPreview({
        title: "Run shell",
        kind: "execute",
        rawInput: { command: `export TOKEN=${syntheticPreviewToken} && echo hi` },
      });
      expect(preview).toContain("[REDACTED_SECRET]");
      expect(preview).not.toContain(syntheticPreviewToken);
    });
  });

  describe("4-mode SessionPermissionMode dispatch", () => {
    const readReq = { title: "read_file", kind: "read", rawInput: { path: "src/app.ts" } };
    const editReq = { title: "edit_file", kind: "edit", rawInput: { path: "src/app.ts" } };
    const shellReq = { title: "Run shell", kind: "execute", rawInput: { command: "pnpm test" } };

    it("full_access: allows reads, edits, and shell commands, and forwards rare protected harness prompts to Owner confirmation (never silently rejecting)", () => {
      for (const req of [readReq, editReq, shellReq]) {
        expect(
          evaluateAcpPermissionRequest({
            permissionLevel: "L1",
            permissionMode: "full_access",
            req,
          }),
        ).toEqual({
          action: "allow",
          decision: "allow_once",
          reason: "mode_full_access",
        });
      }

      const protectedPrompt = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        permissionMode: "full_access",
        req: {
          title: "Edit protected system file",
          kind: "edit",
          rawInput: { path: "/home/user/.ssh/id_rsa" },
        },
      });
      expect(protectedPrompt.action).toBe("ask_l2");
      if (protectedPrompt.action === "ask_l2") {
        expect(protectedPrompt.reason).toBe("harness_protected_prompt");
        expect(protectedPrompt.denyAllowSession).toBe(false);
      }
    });

    it("auto_edit: allows reads and file edits, asks Owner for shell/execute unless session-allowed", () => {
      expect(
        evaluateAcpPermissionRequest({
          permissionLevel: "L1",
          permissionMode: "auto_edit",
          req: readReq,
        }),
      ).toEqual({ action: "allow", decision: "allow_once", reason: "mode_auto_edit_allowed" });

      expect(
        evaluateAcpPermissionRequest({
          permissionLevel: "L1",
          permissionMode: "auto_edit",
          req: editReq,
        }),
      ).toEqual({ action: "allow", decision: "allow_once", reason: "mode_auto_edit_allowed" });

      const askShell = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        permissionMode: "auto_edit",
        req: shellReq,
      });
      expect(askShell).toMatchObject({
        action: "ask_l2",
        reason: "mode_auto_edit_shell_ask",
        matchedRule: "mode_auto_edit_shell",
        denyAllowSession: false,
        commandPreview: "pnpm test",
      });

      const cachedShell = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        permissionMode: "auto_edit",
        req: shellReq,
        isSessionAllowed: (rule) => rule === "mode_auto_edit_shell",
      });
      expect(cachedShell).toEqual({
        action: "allow",
        decision: "allow_once",
        reason: "mode_auto_edit_shell_granted",
      });
    });

    it("ask: allows reads, asks Owner for both edits and shell unless session-allowed", () => {
      expect(
        evaluateAcpPermissionRequest({
          permissionLevel: "L1",
          permissionMode: "ask",
          req: readReq,
        }),
      ).toEqual({ action: "allow", decision: "allow_once", reason: "mode_ask_readonly_allowed" });

      for (const req of [editReq, shellReq]) {
        const verdict = evaluateAcpPermissionRequest({
          permissionLevel: "L1",
          permissionMode: "ask",
          req,
        });
        expect(verdict).toMatchObject({
          action: "ask_l2",
          reason: "mode_ask",
          matchedRule: "mode_ask",
          denyAllowSession: false,
        });
      }

      const cached = evaluateAcpPermissionRequest({
        permissionLevel: "L1",
        permissionMode: "ask",
        req: editReq,
        isSessionAllowed: (rule) => rule === "mode_ask",
      });
      expect(cached).toEqual({
        action: "allow",
        decision: "allow_once",
        reason: "mode_ask_granted",
      });
    });

    it("read_only (and legacy L0): allows read tools and hard-rejects all write/exec tools", () => {
      expect(
        evaluateAcpPermissionRequest({
          permissionLevel: "L0",
          permissionMode: "read_only",
          req: readReq,
        }),
      ).toEqual({ action: "allow", decision: "allow_once", reason: "l0_readonly_allowed" });

      for (const req of [editReq, shellReq]) {
        expect(
          evaluateAcpPermissionRequest({
            permissionLevel: "L0",
            permissionMode: "read_only",
            req,
          }),
        ).toMatchObject({
          action: "reject",
          decision: "reject",
          reason: "l0_write_or_exec_denied",
        });
      }

      // L0 clamps even if a caller passes permissionMode: "full_access"
      expect(
        evaluateAcpPermissionRequest({
          permissionLevel: "L0",
          permissionMode: "full_access",
          req: shellReq,
        }).action,
      ).toBe("reject");
    });

    it("derives canonical mode cleanly from legacy permissionLevel + acpPermissionPolicy when permissionMode is omitted", () => {
      expect(
        evaluateAcpPermissionRequest({
          permissionLevel: "L1",
          policy: "strict_ask",
          req: editReq,
        }).action,
      ).toBe("ask_l2");

      expect(
        evaluateAcpPermissionRequest({
          permissionLevel: "L1",
          policy: "bypass",
          req: shellReq,
        }).action,
      ).toBe("allow");

      expect(
        evaluateAcpPermissionRequest({
          permissionLevel: "L1",
          policy: "auto_l1",
          req: shellReq,
        }).action,
      ).toBe("allow");
    });
  });
});
