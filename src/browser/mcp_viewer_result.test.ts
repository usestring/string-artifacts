import { describe, expect, test } from "bun:test";

import { ancestorsAllowed, framesBlocked, readResult, srcdocPage } from "./mcp_viewer_result";

const APP = "https://artifacts.test";
const CONTENT = "https://artifacts-content.test";
const ORIGINS = { app: APP, content: CONTENT };
const ID = "art_Abc-123";
const VIEW = `${CONTENT}/t/${ID}.2.usr_x.1792442842.key_y.sig/index.html`;
const EXPIRES = "2026-10-19T21:00:00.000Z";

/** A tool result as a host relays it: `fields` over a publish_artifact result's, and `meta` over its _meta. */
const result = (fields: Record<string, unknown> = {}, meta: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  content: [{ type: "text", text: "{}" }],
  structuredContent: { id: ID, title: "Plan", version: 2, url: `${APP}/a/${ID}`, ...fields },
  _meta: { view_url: VIEW, view_expires_at: EXPIRES, ...meta },
  ...extra
});

describe("readResult", () => {
  test("reads publish_artifact's version number and read_artifact's version object, and opens the page at that version", () => {
    const shown = { id: ID, title: "Plan", version: 2, viewURL: VIEW, expiresAt: Date.parse(EXPIRES), url: `${APP}/a/${ID}?v=2` };
    expect(readResult(result(), ORIGINS)).toEqual(shown);
    expect(readResult(result({ version: { version: 2, title: "Plan" } }), ORIGINS)).toEqual(shown);
  });

  test("titles a past version as it was, a page with no title by its id, and cuts a long one", () => {
    expect(readResult(result({ title: "Plan (final)", version: { version: 2, title: "Plan draft" } }), ORIGINS)?.title).toBe("Plan draft");
    expect(readResult(result({ title: "" }), ORIGINS)?.title).toBe(ID);
    expect(readResult(result({ title: "x".repeat(1000) }), ORIGINS)?.title).toHaveLength(300);
  });

  test("shows nothing for an error, or for a result that names no artifact or version", () => {
    for (const relayed of [
      result({}, {}, { isError: true }),
      { content: [] },
      result({ id: "../etc" }),
      result({ id: 7 }),
      result({ version: 0 }),
      result({ version: "2" }),
      result({ version: { version: 1.5 } }),
      null,
      "text"
    ]) {
      expect(readResult(relayed, ORIGINS)).toBeNull();
    }
  });

  test("frames only a view link in _meta on the content origin for that artifact and version, and links only its page on the app origin", () => {
    const refused = [
      `https://evil.test/t/${ID}.2.usr_x.1.key_y.sig/index.html`,
      `${APP}/t/${ID}.2.usr_x.1.key_y.sig/index.html`,
      `${CONTENT}/t/art_other.2.usr_x.1.key_y.sig/index.html`,
      `${CONTENT}/t/${ID}.1.usr_x.1.key_y.sig/index.html`,
      `${CONTENT}/t/${ID}.2.usr_x.1.key_y.sig/index.html?x=1`,
      `https://user:pass@artifacts-content.test/t/${ID}.2.usr_x.1.key_y.sig/index.html`,
      "javascript:alert(1)",
      "not a url"
    ];
    for (const view_url of refused) expect(readResult(result({}, { view_url }), ORIGINS)?.viewURL).toBeNull();
    for (const url of [`https://evil.test/a/${ID}`, `${APP}/a/art_other`, `${APP}/a/${ID}x`, `${APP}/a/${ID}#x`]) expect(readResult(result({ url }), ORIGINS)?.url).toBeNull();
    expect(readResult(result({ view_url: VIEW }, { view_url: undefined }), ORIGINS)?.viewURL).toBeNull();
    expect(readResult({ ...result(), _meta: undefined }, ORIGINS)).toMatchObject({ viewURL: null, expiresAt: null });
    expect(readResult(result({}, { view_expires_at: "soon" }), ORIGINS)?.expiresAt).toBeNull();
  });
});

