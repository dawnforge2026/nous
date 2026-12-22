import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import WebSocket from "ws";

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const AB_BIN = join(__dirname, "..", "node_modules", ".bin", "agent-browser");

function startTestPageServer(): Promise<{ url: string; close: () => Promise<void> }> {
  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Nous Browser Spike</title></head>
<body style="font-family:sans-serif;padding:24px;">
  <h1>Nous Browser Spike</h1>
  <input id="txt" aria-label="Message Input" placeholder="type here" style="font-size:20px;padding:8px;width:300px;" />
  <button id="btn-ok" style="font-size:20px;padding:8px 16px;">Submit</button>
  <button id="btn-err" style="font-size:20px;padding:8px 16px;">Trigger Error</button>
  <div id="status" role="status">INITIAL</div>
  <script>
    const input = document.getElementById('txt');
    const status = document.getElementById('status');
    document.getElementById('btn-ok').addEventListener('click', () => {
      status.textContent = 'SUBMITTED:' + input.value;
    });
    document.getElementById('btn-err').addEventListener('click', () => {
      fetch('/api/missing-404');
      setTimeout(() => { throw new Error('INTENTIONAL_SPIKE_JS_ERROR'); }, 20);
    });
  </script>
</body>
</html>`;

  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      if (req.url === "/api/missing-404") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Failed to bind test server");
      resolve({
        url: `http://127.0.0.1:${addr.port}/`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

async function main() {
  console.log("=== SPIKE 3: vercel-labs/agent-browser@0.45.1 + Real Chrome + Observe + Stream Ack ===");
  const sessionName = `nous-spike-${Date.now()}`;
  const ab = async (args: string[]) => {
    const res = await execFileAsync(AB_BIN, ["--session", sessionName, ...args], {
      timeout: 30000,
      env: { ...process.env },
    });
    return res.stdout.trim();
  };

  const pageServer = await startTestPageServer();
  try {
    const version = (await execFileAsync(AB_BIN, ["--version"])).stdout.trim();

    // 1. Open test page in real Chrome (headless)
    await ab(["open", pageServer.url]);

    // 2. Snapshot with @e1 refs
    const snap1 = await ab(["snapshot", "-i"]);

    // Find input ref and buttons from snapshot
    const inputMatch = snap1.match(/textbox[^\n]*\[ref=(e\d+)\]/i);
    const submitMatch = snap1.match(/button "Submit"[^\n]*\[ref=(e\d+)\]/i);
    const errBtnMatch = snap1.match(/button "Trigger Error"[^\n]*\[ref=(e\d+)\]/i);

    if (!inputMatch?.[1] || !submitMatch?.[1] || !errBtnMatch?.[1]) {
      throw new Error(`Could not locate expected refs in snapshot:\n${snap1}`);
    }

    // 3. Fill with Chinese text & click with --observe (tests Chinese fill + delta observation!)
    await ab(["fill", `@${inputMatch[1]}`, "你好Nous中文测试"]);
    const observeSubmit = await ab(["--observe", "click", `@${submitMatch[1]}`]);
    const statusText = await ab(["get", "text", "#status"]);

    // 4. Trigger intentional 404 + uncaught JS error with --observe
    const observeErr = await ab(["--observe", "click", `@${errBtnMatch[1]}`]);
    await new Promise((r) => setTimeout(r, 200));
    const errorsOut = await ab(["errors"]);

    // 5. Verify stream server + end-to-end ack pacing + mouse/keyboard input injection (no Origin header)
    const parseStreamStatus = (raw: string) => {
      const parsed = JSON.parse(raw) as {
        enabled?: boolean;
        port?: number;
        data?: { enabled?: boolean; port?: number };
      };
      return parsed.data ?? parsed;
    };
    const streamStatusRaw = await ab(["stream", "status", "--json"]);
    let streamStatus = parseStreamStatus(streamStatusRaw);
    if (!streamStatus.enabled || !streamStatus.port) {
      await ab(["stream", "enable"]);
      streamStatus = parseStreamStatus(await ab(["stream", "status", "--json"]));
    }
    if (!streamStatus.port) {
      throw new Error(`No stream port in response: ${JSON.stringify(streamStatus)} (raw=${streamStatusRaw})`);
    }
    const streamPort = streamStatus.port;
    const streamResult = await new Promise<{
      connected: boolean;
      framesReceived: number;
      seqs: number[];
      firstFrameBytes: number;
      deviceSize: { w: number; h: number } | null;
      ackSent: number;
    }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${streamPort}/?pacing=ack&maxFps=10`);
      let framesReceived = 0;
      const seqs: number[] = [];
      let firstFrameBytes = 0;
      let deviceSize: { w: number; h: number } | null = null;
      let ackSent = 0;
      let connected = false;

      const timer = setTimeout(() => {
        ws.close();
        resolve({ connected, framesReceived, seqs, firstFrameBytes, deviceSize, ackSent });
      }, 4000);

      ws.on("open", () => {
        connected = true;
      });

      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          type: string;
          seq?: number;
          data?: string;
          metadata?: { deviceWidth?: number; deviceHeight?: number };
        };
        if (msg.type === "frame" && typeof msg.seq === "number") {
          framesReceived++;
          seqs.push(msg.seq);
          if (framesReceived === 1) {
            firstFrameBytes = msg.data ? Buffer.from(msg.data, "base64").length : 0;
            deviceSize = {
              w: msg.metadata?.deviceWidth ?? 0,
              h: msg.metadata?.deviceHeight ?? 0,
            };
            // Inject mouse click + keyboard char to trigger repaint & verify input path
            ws.send(
              JSON.stringify({
                type: "input_mouse",
                eventType: "mousePressed",
                x: 60,
                y: 80,
                button: "left",
                clickCount: 1,
              }),
            );
            ws.send(
              JSON.stringify({
                type: "input_mouse",
                eventType: "mouseReleased",
                x: 60,
                y: 80,
                button: "left",
              }),
            );
          }
          // Send real end-to-end ack back to agent-browser!
          ws.send(JSON.stringify({ type: "ack", seq: msg.seq }));
          ackSent++;
          if (framesReceived >= 2) {
            clearTimeout(timer);
            ws.close();
            resolve({ connected, framesReceived, seqs, firstFrameBytes, deviceSize, ackSent });
          }
        }
      });

      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const summary = {
      version,
      refsFound: { input: inputMatch[1], submit: submitMatch[1], triggerErr: errBtnMatch[1] },
      chineseSubmitObserved:
        observeSubmit.includes("你好Nous中文测试") && statusText.includes("SUBMITTED:你好Nous中文测试"),
      statusText,
      errorCaptured:
        observeErr.includes("404") ||
        observeErr.includes("INTENTIONAL_SPIKE_JS_ERROR") ||
        errorsOut.includes("INTENTIONAL_SPIKE_JS_ERROR"),
      streamPort,
      streamResult,
      observeSubmitSnippet: observeSubmit.slice(0, 300),
      observeErrSnippet: observeErr.slice(0, 300),
      errorsOut: errorsOut.slice(0, 300),
    };

    const ok =
      summary.chineseSubmitObserved &&
      summary.errorCaptured &&
      streamResult.connected &&
      streamResult.framesReceived >= 1 &&
      streamResult.firstFrameBytes > 1000 &&
      streamResult.ackSent >= 1;

    console.log(`\n[${ok ? "PASS" : "FAIL"}] agent-browser Real Chrome + Observe + Stream Ack`);
    console.log(JSON.stringify(summary, null, 2));
    if (!ok) process.exitCode = 1;
  } finally {
    await ab(["close"]).catch(() => undefined);
    await pageServer.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
