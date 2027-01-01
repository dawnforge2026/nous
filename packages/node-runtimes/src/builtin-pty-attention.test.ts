import { afterEach, describe, expect, it } from "vitest";
import {
  detectPromptIdleAttention,
  InteractivePtyManager,
  Osc7501StreamParser,
  type InteractivePtyStatusChangeEvent,
} from "./interactive-pty.js";

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  if (predicate()) return;
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("@nous/node-runtimes: Built-in PTY Attention Detection (OSC 7501, non-zero exit, prompt-idle)", () => {
  const managers: InteractivePtyManager[] = [];

  afterEach(async () => {
    for (const m of managers.splice(0).reverse()) {
      await m.dispose().catch(() => undefined);
    }
  }, 15_000);

  it("Osc7501StreamParser parses BEL/ST, kv, plain, and JSON payloads across split chunk boundaries", () => {
    const parser = new Osc7501StreamParser();

    expect(parser.feed("hello \x1b]7501;waiting_input\x07 world")).toEqual([
      { state: "waiting_input", rawState: "waiting_input" },
    ]);

    // Split across chunks with ST terminator (\x1b\\)
    expect(parser.feed("prefix \x1b]7501;state=needs_app")).toEqual([]);
    expect(parser.feed("roval;agent=claude;turn=4\x1b")).toEqual([]);
    expect(parser.feed("\\ trailing")).toEqual([
      { state: "needs_approval", rawState: "needs_approval", agent: "claude", turn: 4 },
    ]);

    // JSON payload
    expect(
      parser.feed('\x1b]7501;{"state":"blocked","agent":"codex","turn":2,"message":"Approve push?"}\x07'),
    ).toEqual([
      {
        state: "waiting_input",
        rawState: "blocked",
        agent: "codex",
        turn: 2,
        message: "Approve push?",
      },
    ]);
  });

  it("detectPromptIdleAttention matches explicit confirmation/input prompts and ignores ordinary idle shell lines", () => {
    expect(detectPromptIdleAttention("Building...\nDeploy to staging? [y/N]")).toBe(true);
    expect(detectPromptIdleAttention("Are you sure you want to continue? (y/n)")).toBe(true);
    expect(detectPromptIdleAttention("Enter passphrase:")).toBe(true);
    expect(detectPromptIdleAttention("Press Enter to continue")).toBe(true);
    expect(detectPromptIdleAttention("user@devbox:~/repo$")).toBe(false);
    expect(detectPromptIdleAttention("Tests passed (42/42)")).toBe(false);
  });

  it("surfaces OSC 7501 waiting_input attention from a built-in PTY, clears on write/resume, and transitions to exited on clean close", async () => {
    const events: InteractivePtyStatusChangeEvent[] = [];
    const manager = new InteractivePtyManager({
      promptIdleTimeoutMs: 0,
      onStatusChange: (ev) => events.push(ev),
    });
    managers.push(manager);

    const script = [
      'process.stdout.write("\\x1b]7501;state=waiting_input;agent=claude;turn=2\\x07Proceed with migration? [y/N]\\n");',
      'process.stdin.resume();',
      'process.stdin.once("data", (d) => {',
      '  process.stdout.write("\\x1b]7501;running\\x07Got: " + d.toString().trim() + "\\n");',
      '  setTimeout(() => process.exit(0), 40);',
      '});',
    ].join(" ");

    manager.start({
      name: "osc-term",
      command: [process.execPath, "-e", script],
    });

    await waitFor(() =>
      events.some((e) => e.kind === "upsert" && e.entry.state === "waiting_input"),
    );

    const waitingEvent = events.find(
      (e) => e.kind === "upsert" && e.entry.state === "waiting_input",
    )!;
    expect(waitingEvent.entry).toMatchObject({
      address: "builtin://osc-term",
      name: "osc-term",
      agent: "claude",
      state: "waiting_input",
      turn: 2,
    });
    expect(waitingEvent.entry.snippet).toContain("Proceed with migration? [y/N]");
    expect(waitingEvent.entry.fingerprint).toBeTruthy();

    // Resuming via write() (also verifying builtin:// address lookup!) clears attention immediately
    manager.write("builtin://osc-term", "yes", true);
    await waitFor(() => {
      const latest = manager.getTerminalStatusEntries().find((e) => e.name === "osc-term");
      return latest?.state === "exited";
    });

    expect(events.some((e) => e.kind === "upsert" && e.entry.state === "running" && e.entry.rawState === "resumed")).toBe(true);
    const finalEntry = manager.getTerminalStatusEntries().find((e) => e.name === "osc-term");
    expect(finalEntry?.state).toBe("exited");
    expect(finalEntry?.snippet).toBeUndefined();
  }, 25_000);

  it("surfaces non-zero exit as errored with secret redaction and clears on kill", async () => {
    const events: InteractivePtyStatusChangeEvent[] = [];
    const manager = new InteractivePtyManager({
      promptIdleTimeoutMs: 0,
      onStatusChange: (ev) => events.push(ev),
    });
    managers.push(manager);

    const syntheticSecret = ["ghp", "11223344556677889900"].join("_");
    const script = `console.error("Failed with token ${syntheticSecret}"); process.exit(3);`;

    manager.start({
      name: "fail-term",
      command: [process.execPath, "-e", script],
    });

    await waitFor(() =>
      events.some((e) => e.kind === "upsert" && e.entry.state === "errored"),
    );

    const errored = events.find((e) => e.kind === "upsert" && e.entry.state === "errored")!;
    expect(errored.entry).toMatchObject({
      address: "builtin://fail-term",
      name: "fail-term",
      state: "errored",
      rawState: "exit_3",
    });
    expect(errored.entry.snippet).toContain("[REDACTED_SECRET]");
    expect(errored.entry.snippet).not.toContain(syntheticSecret);
    expect(errored.entry.fingerprint).toBeTruthy();

    await manager.kill("fail-term");
    expect(
      events.some(
        (e) =>
          e.kind === "remove" &&
          e.entry.address === "builtin://fail-term" &&
          e.entry.state === "exited",
      ),
    ).toBe(true);
    expect(manager.getTerminalStatusEntries()).toHaveLength(0);
  }, 25_000);

  it("detects prompt-idle waiting_input without OSC 7501 and clears when resumed", async () => {
    const events: InteractivePtyStatusChangeEvent[] = [];
    const manager = new InteractivePtyManager({
      promptIdleTimeoutMs: 150,
      onStatusChange: (ev) => events.push(ev),
    });
    managers.push(manager);

    const script = [
      'process.stdout.write("Overwrite existing config? [y/N]");',
      'process.stdin.resume();',
      'process.stdin.once("data", () => { process.stdout.write("\\nContinuing...\\n"); setTimeout(() => process.exit(0), 50); });',
    ].join(" ");

    manager.start({
      name: "prompt-idle-term",
      command: [process.execPath, "-e", script],
    });

    await waitFor(() =>
      events.some(
        (e) =>
          e.kind === "upsert" &&
          e.entry.name === "prompt-idle-term" &&
          e.entry.state === "waiting_input",
      ),
    );

    const promptEvent = events.find(
      (e) => e.kind === "upsert" && e.entry.state === "waiting_input",
    )!;
    expect(promptEvent.entry.rawState).toBe("prompt_idle");
    expect(promptEvent.entry.snippet).toContain("Overwrite existing config? [y/N]");

    manager.write("prompt-idle-term", "y", true);
    await waitFor(() => {
      const latest = manager.getTerminalStatusEntries().find((e) => e.name === "prompt-idle-term");
      return latest?.state === "exited";
    });
  }, 25_000);
});
