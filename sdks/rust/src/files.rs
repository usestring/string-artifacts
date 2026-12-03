use std::collections::HashSet;
use std::fs;
use std::path::Path;

use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD};
use base64::Engine as _;

use crate::error::{Error, ErrorKind, Result};
use crate::types::{FileContent, FileEncoding, UploadFile};

/// The file an artifact's link opens. Every version has one.
pub const ENTRY_FILE: &str = "index.html";

/// How much one version may hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub files: usize,
    pub bytes: u64,
}

impl Default for Limits {
    /// The server's own defaults; an instance may set others.
    fn default() -> Self {
        Limits {
            files: 500,
            bytes: 25 << 20,
        }
    }
}

const MAX_PATH: usize = 300;
const TEXT_EXTENSIONS: &[&str] = &[
    "html", "htm", "css", "js", "mjs", "json", "map", "md", "markdown", "txt", "csv", "svg", "xml",
];

fn bad(message: String) -> Error {
    Error::new(ErrorKind::BadRequest, message)
}

fn too_large(message: String) -> Error {
    Error::new(ErrorKind::TooLarge, message)
}

/// Whether the server stores `path`: relative, of letters, digits and `. _ @ + ~ -`, with no `.` or `..` segment.
pub fn check_path(path: &str) -> Result<()> {
    let segment_ok = |segment: &str| {
        !segment.is_empty()
            && segment != "."
            && segment != ".."
            && segment
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "_.@+~-".contains(c))
    };
    if !path.is_empty() && path.len() <= MAX_PATH && path.split('/').all(segment_ok) {
        Ok(())
    } else {
        Err(bad(format!("bad file path {path:?}: use relative paths like index.html or assets/app.js (letters, digits, . _ - @ + ~)")))
    }
}

/// Reads base64 as the server does: whitespace ignored, the URL alphabet accepted, padding optional.
fn decode_base64(content: &str) -> Option<Vec<u8>> {
    let normalized: String = content
        .chars()
        .filter(|c| !c.is_whitespace())
        .map(|c| match c {
            '-' => '+',
            '_' => '/',
            other => other,
        })
        .collect();
    STANDARD_NO_PAD
        .decode(normalized.trim_end_matches('='))
        .ok()
}

/// The bytes base64 text decodes to, read as the server reads it and counted without decoding it; `None` when it is
/// not base64.
fn base64_length(content: &str) -> Option<u64> {
    let (mut digits, mut padding) = (0u64, 0u64);
    for byte in content.bytes() {
        match byte {
            b' ' | b'\t'..=b'\r' => {}
            b'=' => padding += 1,
            _ if padding > 0 => return None,
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'+' | b'/' | b'-' | b'_' => digits += 1,
            _ => return None,
        }
    }
    // Padding counts only where it completes the last group of four, as the server's atob reads it.
    let whole = if padding == 0 {
        digits % 4 != 1
    } else {
        padding <= 2 && (digits + padding) % 4 == 0
    };
    whole.then_some(digits * 3 / 4)
}

/// Applies the server's rules for one version before anything is sent: paths, index.html, file count and size,
/// with base64 files counted by their decoded bytes.
pub fn check_files(files: &[UploadFile], limits: Limits) -> Result<()> {
    check_entries(
        files
            .iter()
            .map(|f| (f.path.as_str(), f.content.as_str(), f.encoding)),
        files.len(),
        limits,
    )
}

/// [`check_files`] for a page of one file, without copying it into an [`UploadFile`].
pub(crate) fn check_page(html: &str, limits: Limits) -> Result<()> {
    check_entries(std::iter::once((ENTRY_FILE, html, None)), 1, limits)
}

fn check_entries<'a>(
    entries: impl Iterator<Item = (&'a str, &'a str, Option<FileEncoding>)>,
    count: usize,
    limits: Limits,
) -> Result<()> {
    if count == 0 {
        return Err(bad(format!("an artifact needs at least {ENTRY_FILE}")));
    }
    if count > limits.files {
        return Err(too_large(format!(
            "at most {} files per artifact; this has {count}",
            limits.files
        )));
    }
    let mut seen = HashSet::new();
    let mut total: u64 = 0;
    for (path, content, encoding) in entries {
        check_path(path)?;
        if !seen.insert(path) {
            return Err(bad(format!("{path:?} appears twice")));
        }
        total += match encoding {
            None | Some(FileEncoding::Utf8) => content.len() as u64,
            Some(FileEncoding::Base64) => base64_length(content)
                .ok_or_else(|| bad(format!("{path:?} is not valid base64")))?,
            Some(FileEncoding::Unknown) => {
                return Err(bad(format!("{path:?}: encoding must be utf8 or base64")))
            }
        };
    }
    if !seen.contains(ENTRY_FILE) {
        return Err(bad(format!(
            "every artifact needs an {ENTRY_FILE}; it is the page people open"
        )));
    }
    if total > limits.bytes {
        return Err(too_large(format!(
            "an artifact can hold at most {} bytes; this has {total}",
            limits.bytes
        )));
    }
    Ok(())
}

