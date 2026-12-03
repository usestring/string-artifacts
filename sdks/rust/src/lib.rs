//! A client for String Artifacts: publish, read, version and share the pages people and agents make, against the
//! hosted service or your own instance.
//!
//! ```no_run
//! # async fn run() -> string_artifacts::Result<()> {
//! use string_artifacts::{Client, PublishRequest};
//!
//! let client = Client::builder("https://artifacts.example.com").api_key(std::env::var("ARTIFACTS_KEY").unwrap()).build()?;
//! let page = client
//!     .publish_artifact(&PublishRequest { title: Some("Q3 plan".into()), html: Some("<h1>Q3</h1>".into()), ..Default::default() })
//!     .await?;
//! println!("{}", page.url);
//! # Ok(())
//! # }
//! ```
//!
//! An API key talks to the REST API; an OAuth access token talks to the MCP endpoint, the only place a token works.
//! Failures are [`Error`]s whose [`ErrorKind`] says what went wrong: `NotFound`, `Forbidden`, `VersionConflict`,
//! `TooLarge` and the rest.

mod client;
mod error;
mod files;
mod operations;
pub mod types;

pub use client::{
    ActAs, ArtifactPages, Client, ClientBuilder, ListArtifactsParams, OAuth, OAuthTokens, OnTokens,
    ReadArtifactParams, Resource, RetryPolicy, Transport, VERSION,
};
pub use error::{Error, ErrorKind, Result};
pub use files::{
    check_files, check_path, files_from_dir, files_from_path, upload_file, Limits, ENTRY_FILE,
};
pub use types::*;
