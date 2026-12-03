import { addressHash } from "../abuse";
import type { Caller } from "../auth";
import type { Config } from "../config";
import { tooManyRequests } from "../errors";
import { eventStatement } from "../events";
import { escapeHTML, layout, relativeTime } from "../html";
import { AGENT_TYPES, getPrincipal, type AgentType, type KeyScope } from "../identity";
import { keyLimitsFor } from "../keys";
import { restrictionsEnabled } from "../restrictions";
import { reviewsEnabled } from "../reviews";
import { grantOptions, prepareAgent } from "../sharing";
import { statement } from "../store/store";
import { errorPage, EXPIRY_OPTIONS, htmlResponse, keyLimits, picker, readExpiry, readForm, readKeyLimits, readPicks, scopeSelect, seeOther, signInRedirect } from "../ui";
import { DEVICE_PAGE, deviceEnabled, devicePageFor, findByUserCode, formatUserCode, normalizeUserCode, NOT_AVAILABLE, type DeviceRequest } from "./device";

const WRONG = "That code is wrong or has expired.";

/** The agent type a client's name suggests, which only labels the agent. */
const agentTypeOfName = (name: string): AgentType => AGENT_TYPES.find((type) => type !== "custom" && name.toLowerCase().includes(type)) ?? "custom";

function page(caller: Caller, title: string, body: string, status = 200): Response {
  return htmlResponse(layout({ title, caller, body: `<main>\n<p class="kicker">Device login</p>\n${body}\n</main>`, active: "agents" }), status);
}

function codePage(caller: Caller, notice: string | null, status = 200): Response {
  return page(
    caller,
    "Connect a device",
    `<h1>Connect a device</h1>
${notice ? `<p class="notice">${escapeHTML(notice)}</p>` : ""}
<form class="inline" method="get" action="${DEVICE_PAGE}"><input name="user_code" required maxlength="20" autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX" aria-label="Code"> <button class="primary" type="submit">Continue</button></form>
<p class="small muted">Type the code your agent shows.</p>`,
    status
  );
}

/**
 * The request a typed code names, with the code as it was issued. Every lookup spends one of the device-login limit
 * per person and per address, so codes cannot be guessed; no request, or one someone else answered, is null and
 * recorded as a refusal.
 */
async function lookUp(config: Config, caller: Caller, request: Request, typed: string): Promise<{ found: DeviceRequest; code: string } | null> {
  const limiter = config.rateLimits.device_logins;
  if (!(await limiter.limit(`code:person:${caller.principal.id}`)) || !(await limiter.limit(`code:address:${await addressHash(config, request)}`))) {
    throw tooManyRequests("Too many codes tried; wait a minute and try again");
  }
  const code = normalizeUserCode(typed);
  const now = new Date().toISOString();
  const found = code === null ? null : await findByUserCode(config, code, now);
  if (code !== null && found && (found.status === "pending" || found.decided_by === caller.principal.id)) return { found, code };
  const event = eventStatement(caller, "device.approve.denied", null, { result: "denied", deny_reason: WRONG, status: 404 }, now);
  await config.store.run(event.sql, event.params);
  return null;
}

async function askPage(config: Config, caller: Caller, found: DeviceRequest, code: string): Promise<Response> {
  const [restricts, reviews, options] = await Promise.all([restrictionsEnabled(config.store), reviewsEnabled(config), grantOptions(config, caller)]);
  const name = escapeHTML(found.client_name);
  const shown = formatUserCode(code);
  return page(
    caller,
    `Connect ${found.client_name}`,
    `<h1>Connect ${name}</h1>
<p class="muted">${found.client_id === found.client_name ? "" : `${escapeHTML(found.client_id)} · `}asked ${relativeTime(found.created_at)}</p>
<p class="user-code">${shown}</p>
<p class="small muted">Approve only if your agent shows this code.</p>
<form class="stack" method="post" action="${DEVICE_PAGE}"><input type="hidden" name="user_code" value="${shown}">
<fieldset><legend>Agent name</legend><input name="agent_name" required maxlength="100" value="${name}" aria-label="Agent name"></fieldset>
<fieldset><legend>What the agent can reach</legend>${picker(options)}</fieldset>
<fieldset><legend>What its key can do</legend>${keyLimits(restricts, scopeSelect(caller.canPublish && found.scope === "write"), false, reviews)}</fieldset>
<p class="inline"><select name="expires_days" aria-label="Expiry">${EXPIRY_OPTIONS}</select>
<button class="primary" type="submit" name="decision" value="approve">Approve</button> <button type="submit" name="decision" value="deny">Deny</button></p>
</form>`
  );
}

/** What the person who answered sees of it afterwards. */
async function answeredPage(config: Config, caller: Caller, found: DeviceRequest): Promise<Response> {
  const client = escapeHTML(found.client_name);
  if (found.status === "denied") return page(caller, "Denied", `<h1>Denied</h1>\n<p class="lead">${client} gets no key.</p>`);
  const agent = found.agent_id ? await getPrincipal(config.store, found.agent_id) : null;
  const next = found.status === "issued" ? `${client} has its key.` : `${client} gets its key when it next checks in.`;
  const manage = agent ? `\n<p><a class="button" href="/agents/${escapeHTML(agent.id)}">Manage ${escapeHTML(agent.name)}</a></p>` : "";
  return page(caller, "Approved", `<h1>Approved</h1>\n<p class="lead">${next}</p>${manage}`);
}