/// One file to publish: a text file that is valid UTF-8 as it is, anything else as base64.
pub fn upload_file(path: impl Into<String>, data: &[u8]) -> UploadFile {
    let path = path.into();
    let extension = path
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default();
    if TEXT_EXTENSIONS.contains(&extension.as_str()) {
        if let Ok(text) = std::str::from_utf8(data) {
            return UploadFile {
                path,
                content: text.to_owned(),
                encoding: None,
            };
        }
    }
    UploadFile {
        path,
        content: STANDARD.encode(data),
        encoding: Some(FileEncoding::Base64),
    }
}

fn io_error(path: &Path, error: std::io::Error) -> Error {
    bad(format!("{}: {error}", path.display()))
}

/// Every regular file under `dir` with its path relative to it, so a page's relative links keep working. Dot files
/// and dot directories (.git, .DS_Store) and links are left out, and reading stops at the first limit passed. It
/// reads from disk as it goes, so call it off an async runtime's hot path.
pub fn files_from_dir(dir: &Path, limits: Limits) -> Result<Vec<UploadFile>> {
    fn walk(
        root: &Path,
        dir: &Path,
        limits: Limits,
        out: &mut Vec<UploadFile>,
        total: &mut u64,
    ) -> Result<()> {
        let mut entries: Vec<_> = fs::read_dir(dir)
            .map_err(|e| io_error(dir, e))?
            .collect::<std::result::Result<_, _>>()
            .map_err(|e| io_error(dir, e))?;
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            if entry.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            let path = entry.path();
            let kind = entry.file_type().map_err(|e| io_error(&path, e))?;
            if kind.is_dir() {
                walk(root, &path, limits, out, total)?;
                continue;
            }
            if !kind.is_file() {
                continue;
            }
            if out.len() >= limits.files {
                return Err(too_large(format!(
                    "{} holds more than {} files, the most one artifact can",
                    root.display(),
                    limits.files
                )));
            }
            *total += entry.metadata().map_err(|e| io_error(&path, e))?.len();
            if *total > limits.bytes {
                return Err(too_large(format!(
                    "{} holds more than {} bytes, the most one artifact can",
                    root.display(),
                    limits.bytes
                )));
            }
            let data = fs::read(&path).map_err(|e| io_error(&path, e))?;
            let relative = path
                .strip_prefix(root)
                .expect("a walked path is under its root");
            let name = relative
                .components()
                .map(|part| part.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            out.push(upload_file(name, &data));
        }
        Ok(())
    }
    let mut out = Vec::new();
    walk(dir, dir, limits, &mut out, &mut 0)?;
    if !out.iter().any(|file| file.path == ENTRY_FILE) {
        return Err(bad(format!(
            "{} has no {ENTRY_FILE} at its top; that is the page people open",
            dir.display()
        )));
    }
    Ok(out)
}

/// What publishing `path` sends: a directory's files, or one .html file as index.html.
pub fn files_from_path(path: &Path, limits: Limits) -> Result<Vec<UploadFile>> {
    let info = fs::metadata(path).map_err(|e| io_error(path, e))?;
    if info.is_dir() {
        return files_from_dir(path, limits);
    }
    let extension = path
        .extension()
        .map(|ext| ext.to_string_lossy().to_ascii_lowercase());
    if !matches!(extension.as_deref(), Some("html") | Some("htm")) {
        return Err(bad(format!(
            "cannot publish {}: name an .html file or a directory with {ENTRY_FILE} at its top",
            path.display()
        )));
    }
    if info.len() > limits.bytes {
        return Err(too_large(format!(
            "{} is {} bytes; an artifact holds at most {}",
            path.display(),
            info.len(),
            limits.bytes
        )));
    }
    Ok(vec![upload_file(
        ENTRY_FILE,
        &fs::read(path).map_err(|e| io_error(path, e))?,
    )])
}

impl FileContent {
    /// The read file's content, decoded; `None` when it was too large to come back inline.
    pub fn data(&self) -> Result<Option<Vec<u8>>> {
        match (&self.content, self.encoding) {
            (None, _) => Ok(None),
            (Some(content), FileEncoding::Base64) => {
                decode_base64(content).map(Some).ok_or_else(|| {
                    Error::new(
                        ErrorKind::Server,
                        format!(
                            "the server sent {} as base64 that does not decode",
                            self.path
                        ),
                    )
                })
            }
            (Some(content), _) => Ok(Some(content.clone().into_bytes())),
        }
    }
}
