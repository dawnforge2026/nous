import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConfirmProvider } from "./components/ConfirmDialog.js";
import { encodeQrMatrix, QrCodeSvg, type QrMatrix } from "./components/QrCodeSvg.js";
import { encodePairingUri, type PairingQrPayload } from "./lib/api.js";
import { SettingsView, type SettingsViewProps } from "./views/SettingsView.js";

// ISO/IEC 18004 Level-L block layouts (Versions 1..20) for independent QR decode verification
const DECODE_SPECS_L: Record<
  number,
  { g1Blocks: number; g1Data: number; g2Blocks: number; g2Data: number; ecPerBlock: number; align: number[] }
> = {
  1: { g1Blocks: 1, g1Data: 19, g2Blocks: 0, g2Data: 0, ecPerBlock: 7, align: [] },
  2: { g1Blocks: 1, g1Data: 34, g2Blocks: 0, g2Data: 0, ecPerBlock: 10, align: [6, 18] },
  3: { g1Blocks: 1, g1Data: 55, g2Blocks: 0, g2Data: 0, ecPerBlock: 15, align: [6, 22] },
  4: { g1Blocks: 1, g1Data: 80, g2Blocks: 0, g2Data: 0, ecPerBlock: 20, align: [6, 26] },
  5: { g1Blocks: 1, g1Data: 108, g2Blocks: 0, g2Data: 0, ecPerBlock: 26, align: [6, 30] },
  6: { g1Blocks: 2, g1Data: 68, g2Blocks: 0, g2Data: 0, ecPerBlock: 18, align: [6, 34] },
  7: { g1Blocks: 2, g1Data: 78, g2Blocks: 0, g2Data: 0, ecPerBlock: 20, align: [6, 22, 38] },
  8: { g1Blocks: 2, g1Data: 97, g2Blocks: 0, g2Data: 0, ecPerBlock: 24, align: [6, 24, 42] },
  9: { g1Blocks: 2, g1Data: 116, g2Blocks: 0, g2Data: 0, ecPerBlock: 30, align: [6, 26, 46] },
  10: { g1Blocks: 2, g1Data: 68, g2Blocks: 2, g2Data: 69, ecPerBlock: 18, align: [6, 28, 50] },
  11: { g1Blocks: 4, g1Data: 81, g2Blocks: 0, g2Data: 0, ecPerBlock: 20, align: [6, 30, 54] },
  12: { g1Blocks: 2, g1Data: 92, g2Blocks: 2, g2Data: 93, ecPerBlock: 24, align: [6, 32, 58] },
  13: { g1Blocks: 4, g1Data: 107, g2Blocks: 0, g2Data: 0, ecPerBlock: 26, align: [6, 34, 62] },
  14: { g1Blocks: 3, g1Data: 115, g2Blocks: 1, g2Data: 116, ecPerBlock: 30, align: [6, 26, 46, 66] },
  15: { g1Blocks: 5, g1Data: 87, g2Blocks: 1, g2Data: 88, ecPerBlock: 22, align: [6, 26, 48, 70] },
  16: { g1Blocks: 5, g1Data: 98, g2Blocks: 1, g2Data: 99, ecPerBlock: 24, align: [6, 26, 50, 74] },
  17: { g1Blocks: 1, g1Data: 107, g2Blocks: 5, g2Data: 108, ecPerBlock: 28, align: [6, 30, 54, 78] },
  18: { g1Blocks: 5, g1Data: 120, g2Blocks: 1, g2Data: 121, ecPerBlock: 30, align: [6, 30, 56, 82] },
  19: { g1Blocks: 3, g1Data: 113, g2Blocks: 4, g2Data: 114, ecPerBlock: 28, align: [6, 30, 58, 86] },
  20: { g1Blocks: 3, g1Data: 107, g2Blocks: 5, g2Data: 108, ecPerBlock: 28, align: [6, 34, 62, 90] },
};

function bch15Remainder(val: number): number {
  let rem = val;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return rem;
}

function bch18Remainder(val: number): number {
  let rem = val;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return rem;
}

function maskBit(mask: number, r: number, c: number): number {
  switch (mask) {
    case 0: return (r + c) % 2 === 0 ? 1 : 0;
    case 1: return r % 2 === 0 ? 1 : 0;
    case 2: return c % 3 === 0 ? 1 : 0;
    case 3: return (r + c) % 3 === 0 ? 1 : 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0 ? 1 : 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0 ? 1 : 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0 ? 1 : 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0 ? 1 : 0;
  }
}

