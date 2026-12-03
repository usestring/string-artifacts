import { createHmac } from "node:crypto";

import type { Mail, Mailer } from "../mail";
import type { OpenRenderer, Viewport } from "../renderer";
import type { SlackAPI, SlackResponse } from "../slack_api";

/** A Slack call as the fake received it. */
export type SlackCall = { method: string; args: Record<string, unknown> };

/** A workspace member the fake Slack knows, by email; `guest` is a single- or multi-channel guest, `bot` an app's bot user. */
export type SlackMember = { id: string; email: string; guest?: boolean; deleted?: boolean; bot?: boolean };

/**
 * Slack's Web API with nothing behind it: it answers from the members and conversations it was given and records
 * every call, so a test reads what would have been sent and nothing ever reaches Slack. A conversation it was not
 * given is one the app is not in, which Slack answers channel_not_found for, as it does for a draft's COMPOSER.
 */
export class FakeSlack implements SlackAPI {
  readonly calls: SlackCall[] = [];
  /** An answer to give a method in place of the usual one, such as { ok: false, error: "ratelimited" }. */
  readonly overrides = new Map<string, SlackResponse>();
  /** Our own app's bot user, which auth.test names. */
  readonly appUser = "U_APP";

  constructor(
    readonly team = "T_STRING",
    readonly members: SlackMember[] = [],
    readonly conversations: Record<string, Record<string, unknown>> = {}
  ) {}

  async call(method: string, args: Record<string, unknown>): Promise<SlackResponse> {
    this.calls.push({ method, args });
    const override = this.overrides.get(method);
    if (override) return override;
    switch (method) {
      case "auth.test":
        return { ok: true, team_id: this.team, user_id: this.appUser };
      case "users.lookupByEmail": {
        const member = this.members.find((entry) => entry.email === args.email);
        return member ? { ok: true, user: this.user(member) } : { ok: false, error: "users_not_found" };
      }
      case "users.info": {
        const member = this.members.find((entry) => entry.id === args.user);
        return member ? { ok: true, user: this.user(member) } : { ok: false, error: "user_not_found" };
      }
      case "conversations.info": {
        const channel = this.conversations[String(args.channel)];
        return channel ? { ok: true, channel: { id: args.channel, ...channel } } : { ok: false, error: "channel_not_found" };
      }
      case "conversations.members": {
        const channel = this.conversations[String(args.channel)];
        if (!Array.isArray(channel?.members)) return { ok: false, error: "channel_not_found" };
        const start = Number(args.cursor ?? 0);
        const limit = Number(args.limit ?? 100);
        const end = start + limit;
        return { ok: true, members: channel.members.slice(start, end), response_metadata: { next_cursor: end < channel.members.length ? String(end) : "" } };
      }
      default:
        return { ok: true, ts: "1700000000.000100" };
    }
  }

  private user(member: SlackMember) {
    return { id: member.id, deleted: member.deleted ?? false, is_bot: member.bot ?? false, is_restricted: member.guest ?? false, profile: { email: member.email } };
  }

  /** The calls made to `method`, in order. */
  made(method: string): Record<string, unknown>[] {
    return this.calls.filter((call) => call.method === method).map((call) => call.args);
  }
}

/**
 * A request to the Slack app's events endpoint as Slack sends one: `payload` as JSON, signed with `secret` at
 * `timestamp`. The signature is made with node:crypto, apart from the code that checks it.
 */
export function slackEventRequest(url: string, secret: string, payload: unknown, options: { timestamp?: number; method?: string } = {}): Request {
  const body = JSON.stringify(payload);
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const signature = `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
  return new Request(url, {
    method: options.method ?? "POST",
    headers: { "content-type": "application/json", "x-slack-request-timestamp": String(timestamp), "x-slack-signature": signature },
    body: options.method === "GET" ? undefined : body
  });
}

/** A mailer that keeps what it was asked to send; `failWith` makes the next sends throw. */
export class FakeMailer implements Mailer {
  readonly sent: Mail[] = [];
  failWith: Error | null = null;

  async send(mail: Mail): Promise<void> {
    if (this.failWith) throw this.failWith;
    this.sent.push(mail);
  }
}

/** What a fake browser was asked to picture. */
export type Rendered = { url: string; size: Viewport };

/**
 * A browser that pictures nothing: each screenshot is a JPEG's first bytes followed by `marker` and the URL, so a test
 * can tell which picture is which and where its bytes end up. `fail` makes a screenshot throw.
 */
export function fakeRenderer(marker = "picture") {
  const rendered: Rendered[] = [];
  const state = { opened: 0, closed: 0, fail: null as Error | null };
  const open: OpenRenderer = async () => {
    state.opened++;
    return {
      async screenshot(url, size) {
        rendered.push({ url, size });
        if (state.fail) throw state.fail;
        return new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new TextEncoder().encode(`${marker} ${url}`)]);
      },
      async close() {
        state.closed++;
      }
    };
  };
  return { open, rendered, state };
}
