//! The contract suite's driver for this SDK: one JSON request per line on stdin, one JSON reply per line on stdout.
//! sdks/contract/README.md describes the protocol every SDK's driver speaks.

use std::path::Path;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use string_artifacts::*;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[derive(Deserialize)]
struct Config {
    base_url: String,
    api_key: Option<String>,
    access_token: Option<String>,
    transport: Option<String>,
    act_as: Option<ActAsConfig>,
    oauth: Option<OAuthConfig>,
    max_retries: Option<u32>,
    #[serde(default)]
    limits: LimitsConfig,
}

#[derive(Deserialize)]
struct ActAsConfig {
    email: String,
}

#[derive(Deserialize)]
struct OAuthConfig {
    client_id: String,
    refresh_token: String,
}

#[derive(Deserialize, Default)]
struct LimitsConfig {
    files: Option<usize>,
    bytes: Option<u64>,
}

#[derive(Deserialize, Default)]
struct ListParams {
    scope: Option<ListScope>,
    owner: Option<String>,
    query: Option<String>,
    project_id: Option<String>,
    include_children: Option<bool>,
    favorite: Option<bool>,
    sort: Option<ListSort>,
    limit: Option<u32>,
    cursor: Option<String>,
}

impl From<ListParams> for ListArtifactsParams {
    fn from(p: ListParams) -> Self {
        ListArtifactsParams {
            scope: p.scope,
            owner: p.owner,
            query: p.query,
            project_id: p.project_id,
            include_children: p.include_children,
            favorite: p.favorite,
            sort: p.sort,
            limit: p.limit,
            cursor: p.cursor,
        }
    }
}

#[derive(Deserialize, Default)]
struct ReadParams {
    version: Option<i64>,
    path: Option<String>,
}

#[derive(Deserialize)]
struct ResourceConfig {
    #[serde(rename = "type")]
    kind: ResourceType,
    id: String,
}

fn client(config: &Config) -> Result<(Client, Limits)> {
    let defaults = Limits::default();
    let limits = Limits {
        files: config.limits.files.unwrap_or(defaults.files),
        bytes: config.limits.bytes.unwrap_or(defaults.bytes),
    };
    let mut builder = Client::builder(&config.base_url)
        .limits(limits)
        .retry(RetryPolicy {
            max_retries: config.max_retries.unwrap_or(2),
            base_delay: Duration::from_millis(1),
            max_delay: Duration::from_secs(1),
        });
    if let Some(key) = &config.api_key {
        builder = builder.api_key(key);
    }
    if let Some(token) = &config.access_token {
        builder = builder.access_token(token);
    }
    if let Some(oauth) = &config.oauth {
        builder = builder.oauth(OAuth::new(&oauth.client_id, &oauth.refresh_token));
    }
    match config.transport.as_deref() {
        Some("rest") => builder = builder.transport(Transport::Rest),
        Some("mcp") => builder = builder.transport(Transport::Mcp),
        _ => {}
    }
    if let Some(act) = &config.act_as {
        builder = builder.act_as(&act.email);
    }
    Ok((builder.build()?, limits))
}

fn field<T: DeserializeOwned + Default>(args: &Value, name: &str) -> T {
    args.get(name)
        .filter(|v| !v.is_null())
        .map(|v| serde_json::from_value(v.clone()).expect("the suite sends what the driver reads"))
        .unwrap_or_default()
}

fn required<T: DeserializeOwned>(args: &Value, name: &str) -> T {
    serde_json::from_value(args.get(name).cloned().unwrap_or(Value::Null))
        .expect("the suite sends what the driver reads")
}

fn to_json(value: impl serde::Serialize) -> Value {
    serde_json::to_value(value).expect("SDK types serialize")
}

