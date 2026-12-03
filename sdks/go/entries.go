package artifacts

import "context"

// CreateEntryRequest is a new knowledge entry.
type CreateEntryRequest struct {
	Title  string      `json:"title"`
	Format EntryFormat `json:"format"`
	// Content is Markdown text, or for a JSON entry the value itself, not text holding it.
	Content any `json:"content"`
	// ProjectID files it; empty means the team's General project.
	ProjectID   string      `json:"project_id,omitempty"`
	Visibility  Visibility  `json:"visibility,omitempty"`
	Description string      `json:"description,omitempty"`
	Message     string      `json:"message,omitempty"`
	Provenance  *Provenance `json:"provenance,omitempty"`
}

// WriteEntryRequest replaces an entry's content whole.
type WriteEntryRequest struct {
	// Content is Markdown text, or for a JSON entry the value itself.
	Content any `json:"content"`
	// ExpectedVersion is the version you read: a write landed since is an ErrVersionConflict, and nothing is written.
	ExpectedVersion int         `json:"expected_version"`
	Title           string      `json:"title,omitempty"`
	Visibility      Visibility  `json:"visibility,omitempty"`
	Description     string      `json:"description,omitempty"`
	Message         string      `json:"message,omitempty"`
	Provenance      *Provenance `json:"provenance,omitempty"`
}

// WrittenEntry is an entry as a write left it. With PendingReview the write waits for a person's review, and the
// entry is as it was; a new entry that waits has only its ID until it is approved.
type WrittenEntry struct {
	PublishResult
	Entry *EntryInfo `json:"entry"`
}

// CreateEntry adds an entry to the knowledge base.
func (c *Client) CreateEntry(ctx context.Context, request CreateEntryRequest) (*WrittenEntry, error) {
	return run[WrittenEntry](ctx, c, call{op: opCreateEntry, body: request})
}

// WriteEntry replaces an entry's content with the version it was read at.
func (c *Client) WriteEntry(ctx context.Context, artifactID string, request WriteEntryRequest) (*WrittenEntry, error) {
	return run[WrittenEntry](ctx, c, call{op: opWriteEntry, path: onArtifact(artifactID), body: request})
}
