import {
  MOBILE_CUA_JSONRPC_ERROR_CODES,
  MobileCuaErrorCodeSchema,
  type MobileCuaErrorCode,
} from "@nous/protocol";

export class MobileCuaError extends Error {
  public readonly code: MobileCuaErrorCode;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: MobileCuaErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message.startsWith(`${code}:`) ? message : `${code}: ${message}`);
    this.name = "MobileCuaError";
    this.code = code;
    this.details = details;
  }

  public get jsonRpcCode(): number {
    return MOBILE_CUA_JSONRPC_ERROR_CODES[this.code];
  }
}

export function isMobileCuaError(err: unknown): err is MobileCuaError {
  return err instanceof MobileCuaError;
}

export function extractMobileCuaErrorCodeFromUnknown(err: unknown): MobileCuaErrorCode | null {
  if (err instanceof MobileCuaError) {
    return err.code;
  }
  if (err && typeof err === "object" && "code" in err) {
    const raw = (err as { code?: unknown }).code;
    if (typeof raw === "string") {
      const parsed = MobileCuaErrorCodeSchema.safeParse(raw.trim());
      if (parsed.success) return parsed.data;
    }
  }
  if (err instanceof Error) {
    const trimmed = err.message.trim();
    const colonMatch = /^([A-Z0-9_]+):/.exec(trimmed);
    if (colonMatch?.[1]) {
      const parsed = MobileCuaErrorCodeSchema.safeParse(colonMatch[1]);
      if (parsed.success) return parsed.data;
    }
  }
  return null;
}
