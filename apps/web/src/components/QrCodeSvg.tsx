import { useMemo } from "react";

/**
 * Lightweight, zero-dependency ISO/IEC 18004 QR Code (Byte mode, Error Correction Level L,
 * Versions 1–25, up to 1,273 UTF-8 bytes) rendered as a crisp SVG path.
 */

interface QrVersionSpec {
  version: number;
  totalCodewords: number;
  ecCodewordsPerBlock: number;
  numBlocksGroup1: number;
  dataCodewordsGroup1: number;
  numBlocksGroup2: number;
  dataCodewordsGroup2: number;
  alignmentCoords: number[];
}

// ISO/IEC 18004 Table 9 (Error Correction Level L) + Annex E alignment coordinates for Versions 1..25
const QR_SPECS_L: QrVersionSpec[] = [
  { version: 1, totalCodewords: 26, ecCodewordsPerBlock: 7, numBlocksGroup1: 1, dataCodewordsGroup1: 19, numBlocksGroup2: 0, dataCodewordsGroup2: 0, alignmentCoords: [] },
  { version: 2, totalCodewords: 44, ecCodewordsPerBlock: 10, numBlocksGroup1: 1, dataCodewordsGroup1: 34, numBlocksGroup2: 0, dataCodewordsGroup2: 0, alignmentCoords: [6, 18] },
  { version: 3, totalCodewords: 70, ecCodewordsPerBlock: 15, numBlocksGroup1: 1, dataCodewordsGroup1: 55, numBlocksGroup2: 0, dataCodewordsGroup2: 0, alignmentCoords: [6, 22] },
  { version: 4, totalCodewords: 100, ecCodewordsPerBlock: 20, numBlocksGroup1: 1, dataCodewordsGroup1: 80, numBlocksGroup2: 0, dataCodewordsGroup2: 0, alignmentCoords: [6, 26] },
  { version: 5, totalCodewords: 134, ecCodewordsPerBlock: 26, numBlocksGroup1: 1, dataCodewordsGroup1: 108, numBlocksGroup2: 0, dataCodewordsGroup2: 0, alignmentCoords: [6, 30] },
  { version: 6, totalCodewords: 172, ecCodewordsPerBlock: 18, numBlocksGroup1: 2, dataCodewordsGroup1: 68, numBlocksGroup2: 0, dataCodewordsGroup2: 0, alignmentCoords: [6, 34] },
  { version: 7, totalCodewords: 196, ecCodewordsPerBlock: 20, numBlocksGroup1: 2, dataCodewordsGroup1: 78, numBlocksGroup2: 0, dataCodewordsGroup2: 0, alignmentCoords: [6, 22, 38] },
  { version: 8, totalCodewords: 242, ecCodewordsPerBlock: 24, numBlocksGroup1: 2, dataCodewordsGroup1: 97, numBlocksGroup2: 0, dataCodewordsGroup2: 0, alignmentCoords: [6, 24, 42] },
  { version: 9, totalCodewords: 292, ecCodewordsPerBlock: 30, numBlocksGroup1: 2, dataCodewordsGroup1: 116, numBlocksGroup2: 0, dataCodewordsGroup2: 0, alignmentCoords: [6, 26, 46] },
  { version: 10, totalCodewords: 346, ecCodewordsPerBlock: 18, numBlocksGroup1: 2, dataCodewordsGroup1: 68, numBlocksGroup2: 2, dataCodewordsGroup2: 69, alignmentCoords: [6, 28, 50] },
  { version: 11, totalCodewords: 404, ecCodewordsPerBlock: 20, numBlocksGroup1: 4, dataCodewordsGroup1: 81, numBlocksGroup2: 0, dataCodewordsGroup2: 0, alignmentCoords: [6, 30, 54] },
  { version: 12, totalCodewords: 466, ecCodewordsPerBlock: 24, numBlocksGroup1: 2, dataCodewordsGroup1: 92, numBlocksGroup2: 2, dataCodewordsGroup2: 93, alignmentCoords: [6, 32, 58] },
  { version: 13, totalCodewords: 532, ecCodewordsPerBlock: 26, numBlocksGroup1: 4, dataCodewordsGroup1: 107, numBlocksGroup2: 0, dataCodewordsGroup2: 0, alignmentCoords: [6, 34, 62] },
  { version: 14, totalCodewords: 581, ecCodewordsPerBlock: 30, numBlocksGroup1: 3, dataCodewordsGroup1: 115, numBlocksGroup2: 1, dataCodewordsGroup2: 116, alignmentCoords: [6, 26, 46, 66] },
  { version: 15, totalCodewords: 655, ecCodewordsPerBlock: 22, numBlocksGroup1: 5, dataCodewordsGroup1: 87, numBlocksGroup2: 1, dataCodewordsGroup2: 88, alignmentCoords: [6, 26, 48, 70] },
  { version: 16, totalCodewords: 733, ecCodewordsPerBlock: 24, numBlocksGroup1: 5, dataCodewordsGroup1: 98, numBlocksGroup2: 1, dataCodewordsGroup2: 99, alignmentCoords: [6, 26, 50, 74] },
  { version: 17, totalCodewords: 815, ecCodewordsPerBlock: 28, numBlocksGroup1: 1, dataCodewordsGroup1: 107, numBlocksGroup2: 5, dataCodewordsGroup2: 108, alignmentCoords: [6, 30, 54, 78] },
  { version: 18, totalCodewords: 901, ecCodewordsPerBlock: 30, numBlocksGroup1: 5, dataCodewordsGroup1: 120, numBlocksGroup2: 1, dataCodewordsGroup2: 121, alignmentCoords: [6, 30, 56, 82] },
  { version: 19, totalCodewords: 991, ecCodewordsPerBlock: 28, numBlocksGroup1: 3, dataCodewordsGroup1: 113, numBlocksGroup2: 4, dataCodewordsGroup2: 114, alignmentCoords: [6, 30, 58, 86] },
  { version: 20, totalCodewords: 1085, ecCodewordsPerBlock: 28, numBlocksGroup1: 3, dataCodewordsGroup1: 107, numBlocksGroup2: 5, dataCodewordsGroup2: 108, alignmentCoords: [6, 34, 62, 90] },
  { version: 21, totalCodewords: 1156, ecCodewordsPerBlock: 28, numBlocksGroup1: 4, dataCodewordsGroup1: 116, numBlocksGroup2: 4, dataCodewordsGroup2: 117, alignmentCoords: [6, 28, 50, 72, 94] },
  { version: 22, totalCodewords: 1258, ecCodewordsPerBlock: 28, numBlocksGroup1: 2, dataCodewordsGroup1: 111, numBlocksGroup2: 7, dataCodewordsGroup2: 112, alignmentCoords: [6, 26, 50, 74, 98] },
  { version: 23, totalCodewords: 1364, ecCodewordsPerBlock: 30, numBlocksGroup1: 4, dataCodewordsGroup1: 121, numBlocksGroup2: 5, dataCodewordsGroup2: 122, alignmentCoords: [6, 30, 54, 78, 102] },
  { version: 24, totalCodewords: 1474, ecCodewordsPerBlock: 30, numBlocksGroup1: 6, dataCodewordsGroup1: 117, numBlocksGroup2: 4, dataCodewordsGroup2: 118, alignmentCoords: [6, 28, 54, 80, 106] },
  { version: 25, totalCodewords: 1588, ecCodewordsPerBlock: 26, numBlocksGroup1: 8, dataCodewordsGroup1: 106, numBlocksGroup2: 4, dataCodewordsGroup2: 107, alignmentCoords: [6, 32, 58, 84, 110] },
];

