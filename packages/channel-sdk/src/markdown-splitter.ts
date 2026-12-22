const FENCE_OPEN_RE = /^(\s*)(`{3,}|~{3,})([^\r\n]*)$/;

function sliceUtf8Safe(text: string, maxBytes: number): string[] {
  if (Buffer.byteLength(text, "utf-8") <= maxBytes) return [text];
  const parts: string[] = [];
  let current = "";
  let currentBytes = 0;

  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf-8");
    if (currentBytes + chBytes > maxBytes && current.length > 0) {
      parts.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) parts.push(current);
  return parts;
}

/**
 * Splits Markdown cleanly by UTF-8 byte limit without breaking fenced code blocks.
 * If a split falls inside a fenced code block (```ts ... ```), it closes the fence at
 * the end of the current chunk and re-opens the same fence header on the next chunk.
 */
export function splitMarkdownLossless(markdown: string, maxMessageBytes: number): string[] {
  const limit = Math.max(64, maxMessageBytes);
  if (Buffer.byteLength(markdown, "utf-8") <= limit) {
    return [markdown];
  }

  const lines = markdown.split("\n");
  const chunks: string[] = [];
  let bufLines: string[] = [];
  let bufBytes = 0;

  let activeFence: { marker: string; header: string } | null = null;

  const closingBytes = () =>
    activeFence ? Buffer.byteLength(`\n${activeFence.marker}`, "utf-8") : 0;

  const flushChunk = () => {
    if (bufLines.length === 0) return;
    if (activeFence) {
      bufLines.push(activeFence.marker);
    }
    chunks.push(bufLines.join("\n"));
    bufLines = [];
    bufBytes = 0;
    if (activeFence) {
      bufLines.push(activeFence.header);
      bufBytes = Buffer.byteLength(activeFence.header, "utf-8");
    }
  };

  for (const rawLine of lines) {
    // Check fence toggle
    const fenceMatch = FENCE_OPEN_RE.exec(rawLine);
    let toggledFence: { marker: string; header: string } | null | undefined = undefined;
    if (fenceMatch) {
      const marker = fenceMatch[2]!;
      const info = (fenceMatch[3] ?? "").trim();
      if (!activeFence) {
        toggledFence = { marker, header: `${marker}${info}` };
      } else if (
        marker[0] === activeFence.marker[0] &&
        marker.length >= activeFence.marker.length &&
        info === ""
      ) {
        toggledFence = null;
      }
    }

    const lineReserve = activeFence ? Buffer.byteLength(`\n${activeFence.marker}`, "utf-8") : 0;
    const singleLineBudget = Math.max(32, limit - lineReserve - (activeFence ? Buffer.byteLength(`${activeFence.header}\n`, "utf-8") : 0));

    const segments =
      Buffer.byteLength(rawLine, "utf-8") > singleLineBudget
        ? sliceUtf8Safe(rawLine, singleLineBudget)
        : [rawLine];

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      const sepBytes = bufLines.length > 0 ? 1 : 0;
      const segBytes = Buffer.byteLength(seg, "utf-8");
      const projected = bufBytes + sepBytes + segBytes + closingBytes();

      if (projected > limit && bufLines.length > 0) {
        flushChunk();
      }

      if (bufLines.length > 0) bufBytes += 1;
      bufLines.push(seg);
      bufBytes += segBytes;
    }

    if (toggledFence !== undefined) {
      activeFence = toggledFence;
    }
  }

  if (bufLines.length > 0) {
    chunks.push(bufLines.join("\n"));
  }

  return chunks;
}
