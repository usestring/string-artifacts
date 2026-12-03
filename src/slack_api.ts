import type { Network } from "./network";

/** What a Slack Web API method answers: ok, or an error code; Slack answers 200 either way. */
export type SlackResponse = { ok: boolean; error?: string } & Record<string, unknown>;

/** Calls Slack's Web API with the app's bot token, or stands in for it in a test or the preview. */
export type SlackAPI = { call(method: string, args: Record<string, unknown>): Promise<SlackResponse> };

/** The Slack app this instance runs as, set when it has a bot token. */
export type SlackConfig = {
  api: SlackAPI;
  /** What checks that a request to /integrations/slack/events came from Slack; without it nothing unfurls. */
  signingSecret: string | null;
};

const SLACK_API = "https://slack.com/api";
/** As long as a webhook's send may take, so a stalled call never holds a job past its budget. */
const CALL_TIMEOUT_MS = 10_000;

// WHY: the Worker builds its config on every request, so each token's API is kept for the isolate, and what is
// learned through it once, such as its workspace, stays learned.
const apis = new WeakMap<Network["fetch"], Map<string, SlackAPI>>();

/**
 * Slack's Web API over fetch. Every method takes a form post, objects and arrays in it as JSON, which read methods
 * accept and JSON bodies do not always; a 429 answers as the error Slack names, ratelimited.
 */
export function slackWebAPI(token: string, send: Network["fetch"]): SlackAPI {
  let byToken = apis.get(send);
  if (!byToken) apis.set(send, (byToken = new Map()));
  const kept = byToken.get(token);
  if (kept) return kept;
  const api: SlackAPI = {
    async call(method, args) {
      const body = new URLSearchParams();
      for (const [name, value] of Object.entries(args)) if (value !== undefined) body.set(name, typeof value === "string" ? value : JSON.stringify(value));
      const response = await send(`${SLACK_API}/${method}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS)
      });
      if (response.status === 429) return { ok: false, error: "ratelimited" };
      if (!response.ok) return { ok: false, error: `http_${response.status}` };
      return (await response.json()) as SlackResponse;
    }
  };
  byToken.set(token, api);
  return api;
}