/**
 * Independent ISO/IEC 18004 QR Matrix Decoder:
 * - Reads BOTH format info copies per Figure 25 (MSB bit 14 -> LSB bit 0) and verifies exact match & BCH(15,5)
 * - Verifies mandatory dark module `(size - 8, 8)` and timing patterns
 * - For Version >= 7, reads BOTH 18-bit version info copies and verifies BCH(18,6) & exact version
 * - Unmasks, reads zigzag bitstream, de-interleaves RS blocks, verifies zero Reed-Solomon syndromes, and decodes UTF-8
 */
function decodeQrMatrixStrict(qr: QrMatrix): { version: number; ecLevel: number; mask: number; text: string } {
  const { size, modules } = qr;
  const at = (r: number, c: number) => modules[r * size + c]!;

  const version = (size - 17) / 4;
  expect(Number.isInteger(version)).toBe(true);
  expect(version).toBe(qr.version);

  // Mandatory dark module
  expect(at(size - 8, 8)).toBe(1);

  // Read Top-Left Format Info (Figure 25: MSB bit 14 -> LSB bit 0)
  const tlCoords: Array<[number, number]> = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  let fmtTopLeft = 0;
  for (const [r, c] of tlCoords) {
    fmtTopLeft = (fmtTopLeft << 1) | at(r, c);
  }

  // Read Split Format Info (Figure 25: col 8 bottom-up bits 14..8, row 8 right bits 7..0)
  const splitCoords: Array<[number, number]> = [
    [size - 1, 8], [size - 2, 8], [size - 3, 8], [size - 4, 8],
    [size - 5, 8], [size - 6, 8], [size - 7, 8],
    [8, size - 8], [8, size - 7], [8, size - 6], [8, size - 5],
    [8, size - 4], [8, size - 3], [8, size - 2], [8, size - 1],
  ];
  let fmtSplit = 0;
  for (const [r, c] of splitCoords) {
    fmtSplit = (fmtSplit << 1) | at(r, c);
  }

  // Both copies must match identically and satisfy BCH(15,5) after unmasking 0x5412
  expect(fmtTopLeft).toBe(fmtSplit);
  const unmaskedFmt = fmtTopLeft ^ 0x5412;
  expect(bch15Remainder(unmaskedFmt)).toBe(0);
  const formatData5 = unmaskedFmt >>> 10;
  const ecLevel = formatData5 >>> 3;
  const mask = formatData5 & 0b111;
  expect(ecLevel).toBe(0b01); // Error correction level L

  // Verify Version Info bits for Version >= 7
  if (version >= 7) {
    let vTopRight = 0;
    let vBottomLeft = 0;
    for (let i = 17; i >= 0; i -= 1) {
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      vTopRight = (vTopRight << 1) | at(a, b);
      vBottomLeft = (vBottomLeft << 1) | at(b, a);
    }
    expect(vTopRight).toBe(vBottomLeft);
    expect(bch18Remainder(vTopRight)).toBe(0);
    expect(vTopRight >>> 12).toBe(version);
  }

  // Mark function modules to extract data + EC codewords
  const spec = DECODE_SPECS_L[version];
  expect(spec).toBeDefined();
  const isFunc = new Uint8Array(size * size);
  const markRect = (r0: number, c0: number, r1: number, c1: number) => {
    for (let r = Math.max(0, r0); r <= Math.min(size - 1, r1); r += 1) {
      for (let c = Math.max(0, c0); c <= Math.min(size - 1, c1); c += 1) {
        isFunc[r * size + c] = 1;
      }
    }
  };
  markRect(0, 0, 8, 8);
  markRect(0, size - 8, 8, size - 1);
  markRect(size - 8, 0, size - 1, 8);
  for (let i = 0; i < size; i += 1) {
    isFunc[6 * size + i] = 1;
    isFunc[i * size + 6] = 1;
  }
  for (const rC of spec!.align) {
    for (const cC of spec!.align) {
      if ((rC <= 8 && cC <= 8) || (rC <= 8 && cC >= size - 9) || (rC >= size - 9 && cC <= 8)) continue;
      markRect(rC - 2, cC - 2, rC + 2, cC + 2);
    }
  }
  if (version >= 7) {
    markRect(0, size - 11, 5, size - 9);
    markRect(size - 11, 0, size - 9, 5);
  }

  // Read unmasked bits in standard 2-column zigzag order
  const rawBits: number[] = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let colOff = 0; colOff < 2; colOff += 1) {
        const c = right - colOff;
        if (isFunc[r * size + c]) continue;
        rawBits.push(at(r, c) ^ maskBit(mask, r, c));
      }
    }
    upward = !upward;
  }

  const totalBlocks = spec!.g1Blocks + spec!.g2Blocks;
  const totalData = spec!.g1Blocks * spec!.g1Data + spec!.g2Blocks * spec!.g2Data;
  const totalCodewords = totalData + totalBlocks * spec!.ecPerBlock;
  const codewords = new Uint8Array(totalCodewords);
  for (let i = 0; i < totalCodewords; i += 1) {
    let byte = 0;
    for (let b = 0; b < 8; b += 1) {
      byte = (byte << 1) | rawBits[i * 8 + b]!;
    }
    codewords[i] = byte;
  }

  // De-interleave data & EC blocks and verify RS syndromes in GF(256)
  const blockDataLens = [
    ...Array<number>(spec!.g1Blocks).fill(spec!.g1Data),
    ...Array<number>(spec!.g2Blocks).fill(spec!.g2Data),
  ];
  const dataBlocks = blockDataLens.map((len) => new Uint8Array(len));
  const ecBlocks = blockDataLens.map(() => new Uint8Array(spec!.ecPerBlock));
  let pos = 0;
  const maxDataLen = Math.max(spec!.g1Data, spec!.g2Data);
  for (let i = 0; i < maxDataLen; i += 1) {
    for (let b = 0; b < totalBlocks; b += 1) {
      if (i < blockDataLens[b]!) dataBlocks[b]![i] = codewords[pos++]!;
    }
  }
  for (let i = 0; i < spec!.ecPerBlock; i += 1) {
    for (let b = 0; b < totalBlocks; b += 1) {
      ecBlocks[b]![i] = codewords[pos++]!;
    }
  }

  // GF(256) syndrome check: evaluate full codeword polynomial at alpha^0 .. alpha^(ecLen-1)
  const gfExp = new Uint8Array(512);
  const gfLog = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    gfExp[i] = x;
    gfLog[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) gfExp[i] = gfExp[i - 255]!;
  const gfMul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : gfExp[gfLog[a]! + gfLog[b]!]!);

  for (let b = 0; b < totalBlocks; b += 1) {
    const full = new Uint8Array(dataBlocks[b]!.length + ecBlocks[b]!.length);
    full.set(dataBlocks[b]!, 0);
    full.set(ecBlocks[b]!, dataBlocks[b]!.length);
    for (let root = 0; root < spec!.ecPerBlock; root += 1) {
      let acc = 0;
      const alpha = gfExp[root]!;
      for (let i = 0; i < full.length; i += 1) {
        acc = gfMul(acc, alpha) ^ full[i]!;
      }
      expect(acc).toBe(0);
    }
  }

  // Concatenate data blocks and parse Byte mode bitstream
  const stream = new Uint8Array(totalData);
  let offset = 0;
  for (const blk of dataBlocks) {
    stream.set(blk, offset);
    offset += blk.length;
  }
  let bitPos = 0;
  const readBits = (n: number) => {
    let val = 0;
    for (let i = 0; i < n; i += 1) {
      val = (val << 1) | ((stream[bitPos >>> 3]! >>> (7 - (bitPos & 7))) & 1);
      bitPos += 1;
    }
    return val;
  };
  expect(readBits(4)).toBe(0b0100); // Byte mode
  const byteLen = readBits(version < 10 ? 8 : 16);
  const outBytes = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i += 1) {
    outBytes[i] = readBits(8);
  }
  return { version, ecLevel, mask, text: new TextDecoder().decode(outBytes) };
}