async fn run(c: &Client, limits: Limits, op: &str, args: &Value) -> Result<Value> {
    let id: String = field(args, "artifact_id");
    let link: String = field(args, "link_id");
    let resource = || {
        let r: ResourceConfig = required(args, "resource");
        Resource {
            resource_type: r.kind,
            id: r.id,
        }
    };
    Ok(match op {
        "whoami" => to_json(c.whoami().await?),
        "list" => to_json(
            c.list_artifacts(&field::<ListParams>(args, "params").into())
                .await?,
        ),
        "list_all" => {
            let mut pages = c.artifact_pages(field::<ListParams>(args, "params").into());
            let mut ids = Vec::new();
            while let Some(page) = pages.next().await {
                ids.extend(page?.artifacts.into_iter().map(|a| a.id));
            }
            json!({ "ids": ids })
        }
        "publish" => to_json(c.publish_artifact(&required(args, "request")).await?),
        "publish_version" => to_json(c.publish_version(&id, &required(args, "request")).await?),
        "publish_path" => {
            let mut request: PublishRequest = required(args, "request");
            let path: String = required(args, "path");
            request.files = Some(files_from_path(Path::new(&path), limits)?);
            to_json(c.publish_artifact(&request).await?)
        }
        "read" => {
            let params: ReadParams = field(args, "params");
            let read = c
                .read_artifact(
                    &id,
                    &ReadArtifactParams {
                        version: params.version,
                        path: params.path,
                    },
                )
                .await?;
            let data = read.file.data()?.map(|bytes| STANDARD.encode(bytes));
            let mut value = to_json(read);
            value["data_base64"] = json!(data);
            value
        }
        "update_settings" => to_json(
            c.update_artifact_settings(&id, &required(args, "request"))
                .await?,
        ),
        "list_versions" => to_json(c.list_versions(&id).await?),
        "delete" => to_json(c.delete_artifact(&id).await?),
        "purge" => to_json(c.purge_artifact(&id).await?),
        "restore" => to_json(c.restore_artifact(&id).await?),
        "list_links" => to_json(c.list_share_links(&id).await?),
        "create_link" => to_json(c.create_share_link(&id, &field(args, "request")).await?),
        "update_link" => to_json(
            c.update_share_link(&id, &link, &field(args, "request"))
                .await?,
        ),
        "revoke_link" => to_json(
            c.revoke_share_link(&id, &link, &field(args, "request"))
                .await?,
        ),
        "share" => to_json(
            c.share_resource(&resource(), &required(args, "request"))
                .await?,
        ),
        "unshare" => to_json(
            c.unshare_resource(&resource(), &required(args, "principal"))
                .await?,
        ),
        "list_grants" => to_json(c.list_grants(&resource()).await?),
        other => panic!("unknown op {other}"),
    })
}

fn describe(error: &Error) -> Value {
    let kind = match error.kind() {
        ErrorKind::BadRequest => "bad_request",
        ErrorKind::Unauthorized => "unauthorized",
        ErrorKind::Forbidden => "forbidden",
        ErrorKind::NotFound => "not_found",
        ErrorKind::Conflict => "conflict",
        ErrorKind::VersionConflict => "version_conflict",
        ErrorKind::Gone => "gone",
        ErrorKind::TooLarge => "too_large",
        ErrorKind::RateLimited => "rate_limited",
        ErrorKind::TakenDown => "taken_down",
        ErrorKind::Server => "server",
        ErrorKind::Connection => "connection",
        _ => "unexpected",
    };
    json!({
        "kind": kind,
        "status": error.status(),
        "message": error.message(),
        "current_version": error.current_version(),
        "client_side": error.is_client_side(),
    })
}

#[tokio::main]
async fn main() {
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    let mut stdout = tokio::io::stdout();
    while let Some(line) = lines.next_line().await.expect("stdin is readable") {
        if line.trim().is_empty() {
            continue;
        }
        let request: Value = serde_json::from_str(&line).expect("one JSON request per line");
        let config: Config =
            serde_json::from_value(request["client"].clone()).expect("a client config");
        let outcome = match client(&config) {
            Ok((c, limits)) => {
                run(
                    &c,
                    limits,
                    request["op"].as_str().unwrap_or_default(),
                    &request["args"],
                )
                .await
            }
            Err(error) => Err(error),
        };
        let reply = match outcome {
            Ok(result) => json!({ "id": request["id"], "ok": true, "result": result }),
            Err(error) => json!({ "id": request["id"], "ok": false, "error": describe(&error) }),
        };
        stdout
            .write_all(format!("{reply}\n").as_bytes())
            .await
            .expect("stdout is writable");
        stdout.flush().await.expect("stdout is writable");
    }
}
