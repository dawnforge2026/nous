import type { BrowserChallengeInfo, BrowserChallengeKind, BrowserLaunchMode } from "@nous/protocol";

export interface BrowserChallengeDetectInput {
  url?: string;
  title?: string;
  snapshot?: string;
  text?: string;
  interactiveCount?: number;
  hasGraphicalDesktop?: boolean;
  launchMode?: BrowserLaunchMode;
  redactUrl?: (rawUrl: string) => string;
  redactText?: (rawText: string) => string;
}

const CF_CHALLENGE_URL_RE =
  /(?:[?&]__cf_chl_(?:rt_|f_)?tk=|\/cdn-cgi\/challenge-platform\/|(?:^|\/\/)challenges\.cloudflare\.com(?:\/|$))/i;

const CF_CHALLENGE_TITLE_RE =
  /^(?:just a moment\.{0,3}|attention required!?|one more step|checking your browser(?:\s+before\s+accessing)?)/i;

const CF_BODY_MARKER_RE =
  /(?:challenges\.cloudflare\.com|cf-turnstile|turnstile|__cf_chl_|enable javascript and cookies to continue|performing security verification|ray id\s*[:#]|cloudflare)/i;

const CAPTCHA_URL_RE =
  /(?:geo\.captcha-delivery\.com|captcha-delivery\.com|arkoselabs\.com|hcaptcha\.com\/captcha|recaptcha\/api2\/bframe|\/captcha(?:[/?#]|$)|datadome\.(?:co|com))/i;

const CAPTCHA_TITLE_RE =
  /^(?:verify you are human|are you a robot|human verification|security check|bot verification|captcha|please verify|人机验证|安全验证|滑动验证)/i;

const CAPTCHA_PHRASE_RE =
  /(?:verify you are human|confirm you are (?:a )?human|please verify you are a human|complete the security check|press and hold|slide to verify|geo\.captcha-delivery\.com|captcha-delivery\.com|hcaptcha|recaptcha|arkose|datadome|请完成安全验证|滑动完成拼图|人机身份验证)/i;

const WAF_BLOCK_TITLE_RE =
  /^(?:access denied|sorry,\s*you have been blocked|403 forbidden|request blocked|pardon our interruption|you have been blocked)/i;

const WAF_MARKER_RE =
  /(?:cloudflare|akamai|imperva|incapsula|datadome|perimeterx|px-captcha|ray id\s*[:#]|incident id\s*[:#]|reference\s*#\d|errors\.edgesuite\.net|access denied)/i;

const INTERSTITIAL_TITLE_RE =
  /^(?:checking your browser|please wait\.{0,3}|ddos-guard|verifying your connection|security verification|one moment,\s*please)/i;

/**
 * Estimates interactive element count from an `agent-browser snapshot -i` string when
 * DOM `interactiveCount` is not explicitly provided.
 */
function estimateInteractiveCount(snapshot?: string): number | undefined {
  if (typeof snapshot !== "string") return undefined;
  const refMatches = snapshot.match(/@e\d+\b/g);
  if (refMatches) return refMatches.length;
  const lines = snapshot
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("---"));
  return lines.length;
}

function buildDetectedChallenge(
  kind: BrowserChallengeKind,
  reason: string,
  input: BrowserChallengeDetectInput,
): BrowserChallengeInfo {
  const safeUrl = input.url
    ? input.redactUrl
      ? input.redactUrl(input.url)
      : input.url
    : undefined;
  const safeTitle = input.title
    ? input.redactText
      ? input.redactText(input.title.trim())
      : input.title.trim()
    : undefined;
  const recommendedLaunchMode: "headed" | "attach" =
    input.launchMode === "headed" ? "attach" : "headed";
  const recommendedHandoffKind =
    input.hasGraphicalDesktop === false ? "canvas_stream" : "native_window";

  return {
    detected: true,
    kind,
    ...(safeUrl ? { url: safeUrl } : {}),
    ...(safeTitle ? { title: safeTitle } : {}),
    reason,
    recommendedLaunchMode,
    recommendedHandoffKind,
  };
}

/**
 * Pure, deterministic, 0-LLM challenge/WAF/CAPTCHA detector operating strictly on
 * URL, document title, and interactive snapshot/text summaries.
 *
 * Returns `undefined` on ordinary pages to keep `BrowserStateSummary` compact and noise-free.
 */
export function detectBrowserChallenge(
  input: BrowserChallengeDetectInput,
): BrowserChallengeInfo | undefined {
  const url = (input.url ?? "").trim();
  const title = (input.title ?? "").trim();
  const snapshot = (input.snapshot ?? "").trim();
  const text = (input.text ?? "").trim();
  const combinedBody = `${snapshot}\n${text}`.trim();

  if (!url && !title && !combinedBody) {
    return undefined;
  }

  const interactiveCount = input.interactiveCount ?? estimateInteractiveCount(input.snapshot);
  const isMinimalPage = interactiveCount === undefined ? true : interactiveCount <= 6;
  const isVerySparsePage = interactiveCount === undefined ? true : interactiveCount <= 3;

  // 1. Cloudflare Turnstile / Managed Challenge
  if (url && CF_CHALLENGE_URL_RE.test(url)) {
    return buildDetectedChallenge(
      "cloudflare_turnstile",
      "Cloudflare challenge URL signature detected",
      input,
    );
  }
  if (
    title &&
    CF_CHALLENGE_TITLE_RE.test(title) &&
    (isVerySparsePage || CF_BODY_MARKER_RE.test(combinedBody) || CAPTCHA_PHRASE_RE.test(combinedBody))
  ) {
    return buildDetectedChallenge(
      "cloudflare_turnstile",
      `Cloudflare challenge interstitial title detected ("${title.slice(0, 64)}")`,
      input,
    );
  }
  if (
    combinedBody &&
    isMinimalPage &&
    /(?:challenges\.cloudflare\.com|cf-turnstile|performing security verification)/i.test(
      combinedBody,
    )
  ) {
    return buildDetectedChallenge(
      "cloudflare_turnstile",
      "Cloudflare Turnstile verification widget detected on sparse page",
      input,
    );
  }

  // 2. CAPTCHA / DataDome / Bot Delivery
  if (url && CAPTCHA_URL_RE.test(url)) {
    return buildDetectedChallenge(
      "captcha",
      "CAPTCHA / bot-verification URL signature detected",
      input,
    );
  }
  if (title && CAPTCHA_TITLE_RE.test(title) && isMinimalPage) {
    return buildDetectedChallenge(
      "captcha",
      `Human verification gate detected ("${title.slice(0, 64)}")`,
      input,
    );
  }
  if (combinedBody && isMinimalPage && CAPTCHA_PHRASE_RE.test(combinedBody)) {
    return buildDetectedChallenge(
      "captcha",
      "Human verification / CAPTCHA prompt detected on sparse page",
      input,
    );
  }

  // 3. WAF Block
  if (
    title &&
    WAF_BLOCK_TITLE_RE.test(title) &&
    (isMinimalPage || WAF_MARKER_RE.test(combinedBody))
  ) {
    return buildDetectedChallenge(
      "waf_block",
      `WAF block page detected ("${title.slice(0, 64)}")`,
      input,
    );
  }

  // 4. Generic Bot Interstitial
  if (title && INTERSTITIAL_TITLE_RE.test(title) && isVerySparsePage) {
    return buildDetectedChallenge(
      "interstitial",
      `Bot-protection interstitial detected ("${title.slice(0, 64)}")`,
      input,
    );
  }

  return undefined;
}
