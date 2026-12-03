package artifacts

import (
	"encoding/base64"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/usestring/string-artifacts/sdks/go/internal/tree"
)

// EntryFile is the file an artifact's link opens. Every version has one.
const EntryFile = "index.html"

// Limits is how much one version may hold. The zero value means DefaultLimits.
type Limits struct {
	Files int
	Bytes int64
}

// DefaultLimits are the server's own defaults; an instance may set others.
var DefaultLimits = Limits{Files: 500, Bytes: 25 << 20}

func (l Limits) orDefault() Limits {
	if l.Files <= 0 {
		l.Files = DefaultLimits.Files
	}
	if l.Bytes <= 0 {
		l.Bytes = DefaultLimits.Bytes
	}
	return l
}

const maxPathLen = 300

var pathSegment = regexp.MustCompile(`^[A-Za-z0-9_.@+~-]+$`)

var textExtensions = map[string]bool{
	".html": true, ".htm": true, ".css": true, ".js": true, ".mjs": true, ".json": true, ".map": true,
	".md": true, ".markdown": true, ".txt": true, ".csv": true, ".svg": true, ".xml": true,
}

// CheckPath reports whether the server stores path: relative, of letters, digits and . _ @ + ~ -, with no . or ..
// segment.
func CheckPath(path string) error {
	ok := path != "" && len(path) <= maxPathLen
	for _, segment := range strings.Split(path, "/") {
		ok = ok && pathSegment.MatchString(segment) && segment != "." && segment != ".."
	}
	if !ok {
		return refused(ErrBadRequest, "bad file path %q: use relative paths like index.html or assets/app.js (letters, digits, . _ - @ + ~)", path)
	}
	return nil
}

// decodeBase64 reads base64 as the server does: whitespace ignored, the URL alphabet accepted, padding optional.
func decodeBase64(s string) ([]byte, error) {
	s = strings.Map(func(r rune) rune {
		switch {
		case unicode.IsSpace(r):
			return -1
		case r == '-':
			return '+'
		case r == '_':
			return '/'
		}
		return r
	}, s)
	return base64.RawStdEncoding.DecodeString(strings.TrimRight(s, "="))
}

// base64Length is the number of bytes base64 text decodes to, read as the server reads it and counted without
// decoding it; false when it is not base64.
func base64Length(s string) (int, bool) {
	digits, padding := 0, 0
	for i := 0; i < len(s); i++ {
		switch b := s[i]; {
		case b == ' ' || (b >= '\t' && b <= '\r'):
		case b == '=':
			padding++
		case padding > 0:
			return 0, false
		case b >= 'A' && b <= 'Z', b >= 'a' && b <= 'z', b >= '0' && b <= '9', b == '+', b == '/', b == '-', b == '_':
			digits++
		default:
			return 0, false
		}
	}
	// Padding counts only where it completes the last group of four, as the server's atob reads it.
	if padding == 0 && digits%4 == 1 || padding > 0 && (padding > 2 || (digits+padding)%4 != 0) {
		return 0, false
	}
	return digits * 3 / 4, true
}

// CheckFiles applies the server's rules for one version before anything is sent: paths, index.html, file count and
// size, with base64 files counted by their decoded bytes.
func CheckFiles(files []UploadFile, limits Limits) error {
	limits = limits.orDefault()
	if len(files) == 0 {
		return refused(ErrBadRequest, "an artifact needs at least %s", EntryFile)
	}
	if len(files) > limits.Files {
		return refused(ErrTooLarge, "at most %d files per artifact; this has %d", limits.Files, len(files))
	}
	seen := make(map[string]bool, len(files))
	var total int64
	for _, f := range files {
		if err := CheckPath(f.Path); err != nil {
			return err
		}
		if seen[f.Path] {
			return refused(ErrBadRequest, "%q appears twice", f.Path)
		}
		seen[f.Path] = true
		switch f.Encoding {
		case "", FileEncodingUTF8:
			total += int64(len(f.Content))
		case FileEncodingBase64:
			n, ok := base64Length(f.Content)
			if !ok {
				return refused(ErrBadRequest, "%q is not valid base64", f.Path)
			}
			total += int64(n)
		default:
			return refused(ErrBadRequest, "%q: encoding must be utf8 or base64", f.Path)
		}
	}
	if !seen[EntryFile] {
		return refused(ErrBadRequest, "every artifact needs an %s; it is the page people open", EntryFile)
	}
	if total > limits.Bytes {
		return refused(ErrTooLarge, "an artifact can hold at most %d bytes; this has %d", limits.Bytes, total)
	}
	return nil
}

// NewUploadFile is one file to publish: a text file that is valid UTF-8 as it is, anything else as base64.
func NewUploadFile(path string, data []byte) UploadFile {
	if textExtensions[strings.ToLower(filepath.Ext(path))] && utf8.Valid(data) {
		return UploadFile{Path: path, Content: string(data)}
	}
	return UploadFile{Path: path, Content: base64.StdEncoding.EncodeToString(data), Encoding: FileEncodingBase64}
}

// FilesFromDir is every regular file under dir with its path relative to it, so a page's relative links keep
// working. Dot files and dot directories (.git, .DS_Store) and links are left out, and reading stops at the first
// limit passed.
func FilesFromDir(dir string, limits Limits) ([]UploadFile, error) {
	limits = limits.orDefault()
	var out []UploadFile
	var total int64
	err := tree.Walk(dir, func(path, rel string, entry fs.DirEntry) error {
		if len(out) >= limits.Files {
			return refused(ErrTooLarge, "%s holds more than %d files, the most one artifact can", dir, limits.Files)
		}
		info, err := entry.Info()
		if err != nil {
			return err
		}
		if total += info.Size(); total > limits.Bytes {
			return refused(ErrTooLarge, "%s holds more than %d bytes, the most one artifact can", dir, limits.Bytes)
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		out = append(out, NewUploadFile(rel, data))
		return nil
	})
	if err != nil {
		return nil, err
	}
	for _, f := range out {
		if f.Path == EntryFile {
			return out, nil
		}
	}
	return nil, refused(ErrBadRequest, "%s has no %s at its top; that is the page people open", dir, EntryFile)
}

// FilesFromPath is what publishing path sends: a directory's files, or one .html file as index.html.
func FilesFromPath(path string, limits Limits) ([]UploadFile, error) {
	limits = limits.orDefault()
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if info.IsDir() {
		return FilesFromDir(path, limits)
	}
	if ext := strings.ToLower(filepath.Ext(path)); ext != ".html" && ext != ".htm" {
		return nil, refused(ErrBadRequest, "cannot publish %s: name an .html file or a directory with %s at its top", path, EntryFile)
	}
	if info.Size() > limits.Bytes {
		return nil, refused(ErrTooLarge, "%s is %d bytes; an artifact holds at most %d", path, info.Size(), limits.Bytes)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	return []UploadFile{NewUploadFile(EntryFile, data)}, nil
}

// Inline reports whether the read returned the file's content, which it does not for a file too large to.
func (f FileContent) Inline() bool { return f.Content != nil }

// Data is the read file's content, decoded; nil when it was too large to come back inline.
func (f FileContent) Data() ([]byte, error) {
	switch {
	case f.Content == nil:
		return nil, nil
	case f.Encoding == FileEncodingBase64:
		data, err := decodeBase64(*f.Content)
		if err != nil {
			return nil, refused(ErrServer, "the server sent %s as base64 that does not decode", f.Path)
		}
		return data, nil
	default:
		return []byte(*f.Content), nil
	}
}
