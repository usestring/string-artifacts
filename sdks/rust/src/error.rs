use std::fmt;
use std::time::Duration;

/// What kind of refusal or failure an [`Error`] is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum ErrorKind {
    /// A request the server or this client found malformed: a bad path, a missing index.html.
    BadRequest,
    /// The key or token is missing, unknown, revoked or expired.
    Unauthorized,
    /// The caller may not do this: too low a role, or a key that may not call the tool.
    Forbidden,
    /// Missing, or not visible to the caller: the server answers both the same way.
    NotFound,
    /// The change clashes with the current state, such as a share link that is already live.
    Conflict,
    /// A publish would have overwritten a version its caller never read. Read the artifact again and retry.
    VersionConflict,
    /// Deleted, or a share link that was revoked or expired.
    Gone,
    /// Over the files or bytes limit of one version, or over a quota.
    TooLarge,
    /// Over the key's per-minute limit, after the client's retries.
    RateLimited,
    /// An administrator took the artifact down.
    TakenDown,
    /// The server failed, or a feature waits on a migration its operator has not applied.
    Server,
    /// No answer: the connection failed or timed out.
    Connection,
}

/// What String Artifacts or this client refused.
#[derive(Debug)]
pub struct Error {
    pub(crate) kind: ErrorKind,
    pub(crate) status: u16,
    pub(crate) code: Option<String>,
    pub(crate) message: String,
    pub(crate) current_version: Option<i64>,
    pub(crate) retry_after: Option<Duration>,
    pub(crate) source: Option<Box<dyn std::error::Error + Send + Sync>>,
}

impl Error {
    pub(crate) fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Error {
            kind,
            status: 0,
            code: None,
            message: message.into(),
            current_version: None,
            retry_after: None,
            source: None,
        }
    }

    pub(crate) fn connection(message: impl Into<String>, source: reqwest::Error) -> Self {
        Error {
            source: Some(Box::new(source)),
            ..Error::new(ErrorKind::Connection, message)
        }
    }

    /// The typed error for a status and the server's error object.
    pub(crate) fn from_status(status: u16, body: ErrorBody) -> Self {
        let message = body
            .message
            .filter(|m| !m.is_empty())
            .unwrap_or_else(|| format!("String Artifacts answered {status}"));
        let kind = match status {
            400 => ErrorKind::BadRequest,
            401 => ErrorKind::Unauthorized,
            403 => ErrorKind::Forbidden,
            404 => ErrorKind::NotFound,
            409 if body.code.as_deref() == Some("version_conflict") => ErrorKind::VersionConflict,
            409 => ErrorKind::Conflict,
            410 => ErrorKind::Gone,
            413 => ErrorKind::TooLarge,
            429 => ErrorKind::RateLimited,
            451 => ErrorKind::TakenDown,
            _ => ErrorKind::Server,
        };
        let current_version = if kind == ErrorKind::VersionConflict {
            body.current_version
        } else {
            None
        };
        let retry_after = if kind == ErrorKind::RateLimited {
            body.retry_after.map(Duration::from_secs)
        } else {
            None
        };
        Error {
            kind,
            status,
            code: body.code,
            message,
            current_version,
            retry_after,
            source: None,
        }
    }

    pub fn kind(&self) -> ErrorKind {
        self.kind
    }

    /// The HTTP status the server answered, or 0 when it never answered.
    pub fn status(&self) -> u16 {
        self.status
    }

    /// The server's machine-readable reason, such as `version_conflict`.
    pub fn code(&self) -> Option<&str> {
        self.code.as_deref()
    }

    pub fn message(&self) -> &str {
        &self.message
    }

    /// With a version conflict, the version the artifact is at, when the server knows it.
    pub fn current_version(&self) -> Option<i64> {
        self.current_version
    }

    /// With a rate limit, how long the server asked callers to wait.
    pub fn retry_after(&self) -> Option<Duration> {
        self.retry_after
    }

    /// Any conflict, a version conflict included.
    pub fn is_conflict(&self) -> bool {
        matches!(self.kind, ErrorKind::Conflict | ErrorKind::VersionConflict)
    }

    /// This client refused the call before sending anything.
    pub fn is_client_side(&self) -> bool {
        self.status == 0 && self.kind != ErrorKind::Connection
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.status == 0 {
            write!(f, "string artifacts: {}", self.message)
        } else {
            write!(f, "string artifacts: {} ({})", self.message, self.status)
        }
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.source
            .as_deref()
            .map(|source| source as &(dyn std::error::Error + 'static))
    }
}

/// The server's error object, which REST sends as its body and MCP in the tool result.
#[derive(Debug, Default, serde::Deserialize)]
pub(crate) struct ErrorBody {
    #[serde(default)]
    pub status: Option<u16>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub current_version: Option<i64>,
    /// The seconds a 429 asks callers to wait, which MCP has no header to say.
    #[serde(default)]
    pub retry_after: Option<u64>,
}

pub type Result<T> = std::result::Result<T, Error>;