/**
 * GET /device: the code form, then the request it names, for a signed-in person; with `request`, a request they
 * answered, by its id, which is unguessable, so looking at it spends nothing of the limit codes do.
 */
export async function devicePage(config: Config, caller: Caller | null, request: Request, url: URL): Promise<Response> {
  if (!(await deviceEnabled(config))) return errorPage(caller, 503, NOT_AVAILABLE, "Not available yet");
  if (!caller) return signInRedirect(`${url.pathname}${url.search}`, 302);
  const answered = url.searchParams.get("request");
  if (answered !== null) {
    const found = await config.store.first<DeviceRequest>("SELECT * FROM device_codes WHERE id = ? AND decided_by = ?", [answered, caller.principal.id]);
    return found ? answeredPage(config, caller, found) : codePage(caller, WRONG, 404);
  }
  const typed = url.searchParams.get("user_code");
  if (typed === null) return codePage(caller, null);
  const looked = await lookUp(config, caller, request, typed);
  if (!looked) return codePage(caller, WRONG, 404);
  return looked.found.status === "pending" ? askPage(config, caller, looked.found, looked.code) : answeredPage(config, caller, looked.found);
}

const about = (found: DeviceRequest) => ({ device_request_id: found.id, client_id: found.client_id, client_name: found.client_name, requested_at: found.created_at });

/**
 * Approving makes the agent now, as the person, with the roles they picked, which prepareAgent checks are theirs to
 * give, and keeps its key's scope, limits and expiry for the agent's next poll to make. The request is claimed in a
 * write of its own first, so a second answer, such as a double click, makes no second agent.
 */
async function approve(config: Config, caller: Caller, found: DeviceRequest, form: FormData): Promise<void> {
  const scope: KeyScope = form.get("scope") === "write" && caller.canPublish && found.scope === "write" ? "write" : "read";
  const limits = await keyLimitsFor(config, caller, readKeyLimits(form), false);
  const expiresAt = readExpiry(form);
  const name = String(form.get("agent_name") ?? "").trim() || found.client_name;
  const { agent, statements } = await prepareAgent(config, caller, { name, agentType: agentTypeOfName(found.client_name) }, readPicks(form));
  const now = new Date().toISOString();
  const claimed = await config.store.run("UPDATE device_codes SET status = 'approved', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending' AND expires_at > ?", [
    caller.principal.id,
    now,
    found.id,
    now
  ]);
  if (claimed.changes === 0) return;
  try {
    await config.store.batch([
      ...statements,
      statement("UPDATE device_codes SET agent_id = ?, key_scope = ?, key_limits = ?, key_expires_at = ? WHERE id = ?", [
        agent.id,
        scope,
        limits ? JSON.stringify(limits) : null,
        expiresAt,
        found.id
      ]),
      eventStatement(caller, "device.approve", null, { ...about(found), agent_id: agent.id, scope, ...(limits ? { restrictions: limits } : {}), expires_at: expiresAt }, now)
    ]);
  } catch (error) {
    // WHY: an approval the second write never finished would wait for an agent that does not exist; it is the person's to answer again.
    await config.store.run("UPDATE device_codes SET status = 'pending', decided_by = NULL, decided_at = NULL WHERE id = ? AND status = 'approved' AND agent_id IS NULL", [found.id]);
    throw error;
  }
}

async function deny(config: Config, caller: Caller, found: DeviceRequest): Promise<void> {
  const now = new Date().toISOString();
  await config.store.batch([
    statement("UPDATE device_codes SET status = 'denied', decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending' AND expires_at > ?", [caller.principal.id, now, found.id, now]),
    eventStatement(caller, "device.deny", null, about(found), now, { sql: "EXISTS (SELECT 1 FROM device_codes WHERE id = ? AND status = 'denied' AND decided_at = ?)", values: [found.id, now] })
  ]);
}

/** POST /device: the person's answer, then back to the page, which shows what came of it. */
export async function deviceDecision(config: Config, caller: Caller | null, request: Request): Promise<Response> {
  if (!(await deviceEnabled(config))) return errorPage(caller, 503, NOT_AVAILABLE, "Not available yet");
  const form = await readForm(request);
  const typed = String(form.get("user_code") ?? "");
  if (!caller) return signInRedirect(devicePageFor(typed), 303);
  const looked = await lookUp(config, caller, request, typed);
  if (!looked) return codePage(caller, WRONG, 404);
  const { found } = looked;
  if (found.status === "pending") await (form.get("decision") === "approve" ? approve(config, caller, found, form) : deny(config, caller, found));
  return seeOther(`${DEVICE_PAGE}?${new URLSearchParams({ request: found.id })}`);
}
