use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use string_artifacts::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

#[derive(Debug, Clone)]
struct Seen {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
    body: Value,
}

impl Seen {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

struct Reply(u16, Value, Vec<(&'static str, &'static str)>);

fn ok(body: Value) -> Reply {
    Reply(200, body, vec![])
}

/// A server that answers `replies` in order, one per connection, and records every request.
async fn serve(replies: Vec<Reply>) -> (String, Arc<Mutex<Vec<Seen>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let record = Arc::clone(&seen);
    tokio::spawn(async move {
        let mut replies = replies.into_iter();
        while let Ok((mut socket, _)) = listener.accept().await {
            let mut raw = Vec::new();
            let mut buffer = [0u8; 8192];
            let (head, body) = loop {
                let n = socket.read(&mut buffer).await.unwrap();
                raw.extend_from_slice(&buffer[..n]);
                if let Some(at) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
                    let head = String::from_utf8_lossy(&raw[..at]).to_string();
                    let length = head
                        .lines()
                        .find_map(|l| {
                            l.to_ascii_lowercase()
                                .strip_prefix("content-length:")
                                .map(|v| v.trim().parse::<usize>().unwrap())
                        })
                        .unwrap_or(0);
                    while raw.len() < at + 4 + length {
                        let n = socket.read(&mut buffer).await.unwrap();
                        raw.extend_from_slice(&buffer[..n]);
                    }
                    break (head, raw[at + 4..at + 4 + length].to_vec());
                }
            };
            let mut lines = head.lines();
            let mut request_line = lines.next().unwrap().split(' ');
            let headers = lines
                .filter_map(|l| {
                    l.split_once(':')
                        .map(|(n, v)| (n.trim().to_owned(), v.trim().to_owned()))
                })
                .collect();
            record.lock().unwrap().push(Seen {
                method: request_line.next().unwrap().to_owned(),
                target: request_line.next().unwrap().to_owned(),
                headers,
                body: serde_json::from_slice(&body).unwrap_or(Value::Null),
            });
            let Reply(status, body, extra) = replies.next().unwrap_or(Reply(
                418,
                json!({"error": {"message": "no reply left"}}),
                vec![],
            ));
            let text = body.to_string();
            let mut response = format!("HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n", text.len());
            for (name, value) in extra {
                response.push_str(&format!("{name}: {value}\r\n"));
            }
            response.push_str("\r\n");
            response.push_str(&text);
            socket.write_all(response.as_bytes()).await.unwrap();
            socket.shutdown().await.ok();
        }
    });
    (base, seen)
}

fn client(base: &str) -> ClientBuilder {
    Client::builder(base)
        .api_key("sk_art_test")
        .retry(RetryPolicy {
            max_retries: 2,
            base_delay: Duration::from_millis(1),
            max_delay: Duration::from_secs(1),
        })
}

fn summary() -> Value {
    json!({
        "id": "art_1", "title": "T", "description": "", "visibility": "private", "url": "https://a.example/a/art_1", "public_url": null,
        "version": 1, "owner": {"name": "Ana", "email": null, "kind": "user"}, "made_by": null, "project": null, "favorite": false,
        "created_at": "2026-10-19T00:00:00Z", "updated_at": "2026-10-19T00:00:00Z", "taken_down": null, "comments_mode": null,
        "is_template": false, "forked_from": null, "warnings": []
    })
}

fn error(status: u16, body: Value) -> Reply {
    Reply(status, json!({ "error": body }), vec![])
}