// GF(256) exp/log tables with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = next[j]! ^ poly[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i]! ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j += 1) {
        rem[j] = rem[j]! ^ gfMul(gen[j + 1]!, factor);
      }
    }
  }
  return rem;
}

function selectSpec(byteLength: number): QrVersionSpec {
  for (const spec of QR_SPECS_L) {
    const totalDataBytes =
      spec.numBlocksGroup1 * spec.dataCodewordsGroup1 +
      spec.numBlocksGroup2 * spec.dataCodewordsGroup2;
    const countBits = spec.version < 10 ? 8 : 16;
    const overheadBits = 4 + countBits;
    const maxBytes = Math.floor((totalDataBytes * 8 - overheadBits) / 8);
    if (byteLength <= maxBytes) return spec;
  }
  throw new Error(`QR payload too large (${byteLength} bytes; max 1273 bytes)`);
}

function buildFinalCodewords(bytes: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const totalDataBytes =
    spec.numBlocksGroup1 * spec.dataCodewordsGroup1 +
    spec.numBlocksGroup2 * spec.dataCodewordsGroup2;
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };

  // Mode indicator: 0100 (Byte mode)
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version < 10 ? 8 : 16);
  for (let i = 0; i < bytes.length; i += 1) {
    pushBits(bytes[i]!, 8);
  }

  // Terminator (up to 4 zero bits)
  const capBits = totalDataBytes * 8;
  const termBits = Math.min(4, capBits - bits.length);
  for (let i = 0; i < termBits; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = new Uint8Array(totalDataBytes);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let b = 0; b < 8; b += 1) v = (v << 1) | bits[i + b]!;
    data[byteIdx++] = v;
  }
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (byteIdx < totalDataBytes) {
    data[byteIdx++] = padBytes[padIdx & 1]!;
    padIdx += 1;
  }

  // Split into RS blocks & compute EC codewords
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < spec.numBlocksGroup1; i += 1) {
    const blk = data.subarray(offset, offset + spec.dataCodewordsGroup1);
    offset += spec.dataCodewordsGroup1;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeRemainder(blk, spec.ecCodewordsPerBlock));
  }
  for (let i = 0; i < spec.numBlocksGroup2; i += 1) {
    const blk = data.subarray(offset, offset + spec.dataCodewordsGroup2);
    offset += spec.dataCodewordsGroup2;
    dataBlocks.push(blk);
    ecBlocks.push(rsComputeRemainder(blk, spec.ecCodewordsPerBlock));
  }

  // Interleave data codewords, then EC codewords
  const out = new Uint8Array(spec.totalCodewords);
  let pos = 0;
  const maxDataLen = Math.max(spec.dataCodewordsGroup1, spec.dataCodewordsGroup2);
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const blk of dataBlocks) {
      if (i < blk.length) out[pos++] = blk[i]!;
    }
  }
  for (let i = 0; i < spec.ecCodewordsPerBlock; i += 1) {
    for (const ec of ecBlocks) {
      out[pos++] = ec[i]!;
    }
  }
  return out;
}

