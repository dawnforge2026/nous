import type {
  ChannelCapabilities,
  InboundEnvelope,
  OutboundResponse,
} from "@nous/protocol";

export interface ChannelAdapterHealthSnapshot {
  platform?: string;
  connected: boolean;
  lastInboundAt?: number | null;
  lastOutboundAt?: number | null;
  lastError?: string | null;
  configuredAuth?: boolean;
}

export interface ChannelTestMessageParams {
  targetChatId?: string;
  text?: string;
}

export interface ChannelTestMessageResult {
  ok: boolean;
  externalMessageId?: string;
  targetChatId?: string;
  message?: string;
}

export interface ChannelAdapter {
  readonly id: string;
  readonly platform?: string;
  readonly capabilities: ChannelCapabilities;
  start(onInbound: (env: InboundEnvelope) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
  send(res: OutboundResponse): Promise<{ externalMessageId: string }>;
  recall?(externalMessageId: string): Promise<void>;
  /** Optional startup hook allowing adapters to restore persisted opaque `channel_bindings.meta` entries across Hub restarts. */
  hydrateBindings?(bindings: Array<{ externalKey: string; meta: Record<string, unknown> }>): void;
  /** Optional non-secret runtime health snapshot for management console observability. */
  getHealthSnapshot?(): ChannelAdapterHealthSnapshot;
  /** Optional owner-only connectivity ping test hook. */
  sendTestMessage?(params: ChannelTestMessageParams): Promise<ChannelTestMessageResult>;
}

export interface ArtifactUploadResult {
  artifactId: string;
  mimeType: string;
  byteSize: number;
  downloadUrl?: string;
}

export interface ArtifactBridge {
  upload(params: {
    data: Buffer;
    mimeType: string;
    filename?: string;
    sessionId?: string;
  }): Promise<ArtifactUploadResult>;
  download(artifactId: string): Promise<{ data: Buffer; mimeType: string }>;
}

/**
 * Default HTTP client talking to Hub's HMAC-signed `/api/v1/artifacts` store.
 */
export class HttpArtifactBridge implements ArtifactBridge {
  private readonly tokens = new Map<string, string>();

  constructor(
    private readonly hubBaseUrl: string,
    private readonly apiToken?: string,
  ) {}

  public async upload(params: {
    data: Buffer;
    mimeType: string;
    filename?: string;
    sessionId?: string;
  }): Promise<ArtifactUploadResult> {
    const headers: Record<string, string> = {
      "content-type": params.mimeType,
    };
    if (this.apiToken) headers.authorization = `Bearer ${this.apiToken}`;
    if (params.sessionId) headers["x-session-id"] = params.sessionId;
    if (params.filename) headers["x-filename"] = params.filename;

    const res = await fetch(`${this.hubBaseUrl.replace(/\/$/, "")}/api/v1/artifacts`, {
      method: "POST",
      headers,
      body: new Uint8Array(params.data),
    });
    if (!res.ok) {
      throw new Error(`Artifact upload failed (${res.status}): ${await res.text()}`);
    }
    const json = (await res.json()) as {
      artifact: { id: string; mimeType: string; byteSize: number };
      token: string;
      downloadUrl: string;
    };
    this.tokens.set(json.artifact.id, json.token);
    return {
      artifactId: json.artifact.id,
      mimeType: json.artifact.mimeType,
      byteSize: json.artifact.byteSize,
      downloadUrl: json.downloadUrl,
    };
  }

  public async download(artifactId: string, explicitToken?: string): Promise<{ data: Buffer; mimeType: string }> {
    const token = explicitToken ?? this.tokens.get(artifactId) ?? "";
    const url = `${this.hubBaseUrl.replace(/\/$/, "")}/api/v1/artifacts/${encodeURIComponent(artifactId)}?token=${encodeURIComponent(token)}`;
    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`Artifact download failed (${res.status}) for ${artifactId}`);
    }
    const data = Buffer.from(await res.arrayBuffer());
    return {
      data,
      mimeType: res.headers.get("content-type") ?? "application/octet-stream",
    };
  }
}