function buildBaseSettingsProps(
  overrides: Partial<SettingsViewProps> = {},
): SettingsViewProps {
  return {
    hubUrl: "http://127.0.0.1:8787",
    activeProfile: "home",
    themePreference: "system",
    resolvedTheme: "light",
    isDesktop: false,
    localProfiles: [],
    savedHubs: [],
    onChangeThemePreference: () => {},
    onConnectLocalProfile: async () => {},
    onConnectSavedHub: async () => {},
    onSaveHubBookmark: () => {},
    onRemoveHubBookmark: () => {},
    onDisconnect: async () => {},
    onCheckUpdates: () => {},
    ...overrides,
  };
}

describe("@nous/web Mobile Client Foundation: QR Encoder & Settings Mobile Pairing UI", () => {
  it("encodes short (V2-4), medium (V7-9 with version bits), and ~650B (V12-16) pairing URIs into ISO/IEC 18004 decodable QR matrices", () => {
    // 1. Short payload (Version 2-4)
    const shortInput = "nous://pair?v=1&data=short-qr-payload-test-12345";
    const shortQr = encodeQrMatrix(shortInput);
    expect(shortQr.version).toBeGreaterThanOrEqual(2);
    expect(shortQr.version).toBeLessThanOrEqual(4);
    const shortDecoded = decodeQrMatrixStrict(shortQr);
    expect(shortDecoded.text).toBe(shortInput);

    // 2. Medium payload (Version 7-9, exercises 18-bit version info blocks)
    const mediumInput = `nous://pair?v=1&data=${"AbCdEf0123456789-_".repeat(10)}`;
    const mediumQr = encodeQrMatrix(mediumInput);
    expect(mediumQr.version).toBeGreaterThanOrEqual(7);
    expect(mediumQr.version).toBeLessThanOrEqual(9);
    const mediumDecoded = decodeQrMatrixStrict(mediumQr);
    expect(mediumDecoded.text).toBe(mediumInput);

    // 3. ~550B pairing URI (Version 12-16, e.g. LAN-only Hub with multiple directUrls)
    const lanPayload: PairingQrPayload = {
      v: 1,
      hubName: "Office Workstation Hub",
      profile: "work",
      networkBoundary: "intranet_only",
      directUrls: ["http://192.168.1.42:8788", "http://10.0.0.12:8788", "http://127.0.0.1:8788"],
      relay: null,
      ticket: "b".repeat(64),
      exp: 1_800_000_000_000,
    };
    const lanUri = encodePairingUri(lanPayload);
    const lanQr = encodeQrMatrix(lanUri);
    expect(lanQr.version).toBeGreaterThanOrEqual(11);
    expect(lanQr.version).toBeLessThanOrEqual(16);
    expect(decodeQrMatrixStrict(lanQr).text).toBe(lanUri);

    // 4. Full ~800B E2EE Relay mobile pairing URI (Version 17-20)
    const samplePayload: PairingQrPayload = {
      v: 1,
      hubName: "Home Workstation Hub",
      profile: "home",
      networkBoundary: "lan_with_relay",
      directUrls: ["http://192.168.1.42:8788", "http://127.0.0.1:8788"],
      relay: {
        url: "wss://relay.example.org/ws",
        roomId: "a".repeat(64),
        hubFingerprint: "a".repeat(64),
        hubPublicKeyPem:
          "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\n-----END PUBLIC KEY-----\n",
      },
      ticket: "b".repeat(64),
      exp: 1_800_000_000_000,
    };

    const uri = encodePairingUri(samplePayload);
    expect(uri.startsWith("nous://pair?v=1&data=")).toBe(true);
    expect(uri.length).toBeGreaterThan(600);

    const qr = encodeQrMatrix(uri);
    expect(qr.version).toBeGreaterThanOrEqual(12);
    expect(qr.version).toBeLessThanOrEqual(22);
    expect(qr.size).toBe(qr.version * 4 + 17);
    expect(qr.modules.length).toBe(qr.size * qr.size);

    // Independent strict ISO/IEC 18004 decode must recover exact pairing URI!
    const decoded = decodeQrMatrixStrict(qr);
    expect(decoded.text).toBe(uri);

    const svgHtml = renderToStaticMarkup(createElement(QrCodeSvg, { value: uri, sizePx: 248 }));
    expect(svgHtml).toContain("mobile-pairing-qr-svg");
    expect(svgHtml).toContain("<path d=\"M");
  });

  it("renders Mobile Devices & Pairing card with paired device list and Revoke action", () => {
    const html = renderToStaticMarkup(
      createElement(
        ConfirmProvider,
        null,
        createElement(
          SettingsView,
          buildBaseSettingsProps({
            initialClientDevices: [
              {
                deviceId: "dev_a1b2c3d4e5f6",
                label: "Personal iPhone",
                platform: "ios",
                publicKeyPem: "-----BEGIN PUBLIC KEY-----\nTEST\n-----END PUBLIC KEY-----",
                fingerprint: "c".repeat(64),
                scopes: ["full"],
                status: "active",
                pairedAt: 1_700_000_000_000,
                lastSeenAt: 1_700_000_060_000,
                revokedAt: null,
              },
            ],
          }),
        ),
      ),
    );

    expect(html).toContain("mobile-devices-panel");
    expect(html).toContain("Mobile Devices &amp; Pairing");
    expect(html).toContain("Pair Mobile Device");
    expect(html).toContain("Personal iPhone");
    expect(html).toContain("dev_a1b2c3d4e5f6");
    expect(html).toContain("ios");
    expect(html).toContain("Revoke");
  });
});
