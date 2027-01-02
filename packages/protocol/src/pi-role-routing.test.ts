import { describe, expect, it } from "vitest";
import {
  PiRoleModelRuleSchema,
  PiRoleNameSchema,
  PiRoleProfilesSchema,
  PiWebSearchConfigSchema,
  ProfileProviderConfigSchema,
} from "./index.js";

describe("pi-role-routing protocol schemas", () => {
  it("validates PiRoleNameSchema enum values", () => {
    for (const role of ["coordinator", "coder", "research", "reviewer", "fast"] as const) {
      expect(PiRoleNameSchema.parse(role)).toBe(role);
    }
    expect(PiRoleNameSchema.safeParse("unknown").success).toBe(false);
  });

  it("applies defaults and validates PiRoleModelRuleSchema & partial PiRoleProfilesSchema", () => {
    const rule = PiRoleModelRuleSchema.parse({});
    expect(rule).toEqual({ prefer: [] });

    const profiles = PiRoleProfilesSchema.parse({
      coder: { prefer: ["openai/*gpt*", "anthropic/*claude*"], effort: "high" },
      reviewer: {
        prefer: ["google/*gemini*", "*"],
        distinctFamilyFrom: "coder",
        effort: "medium",
      },
    });
    expect(profiles.coder?.prefer).toEqual(["openai/*gpt*", "anthropic/*claude*"]);
    expect(profiles.reviewer?.distinctFamilyFrom).toBe("coder");
    expect(profiles.fast).toBeUndefined();

    expect(
      PiRoleProfilesSchema.safeParse({ invalid_role: { prefer: ["*"] } }).success,
    ).toBe(false);
    expect(
      PiRoleModelRuleSchema.safeParse({ prefer: [""] }).success,
    ).toBe(false);
  });

  it("validates PiWebSearchConfigSchema defaults and bounds", () => {
    const defaults = PiWebSearchConfigSchema.parse({});
    expect(defaults).toEqual({ enabled: true, provider: "duckduckgo" });

    const custom = PiWebSearchConfigSchema.parse({
      enabled: true,
      provider: "searxng",
      endpoint: "https://search.example.com/search",
      apiKeyEnv: "MY_SEARCH_KEY",
      timeoutMs: 12000,
    });
    expect(custom.provider).toBe("searxng");
    expect(custom.timeoutMs).toBe(12000);

    expect(PiWebSearchConfigSchema.safeParse({ timeoutMs: 500 }).success).toBe(false);
    expect(PiWebSearchConfigSchema.safeParse({ timeoutMs: 65000 }).success).toBe(false);
    expect(PiWebSearchConfigSchema.safeParse({ endpoint: "not-a-url" }).success).toBe(false);
  });

  it("extends ProfileProviderConfigSchema with optional backward-compatible piRoleProfiles", () => {
    const legacy = ProfileProviderConfigSchema.parse({
      id: "pi-acp",
      command: "nous-pi-acp",
    });
    expect(legacy.piRoleProfiles).toBeUndefined();

    const withRoles = ProfileProviderConfigSchema.parse({
      id: "pi-acp",
      command: "nous-pi-acp",
      piRoleProfiles: {
        reviewer: { prefer: ["*gemini*"], distinctFamilyFrom: "coder" },
      },
    });
    expect(withRoles.piRoleProfiles?.reviewer?.distinctFamilyFrom).toBe("coder");
  });
});
