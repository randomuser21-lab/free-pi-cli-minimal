// Credential patterns for redacting secrets in model-facing text and for rejecting credentials
// in skill lookups. Keys, tokens and passwords only: emails and IPs are left alone. Runs
// everywhere (Bun, Node, browser, workerd): pure string and RegExp, no built-ins.
//
// Every pattern must stay LINEAR in the input length so redaction cannot stall on long output.

// A third tuple slot is a required literal: the engine does not prefilter inner literals, so
// without the gate the pattern pays its full scan even on text that cannot match.
const SECRET_PATTERNS: [string, RegExp, string?][] = [
  // A PEM body is base64, whitespace, and (inside JSON strings) escaped `\n` sequences — so a
  // structured character class covers it. The class CANNOT match '-', which is what keeps this
  // linear: the engine stops at the first dash of the END marker, checks the literal once, and
  // never rescans the tail. The previous lazy [\s\S] allowed the marker text itself inside the
  // body, so N repeated `-----BEGIN PRIVATE KEY` fragments cost N x input-length work.
  ["private_key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\sA-Za-z0-9+/=\\]{0,20000}-----END [A-Z ]*PRIVATE KEY-----/g],
  // The BEGIN marker also counts by itself when a body follows — an open fragment can still leak
  // key material even with the END marker trimmed away.
  ["private_key", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\sA-Za-z0-9+/=\\]{20,20000}/g],
  ["anthropic_key", /\bsk-ant-[A-Za-z0-9_-]{20,255}/g],
  ["openrouter_key", /\bsk-or-v1-[A-Za-z0-9]{32,255}/g],
  ["api_key", /\bsk-[A-Za-z0-9_-]{20,255}/g],
  ["google_api_key", /\bAIza[0-9A-Za-z_-]{35}(?![0-9A-Za-z_-])/g],
  ["stripe_secret", /\b[sr]k_(?:live|test)_[0-9A-Za-z]{20,255}/g],
  ["github_token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,255}/g],
  ["github_token", /\bgithub_pat_[A-Za-z0-9_]{22,255}/g],
  ["gitlab_token", /\bglpat-[A-Za-z0-9_-]{20,255}/g],
  ["aws_key_id", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ["slack_token", /\bxox[baprs]-[A-Za-z0-9-]{10,255}/g],
  // The boundary is a consumed char, not \b: '-' is a non-word char, so \beyJ made every
  // '-eyJ' inside one giant run a fresh candidate start (~750K starts x ~500 give-backs =
  // ~0.5s per 5 MB). Consuming the boundary lets the engine fail each position on one char.
  ["jwt", /(?:^|(?<=[^\w-]))eyJ[A-Za-z0-9_-]{8,512}\.[A-Za-z0-9_-]{8,8192}\.[A-Za-z0-9_-]{8,1024}(?![A-Za-z0-9_-])/g],
  ["url_credentials", /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s\/:@]{0,100}:[^\s\/@]{3,200}@/gi, "://"],
  ["basic_auth", /\bBasic\s+[A-Za-z0-9+\/=]{8,}/g],
  ["hf_token", /\bhf_[A-Za-z0-9]{30,}/g],
  ["discord_webhook", /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+/g],
  ["bearer", /\bBearer\s+[A-Za-z0-9._~+/=-]{16,512}/gi],
  ["npm_token", /\bnpm_[A-Za-z0-9]{36,255}/g],
  ["pypi_token", /\bpypi-(?:AgEI)?[A-Za-z0-9_-]{20,255}/g],
  ["xai_key", /\bxai-[A-Za-z0-9]{40,255}/g],
  ["groq_key", /\bgsk_[A-Za-z0-9]{40,255}/g],
  ["sendgrid_key", /\bSG\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g],
  ["replicate_token", /\br8_[A-Za-z0-9]{30,255}/g],
  ["digitalocean_token", /\bdop_v1_[a-f0-9]{64}\b|\bdo[or]_v1_[a-f0-9]{64}\b/g],
  ["ethereum_private_key", /\b0x[0-9a-fA-F]{64}\b/g],
  // 12/24-word recovery phrases are only redacted when they follow a wallet/seed label (avoids prose false positives).
  [
    "seed_phrase",
    /(?:^|[^A-Za-z0-9_.-])(?:mnemonic|seed[_-]?phrase|recovery[_-]?phrase|wallet[_-]?seed)\s*[:=]\s*["']?(?:[a-z]{3,12}\s+){11,23}[a-z]{3,12}["']?/gi,
  ],
];
// NAME=value, name: "value", "name": "value", 'name': 'value with spaces'. A quoted value is
// redacted whatever it contains; a bare value needs 8+ characters.
// The name must itself contain a secret-sounding word — the same set the old SECRET_NAME test
// applied — inlined here for two reasons:
//  - a match is then always a redaction, so the callback fires once per real secret instead of
//    once per `name:"value"` pair (dense non-secret pairs like k:"k:" no longer buy a callback
//    per match), and the recursion into non-secret quoted values disappears — a quoted value's
//    contents are scanned by this same regex as ordinary text anyway;
//  - the word must sit within 64 chars of either end of the name, so one long identifier run
//    cannot make the engine enumerate every split of it (the start position is already pinned
//    by the boundary char — each attempted match explores a bounded ~130-char window).
const ASSIGNMENT =
  /(?:^|[^A-Za-z0-9_.-])(["']?)([A-Za-z0-9_.-]{0,64}(?:api[_-]?key|secret|token|passwd|password|private[_-]?key|authorization|mnemonic|seed[_-]?phrase|recovery[_-]?phrase)[A-Za-z0-9_.-]{0,64})\1?(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s"']{8,})/gi;

let cryptoSpanScanner: ((text: string) => SecretSpan[]) | undefined;

/** Wired by src/secret-bip39.ts so redaction covers crypto keys/mnemonics without making this shared module Node-only. */
export function registerCryptoSpanScanner(scanner: (text: string) => SecretSpan[]): void {
  cryptoSpanScanner = scanner;
}

export function redactSecrets(text: string): string {
  let out = text;
  if (cryptoSpanScanner) {
    const spans = cryptoSpanScanner(out)
      .filter((s) => s.end > s.start)
      .sort((a, b) => a.start - b.start || b.end - a.end);
    // Mnemonic window scans emit overlapping spans; merge them before splicing so one span's
    // index shift cannot cut away the text that follows the secret.
    const merged: SecretSpan[] = [];
    for (const s of spans) {
      const last = merged[merged.length - 1];
      if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
      else merged.push({ ...s });
    }
    for (let i = merged.length - 1; i >= 0; i--) {
      const s = merged[i]!;
      out = `${out.slice(0, s.start)}[REDACTED:${s.type}]${out.slice(s.end)}`;
    }
  }
  for (const [type, re, lit] of SECRET_PATTERNS)
    if (!lit || out.includes(lit)) out = out.replace(re, `[REDACTED:${type}]`);
  return out.replace(ASSIGNMENT, (m: string, _q: string, _name: string, _sep: string, value: string) => {
    const head = m.slice(0, m.length - value.length);
    const q = value[0] === '"' || value[0] === "'" ? value[0] : "";
    return `${head}${q}[REDACTED:secret]${q}`;
  });
}

// Detection without building the redacted copy: reuse the pattern regexes with lastIndex reset
// (the shared `g` regexes are stateful under .test()), stopping at the first hit. Reusing the
// literals preserves their `i` flag — dropping it (a bare `new RegExp(re.source)` did) made
// detection disagree with redaction on the case-insensitive patterns — and keeps the patterns
// constant so they are compiled at build time.
const SECRET_TESTS = SECRET_PATTERNS.map(([, re, lit]) => ({ re, lit }));

/**
 * True when the text contains a credential (a known token format or a secret-like assignment).
 * Equivalent to `redactSecrets(text) !== text`, but cheap enough for a pre-flight check: no
 * allocation, early exit on the first match.
 */
export function hasCredential(text: string): boolean {
  if (cryptoSpanScanner && cryptoSpanScanner(text).length > 0) return true;
  for (const { re, lit } of SECRET_TESTS) {
    if (lit && !text.includes(lit)) continue;
    re.lastIndex = 0;
    const hit = re.test(text);
    re.lastIndex = 0;
    if (hit) return true;
  }
  ASSIGNMENT.lastIndex = 0;
  const assignmentHit = ASSIGNMENT.test(text);
  ASSIGNMENT.lastIndex = 0;
  return assignmentHit;
}

/** A matched secret value span inside a string (half-open `[start, end)`). */
export interface SecretSpan {
  type: string;
  start: number;
  end: number;
}