describe("framesBlocked", () => {
  const approving = (frameDomains?: unknown) => ({ sandbox: { csp: frameDomains === undefined ? {} : { frameDomains } } });

  test("follows the CSP the host says it approved, in ChatGPT too", () => {
    expect(framesBlocked(approving([CONTENT]), CONTENT, true)).toBe(false);
    expect(framesBlocked(approving([`${CONTENT}/`]), CONTENT, false)).toBe(false);
    expect(framesBlocked(approving(["https://other.test"]), CONTENT, false)).toBe(true);
    expect(framesBlocked(approving(), CONTENT, false)).toBe(true);
    expect(framesBlocked(approving("not a list"), CONTENT, false)).toBe(true);
  });

  test("with no CSP reported, frames everywhere but ChatGPT", () => {
    expect(framesBlocked({ openLinks: {} }, CONTENT, false)).toBe(false);
    expect(framesBlocked(undefined, CONTENT, false)).toBe(false);
    expect(framesBlocked({}, CONTENT, true)).toBe(true);
  });
});

describe("ancestorsAllowed", () => {
  const listed = [APP, "https://claude.ai", "https://*.claudemcpcontent.com", "vscode-webview:", "http://localhost:5173"];

  test("admits a chain the content host's frame-ancestors names in full", () => {
    expect(ancestorsAllowed(["https://a1b2.claudemcpcontent.com", "https://a1b2.claudemcpcontent.com", "https://claude.ai"], listed)).toBe(true);
    expect(ancestorsAllowed(["vscode-webview://4f2a", "http://localhost:5173"], listed)).toBe(true);
    expect(ancestorsAllowed(["https://claude.ai:443"], listed)).toBe(true);
    expect(ancestorsAllowed([], listed)).toBe(true);
  });

  test("refuses a chain with any origin it does not name, an opaque one, or one the browser cannot list", () => {
    expect(ancestorsAllowed(["https://a1b2.claudemcpcontent.com", "https://chatgpt.com"], listed)).toBe(false);
    expect(ancestorsAllowed(["https://claudemcpcontent.com"], listed)).toBe(false);
    expect(ancestorsAllowed(["https://claude.ai.evil.test"], listed)).toBe(false);
    expect(ancestorsAllowed(["http://claude.ai"], listed)).toBe(false);
    expect(ancestorsAllowed(["https://claude.ai:8443"], listed)).toBe(false);
    expect(ancestorsAllowed(["http://localhost:5174"], listed)).toBe(false);
    expect(ancestorsAllowed(["null", "https://claude.ai"], listed)).toBe(false);
    expect(ancestorsAllowed(["https://claude.ai"], [APP])).toBe(false);
    expect(ancestorsAllowed(null, listed)).toBe(false);
  });
});

describe("srcdocPage", () => {
  const head = (base: string) => `<base href="${base}"><script>`;

  test("puts the base and the same-page link script right after the doctype, comments before it included, or first when there is none", () => {
    const base = `${CONTENT}/t/tok/`;
    expect(srcdocPage("<!DOCTYPE html><html><head><title>x</title>", base)).toStartWith(`<!DOCTYPE html>${head(base)}`);
    expect(srcdocPage("<!DOCTYPE html><html><head><title>x</title>", base)).toEndWith("</script><html><head><title>x</title>");
    expect(srcdocPage("﻿ <!-- made by an agent -->\n<!doctype html>\n<p>x", base)).toStartWith(`﻿ <!-- made by an agent -->\n<!doctype html>${head(base)}`);
    expect(srcdocPage("<p>no doctype</p>", base)).toStartWith(head(base));
    expect(srcdocPage("<p>no doctype</p>", base)).toEndWith("</script><p>no doctype</p>");
  });

  test("escapes what would end the attribute", () => {
    expect(srcdocPage("", 'https://a.test/"><script>&')).toStartWith('<base href="https://a.test/&quot;>&lt;script>&amp;">');
  });

  test("takes linear time over a page of many comments and no doctype", () => {
    const page = `${"<!---->".repeat(50_000)}<p>hi`;
    const started = performance.now();
    expect(srcdocPage(page, `${CONTENT}/t/tok/`)).toEndWith(page);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
