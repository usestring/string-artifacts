// Local preview with sample data: the real Worker over the in-memory test doubles, so it needs no
// Cloudflare account, no database migration and no Clerk. Open http://localhost:8787: signed out,
// every page sends you to sign-in, which here is a page that signs you in as staff (every staff
// member is an admin) or as a customer the team made an admin, then returns you where you were.
// localhost and 127.0.0.1 stand in for the app and content hosts, so the two origins stay apart.
import { deleteArtifact, favoriteArtifact, forkArtifact, publishArtifact, updateSettings } from "../src/artifacts";
import { buildCaller, SESSION_COOKIE } from "../src/auth";
import { createComment, replyToComment, resolveComment } from "../src/comments";
import { assertConfig, TEAM } from "../src/config";
import { escapeHTML, layout } from "../src/html";
import { createService, createSession, getPrincipal, mintAgentKey, mintKey, recordSignIn, type Principal } from "../src/identity";
import { createShareLink, listShareLinks, revokeShareLink, updateShareLink } from "../src/links";
import { appendEntry, claimEntry, editEntry, verifyEntry, writeEntry } from "../src/knowledge";
import { safeReturnPath } from "../src/login/provider";
import { notify } from "../src/notifications";
import { saveRegisteredClient } from "../src/oauth/clients";
import { issueTokens } from "../src/oauth/tokens";
import { membershipsAtSignIn, recordMembership } from "../src/organizations";
import { createProject, favoriteProject, updateProject } from "../src/projects";
import { createAgent, shareResource } from "../src/sharing";
import { KEY_TOOLS } from "../src/tools";
import { writeState } from "../src/state";
import { D1Store } from "../src/store/d1";
import { R2Blobs } from "../src/store/r2";
import { FakeMailer, FakeSlack, slackEventRequest } from "../src/testing/fake_services";
import { buildEnv, FakeContext, FakeD1, FakeR2 } from "../src/testing/fakes";
import { renderThumbnails } from "../src/thumbnails";
import { htmlResponse } from "../src/ui";
import { deliverWebhooks } from "../src/webhooks/deliver";
import type { Network } from "../src/network";
import { createWebhook } from "../src/webhooks/webhooks";
import worker from "../src/worker";