function computeFormatBitsL(mask: number): number {
  // EC Level L = 01
  const data = (0b01 << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

function maskCondition(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function scoreMaskPenalty(modules: Uint8Array, size: number): number {
  let penalty = 0;
  const at = (r: number, c: number) => modules[r * size + c]!;

  // Rule 1: adjacent modules in row/col of same color
  for (let r = 0; r < size; r += 1) {
    let runVal = at(r, 0);
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      const v = at(r, c);
      if (v === runVal) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runVal = v;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c += 1) {
    let runVal = at(0, c);
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      const v = at(r, c);
      if (v === runVal) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runVal = v;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = at(r, c);
      if (v === at(r, c + 1) && v === at(r + 1, c) && v === at(r + 1, c + 1)) {
        penalty += 3;
      }
    }
  }

  // Rule 4: dark module balance
  let dark = 0;
  for (let i = 0; i < modules.length; i += 1) dark += modules[i]!;
  const k = Math.floor(Math.abs((dark * 100) / modules.length - 50) / 5);
  penalty += k * 10;

  return penalty;
}

export interface QrMatrix {
  version: number;
  size: number;
  modules: Uint8Array;
}

/**
 * Encodes a UTF-8 string into a standards-compliant ISO/IEC 18004 QR Code matrix.
 */
export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const spec = selectSpec(bytes.length);
  const codewords = buildFinalCodewords(bytes, spec);
  const size = spec.version * 4 + 17;

  const base = new Uint8Array(size * size);
  const isFunc = new Uint8Array(size * size);

  const setFunc = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    base[r * size + c] = dark ? 1 : 0;
    isFunc[r * size + c] = 1;
  };

  // Finder patterns + separators
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inOuter &&
          (dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFunc(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const coords = spec.alignmentCoords;
  for (const rCenter of coords) {
    for (const cCenter of coords) {
      const overlapsFinder =
        (rCenter <= 8 && cCenter <= 8) ||
        (rCenter <= 8 && cCenter >= size - 9) ||
        (rCenter >= size - 9 && cCenter <= 8);
      if (overlapsFinder) continue;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(rCenter + dr, cCenter + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info & dark module
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    setFunc(8, size - 1 - i, false);
    setFunc(size - 1 - i, 8, false);
  }
  setFunc(size - 8, 8, true); // Mandatory dark module

  // Version info for versions >= 7
  if (spec.version >= 7) {
    const vBits = computeVersionBits(spec.version);
    for (let i = 0; i < 18; i += 1) {
      const bit = ((vBits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  // Place data bits in 2-column upward/downward zigzag
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let colOff = 0; colOff < 2; colOff += 1) {
        const c = right - colOff;
        if (isFunc[r * size + c]) continue;
        let dark = false;
        if (bitIndex < totalBits) {
          dark = ((codewords[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1) === 1;
          bitIndex += 1;
        }
        base[r * size + c] = dark ? 1 : 0;
      }
    }
    upward = !upward;
  }

  // Evaluate all 8 masks and pick lowest penalty
  let bestModules = base;
  let bestPenalty = Number.POSITIVE_INFINITY;

  for (let mask = 0; mask < 8; mask += 1) {
    const cand = new Uint8Array(base);
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (!isFunc[r * size + c] && maskCondition(mask, r, c)) {
          cand[r * size + c] = cand[r * size + c]! ^ 1;
        }
      }
    }

    // Write format info bits per ISO/IEC 18004 Section 7.9 / Figure 25 (MSB bit 14 first, LSB bit 0 last)
    const fmt = computeFormatBitsL(mask);
    for (let i = 0; i <= 5; i += 1) {
      const bit = (fmt >>> (14 - i)) & 1;
      cand[8 * size + i] = bit;
      cand[(size - 1 - i) * size + 8] = bit;
    }
    const bit8 = (fmt >>> 8) & 1;
    cand[8 * size + 7] = bit8;
    cand[(size - 7) * size + 8] = bit8;

    const bit7 = (fmt >>> 7) & 1;
    cand[8 * size + 8] = bit7;
    cand[8 * size + (size - 8)] = bit7;

    const bit6 = (fmt >>> 6) & 1;
    cand[7 * size + 8] = bit6;
    cand[8 * size + (size - 7)] = bit6;

    for (let i = 9; i < 15; i += 1) {
      const bit = (fmt >>> (14 - i)) & 1;
      cand[(14 - i) * size + 8] = bit;
      cand[8 * size + (size - 15 + i)] = bit;
    }

    const penalty = scoreMaskPenalty(cand, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestModules = cand;
    }
  }

  return { version: spec.version, size, modules: bestModules };
}

export interface QrCodeSvgProps {
  value: string;
  sizePx?: number;
  quietZone?: number;
  label?: string;
}

export function QrCodeSvg({
  value,
  sizePx = 220,
  quietZone = 4,
  label = "Mobile Pairing QR Code",
}: QrCodeSvgProps) {
  const { viewBoxSize, pathData, version } = useMemo(() => {
    const qr = encodeQrMatrix(value);
    const segments: string[] = [];
    for (let r = 0; r < qr.size; r += 1) {
      for (let c = 0; c < qr.size; c += 1) {
        if (qr.modules[r * qr.size + c]) {
          segments.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`);
        }
      }
    }
    return {
      viewBoxSize: qr.size + quietZone * 2,
      pathData: segments.join(""),
      version: qr.version,
    };
  }, [value, quietZone]);

  return (
    <svg
      role="img"
      aria-label={label}
      data-testid="mobile-pairing-qr-svg"
      data-qr-version={version}
      width={sizePx}
      height={sizePx}
      viewBox={`0 0 ${viewBoxSize} ${viewBoxSize}`}
      shapeRendering="crispEdges"
      style={{
        display: "block",
        background: "#ffffff",
        borderRadius: 8,
        border: "1px solid var(--border-hairline)",
      }}
    >
      <rect width={viewBoxSize} height={viewBoxSize} fill="#ffffff" />
      <path d={pathData} fill="#111111" />
    </svg>
  );
}
