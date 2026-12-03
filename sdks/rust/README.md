# String Artifacts for Rust

A typed, async client for [String Artifacts](../README.md): publish, read, version and share the pages
people and agents make. It runs on Tokio and uses rustls.

```toml
[dependencies]
string-artifacts = "1"
```

## Quickstart

```rust
use string_artifacts::{Client, ErrorKind, PublishRequest, PublishVersionRequest, ReadArtifactParams, Visibility};

let client = Client::builder("https://artifacts.example.com").api_key(std::env::var("ARTIFACTS_KEY")?).build()?;

let page = client
    .publish_artifact(&PublishRequest {
        title: Some("Q3 plan".into()),
        html: Some("<h1>Q3</h1>".into()),
        visibility: Some(Visibility::Org),
        ..Default::default()
    })
    .await?;

let revised = PublishVersionRequest { html: Some("<h1>Q3, revised</h1>".into()), expected_version: Some(page.version), ..Default::default() };
if let Err(e) = client.publish_version(&page.id, &revised).await {
    match e.kind() {
        ErrorKind::VersionConflict => println!("someone published v{:?} first; read it again", e.current_version()),
        _ => return Err(e.into()),
    }
}

let read = client.read_artifact(&page.id, &ReadArtifactParams::default()).await?;
```

`Client::builder` takes the instance's app origin. `.api_key("sk_art_…")`,
with a key from the instance's `/agents` page, calls the REST API. `.access_token("oat_…")`, from an
OAuth connection, calls `/mcp`.

An access token lasts an hour. With `.oauth(...)`, the client renews it from the connection's refresh
token when it runs out or is refused. The refresh token is replaced each time, and using an old one
again ends the connection, so store each new one and share one `Client` (clones share it) per
connection:

```rust
let oauth = OAuth { on_tokens: Some(Arc::new(|tokens: &OAuthTokens| save(tokens))), ..OAuth::new(client_id, refresh_token) };
let client = Client::builder(base_url).access_token(access_token).oauth(oauth).build()?;
```

## Publishing files and directories

```rust
use std::path::Path;
use string_artifacts::{files_from_path, Limits};

let files = files_from_path(Path::new("./report"), Limits::default())?; // needs ./report/index.html
client.publish_artifact(&PublishRequest { title: Some("Weekly report".into()), files: Some(files), ..Default::default() }).await?;
```

Text files go as UTF-8 and everything else as base64, and dot files are left out. Every publish is
checked before it is sent: relative paths, an `index.html`, and at most 500 files and 25 MB unless the
builder's `.limits(...)` says otherwise. A failed check is an `Error` whose `is_client_side()` is
true.

## More calls

```rust
let mut pages = client.artifact_pages(ListArtifactsParams { scope: Some(ListScope::Mine), ..Default::default() });
while let Some(page) = pages.next().await {
    for artifact in page?.artifacts {
        println!("{}", artifact.title);
    }
}

client.update_artifact_settings(&id, &SettingsRequest { visibility: Some(Visibility::Public), ..Default::default() }).await?;
let links = client.list_share_links(&id).await?;
client.revoke_share_link(&id, &links.links[0].id, &RevokeShareLinkRequest { reissue: Some(true) }).await?;
client
    .share_resource(&Resource::artifact(&id), &ShareRequest { principal: PrincipalRef { email: Some("ana@example.com".into()), principal_id: None }, role: Role::Viewer, expires_at: None })
    .await?;
client.delete_artifact(&id).await?; // to the trash; restore_artifact brings it back, purge_artifact ends it
```

A service whose key may act for people calls `client.acting_as(email)` for each person
it serves. Set it from your own code, never from a model's output.

## Errors and retries

Every refusal is an `Error` with a `kind()` (`NotFound`, `Forbidden`, `Conflict`, `VersionConflict`,
`TooLarge`, `RateLimited`, `Gone` and the rest), a `status()` and a `message()`, and for a version
conflict a `current_version()`. Retries follow [the SDKs' policy](../README.md#errors-and-retries):
`.retry(RetryPolicy { .. })` tunes it, and `.timeout(..)` bounds each attempt. The default HTTP client never follows a redirect, so a
key goes nowhere else.
