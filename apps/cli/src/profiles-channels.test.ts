import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NonOwnerPolicyMode } from "@nous/channel-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { buildConfiguredChannelAdapters, initProfile } from "./profiles.js";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("buildConfiguredChannelAdapters non-owner policy wiring", () => {
  it("wires profile.channels.nonOwnerMode into Feishu and Telegram adapters and reflects live getNonOwnerMode updates", () => {
    const baseDir = join(tmpdir(), `nous-cli-channels-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    dirs.push(baseDir);

    const initialized = initProfile({ profile: "work", baseDir });
    const profileWithChannels = {
      ...initialized.profile,
      channels: {
        ...initialized.profile.channels,
        nonOwnerMode: "read_only_l0" as const,
        instances: [
          {
            id: "fs-live",
            kind: "feishu" as const,
            enabled: true,
            ownerIds: ["ou_owner"],
          },
          {
            id: "tg-live",
            kind: "telegram" as const,
            enabled: true,
            ownerIds: ["10001"],
          },
        ],
      },
    };

    const creds = {
      FEISHU_APP_ID: "cli_test_app",
      FEISHU_APP_SECRET: "sec_test_app",
      TELEGRAM_BOT_TOKEN: "123456:TEST_TOKEN",
    };

    // 1. Without opts, profile.channels.nonOwnerMode is wired into both adapters
    const staticBuilt = buildConfiguredChannelAdapters(profileWithChannels, creds);
    expect(staticBuilt.adapters.map((a) => a.id)).toEqual(["fs-live", "tg-live"]);
    for (const adapter of staticBuilt.adapters) {
      const internal = adapter as unknown as {
        nonOwnerMode?: NonOwnerPolicyMode;
        shouldDownloadAttachment?: unknown;
      };
      expect(internal.nonOwnerMode).toBe("read_only_l0");
      expect(internal.shouldDownloadAttachment).toBeUndefined();
    }

    // 2. With live getNonOwnerMode callback, flipping between "ignore" and "read_only_l0"
    //    immediately controls non-owner downloads while always allowing owners
    let currentMode: NonOwnerPolicyMode = "ignore";
    const liveBuilt = buildConfiguredChannelAdapters(profileWithChannels, creds, undefined, {
      getNonOwnerMode: () => currentMode,
    });
    expect(liveBuilt.adapters.map((a) => a.id)).toEqual(["fs-live", "tg-live"]);

    for (const adapter of liveBuilt.adapters) {
      const internal = adapter as unknown as {
        nonOwnerMode?: NonOwnerPolicyMode;
        shouldDownloadAttachment?: (ctx: {
          senderId: string;
          isOwner: boolean;
          chatId: string;
        }) => boolean;
      };
      expect(internal.nonOwnerMode).toBe("read_only_l0");
      expect(internal.shouldDownloadAttachment).toBeTypeOf("function");

      currentMode = "ignore";
      expect(
        internal.shouldDownloadAttachment!({ senderId: "owner", isOwner: true, chatId: "chat-1" }),
      ).toBe(true);
      expect(
        internal.shouldDownloadAttachment!({ senderId: "guest", isOwner: false, chatId: "chat-1" }),
      ).toBe(false);

      currentMode = "read_only_l0";
      expect(
        internal.shouldDownloadAttachment!({ senderId: "owner", isOwner: true, chatId: "chat-1" }),
      ).toBe(true);
      expect(
        internal.shouldDownloadAttachment!({ senderId: "guest", isOwner: false, chatId: "chat-1" }),
      ).toBe(true);

      currentMode = "ignore";
      expect(
        internal.shouldDownloadAttachment!({ senderId: "guest", isOwner: false, chatId: "chat-1" }),
      ).toBe(false);
    }

    // 3. Explicit shouldDownloadAttachment overrides getNonOwnerMode
    const customHook = ({ senderId }: { senderId: string; isOwner: boolean; chatId: string }) =>
      senderId === "vip-guest";
    const overrideBuilt = buildConfiguredChannelAdapters(profileWithChannels, creds, undefined, {
      getNonOwnerMode: () => "ignore",
      shouldDownloadAttachment: customHook,
    });
    for (const adapter of overrideBuilt.adapters) {
      const internal = adapter as unknown as {
        shouldDownloadAttachment?: typeof customHook;
      };
      expect(internal.shouldDownloadAttachment).toBe(customHook);
    }
  });
});
