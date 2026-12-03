import { describe, expect, test } from "bun:test";

import { scanForSecrets, shannonEntropy } from "./secret_scan";

// Fixtures are assembled at run time so the repository's own secret scanner never sees a token.
const ALPHANUMERIC = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const mixed = (length: number, offset = 0) =>
  Array.from({ length }, (_, index) => ALPHANUMERIC[(index * 37 + 11 + offset) % ALPHANUMERIC.length]).join("");
const hex = (length: number) => Array.from({ length }, (_, index) => "0123456789abcdef"[(index * 7 + 3) % 16]).join("");

const scan = (content: string, path = "index.html", contentType = "text/html; charset=utf-8") =>
  scanForSecrets([{ path, contentType, bytes: new TextEncoder().encode(content) }]);
const kinds = (content: string) => scan(content).map((finding) => finding.kind);

describe("pattern rules", () => {
  const cases: [string, string][] = [
    ["aws_access_key_id", ["AK", "IA", "IOSFODNN7EXAMPLE"].join("")],
    ["google_api_key", ["AI", "za", mixed(35)].join("")],
    ["github_token", ["gh", "p_", mixed(36)].join("")],
    ["github_token", ["github", "_pat_", mixed(40)].join("")],
    ["slack_token", ["xo", "xb-", "1234567890-", mixed(12)].join("")],
    ["stripe_live_key", ["sk", "_live_", mixed(24)].join("")],
    ["anthropic_api_key", ["sk", "-ant-api03-", mixed(40)].join("")],
    ["openai_api_key", ["sk", "-proj-", mixed(40)].join("")],
    ["string_artifacts_key", ["sk", "_art_", mixed(43)].join("")],
    ["private_key", ["-----BEGIN RSA PRI", "VATE KEY-----"].join("")],
    ["private_key", ["-----BEGIN OPENSSH PRI", "VATE KEY-----"].join("")],
    ["jwt", ["ey", "JhbGciOiJIUzI1NiJ9.", "ey", "JzdWIiOiIxMjM0NTY3ODkwIn0.", mixed(30)].join("")]
  ];
  for (const [kind, value] of cases) {
    test(kind, () => {
      expect(kinds(`<p>here: ${value}</p>`)).toEqual([kind]);
    });
  }

  test("an sk- class name is not an OpenAI key", () => {
    expect(kinds('<div class="sk-folding-cube-animation-delay-container"></div>')).toEqual([]);
  });

  test("names the file and line, and keeps only four characters", () => {
    const key = ["AK", "IA", "IOSFODNN7EXAMPLE"].join("");
    expect(scan(`line one\nline two\nAWS=${key}\n`, ".env", "application/octet-stream")).toEqual([
      { path: ".env", line: 3, kind: "aws_access_key_id", masked: "AKIA…" }
    ]);
  });
});

describe("entropy rule", () => {
  test("a random base64 run beside a key-like word", () => {
    expect(shannonEntropy(mixed(40))).toBeGreaterThan(4);
    expect(kinds(`const api_secret = "${mixed(40)}";`)).toEqual(["high_entropy_secret"]);
    expect(kinds(`<input value="${mixed(40)}" name="token">`)).toEqual(["high_entropy_secret"]);
  });

  test("a random hex run beside a key-like word", () => {
    expect(kinds(`password: ${hex(40)}`)).toEqual(["high_entropy_secret"]);
  });

  test("the same run with no key-like word nearby", () => {
    expect(kinds(`const chart = "${mixed(40)}";`)).toEqual([]);
    expect(kinds(`token is defined below${" ".repeat(60)}"${mixed(40)}"`)).toEqual([]);
  });

  test("embedded data, integrity digests, identifiers and low-entropy runs", () => {
    expect(kinds(`.monkey{background:url(data:image/png;base64,${mixed(60)})}`)).toEqual([]);
    expect(kinds(`<script integrity="sha384-${mixed(64)}" data-key="x"></script>`)).toEqual([]);
    expect(kinds("const tokenRefreshIntervalInMillisecondsForTheClient = 5;")).toEqual([]);
    expect(kinds(`secret = "${"ab12".repeat(10)}"`)).toEqual([]);
    expect(kinds(`key = "${mixed(200)}"`)).toEqual([]);
  });
});

describe("scanForSecrets", () => {
  test("skips media, reads every other file as text, and only its first 2 MB", () => {
    const key = ["AK", "IA", "IOSFODNN7EXAMPLE"].join("");
    const files = [
      { path: "logo.png", contentType: "image/png", bytes: new TextEncoder().encode(key) },
      { path: "app.js", contentType: "text/javascript; charset=utf-8", bytes: new TextEncoder().encode(`x=${key}`) },
      { path: "big.txt", contentType: "text/plain; charset=utf-8", bytes: new TextEncoder().encode(`${" ".repeat(2 * 1024 * 1024)}${key}`) }
    ];
    expect(scanForSecrets(files).map((finding) => finding.path)).toEqual(["app.js"]);
  });

  test("stops at 50 findings", () => {
    const key = ["AK", "IA", "IOSFODNN7EXAMPLE"].join("");
    expect(scan(Array(80).fill(key).join("\n"))).toHaveLength(50);
  });
});