const PORT = Number(process.env.PORT ?? 8787);
const CHART = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 120" width="640" height="240"><rect width="320" height="120" fill="#f1f4fb"/>${[34, 52, 47, 71, 88, 104]
  .map((value, week) => `<rect x="${20 + week * 50}" y="${110 - value}" width="34" height="${value}" rx="3" fill="#4f6bed"/>`)
  .join("")}</svg>`;
/** A one-page PDF, each object at the offset its cross-reference table gives. */
function samplePDF(text: string): string {
  const content = `BT /F1 28 Tf 48 120 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 480 240] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const at = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return at;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}`;
  return `${pdf}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
}
/** A small site an import can copy in the preview: a page with its stylesheet, a font's stylesheet on Google Fonts, a chart and a link, and a PDF. */
const SAMPLE_SITE: Record<string, { type: string; body: string }> = {
  "https://docs.example.com/files/launch-brief.pdf": { type: "application/pdf", body: samplePDF("Launch brief, release 4.2") },
  "https://docs.example.com/launch-notes": {
    type: "text/html; charset=utf-8",
    body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Launch notes</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600&amp;display=swap"><link rel="stylesheet" href="/assets/site.css"></head>
<body><main><p class="kicker">Release 4.2</p><h1>Launch notes</h1><p>Workspaces now sync in the background, so a long import no longer holds up the page. Signups by week since the beta:</p>
<img src="/assets/signups.svg" alt="Signups by week, rising from 34 to 104"><p>Read the <a href="/changelog">full changelog</a>.</p></main></body></html>`
  },
  "https://docs.example.com/assets/site.css": {
    type: "text/css",
    body: "body{margin:0;background:#f7f8fc url(paper.svg);color:#1d2433;font:17px/1.6 Inter,system-ui,sans-serif}main{max-width:680px;margin:48px auto;padding:0 20px}.kicker{color:#4f6bed;font-weight:600;margin:0}h1{font-size:2.4rem;margin:4px 0 16px}img{max-width:100%;height:auto}"
  },
  "https://docs.example.com/assets/paper.svg": { type: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="#f7f8fc"/></svg>' },
  "https://docs.example.com/assets/signups.svg": { type: "image/svg+xml", body: CHART }
};
// The preview sends no request out: every name resolves to a stand-in address, and every address answers from here,
// the sample site with its pages, the sample alerts endpoint with an outage, and anything else with nothing.
const network: Network = {
  resolve: async () => ["93.184.215.14"],
  fetch: async (url) => {
    const page = SAMPLE_SITE[url];
    if (page) return new Response(page.body, { headers: { "content-type": page.type } });
    return new Response(null, { status: new URL(url).host === "alerts.example.net" ? 503 : 204 });
  }
};
// Slack and email answer from here too, keeping what they are sent for /__preview/outbox: String's workspace has
// Rowan, Maya and a guest, an internal channel and one shared with a partner. Customers are not in it, so they get email.
const slack = new FakeSlack(
  "T_STRING",
  [
    { id: "U_ROWAN", email: "rowan@string.example" },
    { id: "U_MAYA", email: "maya@string.example" },
    { id: "U_GUEST", email: "contractor@example.org", guest: true }
  ],
  { C_LAUNCH: { name: "launch", members: ["U_ROWAN", "U_MAYA"] }, C_PARTNER: { name: "acme-partner", is_shared: true, is_ext_shared: true } }
);
const mailer = new FakeMailer();
const SLACK_SIGNING_SECRET = "preview-signing-secret";
const env = buildEnv({
  APP_ORIGIN: `http://localhost:${PORT}`,
  CONTENT_ORIGIN: `http://127.0.0.1:${PORT}`,
  STORE: new D1Store(new FakeD1()),
  FILES: new R2Blobs(new FakeR2()),
  NETWORK: network,
  SLACK_API: slack,
  SLACK_SIGNING_SECRET,
  MAILER: mailer,
  // Thumbnails need a browser, such as chrome --headless --remote-debugging-port=9222 and http://127.0.0.1:9222.
  ...(process.env.PREVIEW_BROWSER_URL ? { BROWSER_URL: process.env.PREVIEW_BROWSER_URL } : {}),
  // The preview's staff use the reserved string.example domain, so a recording or screenshot of the preview shows no
  // company address and passes the PR disclosure scan.
  AUTH_ADMIN_RULE: "emails:rowan@string.example,maya@string.example",
  // On here, off by default elsewhere: an agent with no key can publish a page to claim (docs/agents.md, Publishing with no key).
  KEYLESS_PUBLISH: "true",
  // Rowan is also an owner, so Admin's Pages offers Share on every page, Maya's private ones too (docs/sharing.md, Owners).
  AUTH_OWNERS: "rowan@string.example",
  // The SDK contract suite runs every SDK on one key, more writes a minute than a person makes.
  ...(process.env.KEY_WRITES_PER_MINUTE ? { KEY_WRITES_PER_MINUTE: process.env.KEY_WRITES_PER_MINUTE } : {}),
  ...(process.env.KEY_READS_PER_MINUTE ? { KEY_READS_PER_MINUTE: process.env.KEY_READS_PER_MINUTE } : {})
});
const config = assertConfig(env);
const now = new Date().toISOString();
// Signed in as if through Clerk, so each person carries the team and membership a real sign-in records.
async function signedIn(email: string, name: string): Promise<Principal> {
  const user = await recordSignIn(env.STORE, email, name, TEAM.id, now);
  await recordMembership(config, new Request(env.APP_ORIGIN), user, false, await membershipsAtSignIn(config, email), now);
  return user;
}
const admin = await signedIn("rowan@string.example", "Rowan");
const teammate = await signedIn("maya@string.example", "Maya");
const customer = await signedIn("buyer@example.com", "Bea Buyer");
const colleague = await signedIn("analyst@example.com", "Ade Analyst");
// No rule names the customer, so the team makes her an admin as an admin would.
await env.STORE.run("UPDATE organization_members SET role = 'admin' WHERE principal_id = ?", [customer.id]);
const helpdesk = await createService(env.STORE, "helpdesk", now);
await createService(env.STORE, "gate-inbox", now);
const adminKey = await mintKey(env.STORE, { principalID: admin.id, name: "laptop Claude Code", scope: "write", canActAs: false, createdBy: admin.id, expiresAt: null }, now);
const helpdeskKey = await mintKey(env.STORE, { principalID: helpdesk.id, name: "production", scope: "write", canActAs: true, createdBy: admin.id, expiresAt: null }, now);

