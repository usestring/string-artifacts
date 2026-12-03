# String Artifacts SDKs

Typed clients for the String Artifacts API in TypeScript, Go and Rust. Each one talks to any String
Artifacts instance.

| Language | Directory | Package | Quickstart |
| --- | --- | --- | --- |
| TypeScript | [`ts/`](ts/) | `@usestring/string-artifacts-sdk` (npm) | [ts/README.md](ts/README.md) |
| Go | [`go/`](go/) | `github.com/usestring/string-artifacts/sdks/go` | [go/README.md](go/README.md) |
| Rust | [`rust/`](rust/) | `string-artifacts` (crates.io) | [rust/README.md](rust/README.md) |

All three cover the same calls: whoami, list with paging, publish a page, a file or a directory, publish
a version with `expected_version`, import a page from its address, read, settings, share links (expiry, password, revoke and reissue),
sharing with people and agents, versions, delete, restore, purge and act-as. Each call is the REST
route and the MCP tool the server maps it to. With an API key the SDKs call REST. With an OAuth access
token they call `/mcp`, the only place a token works, and given the connection's refresh token they
renew the access token as it runs out. Both paths return the same results and the same typed errors.

The Go SDK also covers what the [artifacts command](go/cmd/artifacts/README.md), written on it, needs: diff,
projects, downloading a version's files through `download_artifact` and its saved data and data files with them
(`import_state` puts them back), API keys (`create_key`, `list_keys`,
`revoke_key`) and signing in in the browser (`StartLogin`). The TypeScript and Rust SDKs have these routes in their
generated tables and types, without methods yet.

## One spec, three SDKs

- [`../openapi.yaml`](../openapi.yaml) describes `/api/v1`. `src/openapi.test.ts` routes every
  operation the way `src/api.ts` does and follows each documented input into the tool's arguments, so
  a route, parameter, type or status that drifts fails the server's own suite.
- [`codegen.ts`](codegen.ts) writes each SDK's types from the spec's schemas, and its table of
  operations (route, tool, and whether a retry is safe) from its paths: `ts/src/*.gen.ts`,
  `go/*_gen.go` and `rust/src/{types,operations}.rs`. After changing the spec, run
  `bun sdks/codegen.ts` from the repository root with gofmt and rustfmt installed. `--check` fails when a file
  is out of date.
- The clients are written by hand on top of those, so each reads like its language.

## The contract suite

[`contract/`](contract/) runs one set of tests through every SDK against `scripts/preview_server.ts`.
A proxy between them checks every request and reply against `openapi.yaml`, and can answer with a 429
or 503 when a test asks for one. `contract/README.md` describes the driver each SDK provides.

```bash
bun install
sdks/check.sh                          # codegen check, each SDK's tests and linters, then the suite
CONTRACT_SDKS=ts bun test sdks/contract  # the suite for one SDK
```

CI runs `sdks/check.sh` on every pull request, in the `sdks` job of
[`../.github/workflows/ci.yml`](../.github/workflows/ci.yml), on the oldest Go and Rust the SDKs support: the `go`
line of `go/go.mod` and the `rust-version` of `rust/Cargo.toml`. Its `cli` job runs the
[artifacts command's](go/cmd/artifacts/README.md#tests) end-to-end tests.

## Errors and retries

| Kind | Status | When |
| --- | --- | --- |
| bad request | 400, or none | a malformed call, or a path or a missing `index.html` the client caught before sending |
| unauthorized | 401 | a missing, unknown, revoked or expired key or token |
| forbidden | 403 | too low a role, or a key that may not call the tool |
| not found | 404 | missing, or not visible to the caller: the server answers both the same way |
| conflict | 409 | the change clashes with the current state |
| version conflict | 409, `code: version_conflict` | a publish whose `expected_version` is stale; carries `current_version` |
| gone | 410 | deleted, or a revoked or expired share link |
| too large | 413, or none | over the files or bytes limit (checked before sending too) or a quota |
| rate limited | 429 | over the key's per-minute limit, after retries |
| server | 5xx | the server failed |
| connection | none | no answer |

A 429 is always retried, after `Retry-After` (or, over MCP, the error's `retry_after`) up to the
client's retry count. Retry-After is honored in full; the delay cap applies only to computed backoff. A 503 whose code is `not_enabled`, a feature waiting on a migration, is never retried. A 5xx or a lost connection is
retried only for the operations `openapi.yaml` marks `x-idempotent`: those whose tool is read-only or
idempotent, which `src/openapi.test.ts` checks. A publish is never sent twice, since the first attempt
may have succeeded. The default is two retries with exponential backoff and jitter.

Client-side limits default to the server's defaults: 500 files and 25 MB a version. An instance that
sets `MAX_FILES` or `MAX_MEGABYTES` needs the same numbers passed as the client's limits.

## Versions and releases

The SDKs carry the server API's version (`openapi.yaml` `info.version`, `package.json`) and
move with it; `src/openapi.test.ts` checks the spec's version against the server's. Each release is a
person's step, from the public repository at the release's commit, alongside the
[artifacts command's release](go/cmd/artifacts/README.md#releasing), which pushes the same Go tag:

1. npm: `cd sdks/ts && bun install --frozen-lockfile && bun run build && npm publish --access public`,
   as a member of the `@usestring` npm organization.
2. Go: push the tag `sdks/go/v1.0.0` on the public repository, then
   `GOPROXY=https://proxy.golang.org go list -m github.com/usestring/string-artifacts/sdks/go@v1.0.0`
   to have the proxy fetch it.
3. crates.io: `cd sdks/rust && cargo publish`, with a crates.io token for the `string-artifacts` crate.