#[tokio::test]
async fn sends_headers_and_routes() {
    let deleted = json!({"id": "art_1", "deleted": true, "purge_after": null, "purged_at": null});
    let unshared = json!({"resource_type": "org", "resource_id": "org_1", "principal": {"id": "usr_1", "kind": "user", "name": "B", "email": null}, "revoked": true});
    let (base, seen) = serve(vec![ok(summary()), ok(deleted), ok(unshared)]).await;
    let c = client(&base)
        .client_name("ci")
        .build()
        .unwrap()
        .acting_as("ana@example.com");
    c.publish_version(
        "art_1",
        &PublishVersionRequest {
            html: Some("<p>2</p>".into()),
            expected_version: Some(1),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    c.purge_artifact("art_1").await.unwrap();
    c.unshare_resource(
        &Resource::org("org_1"),
        &PrincipalRef {
            principal_id: Some("usr_1".into()),
            email: None,
        },
    )
    .await
    .unwrap();
    let seen = seen.lock().unwrap().clone();
    let routes: Vec<String> = seen
        .iter()
        .map(|s| format!("{} {}", s.method, s.target))
        .collect();
    assert_eq!(
        routes,
        [
            "POST /api/v1/artifacts/art_1/versions",
            "DELETE /api/v1/artifacts/art_1?purge=true",
            "DELETE /api/v1/orgs/org_1/grants?principal_id=usr_1"
        ]
    );
    assert_eq!(
        seen[0].body,
        json!({"html": "<p>2</p>", "expected_version": 1})
    );
    assert_eq!(seen[0].header("authorization"), Some("Bearer sk_art_test"));
    assert_eq!(seen[0].header("x-act-as"), Some("ana@example.com"));
    assert_eq!(seen[0].header("x-client-name"), Some("ci"));
}

#[tokio::test]
async fn types_each_refusal() {
    let cases = [
        (400, None, ErrorKind::BadRequest),
        (401, None, ErrorKind::Unauthorized),
        (403, None, ErrorKind::Forbidden),
        (404, None, ErrorKind::NotFound),
        (409, None, ErrorKind::Conflict),
        (409, Some("version_conflict"), ErrorKind::VersionConflict),
        (410, None, ErrorKind::Gone),
        (413, None, ErrorKind::TooLarge),
        (500, None, ErrorKind::Server),
    ];
    for (status, code, kind) in cases {
        let (base, _) = serve(vec![error(
            status,
            json!({"message": "no", "code": code, "current_version": 3}),
        )])
        .await;
        let c = client(&base)
            .retry(RetryPolicy {
                max_retries: 0,
                ..RetryPolicy::default()
            })
            .build()
            .unwrap();
        let refused = c.list_versions("art_1").await.unwrap_err();
        assert_eq!(
            (refused.kind(), refused.status(), refused.message()),
            (kind, status, "no")
        );
        assert_eq!(
            refused.current_version(),
            if kind == ErrorKind::VersionConflict {
                Some(3)
            } else {
                None
            }
        );
        assert_eq!(refused.is_conflict(), status == 409);
    }
}

#[tokio::test]
async fn retries_only_what_is_safe_to_repeat() {
    let busy = || error(503, json!({"message": "busy"}));
    let limited = || {
        Reply(
            429,
            json!({"error": {"message": "slow"}}),
            vec![("retry-after", "0")],
        )
    };
    let page = PublishRequest {
        title: Some("T".into()),
        html: Some("x".into()),
        ..Default::default()
    };

    let (base, seen) = serve(vec![busy(), ok(json!({"versions": []}))]).await;
    client(&base)
        .build()
        .unwrap()
        .list_versions("art_1")
        .await
        .unwrap();
    assert_eq!(seen.lock().unwrap().len(), 2);

    let (base, seen) = serve(vec![busy()]).await;
    assert_eq!(
        client(&base)
            .build()
            .unwrap()
            .publish_artifact(&page)
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::Server
    );
    assert_eq!(seen.lock().unwrap().len(), 1);

    let (base, seen) = serve(vec![limited(), Reply(201, summary(), vec![])]).await;
    client(&base)
        .build()
        .unwrap()
        .publish_artifact(&page)
        .await
        .unwrap();
    assert_eq!(seen.lock().unwrap().len(), 2);

    let (base, seen) = serve(vec![limited(), limited(), limited(), limited()]).await;
    let refused = client(&base)
        .build()
        .unwrap()
        .list_versions("art_1")
        .await
        .unwrap_err();
    assert_eq!(
        (refused.kind(), refused.retry_after()),
        (ErrorKind::RateLimited, Some(Duration::ZERO))
    );
    assert_eq!(seen.lock().unwrap().len(), 3);

    let refused = client("http://127.0.0.1:1")
        .build()
        .unwrap()
        .list_versions("art_1")
        .await
        .unwrap_err();
    assert_eq!(refused.kind(), ErrorKind::Connection);
}

#[tokio::test]
async fn checks_limits_before_sending() {
    let (base, seen) = serve(vec![]).await;
    let c = client(&base)
        .limits(Limits {
            files: 2,
            bytes: 10,
        })
        .build()
        .unwrap();
    let file = |path: &str, content: &str, encoding: Option<FileEncoding>| UploadFile {
        path: path.into(),
        content: content.into(),
        encoding,
    };
    let attempts = [
        (
            Some(vec![
                file("index.html", "", None),
                file("b", "", None),
                file("c", "", None),
            ]),
            None,
            ErrorKind::TooLarge,
        ),
        (None, Some("more than ten bytes"), ErrorKind::TooLarge),
        (
            Some(vec![file("/abs.html", "", None)]),
            None,
            ErrorKind::BadRequest,
        ),
        (
            Some(vec![file("a/../index.html", "", None)]),
            None,
            ErrorKind::BadRequest,
        ),
        (
            Some(vec![file("page.html", "", None)]),
            None,
            ErrorKind::BadRequest,
        ),
        (
            Some(vec![file("index.html", "%%", Some(FileEncoding::Base64))]),
            None,
            ErrorKind::BadRequest,
        ),
        (None, None, ErrorKind::BadRequest),
    ];
    for (files, html, kind) in attempts {
        let request = PublishRequest {
            title: Some("T".into()),
            files,
            html: html.map(Into::into),
            ..Default::default()
        };
        let refused = c.publish_artifact(&request).await.unwrap_err();
        assert_eq!(refused.kind(), kind, "{refused}");
        assert!(refused.is_client_side());
    }
    assert!(seen.lock().unwrap().is_empty());
    check_files(
        &[
            file("index.html", "", None),
            file("a.bin", "AQID", Some(FileEncoding::Base64)),
        ],
        Limits { files: 2, bytes: 3 },
    )
    .unwrap();
}

#[tokio::test]
async fn speaks_mcp_with_an_access_token() {
    let listing = json!({"artifacts": [], "next_cursor": null});
    let conflict =
        json!({"status": 409, "message": "at 3", "code": "version_conflict", "current_version": 3});
    let (base, seen) = serve(vec![
        ok(json!({"jsonrpc": "2.0", "id": 1, "result": {"content": [], "structuredContent": listing}})),
        ok(json!({"jsonrpc": "2.0", "id": 2, "result": {"content": [{"type": "text", "text": "at 3"}], "structuredContent": {"error": conflict}, "isError": true}})),
    ])
    .await;
    let c = Client::builder(&base)
        .access_token("oat_test")
        .build()
        .unwrap();
    assert_eq!(c.transport(), Transport::Mcp);
    c.list_artifacts(&ListArtifactsParams {
        query: Some("plan".into()),
        ..Default::default()
    })
    .await
    .unwrap();
    let refused = c
        .publish_version(
            "art_1",
            &PublishVersionRequest {
                html: Some("x".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert_eq!(
        (refused.kind(), refused.current_version()),
        (ErrorKind::VersionConflict, Some(3))
    );
    let seen = seen.lock().unwrap().clone();
    assert_eq!(seen[0].target, "/mcp");
    assert_eq!(
        seen[0].body["params"],
        json!({"name": "list_artifacts", "arguments": {"query": "plan"}})
    );
    assert_eq!(
        seen[1].body["params"]["arguments"],
        json!({"artifact_id": "art_1", "html": "x"})
    );

    let refusals = [
        Client::builder(&base)
            .access_token("oat_x")
            .act_as("a@example.com")
            .build(),
        Client::builder(&base)
            .access_token("oat_x")
            .transport(Transport::Rest)
            .build(),
        Client::builder(&base)
            .api_key("sk_art_x")
            .access_token("oat_x")
            .build(),
        Client::builder("ftp://a.example")
            .api_key("sk_art_x")
            .build(),
    ];
    for refused in refusals {
        assert_eq!(refused.unwrap_err().kind(), ErrorKind::BadRequest);
    }
}

#[test]
fn reads_a_directory() {
    let dir = std::env::temp_dir().join(format!("string-artifacts-{}", std::process::id()));
    std::fs::create_dir_all(dir.join("assets")).unwrap();
    std::fs::create_dir_all(dir.join(".git")).unwrap();
    for (path, data) in [
        ("index.html", &b"<p>hi</p>"[..]),
        ("assets/app.js", b"1"),
        ("logo.png", b"\x89PNG"),
        (".DS_Store", b"x"),
        (".git/HEAD", b"x"),
    ] {
        std::fs::write(dir.join(path), data).unwrap();
    }
    let files = files_from_dir(&dir, Limits::default()).unwrap();
    let paths: Vec<_> = files
        .iter()
        .map(|f| (f.path.as_str(), f.content.as_str(), f.encoding))
        .collect();
    assert_eq!(
        paths,
        [
            ("assets/app.js", "1", None),
            ("index.html", "<p>hi</p>", None),
            ("logo.png", "iVBORw==", Some(FileEncoding::Base64))
        ]
    );
    assert_eq!(
        files_from_dir(
            &dir,
            Limits {
                files: 2,
                ..Limits::default()
            }
        )
        .unwrap_err()
        .kind(),
        ErrorKind::TooLarge
    );
    assert_eq!(
        files_from_dir(&dir.join("assets"), Limits::default())
            .unwrap_err()
            .kind(),
        ErrorKind::BadRequest
    );
    assert_eq!(
        files_from_path(&dir.join("index.html"), Limits::default()).unwrap()[0].path,
        ENTRY_FILE
    );
    let read = FileContent {
        path: "logo.png".into(),
        content_type: "image/png".into(),
        bytes: 4,
        encoding: FileEncoding::Base64,
        content: Some("iVBORw==".into()),
        note: None,
    };
    assert_eq!(read.data().unwrap(), Some(b"\x89PNG".to_vec()));
    std::fs::remove_dir_all(dir).unwrap();
}

#[tokio::test]
async fn renews_an_oauth_token() {
    let rpc = |name: &str| {
        ok(
            json!({"jsonrpc": "2.0", "id": 1, "result": {"content": [], "structuredContent": whoami(name)}}),
        )
    };
    let tokens = |access: &str, refresh: &str, expires: u64| {
        ok(
            json!({"access_token": access, "refresh_token": refresh, "token_type": "Bearer", "expires_in": expires, "scope": "read write"}),
        )
    };
    let refused = || {
        error(
            401,
            json!({"message": "This access token is unknown, expired or revoked"}),
        )
    };

    let (base, seen) = serve(vec![refused(), tokens("oat_2", "ort_2", 3600), rpc("Ana")]).await;
    let saved = Arc::new(Mutex::new(Vec::new()));
    let keep = Arc::clone(&saved);
    let oauth = OAuth {
        on_tokens: Some(Arc::new(move |t: &OAuthTokens| {
            keep.lock().unwrap().push(t.refresh_token.clone())
        })),
        ..OAuth::new("https://client.example/meta", "ort_1")
    };
    let c = Client::builder(&base)
        .access_token("oat_1")
        .oauth(oauth)
        .build()
        .unwrap();
    assert_eq!(c.whoami().await.unwrap().name, "Ana");
    let seen = seen.lock().unwrap().clone();
    let targets: Vec<_> = seen.iter().map(|s| s.target.as_str()).collect();
    assert_eq!(targets, ["/mcp", "/oauth/token", "/mcp"]);
    assert_eq!(seen[2].header("authorization"), Some("Bearer oat_2"));
    assert_eq!(*saved.lock().unwrap(), ["ort_2"]);

    let (base, seen) = serve(vec![
        tokens("oat_1", "ort_2", 0),
        rpc("A"),
        tokens("oat_2", "ort_3", 3600),
        rpc("B"),
        rpc("C"),
    ])
    .await;
    let c = Client::builder(&base)
        .oauth(OAuth::new("c", "ort_1"))
        .build()
        .unwrap();
    assert_eq!(c.transport(), Transport::Mcp);
    c.whoami().await.unwrap();
    let (a, b) = tokio::join!(c.whoami(), c.whoami());
    a.unwrap();
    b.unwrap();
    let refreshes = seen
        .lock()
        .unwrap()
        .iter()
        .filter(|s| s.target == "/oauth/token")
        .count();
    assert_eq!(
        refreshes, 2,
        "a token out of date is renewed once for calls made together"
    );

    let (base, seen) = serve(vec![refused(), Reply(400, json!({"error": "invalid_grant", "error_description": "This refresh token was already used"}), vec![])]).await;
    let c = Client::builder(&base)
        .access_token("oat_1")
        .oauth(OAuth::new("c", "ort_1"))
        .build()
        .unwrap();
    let refused = c.whoami().await.unwrap_err();
    assert_eq!(refused.kind(), ErrorKind::Unauthorized);
    assert!(refused.message().contains("already used"));
    assert_eq!(seen.lock().unwrap().len(), 2);
}

fn whoami(name: &str) -> Value {
    json!({"name": name, "email": null, "kind": "user", "role": "staff", "organization_id": null, "acting_through": null, "scope": "write",
        "agent": null, "grants": [], "restrictions": null, "tools": []})
}

#[tokio::test]
async fn review_fixes() {
    let base64_file = UploadFile {
        path: "a.bin".into(),
        content: "QQ=".into(),
        encoding: Some(FileEncoding::Base64),
    };
    let page = UploadFile {
        path: "index.html".into(),
        content: "x".into(),
        encoding: None,
    };
    assert_eq!(
        check_files(&[page, base64_file], Limits::default())
            .unwrap_err()
            .kind(),
        ErrorKind::BadRequest
    );

    let (base, seen) = serve(vec![]).await;
    let empty = PublishRequest {
        title: Some("T".into()),
        html: Some(String::new()),
        ..Default::default()
    };
    assert!(client(&base)
        .build()
        .unwrap()
        .publish_artifact(&empty)
        .await
        .unwrap_err()
        .is_client_side());
    let oauth = Client::builder(&base)
        .oauth(OAuth::new("c", "ort_1"))
        .build()
        .unwrap();
    assert_eq!(
        oauth
            .acting_as("bob@example.com")
            .whoami()
            .await
            .unwrap_err()
            .kind(),
        ErrorKind::BadRequest
    );
    assert!(seen.lock().unwrap().is_empty());

    let (base, seen) = serve(vec![error(
        503,
        json!({"message": "not enabled yet", "code": "not_enabled"}),
    )])
    .await;
    assert_eq!(
        client(&base)
            .build()
            .unwrap()
            .list_versions("art_1")
            .await
            .unwrap_err()
            .code(),
        Some("not_enabled")
    );
    assert_eq!(seen.lock().unwrap().len(), 1);

    let (base, _) = serve(vec![Reply(
        503,
        json!({"error": "temporarily_unavailable"}),
        vec![],
    )])
    .await;
    let down = Client::builder(&base)
        .oauth(OAuth::new("c", "ort_1"))
        .retry(RetryPolicy {
            max_retries: 0,
            ..RetryPolicy::default()
        })
        .build()
        .unwrap();
    assert_eq!(down.whoami().await.unwrap_err().kind(), ErrorKind::Server);

    let limited = json!({"jsonrpc": "2.0", "id": 1, "result": {"isError": true, "content": [], "structuredContent": {"error": {"status": 429, "message": "slow", "retry_after": 0}}}});
    let (base, seen) = serve(vec![ok(limited), ok(json!({"jsonrpc": "2.0", "id": 2, "result": {"content": [], "structuredContent": whoami("Ana")}}))]).await;
    let slow = RetryPolicy {
        max_retries: 1,
        base_delay: Duration::from_secs(60),
        max_delay: Duration::from_secs(60),
    };
    let c = Client::builder(&base)
        .api_key("sk_art_test")
        .transport(Transport::Mcp)
        .retry(slow)
        .build()
        .unwrap();
    assert_eq!(c.whoami().await.unwrap().name, "Ana");
    assert_eq!(seen.lock().unwrap().len(), 2);
    assert_eq!(
        seen.lock().unwrap()[0]
            .headers
            .iter()
            .filter(|(name, _)| name.eq_ignore_ascii_case("accept"))
            .count(),
        1
    );
}

#[tokio::test]
async fn successful_publish_decode_error_keeps_status() {
    let (base, seen) = serve(vec![Reply(201, json!({"id": null}), vec![])]).await;
    let error = client(&base)
        .build()
        .unwrap()
        .publish_artifact(&PublishRequest {
            title: Some("T".into()),
            html: Some("x".into()),
            ..Default::default()
        })
        .await
        .unwrap_err();
    assert_eq!(error.status(), 201);
    assert_eq!(error.kind(), ErrorKind::Server);
    assert!(!error.is_client_side());
    assert_eq!(seen.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn invalid_header_errors_never_include_values() {
    for (key, name, act) in [
        ("sk_art_secret\n", None, None),
        ("sk_art_test", Some("private-client\n"), None),
        ("sk_art_test", None, Some("private-email\n")),
    ] {
        let mut builder = Client::builder("http://127.0.0.1:1").api_key(key);
        if let Some(name) = name {
            builder = builder.client_name(name);
        }
        let mut c = builder.build().unwrap();
        if let Some(email) = act {
            c = c.acting_as(email);
        }
        let error = c.whoami().await.unwrap_err();
        assert_eq!(error.kind(), ErrorKind::BadRequest);
        assert!(error.message().contains("header cannot be sent"));
        for secret in ["sk_art_secret", "private-client", "private-email"] {
            assert!(!error.to_string().contains(secret));
            assert!(!format!("{error:?}").contains(secret));
        }
    }
}

#[tokio::test]
async fn transient_refresh_failures_retry_even_before_a_publish() {
    for status in [429, 503] {
        let (base, seen) = serve(vec![
            Reply(status, json!({"error": "temporarily_unavailable"}), vec![("retry-after", "0")]),
            ok(json!({"access_token": "oat_2", "refresh_token": "ort_2", "token_type": "Bearer", "expires_in": 3600, "scope": "read write"})),
            ok(json!({"jsonrpc": "2.0", "id": 1, "result": {"content": [], "structuredContent": summary()}})),
        ]).await;
        let c = Client::builder(&base)
            .oauth(OAuth::new("c", "ort_1"))
            .retry(RetryPolicy {
                max_retries: 1,
                base_delay: Duration::from_millis(1),
                max_delay: Duration::from_millis(1),
            })
            .build()
            .unwrap();
        c.publish_artifact(&PublishRequest {
            title: Some("T".into()),
            html: Some("x".into()),
            ..Default::default()
        })
        .await
        .unwrap();
        let seen = seen.lock().unwrap();
        assert_eq!(
            seen.iter().map(|s| s.target.as_str()).collect::<Vec<_>>(),
            ["/oauth/token", "/oauth/token", "/mcp"]
        );
    }
}

#[tokio::test]
async fn retry_after_exceeds_backoff_cap_on_api_and_refresh() {
    for oauth in [false, true] {
        let (base, seen) = serve(vec![Reply(
            429,
            json!({"error": {"message": "slow"}}),
            vec![("retry-after", "60")],
        )])
        .await;
        let mut builder = Client::builder(&base).retry(RetryPolicy {
            max_retries: 1,
            base_delay: Duration::from_millis(1),
            max_delay: Duration::from_millis(1),
        });
        builder = if oauth {
            builder.oauth(OAuth::new("c", "ort_1"))
        } else {
            builder.api_key("sk_art_test")
        };
        let c = builder.build().unwrap();
        assert!(tokio::time::timeout(Duration::from_millis(50), c.whoami())
            .await
            .is_err());
        assert_eq!(seen.lock().unwrap().len(), 1);
    }
}
