package artifacts

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
)

func sum(data string) *string {
	digest := sha256.Sum256([]byte(data))
	text := hex.EncodeToString(digest[:])
	return &text
}

// contentHost serves files under /t/token/ and counts the requests that reach it.
func contentHost(t *testing.T, files map[string]string, fail *atomic.Int32) (*httptest.Server, *[]http.Header) {
	t.Helper()
	var seen []http.Header
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Header.Clone())
		if fail != nil && fail.Add(-1) >= 0 {
			http.Error(w, "busy", http.StatusBadGateway)
			return
		}
		body, ok := files[strings.TrimPrefix(r.URL.Path, "/t/token/")]
		if !ok {
			http.Error(w, "Not found", http.StatusNotFound)
			return
		}
		_, _ = w.Write([]byte(body))
	}))
	t.Cleanup(server.Close)
	return server, &seen
}

func TestDownloadFile(t *testing.T) {
	files := map[string]string{"index.html": "<p>hi</p>", "assets/app.js": "go()"}
	failing := &atomic.Int32{}
	content, seen := contentHost(t, files, failing)
	link := &DownloadLink{URL: content.URL + "/t/token/"}
	c := newClient(t, Options{BaseURL: "https://app.example"})
	ctx := context.Background()

	data, err := c.DownloadFile(ctx, link, FileEntry{Path: "assets/app.js", Bytes: 4, SHA256: sum("go()")})
	if err != nil || string(data) != "go()" {
		t.Fatalf("download: %q %v", data, err)
	}
	if got := (*seen)[0].Get("Authorization"); got != "" {
		t.Fatalf("the content host was sent a key: %q", got)
	}

	failing.Store(1)
	if data, err := c.DownloadFile(ctx, link, FileEntry{Path: "index.html", Bytes: 9}); err != nil || string(data) != "<p>hi</p>" {
		t.Fatalf("a 502 is tried again: %q %v", data, err)
	}

	cases := []struct {
		name string
		file FileEntry
		kind error
		text string
	}{
		{"missing", FileEntry{Path: "gone.html", Bytes: 1}, ErrNotFound, "Not found"},
		{"long", FileEntry{Path: "index.html", Bytes: 8}, ErrServer, "came back as 9 bytes, not the 8 its version lists"},
		{"short", FileEntry{Path: "index.html", Bytes: 20}, ErrServer, "came back as 9 bytes, not the 20 its version lists"},
		{"wrong digest", FileEntry{Path: "index.html", Bytes: 9, SHA256: sum("<p>ho</p>")}, ErrServer, "does not match the sha256"},
		{"a path that climbs out", FileEntry{Path: "../secret", Bytes: 1}, ErrBadRequest, "bad file path"},
	}
	for _, tc := range cases {
		_, err := c.DownloadFile(ctx, link, tc.file)
		if !errors.Is(err, tc.kind) || !strings.Contains(err.Error(), tc.text) {
			t.Errorf("%s: %v", tc.name, err)
		}
	}
}

func TestManagementRoutes(t *testing.T) {
	project := map[string]any{"id": "prj_1", "name": "Reports", "path": "Reports"}
	key := map[string]any{"id": "key_1", "name": "ci", "holder": map[string]any{"id": "usr_1", "kind": "user", "name": "Ana"}}
	server, requests := fakeServer(t,
		reply{body: map[string]any{"id": "art_1", "from": 1, "to": 2, "files": []any{}, "path": "index.html", "diff": "@@"}},
		reply{body: map[string]any{"id": "art_1", "version": 2, "files": []any{}, "url": "https://content.example/t/x/"}},
		reply{body: map[string]any{"projects": []any{project}, "next_cursor": "c2"}},
		reply{body: map[string]any{"projects": []any{project}, "next_cursor": nil}},
		reply{status: 201, body: project},
		reply{body: project},
		reply{body: map[string]any{"keys": []any{key}}},
		reply{status: 201, body: map[string]any{"key": key, "secret": "sk_art_new"}},
		reply{body: map[string]any{"key": key}},
	)
	c := newClient(t, Options{BaseURL: server.URL})
	ctx := context.Background()
	diff, err := c.DiffVersions(ctx, "art_1", DiffParams{From: 1, To: 2, Path: "a.css"})
	if err != nil || *diff.Diff != "@@" {
		t.Fatalf("diff: %v %+v", err, diff)
	}
	if link, err := c.DownloadArtifact(ctx, "art_1", 2); err != nil || link.URL != "https://content.example/t/x/" {
		t.Fatalf("download: %v %+v", err, link)
	}
	var names []string
	for found, err := range c.Projects(ctx, ListProjectsParams{ParentID: "prj_0", Limit: 1}) {
		if err != nil {
			t.Fatal(err)
		}
		names = append(names, found.Name)
	}
	if !reflect.DeepEqual(names, []string{"Reports", "Reports"}) {
		t.Fatalf("projects %v", names)
	}
	if _, err := c.CreateProject(ctx, CreateProjectRequest{Name: "Reports", ParentID: "prj_0"}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.ReadProject(ctx, "prj_1"); err != nil {
		t.Fatal(err)
	}
	if listed, err := c.ListKeys(ctx, ListKeysParams{AgentID: "agt_1", IncludeRevoked: true}); err != nil || listed.Keys[0].Holder.Name != "Ana" {
		t.Fatalf("keys: %v %+v", err, listed)
	}
	if made, err := c.CreateKey(ctx, CreateKeyRequest{Name: "ci", Scope: KeyScopeWrite, Tools: []string{"publish_artifact"}}); err != nil || made.Secret != "sk_art_new" {
		t.Fatalf("create key: %v %+v", err, made)
	}
	if _, err := c.RevokeKey(ctx, "key_1"); err != nil {
		t.Fatal(err)
	}

	got := requests()
	var routes []string
	for _, r := range got {
		routes = append(routes, r.method+" "+r.path+"?"+r.query)
	}
	want := []string{
		"GET /api/v1/artifacts/art_1/diff?from=1&path=a.css&to=2",
		"GET /api/v1/artifacts/art_1/download?version=2",
		"GET /api/v1/projects?limit=1&parent_id=prj_0",
		"GET /api/v1/projects?cursor=c2&limit=1&parent_id=prj_0",
		"POST /api/v1/projects?",
		"GET /api/v1/projects/prj_1?",
		"GET /api/v1/keys?agent_id=agt_1&include_revoked=true",
		"POST /api/v1/keys?",
		"POST /api/v1/keys/key_1/revoke?",
	}
	if !reflect.DeepEqual(routes, want) {
		t.Fatalf("routes\n%v\nwant\n%v", routes, want)
	}
	if !reflect.DeepEqual(got[4].body, map[string]any{"name": "Reports", "parent_id": "prj_0"}) {
		t.Fatalf("project body %v", got[4].body)
	}
	if !reflect.DeepEqual(got[7].body, map[string]any{"name": "ci", "scope": "write", "tools": []any{"publish_artifact"}}) {
		t.Fatalf("key body %v", got[7].body)
	}
}
