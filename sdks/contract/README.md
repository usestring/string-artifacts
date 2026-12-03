# SDK contract suite

`contract.test.ts` starts `scripts/preview_server.ts` with `PREVIEW_KEYS` set, so the preview writes
its sample keys to a file. It puts [`proxy.ts`](proxy.ts) in front of the preview and runs every test
through each SDK's driver. The proxy fails a test when a request or reply the test caused does not
match `openapi.yaml`. `proxy.fail(...)` makes the next requests get a canned reply, a 429 or a 503,
without reaching the server.

`CONTRACT_SDKS=ts,go,rust` (the default) picks the drivers. The suite builds the Go and Rust drivers
first.

## The driver protocol

A driver reads one JSON request per line on stdin and writes one JSON reply per line on stdout, in the
same order.

```json
{"id": 1, "client": {"base_url": "http://127.0.0.1:4100", "api_key": "sk_art_…"}, "op": "publish", "args": {"request": {"title": "T", "html": "<p>hi</p>"}}}
{"id": 1, "ok": true, "result": {"id": "art_…", "version": 1}}
{"id": 2, "ok": false, "error": {"kind": "version_conflict", "status": 409, "message": "…", "current_version": 2, "client_side": false}}
```

The driver builds a client for each request from `client`: `base_url`, `api_key` or `access_token`,
`transport` (`rest` or `mcp`), `act_as` (`{email}`), `max_retries` (default 2, with a
1 ms base delay) and `limits` (`{files, bytes}`). It then makes one SDK call:

| op | args | SDK call |
| --- | --- | --- |
| `whoami` | | whoami |
| `list` | `params` | list one page |
| `list_all` | `params` | walk every page; result `{ids}` |
| `publish` | `request` | publish a new artifact |
| `publish_version` | `artifact_id`, `request` | publish the next version |
| `publish_path` | `path`, `request` | read a file or directory with the SDK's helper, then publish |
| `read` | `artifact_id`, `params` | read; the result adds `data_base64`, the file's bytes as the SDK decoded them |
| `update_settings` | `artifact_id`, `request` | change settings |
| `list_versions`, `delete`, `purge`, `restore`, `list_links` | `artifact_id` | as named |
| `create_link`, `update_link`, `revoke_link` | `artifact_id`, `link_id`, `request` | share links |
| `share`, `unshare`, `list_grants` | `resource` (`{type, id}`), `request` or `principal` | sharing |

`params` and `request` use the API's field names. An error's `kind` is one of `bad_request`,
`unauthorized`, `forbidden`, `not_found`, `conflict`, `version_conflict`, `gone`, `too_large`,
`rate_limited`, `taken_down`, `server` and `connection`. `status` is 0 and `client_side` is true when the
SDK refused before sending.

The drivers are `ts/contract/driver.ts`, `go/internal/contractdriver` and
`rust/examples/contract_driver.rs`.
