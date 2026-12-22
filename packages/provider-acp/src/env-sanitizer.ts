const SENSITIVE_KEY_PATTERNS = [
  /^FEISHU_/i,
  /^LARK_/i,
  /^TELEGRAM_/i,
  /^NOUS_HUB_/i,
  /^NOUS_HMAC_/i,
  /^NOUS_NODE_PRIVATE_KEY/i,
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^GITLAB_TOKEN$/i,
  /^AWS_SECRET/i,
  /^AWS_SESSION_TOKEN/i,
  /^DATABASE_URL$/i,
  /_SECRET($|_)/i,
  /_PRIVATE_KEY($|_)/i,
  /_PASSWORD($|_)/i,
];

/**
 * Split-Authority L2 Physical Barrier:
 * Strips all Hub/IM/Git/Cloud sensitive credentials from the environment passed to Agent subprocesses.
 * Explicitly allowlisted keys (e.g. a provider's own subscription/API token if configured) pass through.
 */
export function sanitizeAgentEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  opts: { allowlistKeys?: string[]; extraEnv?: Record<string, string> } = {},
): Record<string, string> {
  const allow = new Set(opts.allowlistKeys ?? []);
  const clean: Record<string, string> = {};

  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (!allow.has(k) && SENSITIVE_KEY_PATTERNS.some((re) => re.test(k))) {
      continue;
    }
    clean[k] = v;
  }

  if (opts.extraEnv) {
    Object.assign(clean, opts.extraEnv);
  }
  return clean;
}
