# Webhooks

A webhook POSTs the [events feed](collaboration.md#events-and-handoff)'s events to an https endpoint as they
happen, so a pipeline or an agent reacts to publishes, comments and access changes without polling. Each
request carries one event, in the shape `list_events` gives it, signed with the webhook's secret.

## Setting one up

The team's admins manage its webhooks on `/admin/webhooks`; a folder's admins manage the folder's from
its Webhooks button. Agents and scripts use the tools, or REST with the same arguments:

| Tool | REST |
| --- | --- |
| `list_webhooks(project_id?, organization_id?)` | `GET /api/v1/webhooks?project_id=&organization_id=` |
| `create_webhook(url, event_types?, project_id?, organization_id?)` | `POST /api/v1/webhooks` (201) |
| `update_webhook(webhook_id, url?, event_types?, active?, rotate_secret?)` | `PATCH /api/v1/webhooks/:id` |
| `delete_webhook(webhook_id)` | `DELETE /api/v1/webhooks/:id` |
| `list_webhook_deliveries(webhook_id, status?, limit?, cursor?)` | `GET /api/v1/webhooks/:id/deliveries?status=&limit=&cursor=` |
| `replay_webhook_delivery(webhook_id, delivery_id)` | `POST /api/v1/webhooks/:id/deliveries/:delivery_id/replay` (201) |

```bash
curl -X POST https://artifacts.example.com/api/v1/webhooks \
  -H "Authorization: Bearer $ARTIFACTS_KEY" -H "content-type: application/json" \
  -d '{"url":"https://ci.example.com/hooks/artifacts","event_types":["artifact.published","comment.created"]}'
```

- **Scope.** Without `project_id` a webhook takes the team's events; with one, the events of that
  project and every project inside it, and moves out of them. The team has at most 25 webhooks, its
  projects' included.
- **Types.** `event_types` names the types to send, as `list_events` does; leaving it out, or `null`, sends
  every type, ones added later included.
- **Secret.** Creating a webhook, and `rotate_secret: true`, return `secret` (`whsec_…`) once. The server
  never stores it: it derives it from `SIGNING_KEY` and a random salt, so rotating `SIGNING_KEY` changes
  every webhook's secret, and they need rotating afterwards. `secret_hint` is its last four characters.
- **Who.** Managing, and reading the delivery log, needs the admin role on the team or the project
  the webhook belongs to, as `authorize()` decides; anyone else is refused, and the refusal is in the audit
  log. A read-only key lists webhooks and their deliveries and changes nothing, a key's tool list and folder
  limit apply as anywhere else, and each create, change, delete and replay is an audit event
  (`webhook.create`, `webhook.update`, `webhook.delete`, `webhook.replay`) that names the endpoint's host,
  never its full address.

## What it sends

A webhook sends only what its creator can see: the person, agent or service that made it, as the feed would
show them the event. That is checked when an event is queued and again before each send, so an event on
something the creator has lost access to since, or a creator who is disabled, is never sent; such a delivery
is marked dead. Whoever changes a webhook's `url`, or rotates its secret, becomes its creator.

```http
POST /hooks/artifacts HTTP/1.1
Content-Type: application/json
User-Agent: String-Artifacts-Webhooks/1
X-Artifacts-Event: comment.created
X-Artifacts-Delivery: whd_3FqX…
X-Artifacts-Signature: t=1760882531,v1=5f2c0b…

{
  "id": 4182,
  "type": "comment.created",
  "at": "2026-10-19T14:02:11.090Z",
  "data": {
    "id": 4182,
    "at": "2026-10-19T14:02:11.090Z",
    "type": "comment.created",
    "actor": { "kind": "user", "name": "Ben", "external": false },
    "artifact_id": "art_7Xq…",
    "project_id": "prj_Rp2…",
    "version": 3,
    "comment_id": "cmt_9Lk…",
    "summary": "Ben commented on “Q3 plan”"
  }
}
```

`id`, `type` and `at` are the event's; `data` is the event exactly as `list_events` returns it, so a consumer
can switch between polling and push with one parser. `X-Artifacts-Delivery` names this delivery: the same on
every retry of it, and new for a replay.

Delivery is at least once: a send whose answer was lost is sent again, and a replay sends an event again, so
drop an event whose `id` you have handled. Events of one webhook go out oldest first, but a retry can arrive
after newer events; order by `id` when it matters.

## Checking the signature

`X-Artifacts-Signature` is `t=<unix seconds>,v1=<hex HMAC-SHA-256>`, keyed with the whole secret, `whsec_`
included, over the timestamp, a dot and the request body exactly as received. Check it before acting on the
body, compare in constant time, and refuse a timestamp more than five minutes off your clock, so a recorded
request cannot be replayed later.

TypeScript (Node.js or Bun):

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

export function verify(secret: string, header: string, body: string, toleranceSeconds = 300): boolean {
  const fields = Object.fromEntries(header.split(",").map((part) => part.split("=", 2)));
  const timestamp = Number(fields.t);
  if (!Number.isInteger(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > toleranceSeconds) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest();
  const given = Buffer.from(fields.v1 ?? "", "hex");
  return given.length === expected.length && timingSafeEqual(given, expected);
}
```

Python:

```python
import hashlib
import hmac
import time


def verify(secret: str, header: str, body: bytes, tolerance: int = 300) -> bool:
    fields = dict(part.split("=", 1) for part in header.split(",") if "=" in part)
    try:
        timestamp = int(fields["t"])
    except (KeyError, ValueError):
        return False
    if abs(time.time() - timestamp) > tolerance:
        return False
    expected = hmac.new(secret.encode(), fields["t"].encode() + b"." + body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, fields.get("v1", ""))
```

Go:

```go
package webhooks

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"strconv"
	"strings"
	"time"
)

// Verify reports whether header, a request's X-Artifacts-Signature, signs body with secret.
func Verify(secret, header string, body []byte, tolerance time.Duration) bool {
	fields := map[string]string{}
	for _, part := range strings.Split(header, ",") {
		if key, value, ok := strings.Cut(part, "="); ok {
			fields[key] = value
		}
	}
	timestamp, err := strconv.ParseInt(fields["t"], 10, 64)
	if err != nil || time.Since(time.Unix(timestamp, 0)).Abs() > tolerance {
		return false
	}
	given, err := hex.DecodeString(fields["v1"])
	if err != nil {
		return false
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(fields["t"] + "."))
	mac.Write(body)
	return hmac.Equal(given, mac.Sum(nil))
}
```

## Answering, retries and the log

Answer with any 2xx within 10 seconds; nothing in the answer is read past its status. Anything else fails
the attempt: another status, a redirect (never followed), no answer within 10 seconds, or no connection.
A failed delivery is retried 1, 5, 30, 120 and 600 minutes after each failure, about 12 and a half hours in
all, and is dead after its sixth attempt. After a failure, that webhook's other deliveries wait for the next
run, so an endpoint that is down is not sent to over and over.

`list_webhook_deliveries` and the webhook's page show each delivery of the last 30 days, newest first: its
event, `status` (`pending`, `failed` while it waits for a retry at `next_attempt_at`, `delivered`, or
`dead`), `attempt`, `response_status` and `error`. Replay sends a delivered or dead delivery's event again,
as a new delivery whose `replay_of` names it; one still being retried cannot be replayed. Deliveries are
deleted 30 days after they were queued.

`active: false`, or Pause, stops a webhook: it sends nothing and queues nothing, and resuming skips what
happened meanwhile; what was queued before the pause is sent once it resumes. Deleting a webhook stops it at
once.

## How it runs

The scheduled jobs (`src/jobs.ts`) run the webhook job every minute: from the Cron Trigger on Cloudflare,
and from the server's own timer elsewhere. Each run first queues, for every active webhook, the events after
the last one it looked at, up to 200 a webhook, then sends what is due, at most 10 a webhook and 50 a run,
five webhooks at a time, each one's deliveries in order, then prunes the log. A run claims each delivery before sending it, so
runs that overlap, or several servers sharing one database, never send one twice at once.

## Safety

- The endpoint must be `https`, without a user name, password or fragment, at a host on the public
  internet: an address that is not loopback, private, link-local (cloud metadata services among them),
  shared, multicast or reserved, or a name all of whose addresses are public. This is checked when the
  webhook is made or its `url` changed, and again each run before it is sent to; a refused send fails like
  any other. On Cloudflare names are looked up over Cloudflare's DNS over HTTPS, and on a server with the
  system's resolver.
- Redirects are not followed, so an endpoint cannot send the request on to an internal address, and nothing
  of the answer reaches the delivery log but its status.
- On a server you host, each send goes to an address the run's check found, keeping the name for TLS and the
  certificate, so a name that resolves to a public address for the check and to an internal one a moment
  later (DNS rebinding) reaches nothing internal. On Cloudflare a Worker cannot choose the address, but it
  cannot reach a private network either. Blocking a server's egress to internal addresses at the network is
  still worth doing.
- The secret is shown once and never stored; anyone with the database and `SIGNING_KEY` together can derive
  it. An endpoint's address can hold a token of its own, so it is shown only to the webhook's admins, and the
  audit log keeps only its host.
- Exports leave webhooks and their deliveries out ([Export, backup and
  restore](operations.md#export-backup-and-restore)): admins add them again where the team is
  imported, and they get new secrets.

## Before migration 0016

Until a person applies `0016_webhooks.sql`, every webhook tool answers 503, not enabled yet, and so do the
webhook pages, which Admin and the folders do not link to; the scheduled job skips webhooks. The migration
only adds tables.
