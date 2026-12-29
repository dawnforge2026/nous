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
  let fenceHasContent = false;

  const closingBytes = () =>
    activeFence ? Buffer.byteLength(`\n${activeFence.marker}`, "utf-8") : 0;

  const flushChunk = () => {
    if (bufLines.length === 0) return;
    if (activeFence) {
      if (!fenceHasContent && bufLines[bufLines.length - 1] === activeFence.header) {
        // Avoid emitting a spurious empty fenced code block when the opening fence had no body lines yet.
        bufLines.pop();
        if (bufLines.length > 0) {
          chunks.push(bufLines.join("\n"));
        }
      } else {
        bufLines.push(activeFence.marker);
        chunks.push(bufLines.join("\n"));
      }
      bufLines = [activeFence.header];
      bufBytes = Buffer.byteLength(activeFence.header, "utf-8");
      fenceHasContent = false;
      return;
    }

    chunks.push(bufLines.join("\n"));
    bufLines = [];
    bufBytes = 0;
  };

  for (const rawLine of lines) {
    // Check fence toggle
    const fenceMatch = FENCE_OPEN_RE.exec(rawLine);
    let toggledFence: { marker: string; header: string } | null | undefined = undefined;
    if (fenceMatch) {
      const marker = fenceMatch[2]!;
      const info = (fenceMatch[3] ?? "").trim();
      if (!activeFence) {
        const candidateHeader = `${marker}${info}`;
        const minFenceBlockBytes =
          Buffer.byteLength(candidateHeader, "utf-8") +
          Buffer.byteLength(`\n${marker}`, "utf-8");
        // Only treat as a reopenable fence if header + closing marker fit within limit with room for content.
        if (minFenceBlockBytes + 2 <= limit) {
          toggledFence = { marker, header: candidateHeader };
        }
      } else if (
        marker[0] === activeFence.marker[0] &&
        marker.length >= activeFence.marker.length &&
        info === ""
      ) {
        toggledFence = null;
      }
    }

    const isOpeningFence = toggledFence !== undefined && toggledFence !== null;
    const isClosingFence = toggledFence === null;

    if (isOpeningFence && toggledFence) {
      const openingCloseReserve = Buffer.byteLength(`\n${toggledFence.marker}`, "utf-8");
      const openLine = toggledFence.header;
      const openBytes = Buffer.byteLength(openLine, "utf-8");
      const sepBytes = bufLines.length > 0 ? 1 : 0;
      if (bufBytes + sepBytes + openBytes + openingCloseReserve > limit && bufLines.length > 0) {
        flushChunk();
      }
      if (bufLines.length > 0) bufBytes += 1;
      bufLines.push(openLine);
      bufBytes += openBytes;
      activeFence = toggledFence;
      fenceHasContent = false;
      continue;
    }

    if (isClosingFence && activeFence) {
      // Closing fence needs closingReserve = 0 so it never prematurely flushes into an empty block.
      const sepBytes = bufLines.length > 0 ? 1 : 0;
      const rawBytes = Buffer.byteLength(rawLine, "utf-8");
      const closeLine =
        bufBytes + sepBytes + rawBytes <= limit ? rawLine : activeFence.marker;
      const closeBytes = Buffer.byteLength(closeLine, "utf-8");
      if (bufBytes + sepBytes + closeBytes > limit && bufLines.length > 0) {
        flushChunk();
      }
      if (bufLines.length > 0) bufBytes += 1;
      bufLines.push(closeLine);
      bufBytes += closeBytes;
      activeFence = null;
      fenceHasContent = false;
      continue;
    }

    const lineReserve = closingBytes();
    const headerReserve = activeFence ? Buffer.byteLength(`${activeFence.header}\n`, "utf-8") : 0;
    const singleLineBudget = Math.max(1, limit - lineReserve - headerReserve);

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
      if (activeFence) {
        fenceHasContent = true;
      }
    }
  }

  if (bufLines.length > 0) {
    chunks.push(bufLines.join("\n"));
  }

  return chunks;
}