// Each sample write is recorded as an MCP call from a seeding client, so it shows in the audit logs.
const seeding = { requestID: "req_preview_seed", ip: null, userAgent: null, clientName: "preview seed" };
const as = (principal: Principal, actor = principal) => ({ ...buildCaller(config, principal, actor, "write", "mcp", principal.organization_id), origin: seeding });
const page = (heading: string, accent: string, body: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><style>body{font:16px/1.6 system-ui;margin:0;padding:48px;background:linear-gradient(135deg,${accent}22,#fff)}h1{font-size:40px;margin:0 0 12px}.kpi{display:inline-block;margin:16px 16px 0 0;padding:16px 20px;border-radius:12px;background:#fff;box-shadow:0 2px 12px #0001}.kpi b{display:block;font-size:28px;color:${accent}}</style></head>\n<body>\n<h1>${heading}</h1>\n${body}\n</body></html>\n`;
// What the helpdesk bot and Claude Code declare when they publish, so pages show how they were made.
const fromHelpdesk = (session: string) => ({
  agent: "helpdesk",
  channel: "web-chat",
  conversation_url: `https://helpdesk.example.com/c/${session}`,
  session_id: session,
  model: "claude-opus-5-5"
});
const fromClaudeCode = { agent: "claude-code", channel: "terminal", session_id: "sess_41b", model: "claude-opus-5-5" };
const kpis = (items: [string, string][]) => items.map(([label, value]) => `<div class="kpi"><b>${value}</b>${label}</div>`).join("\n");

// Folders in the team; a page published without one lands in its General.
const reports = await createProject(config, as(admin), { name: "Reports", description: "Weekly and quarterly reports." });
const feedHealth = await createProject(config, as(admin), { name: "Feed health", parentID: reports.id });
const marketing = await createProject(config, as(teammate), { name: "Marketing" });
const supplier = await createProject(config, as(customer, helpdesk), { name: "Supplier updates" });
// Maya's folder is shared with Rowan as an editor, so he can file in it and she sees what he does.
await shareResource(config, as(teammate), { resourceType: "project", resourceID: marketing.id, principal: { email: admin.email ?? "" }, role: "editor", expiresAt: null });

// An agent of Rowan's that holds only what he gave it: Reports to read, and Feed health to publish in.
const claude = await createAgent(config, as(admin), { name: "Claude on Rowan's laptop", agentType: "claude" });
const toClaude = { principal: { principal_id: claude.id }, expiresAt: null };
await shareResource(config, as(admin), { resourceType: "project", resourceID: reports.id, role: "viewer", ...toClaude });
await shareResource(config, as(admin), { resourceType: "project", resourceID: feedHealth.id, role: "editor", ...toClaude });
// Its key may call only the tools it needs and publish pages no more visible than org.
const agentTools = ["publish_artifact", "read_artifact", "list_artifacts", "list_versions", "list_projects"];
const agentKey = await mintAgentKey(
  env.STORE,
  { principalID: claude.id, name: "laptop", scope: "write", canActAs: false, createdBy: admin.id, expiresAt: null, limits: { tools: agentTools, max_visibility: "org", projects: null } },
  now
);
// A key that acts as Rowan but reaches only Reports and what is inside it.
const reportsKey = await mintKey(
  env.STORE,
  { principalID: admin.id, name: "reports bot", scope: "write", canActAs: false, createdBy: admin.id, expiresAt: null, limits: { tools: null, max_visibility: "org", projects: [reports.id] } },
  now
);

// A key of Rowan's that may make keys, which a key does only when its tools name create_key.
const makerKey = await mintKey(
  env.STORE,
  { principalID: admin.id, name: "terminal", scope: "write", canActAs: false, createdBy: admin.id, expiresAt: null, limits: { tools: KEY_TOOLS.map((tool) => tool.name), max_visibility: null, projects: null } },
  now
);

// Webhooks made before the sample pages, so their delivery logs fill: one for the team, made as Rowan's admin
// membership lets him in a browser session, and one for Reports.
await createWebhook(config, { ...as(admin), organizationAdmin: true }, { url: "https://ci.example.com/hooks/artifacts", eventTypes: null });
await createWebhook(config, as(admin), { url: "https://alerts.example.net/feed-health", eventTypes: ["artifact.published", "comment.created"], projectID: reports.id });

// Staff's pages: what the team sees under Shared.
const report = await publishArtifact(config, as(admin), {
  title: "Q4 feed health report",
  description: "Success rate, stalled feeds and the five worst offenders this week.",
  visibility: "org",
  projectID: feedHealth.id,
  provenance: fromClaudeCode,
  files: [{ path: "index.html", content: page("Q4 feed health", "#0647d4", kpis([["success rate", "98.7%"], ["stalled feeds", "3"], ["runs this week", "41,208"]])) }]
});
await publishArtifact(config, as(admin), {
  artifactID: report.id,
  message: "Added the stalled-feed breakdown",
  provenance: fromClaudeCode,
  files: [{ path: "index.html", content: page("Q4 feed health", "#0647d4", kpis([["success rate", "98.9%"], ["stalled feeds", "2"], ["runs this week", "43,551"]]) + '\n<p>Two feeds stalled on a failed load step; both restarted. <a href="https://status.example.com/">Status page</a> · <a href="https://docs.example.com/feeds">Feed docs</a></p>') }]
});
// Review threads on the report: one on its text, an internal one, and one the agent answered and resolved.
const onStalled = await createComment(config, as(teammate), {
  artifactID: report.id,
  body: "Which two feeds? Worth naming them here.",
  anchor: { selectors: [{ type: "TextQuoteSelector", exact: "Two feeds stalled", suffix: " on a failed load step" }] }
});
await replyToComment(config, as(admin), { commentID: onStalled.id, body: "Good call, adding them in the next version." });
await createComment(config, as(admin), { artifactID: report.id, body: "Keep this one off the customer digest for now.", anchor: null, internal: true });
const claudeRow = await getPrincipal(env.STORE, claude.id);
if (!claudeRow) throw new Error("the sample agent is missing");
const asClaude = { ...buildCaller(config, claudeRow, claudeRow, "write", "mcp", claudeRow.organization_id, null, false, admin), origin: seeding };
const answered = await createComment(config, as(teammate), { artifactID: report.id, body: "The runs number looks low for a full week.", anchor: null, version: 1 });
await replyToComment(config, asClaude, { commentID: answered.id, body: "v1 missed Sunday's runs; v2 counts the whole week." });
await resolveComment(config, asClaude, { commentID: answered.id, resolved: true });
// A page with a partner's name to take out before it is shared, the case point edits are for.
const pilot = await publishArtifact(config, as(admin), {
  title: "Pilot plan",
  description: "Who joins the pilot, and when.",
  visibility: "org",
  projectID: reports.id,
  provenance: fromClaudeCode,
  files: [{ path: "index.html", content: page("Pilot plan", "#1a7f37", "<p>Our Acme pilot starts in March.</p>\n<p>Three teams join in the first month, and every team by June.</p>") }]
});
// A page with blocks and a table to take parts out of, the case deletes in edit mode are for.
const priceTable = `<table cellpadding="8" style="border-collapse:collapse;background:#fff;margin:16px 0">
  <caption style="text-align:left;font-weight:600;padding:8px 0">Order totals</caption>
  <thead><tr><th>Item</th><th>Qty</th><th>Unit price</th><th>Total</th></tr></thead>
  <tbody>
    <tr><td>Notebooks</td><td>40</td><td>2.50</td><td>100.00</td></tr>
    <tr><td>Pens</td><td>120</td><td>0.80</td><td>96.00</td></tr>
    <tr><td>Folders</td><td>60</td><td>1.20</td><td>72.00</td></tr>
  </tbody>
</table>`;
await publishArtifact(config, as(admin), {
  title: "Supplies order",
  description: "This quarter's office supplies, for sign-off.",
  visibility: "org",
  projectID: reports.id,
  provenance: fromClaudeCode,
  files: [
    {
      path: "index.html",
      content: page(
        "Supplies order",
        "#8250df",
        `<p>Draft: numbers still need a second check.</p>\n<p>The order covers the next three months for every team.</p>\n${priceTable}\n<table cellpadding="8" style="background:#fff"><tr><th>Delivery</th><th>Date</th></tr><tr><td>First batch</td><td>3 November</td></tr><tr><td>Second batch</td><td>1 December</td></tr></table>\n<p>Send questions to the office team.</p>`
      )
    }
  ]
});
const pricingDraft = await publishArtifact(config, as(admin), {
  title: "Pricing page draft",
  description: "Three layouts for the new pricing page, for review before Friday.",
  visibility: "private",
  projectID: marketing.id,
  files: [{ path: "index.html", content: page("Pricing, draft 2", "#b36d0e", "<p>Only I can see this until I share it.</p>") }]
});
// In the staff admin's trash, so the Trash tab has something to restore.
const firstDraft = await publishArtifact(config, as(admin), {
  title: "Pricing page, first draft",
  description: "Superseded by draft 2.",
  visibility: "org",
  files: [{ path: "index.html", content: page("Pricing, draft 1", "#b36d0e", "<p>The first layout, before review.</p>") }]
});
await deleteArtifact(config, as(admin), firstDraft.id);
await publishArtifact(config, as(teammate, helpdesk), {
  title: "Competitor pricing digest",
  description: "Published by the helpdesk bot for Maya from Monday's crawl.",
  visibility: "org",
  provenance: fromHelpdesk("conv_m41"),
  files: [{ path: "index.html", content: page("Competitor pricing digest", "#18a957", kpis([["vendors tracked", "14"], ["price changes", "6"]])) }]
});
const checklist = await publishArtifact(config, as(teammate), {
  title: "Launch checklist",
  description: "Public checklist shared with the launch partner.",
  visibility: "public",
  files: [{ path: "index.html", content: page("Launch checklist", "#0647d4", "<ul><li>Docs live</li><li>Status page</li><li>Pricing</li></ul>") }]
});
// Public through its links only: Rowan revoked the first link and reissued it with a password and an expiry.
const pricingPreview = await publishArtifact(config, as(admin), {
  title: "Partner pricing preview",
  description: "For the launch partner, through a password-protected link that expires in a week.",
  visibility: "public",
  files: [{ path: "index.html", content: page("Partner pricing", "#b36d0e", kpis([["starter", "$49"], ["team", "$199"]])) }]
});
const [firstLink] = (await listShareLinks(config, as(admin), pricingPreview.id)).links;
const { reissued } = await revokeShareLink(config, as(admin), firstLink.id, { reissue: true });
if (reissued) await updateShareLink(config, as(admin), reissued.id, { expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(), password: "preview-password" });
// Then he gave recipients links of their own: one to open once with a password he sends apart, one for three
// browsers over two days, and one already opened, so used up.
await createShareLink(config, as(admin), pricingPreview.id, { label: "Launch partner", maxUses: 1, generatePassword: true, expiresAt: null, password: null });
await createShareLink(config, as(admin), pricingPreview.id, { label: "Reseller", maxUses: 3, expiresAt: new Date(Date.now() + 2 * 86_400_000).toISOString(), password: null });
const opened = await createShareLink(config, as(admin), pricingPreview.id, { label: "Board observer", maxUses: 1, expiresAt: null, password: null });
await env.STORE.run("UPDATE share_links SET uses = 1, last_used_at = ? WHERE id = ?", [now, opened.id]);

// Private to Maya, and open to Rowan only because it is filed in the folder she shares with him.
await publishArtifact(config, as(teammate), {
  title: "Launch campaign brief",
  description: "Channels, timing and budget, in the folder Maya shares with Rowan.",
  visibility: "private",
  projectID: marketing.id,
  files: [{ path: "index.html", content: page("Launch campaign", "#18a957", "<p>Channels, timing and budget.</p>") }]
});
// Shared with Rowan himself, so Shared with you holds a page and a folder, each saying who shared it.
const roadmap = await publishArtifact(config, as(teammate), {
  title: "Q1 roadmap draft",
  description: "Maya's draft, shared with Rowan to comment on.",
  visibility: "private",
  files: [{ path: "index.html", content: page("Q1 roadmap", "#0647d4", "<p>Three bets for the quarter.</p>") }]
});
await shareResource(config, as(teammate), { resourceType: "artifact", resourceID: roadmap.id, principal: { email: admin.email ?? "" }, role: "commenter", expiresAt: null });
// Rowan's stars, so Favorites has a page and a folder.
await favoriteArtifact(config, as(admin), report.id, true);
await favoriteProject(config, as(admin), marketing.id, true);
// Maya has edited the pilot plan for a week, until tomorrow, so her notifications warn her before her access ends.
const tomorrow = new Date(Date.now() + 30 * 3_600_000).toISOString();
await shareResource(config, as(admin), { resourceType: "artifact", resourceID: pilot.id, principal: { email: teammate.email ?? "" }, role: "editor", expiresAt: tomorrow });
await env.STORE.run("UPDATE grants SET created_at = ? WHERE resource_id = ? AND principal_id = ?", [new Date(Date.now() - 7 * 86_400_000).toISOString(), pilot.id, teammate.id]);

// Templates to start from, and a page Maya made from one, so the Templates tab and "forked from" have something to show.
const weekly = await publishArtifact(config, as(admin), {
  title: "Weekly report template",
  description: "Start each Monday's report here: success rate, stalled feeds and runs, with last week's layout.",
  visibility: "org",
  projectID: reports.id,
  files: [{ path: "index.html", content: page("Weekly feed report", "#0647d4", kpis([["success rate", "—"], ["stalled feeds", "—"], ["runs this week", "—"]])) }]
});
await updateSettings(config, as(admin), weekly.id, { isTemplate: true });
const launchKit = await createProject(config, as(teammate), { name: "Launch kit", description: "A checklist and a brief to start every launch from." });
await publishArtifact(config, as(teammate), {
  title: "Launch checklist",
  visibility: "org",
  projectID: launchKit.id,
  files: [{ path: "index.html", content: page("Launch checklist", "#18a957", "<ul><li>Docs</li><li>Pricing</li><li>Status page</li></ul>") }]
});
await publishArtifact(config, as(teammate), {
  title: "Launch brief",
  visibility: "org",
  projectID: launchKit.id,
  files: [{ path: "index.html", content: page("Launch brief", "#b36d0e", "<p>Audience, channels, timing and budget.</p>") }]
});
await updateProject(config, as(teammate), launchKit.id, { isTemplate: true });
await forkArtifact(config, as(teammate), weekly.id, { title: "Weekly feed report, 14 October", projectID: marketing.id, visibility: "org" });

// A page with saved state: each vote is a shared document, and each viewer's own area remembers theirs.
const lunchPoll = await Bun.file(`${import.meta.dir}/preview_lunch_poll.html`).text();
const poll = await publishArtifact(config, as(teammate), {
  title: "Team lunch poll",
  description: "Votes save as you click, and stay after a reload.",
  visibility: "org",
  files: [{ path: "index.html", content: page("Friday lunch", "#18a957", lunchPoll) }]
});
await updateSettings(config, as(teammate), poll.id, { state: { read: "viewers", write: "viewers" } });
const mayasVote = await writeState(config, as(teammate), { artifactID: poll.id, scope: "shared", collection: "votes", data: { choice: "Ramen" } });
await writeState(config, as(teammate), { artifactID: poll.id, scope: "private", collection: "mine", docID: "vote", data: { choice: "Ramen", vote: mayasVote.document.id } });

// The knowledge base: a runbook Rowan verified, which Claude edited and holds a claim on for its first fifteen minutes,
// a decision log both append to, and a JSON entry nobody has verified for four months.
const runbooks = await createProject(config, as(admin), { name: "Runbooks", description: "How we run things, kept current by people and agents." });
await shareResource(config, as(admin), { resourceType: "project", resourceID: runbooks.id, role: "editor", ...toClaude });
// A caller reads its grants once, so Claude acts afresh now that it holds a role on Runbooks.
const asClaudeNow = () => buildCaller(config, claudeRow, claudeRow, "write", "mcp", claudeRow.organization_id, null, false, admin);
const deploying = await writeEntry(config, asClaudeNow(), {
  title: "Deploying String Artifacts",
  format: "markdown",
  projectID: runbooks.id,
  visibility: "org",
  provenance: fromClaudeCode,
  content:
    "# Deploying String Artifacts\n\nShip from main; never merge into a deploy branch.\n\n## Before\n\nRun bun run test and bun run typecheck.\n\n## Deploy\n\ngit push origin origin/main:refs/heads/deploy-artifacts\n\n## After\n\nApply new migrations with migrate_artifacts.yml.\n"
});
await verifyEntry(config, as(admin), { artifactID: deploying.id, version: 1 });
await editEntry(config, asClaudeNow(), {
  artifactID: deploying.id,
  expectedVersion: 1,
  changes: [{ section: "After", content: "Apply new migrations with migrate_artifacts.yml, then check /about." }],
  provenance: fromClaudeCode
});
await claimEntry(config, asClaudeNow(), { artifactID: deploying.id, ttlSeconds: 900, note: "Adding the rollback steps" });
const decisions = await writeEntry(config, as(admin), {
  title: "Artifacts decisions",
  format: "markdown",
  projectID: runbooks.id,
  visibility: "org",
  content: "# Decisions\n\n- 2026-10-19: agents write, people review.\n"
});
await appendEntry(config, asClaudeNow(), { artifactID: decisions.id, content: "- 2026-10-20: every change to an entry but an append names the version it read." });
const owners = await writeEntry(config, as(teammate), {
  title: "Feed owners",
  format: "json",
  visibility: "org",
  content: { amazon: "Maya", walmart: "Rowan", target: null }
});
await env.STORE.run("UPDATE artifacts SET created_at = ? WHERE id = ?", [new Date(Date.now() - 120 * 86_400_000).toISOString(), owners.id]);

// The customers' pages: customers never publish themselves, the helpdesk bot publishes for them.
await publishArtifact(config, as(customer, helpdesk), {
  title: "Your crawl report",
  description: "Coverage and freshness for the 40 retailers you track.",
  visibility: "org",
  provenance: fromHelpdesk("conv_b7q"),
  files: [{ path: "index.html", content: page("Crawl report", "#0647d4", kpis([["retailers", "40"], ["pages this week", "1.2M"], ["fresh within 24h", "99.1%"]])) }]
});
const priceMoves = await publishArtifact(config, as(colleague, helpdesk), {
  title: "Price moves in your category",
  description: "Published by the helpdesk bot for a colleague, shared with the whole team.",
  visibility: "org",
  provenance: fromHelpdesk("conv_a2x"),
  files: [{ path: "index.html", content: page("Price moves", "#18a957", kpis([["products", "312"], ["moved this week", "27"]])) }]
});
// Customers are not in String's Slack, so this comment reaches its page's owner by email.
await createComment(config, as(customer), { artifactID: priceMoves.id, body: "Could this show last month's moves next to this week's?", anchor: null });
await publishArtifact(config, as(customer, helpdesk), {
  title: "Draft brief",
  description: "Private to its owner until they share it.",
  visibility: "private",
  files: [{ path: "index.html", content: page("Draft brief", "#b36d0e", "<p>Only the owner sees this.</p>") }]
});
await publishArtifact(config, as(customer, helpdesk), {
  title: "Shared with our supplier",
  description: "Public: anyone with the link opens it, and only the team sees it listed.",
  visibility: "public",
  projectID: supplier.id,
  files: [{ path: "index.html", content: page("Supplier update", "#b36d0e", "<p>Anyone with the link can open this.</p>") }]
});

// Thirty days of views, so the analytics panels have something to show: staff opening the feed report, and
// anonymous visitors of the public checklist and of the partner preview's link, some following its links.
const DAY = 86_400_000;
let seed = 7;
const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const viewers = [admin.id, teammate.id];
const outbound = [
  { href: "https://status.example.com/", text: "Status page" },
  { href: "https://docs.example.com/feeds", text: "Feed docs" }
];
for (const [artifactID, perDay, signedIn] of [[report.id, 6, true], [checklist.id, 9, false], [pricingPreview.id, 3, false]] as const) {
  for (let day = 29; day >= 0; day--) {
    const weekend = new Date(Date.now() - day * DAY).getUTCDay() % 6 === 0;
    for (let index = Math.round(perDay * (weekend ? 0.3 : 0.6 + random())); index > 0; index--) {
      const at = new Date(Date.now() - day * DAY - Math.floor(random() * DAY * 0.9)).toISOString();
      const clicked = random() < 0.3 ? [{ ...outbound[random() < 0.7 ? 0 : 1], count: 1 }] : [];
      await env.STORE.run(
        `INSERT INTO views (id, artifact_id, version, viewer_id, anon_hash, at, referrer_host, ua_family, duration_ms, clicks, link_clicks)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          `vw_preview_${artifactID}_${day}_${index}`,
          artifactID,
          artifactID === report.id && day < 12 ? 2 : 1,
          signedIn ? viewers[Math.floor(random() * viewers.length)] : null,
          signedIn ? null : `preview_${Math.floor(random() * perDay * 3)}`,
          at,
          random() < 0.5 ? "app.slack.com" : random() < 0.5 ? "mail.google.com" : null,
          random() < 0.6 ? "Chrome" : random() < 0.6 ? "Safari" : "Firefox",
          Math.round(5_000 + random() * 180_000),
          clicked.length + Math.floor(random() * 4),
          clicked.length ? JSON.stringify(clicked) : null
        ]
      );
    }
  }
}

// Feed health asks a person to review every publish, so Rowan finds the agent's new page waiting on the Reviews tab.
await updateProject(config, as(admin), feedHealth.id, { review: ["publish"] });
await publishArtifact(config, asClaude, {
  title: "Stalled feeds, 19 October",
  description: "Three feeds stopped delivering overnight.",
  projectID: feedHealth.id,
  provenance: fromClaudeCode,
  files: [{ path: "index.html", content: page("Stalled feeds", "#b3372c", kpis([["stalled", "3"], ["since", "02:10 UTC"]])) }]
});

// An open abuse report, so /admin shows the queue an admin works from.
await config.store.run("INSERT INTO abuse_reports (id, artifact_id, reason, reporter_email, ip_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)", [
  "rep_sample",
  checklist.id,
  "This checklist names a launch partner before the announcement.",
  null,
  "preview",
  now
]);

// One run of the webhook job, as the scheduled jobs make every minute.
await deliverWebhooks(config, new Date(), Date.now() + 10_000);

// The thumbnail and notification jobs, until every sample page has its picture, then every 20 seconds, so what is
// published or said while the preview runs reaches the gallery and the outbox.
async function renderAll(): Promise<void> {
  let run: Record<string, unknown>;
  do run = await renderThumbnails(config, new Date(), Date.now() + 30_000);
  while (Number(run.rendered) + Number(run.failed) > 0);
}
const backgroundJobs = async () => {
  const failed = (message: string) => (error: unknown) => console.error(JSON.stringify({ message, error: error instanceof Error ? error.message : String(error) }));
  await renderAll().catch(failed("preview thumbnails failed"));
  await notify(config, new Date(), Date.now() + 10_000).catch(failed("preview notifications failed"));
};
const again = () => setTimeout(() => void backgroundJobs().finally(again), 20_000);

// A link pasted in Slack, sent signed as Slack's Events API sends it, and the unfurl it got.
const pastes: { who: string; url: string; unfurl: Record<string, unknown> | null }[] = [];
async function paste(who: string, user: string, channel: string, url: string): Promise<void> {
  const before = slack.made("chat.unfurl").length;
  const event = { type: "event_callback", team_id: slack.team, event: { type: "link_shared", user, channel, message_ts: "1700000000.000100", links: [{ url }] } };
  const context = new FakeContext();
  await worker.fetch(slackEventRequest(`${env.APP_ORIGIN}/integrations/slack/events`, SLACK_SIGNING_SECRET, event), env, context);
  await context.settle();
  const unfurls = slack.made("chat.unfurl").slice(before)[0]?.unfurls as Record<string, Record<string, unknown>> | undefined;
  pastes.push({ who, url, unfurl: unfurls?.[url] ?? null });
}
const reportURL = `${env.APP_ORIGIN}/a/${report.id}`;

const NAMES: Record<string, string> = { U_ROWAN: "Rowan", U_MAYA: "Maya", ...Object.fromEntries([admin, teammate, customer, colleague].map((person) => [person.email ?? "", person.name])) };
type Block = { type: string; text?: { text: string }; image_url?: string; alt_text?: string; elements?: { text: string }[] };

/** Slack mrkdwn as HTML: links, bold and quotes. Its text arrives escaped for Slack, which leaves it safe as HTML. */
const mrkdwnHTML = (text: string) =>
  text
    .split("\n")
    .map((line) => {
      const quoted = line.startsWith(">");
      const html = (quoted ? line.slice(1) : line).replace(/<([^|>]+)\|([^>]*)>/g, (_, href: string, label: string) => `<a href="${escapeHTML(href)}">${label}</a>`).replace(/\*([^*]+)\*/g, "<b>$1</b>");
      return quoted ? `<blockquote>${html}</blockquote>` : html;
    })
    .join("<br>");

const blocksHTML = (blocks: Block[]) =>
  blocks
    .map((block) =>
      block.type === "section"
        ? `<p>${mrkdwnHTML(block.text?.text ?? "")}</p>`
        : block.type === "image"
          ? `<img src="${escapeHTML(block.image_url ?? "")}" alt="${escapeHTML(block.alt_text ?? "")}" width="360" height="189">`
          : `<p class="context">${(block.elements ?? []).map((element) => mrkdwnHTML(element.text)).join(" ")}</p>`
    )
    .join("");

const SLACKBOT = { "user-agent": "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)" };

/** What a link preview fetcher reads from a link: its Open Graph tags and its oEmbed answer. */
async function fetched(url: string): Promise<string> {
  const [page, oembed] = await Promise.all([
    worker.fetch(new Request(url, { headers: SLACKBOT }), env, new FakeContext()),
    worker.fetch(new Request(`${env.APP_ORIGIN}/oembed?url=${encodeURIComponent(url)}`), env, new FakeContext())
  ]);
  const tags = [...(await page.text()).matchAll(/<meta (?:property|name)="((?:og|twitter):[^"]+)" content="([^"]*)">/g)].map(([, name, content]) => `<dt>${escapeHTML(name)}</dt><dd>${content}</dd>`);
  return `<dl>${tags.join("")}</dl><p class="context">oEmbed answers ${oembed.status}</p><pre>${escapeHTML(JSON.stringify(await oembed.json(), null, 2))}</pre>`;
}

/** What the stand-in Slack and mail were sent, which a real instance would have sent to Slack and to people's inboxes. */
async function outbox(): Promise<Response> {
  const slackCard = (meta: string, blocks: Block[]) => `<article class="slack"><p class="meta">${meta}</p>${blocksHTML(blocks)}</article>`;
  const unfurls = pastes.map(({ who, url, unfurl }) => slackCard(escapeHTML(who), unfurl ? (unfurl.blocks as Block[]) : [{ type: "section", text: { text: `No unfurl for ${url}` } }]));
  const dms = slack.made("chat.postMessage").map((message) => slackCard(`To ${escapeHTML(NAMES[String(message.channel)] ?? "someone")}`, message.blocks as Block[]));
  const mails = mailer.sent.map((mail) => `<article class="mail"><p class="meta">To ${escapeHTML(NAMES[mail.to] ?? "someone")} · ${escapeHTML(mail.subject)}</p>${mail.html}</article>`);
  const [publicPage, orgPage] = await Promise.all([fetched(`${env.APP_ORIGIN}/a/${checklist.id}`), fetched(reportURL)]);
  const body = `<style>.outbox{max-width:760px;margin:0 auto;padding:24px 16px}.slack,.mail{border:1px solid #d9dde5;border-radius:8px;padding:12px 16px;margin:12px 0;background:#fff}.slack{border-left:4px solid #0647d4}.meta,.context{color:#5a6379;font-size:13px;margin:0 0 6px}.slack img{display:block;max-width:100%;height:auto;border-radius:6px;margin:8px 0}blockquote{border-left:3px solid #d9dde5;margin:6px 0;padding-left:10px;color:#3a4256}dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 12px;font-size:14px}dt{color:#5a6379}dd{margin:0;overflow-wrap:anywhere}pre{font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere}</style>
<main class="outbox">
<h1>Preview outbox</h1>
<p class="lead">What the stand-ins for Slack and email got. Nothing left this machine.</p>
<h2>Unfurls</h2>
${unfurls.join("\n")}
<h2>Slack messages</h2>
${dms.join("\n") || "<p>None yet.</p>"}
<h2>Emails</h2>
${mails.join("\n") || "<p>None yet.</p>"}
<h2>Link previews elsewhere</h2>
<h3>A public page</h3>
${publicPage}
<h3>An org page</h3>
${orgPage}
</main>`;
  return htmlResponse(layout({ title: "Preview outbox", caller: null, body, showSignIn: false }));
}

const PREVIEW_LOGINS: Record<string, { principal: Principal; days: number }> = {
  "/__preview/login": { principal: admin, days: 30 },
  "/__preview/login/customer": { principal: customer, days: 1 }
};

/** Stands in for Clerk, which the preview cannot reach. */
function previewSignIn(returnPath: string): Response {
  const as = (path: string, label: string, kind: string) =>
    `<a class="button ${kind}" href="${escapeHTML(`${path}?return=${encodeURIComponent(returnPath)}`)}">${label}</a>`;
  const body = `<main class="centered">
<img class="mark" src="/brand/string-mark.svg" alt="" width="64" height="64">
<h1>Preview sign-in</h1>
<p class="lead">Clerk signs people in here in production. Pick who to be:</p>
<p>${as("/__preview/login", "Staff", "primary")} ${as("/__preview/login/customer", "A team admin", "")}</p>
</main>`;
  return htmlResponse(layout({ title: "Preview sign-in", caller: null, body, showSignIn: false }));
}

Bun.serve({
  port: PORT,
  async fetch(request) {
    const url = new URL(request.url);
    // Cloudflare serves public/ before the Worker runs; Bun.serve has no such layer, so the preview does it.
    const asset = Bun.file(`${import.meta.dir}/../public${url.pathname}`);
    if (/^\/(brand\/|fonts\/|ui\/|__(annotate|edit|state|links)\.js$)/.test(url.pathname) && (await asset.exists())) return new Response(asset);
    const returnPath = safeReturnPath(config, url.searchParams.get("return"));
    if (url.pathname === "/auth/login") return previewSignIn(returnPath);
    if (url.pathname === "/__preview/outbox") return outbox();
    const login = PREVIEW_LOGINS[url.pathname];
    if (login) {
      const token = await createSession(env.STORE, login.principal.id, new Date(), login.days);
      return new Response(null, {
        status: 302,
        headers: { location: returnPath, "set-cookie": `${SESSION_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax` }
      });
    }
    return worker.fetch(request, env, new FakeContext());
  }
});
// The browser opens each picture's page on the content host, so the jobs start once the preview serves.
await backgroundJobs();
again();
// Rowan's org report in an internal channel, in one shared with a partner, and pasted by a guest; his private draft;
// and the public checklist.
await paste("Rowan in #launch", "U_ROWAN", "C_LAUNCH", reportURL);
await paste("Rowan in #acme-partner, a channel shared with a partner", "U_ROWAN", "C_PARTNER", reportURL);
await paste("A guest in #launch", "U_GUEST", "C_LAUNCH", reportURL);
await paste("Rowan in #launch, his private draft", "U_ROWAN", "C_LAUNCH", `${env.APP_ORIGIN}/a/${pricingDraft.id}`);
await paste("Maya in #acme-partner, a public page", "U_MAYA", "C_PARTNER", `${env.APP_ORIGIN}/a/${checklist.id}`);
// The SDK contract suite calls the preview with these; they open nothing but this in-memory sample.
if (process.env.PREVIEW_KEYS) {
  // An OAuth connection of Rowan's, as his consent would make it, with tokens issued two hours ago so their access
  // token has run out and their refresh token has not. Each SDK gets its own pair, since a refresh token works once.
  const client = "preview-contract-client";
  await saveRegisteredClient(config, { client_id: client, client_name: "SDK contract suite", client_uri: null, redirect_uris: ["http://127.0.0.1/callback"] }, new Date());
  const connection = await mintKey(env.STORE, { principalID: admin.id, name: "SDK contract suite", scope: "write", canActAs: false, createdBy: admin.id, expiresAt: null, clientID: client }, now);
  const issue = async (at: Date) => {
    const { statements, response } = await issueTokens({ id: connection.id, scope: "write", expires_at: null }, at);
    await env.STORE.batch(statements);
    return response;
  };
  const live = await issue(new Date());
  const sdks = ["ts", "go", "rust"];
  const expired = await Promise.all(sdks.map(() => issue(new Date(Date.now() - 2 * 3_600_000))));
  await Bun.write(
    process.env.PREVIEW_KEYS,
    JSON.stringify({
      keys: { admin: adminKey.secret, helpdesk: helpdeskKey.secret, agent: agentKey?.secret ?? null, reports: reportsKey.secret, maker: makerKey.secret },
      people: { admin: admin.email, teammate: teammate.email, customer: customer.email },
      oauth: {
        client_id: client,
        access_token: live.access_token,
        expired: Object.fromEntries(sdks.map((sdk, at) => [sdk, { access_token: expired[at].access_token, refresh_token: expired[at].refresh_token }]))
      }
    })
  );
}
console.log(`preview: http://localhost:${PORT}`);
