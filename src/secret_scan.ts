/** Something in a file that looks like a credential. `masked` keeps only enough to find it. */
export type SecretFinding = { path: string; line: number; kind: string; masked: string };

export type ScanFile = { path: string; contentType: string; bytes: Uint8Array };

export const MAX_SCAN_BYTES = 2 * 1024 * 1024;
export const MAX_FINDINGS = 50;
// Media is never scanned; everything else is read as text, so a .env with no known type still is.
const BINARY = /^(image\/(?!svg\+xml)|font\/|audio\/|video\/|application\/(pdf|wasm)$)/;

type Rule = { kind: string; pattern: RegExp; mixed?: boolean };

const RULES: Rule[] = [
  { kind: "aws_access_key_id", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: "google_api_key", pattern: /\bAIza[0-9A-Za-z_-]{35}/g },
  { kind: "github_token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/g },
  { kind: "slack_token", pattern: /\bxox[abp]-[A-Za-z0-9-]{10,}/g },
  { kind: "stripe_live_key", pattern: /\b[rs]k_live_[A-Za-z0-9]{16,}/g },
  { kind: "anthropic_api_key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  // WHY: "sk-" also starts CSS class names such as sk-folding-cube, which are never mixed case with digits.
  { kind: "openai_api_key", pattern: /\bsk-(?!ant-)[A-Za-z0-9_-]{32,}/g, mixed: true },
  { kind: "string_artifacts_key", pattern: /\bsk_art_[A-Za-z0-9_-]{20,}/g },
  { kind: "private_key", pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g },
  { kind: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g }
];

// The entropy rule: a base64 or hex run near a word that names a credential.
const RUN = /[A-Za-z0-9+/_-]{32,}={0,2}/g;
const MAX_RUN = 128;
const NEARBY = 40;
const KEY_WORD = /key|secret|token|passw(?:or)?d|pwd|credential|auth(?!or)|bearer/i;
const HEX = /^[0-9a-f]+$/i;
const BASE64_BITS = 4.0;
// Hex has 16 symbols, so it never exceeds 4 bits a character; 3.0 is detect-secrets' hex threshold.
const HEX_BITS = 3.0;
// Embedded data and subresource-integrity digests are high-entropy by design and sit beside "key" in bundles.
const NOT_A_SECRET_BEFORE = /base64,$/;
const NOT_A_SECRET = /^sha(?:256|384|512)-/;

export function isScannable(contentType: string): boolean {
  return !BINARY.test(contentType);
}

function isMixed(value: string): boolean {
  return /[A-Z]/.test(value) && /[a-z]/.test(value) && /[0-9]/.test(value);
}

export function shannonEntropy(value: string): number {
  const counts = new Map<string, number>();
  for (const character of value) counts.set(character, (counts.get(character) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) bits -= (count / value.length) * Math.log2(count / value.length);
  return bits;
}

function looksLikeKeyMaterial(text: string, start: number, run: string): boolean {
  const value = run.replace(/=+$/, "");
  if (value.length > MAX_RUN || NOT_A_SECRET.test(value) || NOT_A_SECRET_BEFORE.test(text.slice(Math.max(0, start - 7), start))) return false;
  const hex = HEX.test(value);
  const shaped = hex ? /[0-9]/.test(value) && /[a-f]/i.test(value) : isMixed(value);
  if (!shaped || shannonEntropy(value) <= (hex ? HEX_BITS : BASE64_BITS)) return false;
  const around = text.slice(Math.max(0, start - NEARBY), start) + " " + text.slice(start + run.length, start + run.length + NEARBY);
  return KEY_WORD.test(around);
}

function scanText(path: string, text: string): SecretFinding[] {
  const hits: { index: number; end: number; kind: string; value: string }[] = [];
  for (const rule of RULES) {
    for (const match of text.matchAll(rule.pattern)) {
      if (rule.mixed && !isMixed(match[0])) continue;
      hits.push({ index: match.index, end: match.index + match[0].length, kind: rule.kind, value: match[0] });
    }
  }
  for (const match of text.matchAll(RUN)) {
    const overlaps = hits.some((hit) => match.index < hit.end && hit.index < match.index + match[0].length);
    if (!overlaps && looksLikeKeyMaterial(text, match.index, match[0])) {
      hits.push({ index: match.index, end: match.index + match[0].length, kind: "high_entropy_secret", value: match[0] });
    }
  }
  let line = 1;
  let counted = 0;
  return hits
    .sort((a, b) => a.index - b.index)
    .map((hit) => {
      for (; counted < hit.index; counted++) if (text.charCodeAt(counted) === 10) line++;
      return { path, line, kind: hit.kind, masked: `${hit.value.slice(0, 4)}…` };
    });
}

/** Every text file's first 2 MB, in upload order; at most 50 findings. */
export function scanForSecrets(files: ScanFile[]): SecretFinding[] {
  const decoder = new TextDecoder();
  const findings: SecretFinding[] = [];
  for (const file of files) {
    if (!isScannable(file.contentType)) continue;
    findings.push(...scanText(file.path, decoder.decode(file.bytes.subarray(0, MAX_SCAN_BYTES))));
    if (findings.length >= MAX_FINDINGS) return findings.slice(0, MAX_FINDINGS);
  }
  return findings;
}

/** One line per finding, for the error a public publish gets. */
export function describeFindings(findings: SecretFinding[]): string {
  return findings.map((finding) => `${finding.path} line ${finding.line}: ${finding.kind} (${finding.masked})`).join("; ");
}
