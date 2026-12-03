# String Artifacts for TypeScript

A typed client for [String Artifacts](../README.md): publish, read, version and share the pages people
and agents make. It runs on Node 20.3+, Bun, Deno and in browsers, and has no dependencies.

```bash
npm install @usestring/string-artifacts-sdk
```

To build it from a checkout instead, run `bun install && bun run build` in this directory.

## Quickstart

```ts
import { ArtifactsClient, VersionConflictError } from "@usestring/string-artifacts-sdk";

const client = new ArtifactsClient({ baseURL: "https://artifacts.example.com", apiKey: process.env.ARTIFACTS_KEY });

const page = await client.publishArtifact({ title: "Q3 plan", html: "<h1>Q3</h1>", visibility: "org" });
console.log(page.url);

try {
  await client.publishVersion(page.id, { html: "<h1>Q3, revised</h1>", expected_version: page.version });
} catch (error) {
  if (error instanceof VersionConflictError) console.log(`someone published v${error.currentVersion} first; read it again`);
  else throw error;
}

const read = await client.readArtifact(page.id);
console.log(read.version.version, read.file.content);
```

`baseURL` is the instance's app origin. Pass `apiKey` (`sk_art_…`, from
the instance's `/agents` page) to call the REST API. Pass `accessToken` (`oat_…`, from an OAuth
connection) to call `/mcp`.

An access token lasts an hour. With `oauth`, the client renews it from the connection's refresh token
when it runs out or is refused. The refresh token is replaced each time, and using an old one again
ends the connection, so store each new one and keep a single client per connection:

```ts
const client = new ArtifactsClient({
  baseURL,
  accessToken: saved.access_token,
  oauth: { clientId: saved.client_id, refreshToken: saved.refresh_token, onTokens: (tokens) => save({ ...saved, ...tokens }) }
});
```

## Publishing files and directories

```ts
import { filesFromPath } from "@usestring/string-artifacts-sdk/node";

const files = await filesFromPath("./report"); // every file under ./report, which needs an index.html
await client.publishArtifact({ title: "Weekly report", files });
```

`./node` reads from disk. Text files go as UTF-8 and everything else as base64, and dot files are left
out. Every publish is checked before it is sent: relative paths, an `index.html`, and at most 500
files and 25 MB unless `limits` says otherwise. A failed check throws `TooLargeError` or
`BadRequestError` with `clientSide` set.

## More calls

```ts
for await (const artifact of client.iterateArtifacts({ scope: "mine" })) console.log(artifact.title);

await client.updateArtifactSettings(page.id, { visibility: "public" });
const { links } = await client.listShareLinks(page.id);
await client.updateShareLink(page.id, links[0].id, { password: "partner-pass", expires_at: "2026-12-31T17:00:00Z" });
await client.revokeShareLink(page.id, links[0].id, { reissue: true });

await client.shareResource({ type: "artifact", id: page.id }, { principal: { email: "ana@example.com" }, role: "viewer" });
await client.listVersions(page.id);
await client.deleteArtifact(page.id); // to the trash; restoreArtifact brings it back, purgeArtifact ends it

// The data a page reads, such as a dashboard's data/latest.json, without a new version.
await client.writeDataFile(page.id, "data/latest.json", JSON.stringify(rows), { expected_version: 3 });
const { files } = await client.listDataFiles(page.id);
await client.deleteDataFile(page.id, "data/latest.json"); // the page reads its version's file there again
```

A service whose key may act for people sets `actAs: { email }`, or calls
`client.actingAs(email)` per request. Set it from your own code, never from a model's output.

## Errors and retries

Every refusal is an `ArtifactsError` subclass: `NotFoundError`, `ForbiddenError`, `ConflictError`
(with `VersionConflictError` under it), `TooLargeError`, `RateLimitError`, `GoneError` and the rest,
each with `status` and `message`. Retries follow [the SDKs' policy](../README.md#errors-and-retries):
`maxRetries`, `retryDelayMs` and `maxRetryDelayMs` tune it, and `timeoutMs` bounds each attempt.
