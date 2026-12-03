package artifacts

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"time"
)

// DownloadFile reads one file of a DownloadLink, checked against the size and, when the link lists one, the sha256
// its file list gives. The link carries its own token, so the request carries no key. A 5xx or a lost connection is
// tried again as the client's retry policy says.
func (c *Client) DownloadFile(ctx context.Context, link *DownloadLink, file FileEntry) ([]byte, error) {
	if err := CheckPath(file.Path); err != nil {
		return nil, err
	}
	// The content host answers a lapsed link as it answers a missing file.
	if expires, err := time.Parse(time.RFC3339, link.ExpiresAt); err == nil && !time.Now().Before(expires) {
		return nil, refused(ErrUnauthorized, "the download link expired at %s; DownloadArtifact makes a new one", link.ExpiresAt)
	}
	for attempt := 0; ; attempt++ {
		data, err := c.downloadOnce(ctx, link.URL+file.Path, file)
		if err == nil {
			return data, nil
		}
		if err := c.backoff(ctx, err, true, attempt); err != nil {
			return nil, err
		}
	}
}

func (c *Client) downloadOnce(ctx context.Context, target string, file FileEntry) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", userAgent)
	// Room for a refusal's text too, whatever the file's size.
	resp, raw, err := c.send(req, int64(max(file.Bytes, 64<<10)))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, refusal(resp, raw)
	}
	if len(raw) != file.Bytes {
		return nil, &Error{Status: resp.StatusCode, kind: ErrServer, Message: fmt.Sprintf("%s came back as %d bytes, not the %d its version lists", file.Path, len(raw), file.Bytes)}
	}
	if file.SHA256 != nil {
		if sum := sha256.Sum256(raw); hex.EncodeToString(sum[:]) != *file.SHA256 {
			return nil, &Error{Status: resp.StatusCode, kind: ErrServer, Message: fmt.Sprintf("%s does not match the sha256 its version lists", file.Path)}
		}
	}
	return raw, nil
}
