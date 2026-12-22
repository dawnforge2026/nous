import {
  ChannelCapabilitiesSchema,
  InboundEnvelopeSchema,
  type InboundEnvelope,
  type OutboundResponse,
} from "@nous/protocol";
import type { ChannelAdapter } from "./types.js";

export interface ChannelContractHarness {
  adapter: ChannelAdapter;
  /** Simulate an incoming owner message from the platform transport. */
  emitOwnerInbound(opts: {
    idempotencyKey: string;
    conversationKey: string;
    threadKey?: string;
    text: string;
  }): Promise<void>;
  /** Simulate an incoming non-owner message from the platform transport. */
  emitNonOwnerInbound(opts: {
    idempotencyKey: string;
    conversationKey: string;
    text: string;
  }): Promise<void>;
  /** Inspect captured outbound payloads sent via the mocked transport. */
  getSentOutbound(): unknown[];
  cleanup?: () => Promise<void> | void;
}

export interface ContractSuiteResult {
  adapterId: string;
  inboundVerified: number;
  outboundVerified: number;
  recallVerified: boolean;
}

/**
 * Offline channel contract verification harness.
 * Every channel plugin (Feishu, Telegram, Webhook, etc.) runs this suite offline in CI
 * to guarantee protocol compliance, `isOwner` classification, and lifecycle safety.
 */
export async function verifyChannelAdapterContract(
  createHarness: () => Promise<ChannelContractHarness> | ChannelContractHarness,
): Promise<ContractSuiteResult> {
  const harness = await createHarness();
  const { adapter } = harness;

  try {
    // 1. Validate capabilities schema
    const caps = ChannelCapabilitiesSchema.parse(adapter.capabilities);
    if (!adapter.id || adapter.id.trim().length === 0) {
      throw new Error("ChannelAdapter.id must be a non-empty string");
    }

    const received: InboundEnvelope[] = [];
    await adapter.start(async (env) => {
      received.push(InboundEnvelopeSchema.parse(env));
    });

    // 2. Verify owner inbound envelope + threadKey + idempotencyKey
    await harness.emitOwnerInbound({
      idempotencyKey: "msg-contract-owner-1",
      conversationKey: "conv-contract-1",
      threadKey: caps.threads ? "thread-1" : undefined,
      text: "Hello from owner",
    });

    // 3. Verify non-owner inbound envelope explicitly sets sender.isOwner === false
    await harness.emitNonOwnerInbound({
      idempotencyKey: "msg-contract-guest-2",
      conversationKey: "conv-contract-1",
      text: "Hello from guest",
    });

    if (received.length !== 2) {
      throw new Error(`Expected 2 inbound envelopes, received ${received.length}`);
    }
    if (received[0]?.sender.isOwner !== true) {
      throw new Error("Expected first inbound envelope to have sender.isOwner === true");
    }
    if (received[0]?.idempotencyKey !== "msg-contract-owner-1") {
      throw new Error(`Expected idempotencyKey msg-contract-owner-1, got ${received[0]?.idempotencyKey}`);
    }
    if (received[1]?.sender.isOwner !== false) {
      throw new Error("Expected second inbound envelope to have sender.isOwner === false");
    }

    // 4. Verify outbound send with actions
    const sampleOut: OutboundResponse = {
      conversationKey: "conv-contract-1",
      threadKey: caps.threads ? "thread-1" : undefined,
      markdown: "Contract check **OK**\n```ts\nconsole.log(1);\n```",
      actions: caps.interactiveButtons
        ? [
            {
              id: "act-1",
              label: "Approve",
              style: "primary",
              payload: { kind: "approval", approvalId: "appr-1", decision: "allow_once" },
            },
          ]
        : undefined,
    };

    const sendRes = await adapter.send(sampleOut);
    if (!sendRes.externalMessageId) {
      throw new Error("adapter.send() must return a non-empty externalMessageId");
    }
    if (harness.getSentOutbound().length < 1) {
      throw new Error("Expected at least 1 outbound call recorded on transport");
    }

    // 5. Verify optional recall when declared capable
    let recallVerified = false;
    if (caps.recall) {
      if (typeof adapter.recall !== "function") {
        throw new Error(`Adapter ${adapter.id} declares recall=true but does not implement recall()`);
      }
      await adapter.recall(sendRes.externalMessageId);
      recallVerified = true;
    }

    await adapter.stop();

    return {
      adapterId: adapter.id,
      inboundVerified: received.length,
      outboundVerified: harness.getSentOutbound().length,
      recallVerified,
    };
  } finally {
    await harness.cleanup?.();
  }
}
