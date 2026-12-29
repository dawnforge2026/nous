import {
  isSensitiveEnvKey,
  NON_ALLOWLISTABLE_NOUS_ENV_PATTERNS,
} from "@nous/node-runtimes";

function isNonAllowlistableNousEnvKey(key: string): boolean {
  return NON_ALLOWLISTABLE_NOUS_ENV_PATTERNS.some((re) => re.test(key));
}

/**
 * Split-Authority L2 Physical Barrier:
 * Strips all Hub/IM/Git/Cloud/LLM sensitive credentials from the environment passed to Agent subprocesses
 * using the shared `isSensitiveEnvKey` matcher from `@nous/node-runtimes`.
 * Explicitly allowlisted keys (e.g. a provider's own subscription/API token if configured) pass through
 * ONLY when they do NOT match `NON_ALLOWLISTABLE_NOUS_ENV_PATTERNS` (`NOUS_API_TOKEN`,
 * `NOUS_NODE_ENROLL_TOKEN`, `NOUS_HUB_*`, `NOUS_HMAC_*`, `NOUS_NODE_PRIVATE_KEY*`).
 */
export function sanitizeAgentEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  opts: { allowlistKeys?: string[]; extraEnv?: Record<string, string> } = {},
): Record<string, string> {
  const allow = new Set(opts.allowlistKeys ?? []);
  const clean: Record<string, string> = {};

  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (isNonAllowlistableNousEnvKey(k)) {
      continue;
    }
    if (!allow.has(k) && isSensitiveEnvKey(k)) {
      continue;
    }
    clean[k] = v;
  }

  if (opts.extraEnv) {
    for (const [k, v] of Object.entries(opts.extraEnv)) {
      if (v === undefined) continue;
      if (isNonAllowlistableNousEnvKey(k)) {
        continue;
      }
      if (!allow.has(k) && isSensitiveEnvKey(k)) {
        continue;
      }
      clean[k] = v;
    }
  }
  return clean;
}
