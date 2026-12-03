package artifacts

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

type reply struct {
	status  int
	body    any
	headers map[string]string
}

type seen struct {
	method, path, query string
	header              http.Header
	body                map[string]any
}

// fakeServer answers replies in order and records every request.
func fakeServer(t *testing.T, replies ...reply) (*httptest.Server, func() []seen) {
	t.Helper()
	var mu sync.Mutex
	var requests []seen
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		requests = append(requests, seen{r.Method, r.URL.Path, r.URL.RawQuery, r.Header.Clone(), body})
		if len(replies) == 0 {
			http.Error(w, "no reply left", http.StatusTeapot)
			return
		}
		next := replies[0]
		replies = replies[1:]
		for name, value := range next.headers {
			w.Header().Set(name, value)
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(cmpOr(next.status, http.StatusOK))
		_ = json.NewEncoder(w).Encode(next.body)
	}))
	t.Cleanup(server.Close)
	return server, func() []seen {
		mu.Lock()
		defer mu.Unlock()
		return append([]seen(nil), requests...)
	}
}

func cmpOr(value, fallback int) int {
	if value == 0 {
		return fallback
	}
	return value
}

func newClient(t *testing.T, opts Options) *Client {
	t.Helper()
	if opts.APIKey == "" && opts.AccessToken == "" && opts.OAuth == nil {
		opts.APIKey = "sk_art_test"
	}
	if opts.Retry == nil {
		opts.Retry = &RetryPolicy{MaxRetries: 2, BaseDelay: time.Millisecond, MaxDelay: time.Second}
	}
	c, err := New(opts)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

var summary = map[string]any{"id": "art_1", "title": "T", "version": 1, "url": "https://a.example/a/art_1"}

func TestHeadersAndRoutes(t *testing.T) {
	server, requests := fakeServer(t, reply{body: map[string]any{"name": "Ana"}}, reply{status: 201, body: summary}, reply{body: summary}, reply{body: summary})
	c := newClient(t, Options{BaseURL: server.URL + "/", ClientName: "ci"}).ActingAs("ana@example.com")
	ctx := context.Background()
	me, err := c.Whoami(ctx)
	if err != nil || me.Name != "Ana" {
		t.Fatalf("whoami: %v %+v", err, me)
	}
	if _, err := c.PublishVersion(ctx, "art_1", PublishVersionRequest{HTML: "<p>2</p>", ExpectedVersion: 1}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.PurgeArtifact(ctx, "art_1"); err != nil {
		t.Fatal(err)
	}
	if _, err := c.UnshareResource(ctx, Resource{Type: ResourceTypeOrg, ID: "org_1"}, PrincipalRef{PrincipalID: "usr_1"}); err != nil {
		t.Fatal(err)
	}
	got := requests()
	routes := []string{}
	for _, r := range got {
		routes = append(routes, r.method+" "+r.path+"?"+r.query)
	}
	want := []string{"GET /api/v1/me?", "POST /api/v1/artifacts/art_1/versions?", "DELETE /api/v1/artifacts/art_1?purge=true", "DELETE /api/v1/orgs/org_1/grants?principal_id=usr_1"}
	if !reflect.DeepEqual(routes, want) {
		t.Fatalf("routes %v, want %v", routes, want)
	}
	h := got[0].header
	if h.Get("Authorization") != "Bearer sk_art_test" || h.Get("X-Act-As") != "ana@example.com" || h.Get("X-Client-Name") != "ci" {
		t.Fatalf("headers %v", h)
	}
	if !reflect.DeepEqual(got[1].body, map[string]any{"html": "<p>2</p>", "expected_version": float64(1)}) {
		t.Fatalf("body %v", got[1].body)
	}
}

func TestErrorKinds(t *testing.T) {
	cases := []struct {
		status int
		code   string
		kind   error
	}{
		{400, "", ErrBadRequest}, {401, "", ErrUnauthorized}, {403, "", ErrForbidden}, {404, "", ErrNotFound},
		{409, "", ErrConflict}, {409, "version_conflict", ErrVersionConflict}, {410, "", ErrGone}, {413, "", ErrTooLarge}, {500, "", ErrServer},
	}
	for _, tc := range cases {
		server, _ := fakeServer(t, reply{status: tc.status, body: map[string]any{"error": map[string]any{"message": "no", "code": tc.code, "current_version": 3}}})
		_, err := newClient(t, Options{BaseURL: server.URL, Retry: &RetryPolicy{}}).ReadArtifact(context.Background(), "art_1", ReadArtifactParams{})
		var e *Error
		if !errors.Is(err, tc.kind) || !errors.As(err, &e) || e.Status != tc.status || e.Message != "no" {
			t.Fatalf("%d %s: %v", tc.status, tc.code, err)
		}
		if tc.kind == ErrVersionConflict && (!errors.Is(err, ErrConflict) || e.CurrentVersion != 3) {
			t.Fatalf("a version conflict is a conflict at version 3: %+v", e)
		}
		if tc.kind == ErrConflict && errors.Is(err, ErrVersionConflict) {
			t.Fatal("a plain conflict is not a version conflict")
		}
	}
}

func TestRetries(t *testing.T) {
	ctx := context.Background()
	busy := reply{status: 503, body: map[string]any{"error": map[string]any{"message": "busy"}}}
	limited := reply{status: 429, body: map[string]any{"error": map[string]any{"message": "slow"}}, headers: map[string]string{"Retry-After": "0"}}

	server, requests := fakeServer(t, busy, reply{body: map[string]any{"versions": []any{}}})
	if _, err := newClient(t, Options{BaseURL: server.URL}).ListVersions(ctx, "art_1"); err != nil || len(requests()) != 2 {
		t.Fatalf("a read is retried after a 503: %v, %d requests", err, len(requests()))
	}
	server, requests = fakeServer(t, busy)
	_, err := newClient(t, Options{BaseURL: server.URL}).PublishArtifact(ctx, PublishRequest{Title: "T", HTML: "x"})
	if !errors.Is(err, ErrServer) || len(requests()) != 1 {
		t.Fatalf("a publish is never repeated after a 503: %v, %d requests", err, len(requests()))
	}
	server, requests = fakeServer(t, limited, reply{status: 201, body: summary})
	if _, err := newClient(t, Options{BaseURL: server.URL}).PublishArtifact(ctx, PublishRequest{Title: "T", HTML: "x"}); err != nil || len(requests()) != 2 {
		t.Fatalf("a publish is retried after a 429: %v, %d requests", err, len(requests()))
	}
	server, requests = fakeServer(t, limited, limited, limited, limited)
	_, err = newClient(t, Options{BaseURL: server.URL}).Whoami(ctx)
	var e *Error
	if !errors.As(err, &e) || !errors.Is(err, ErrRateLimited) || e.RetryAfter != 0 || len(requests()) != 3 {
		t.Fatalf("retries stop after MaxRetries: %v, %d requests", err, len(requests()))
	}
	unreachable := newClient(t, Options{BaseURL: "http://127.0.0.1:1"})
	if _, err := unreachable.Whoami(ctx); !errors.Is(err, ErrConnection) {
		t.Fatalf("a refused connection: %v", err)
	}
}

func TestLimitsBeforeSending(t *testing.T) {
	server, requests := fakeServer(t)
	c := newClient(t, Options{BaseURL: server.URL, Limits: Limits{Files: 2, Bytes: 10}})
	attempts := []struct {
		request PublishRequest
		kind    error
	}{
		{PublishRequest{Title: "T", Files: []UploadFile{{Path: "index.html"}, {Path: "b"}, {Path: "c"}}}, ErrTooLarge},
		{PublishRequest{Title: "T", HTML: "more than ten bytes"}, ErrTooLarge},
		{PublishRequest{Title: "T", Files: []UploadFile{{Path: "/abs.html"}}}, ErrBadRequest},
		{PublishRequest{Title: "T", Files: []UploadFile{{Path: "a/../index.html"}}}, ErrBadRequest},
		{PublishRequest{Title: "T", Files: []UploadFile{{Path: "page.html"}}}, ErrBadRequest},
		{PublishRequest{Title: "T", Files: []UploadFile{{Path: "index.html", Content: "%%", Encoding: FileEncodingBase64}}}, ErrBadRequest},
		{PublishRequest{Title: "T"}, ErrBadRequest},
	}
	for i, attempt := range attempts {
		_, err := c.PublishArtifact(context.Background(), attempt.request)
		var e *Error
		if !errors.Is(err, attempt.kind) || !errors.As(err, &e) || !e.ClientSide() {
			t.Fatalf("attempt %d: %v", i, err)
		}
	}
	if len(requests()) != 0 {
		t.Fatalf("sent %d requests", len(requests()))
	}
	if err := CheckFiles([]UploadFile{{Path: "index.html"}, {Path: "a.bin", Content: "AQID", Encoding: FileEncodingBase64}}, Limits{Bytes: 3}); err != nil {
		t.Fatalf("base64 counts its decoded bytes: %v", err)
	}
}

func TestMCP(t *testing.T) {
	listing := map[string]any{"artifacts": []any{summary}, "next_cursor": nil}
	conflict := map[string]any{"status": 409, "message": "at 3", "code": "version_conflict", "current_version": 3}
	server, requests := fakeServer(t,
		reply{body: map[string]any{"jsonrpc": "2.0", "id": 1, "result": map[string]any{"content": []any{}, "structuredContent": listing}}},
		reply{body: map[string]any{"jsonrpc": "2.0", "id": 2, "result": map[string]any{"content": []any{map[string]any{"type": "text", "text": "at 3"}}, "structuredContent": map[string]any{"error": conflict}, "isError": true}}},
	)
	c := newClient(t, Options{BaseURL: server.URL, AccessToken: "oat_test"})
	if c.Transport() != TransportMCP {
		t.Fatal("an access token talks MCP")
	}
	page, err := c.ListArtifacts(context.Background(), ListArtifactsParams{Query: "plan"})
	if err != nil || len(page.Artifacts) != 1 || page.Artifacts[0].ID != "art_1" {
		t.Fatalf("list: %v %+v", err, page)
	}
	_, err = c.PublishVersion(context.Background(), "art_1", PublishVersionRequest{HTML: "x"})
	var e *Error
	if !errors.Is(err, ErrVersionConflict) || !errors.As(err, &e) || e.CurrentVersion != 3 {
		t.Fatalf("conflict over MCP: %v", err)
	}
	got := requests()
	params := got[0].body["params"].(map[string]any)
	if got[0].path != "/mcp" || params["name"] != "list_artifacts" || !reflect.DeepEqual(params["arguments"], map[string]any{"query": "plan"}) {
		t.Fatalf("tools/call %v", got[0].body)
	}
	if args := got[1].body["params"].(map[string]any)["arguments"]; !reflect.DeepEqual(args, map[string]any{"artifact_id": "art_1", "html": "x"}) {
		t.Fatalf("publish arguments %v", args)
	}
	for _, opts := range []Options{
		{BaseURL: server.URL, AccessToken: "oat_x", ActAs: &ActAs{Email: "a@example.com"}},
		{BaseURL: server.URL, AccessToken: "oat_x", Transport: TransportREST},
		{BaseURL: server.URL, APIKey: "sk_art_x", AccessToken: "oat_x"},
		{BaseURL: "ftp://a.example", APIKey: "sk_art_x"},
	} {
		if _, err := New(opts); !errors.Is(err, ErrBadRequest) {
			t.Fatalf("New(%+v) = %v", opts, err)
		}
	}
}

func TestIterateAndRefuseRedirects(t *testing.T) {
	server, requests := fakeServer(t,
		reply{body: map[string]any{"artifacts": []any{map[string]any{"id": "art_1"}}, "next_cursor": "c2"}},
		reply{body: map[string]any{"artifacts": []any{map[string]any{"id": "art_2"}}, "next_cursor": nil}},
		reply{status: 302, headers: map[string]string{"Location": "https://elsewhere.example/"}},
	)
	c := newClient(t, Options{BaseURL: server.URL})
	var ids []string
	for artifact, err := range c.Artifacts(context.Background(), ListArtifactsParams{Scope: ListScopeMine, Limit: 1}) {
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, artifact.ID)
	}
	if !reflect.DeepEqual(ids, []string{"art_1", "art_2"}) || requests()[1].query != "cursor=c2&limit=1&scope=mine" {
		t.Fatalf("ids %v, second query %q", ids, requests()[1].query)
	}
	if _, err := c.Whoami(context.Background()); err == nil || len(requests()) != 3 {
		t.Fatalf("a redirect is refused, not followed: %v", err)
	}
}

func TestFilesFromDir(t *testing.T) {
	dir := t.TempDir()
	for path, data := range map[string]string{"index.html": "<p>hi</p>", "assets/app.js": "1", "logo.png": "\x89PNG", ".DS_Store": "x", ".git/HEAD": "x"} {
		if err := os.MkdirAll(filepath.Join(dir, filepath.Dir(path)), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, path), []byte(data), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	files, err := FilesFromDir(dir, Limits{})
	want := []UploadFile{{Path: "assets/app.js", Content: "1"}, {Path: "index.html", Content: "<p>hi</p>"}, {Path: "logo.png", Content: "iVBORw==", Encoding: FileEncodingBase64}}
	if err != nil || !reflect.DeepEqual(files, want) {
		t.Fatalf("files %+v, %v", files, err)
	}
	if _, err := FilesFromDir(dir, Limits{Files: 2}); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("over the file limit: %v", err)
	}
	if _, err := FilesFromDir(filepath.Join(dir, "assets"), Limits{}); !errors.Is(err, ErrBadRequest) {
		t.Fatalf("no index.html: %v", err)
	}
	if files, err := FilesFromPath(filepath.Join(dir, "index.html"), Limits{}); err != nil || files[0].Path != EntryFile {
		t.Fatalf("one page: %v %+v", err, files)
	}
	content := "iVBORw=="
	if data, err := (FileContent{Encoding: FileEncodingBase64, Content: &content}).Data(); err != nil || string(data) != "\x89PNG" {
		t.Fatalf("decoded %q, %v", data, err)
	}
}

func TestOAuth(t *testing.T) {
	ctx := context.Background()
	rpc := func(result any) reply {
		return reply{body: map[string]any{"jsonrpc": "2.0", "id": 1, "result": map[string]any{"content": []any{}, "structuredContent": result}}}
	}
	tokens := func(access, refresh string, expires int) reply {
		return reply{body: map[string]any{"access_token": access, "refresh_token": refresh, "token_type": "Bearer", "expires_in": expires, "scope": "read write"}}
	}
	refusedToken := reply{status: 401, body: map[string]any{"error": map[string]any{"message": "This access token is unknown, expired or revoked"}}}

	server, requests := fakeServer(t, refusedToken, tokens("oat_2", "ort_2", 3600), rpc(map[string]any{"name": "Ana"}))
	var saved []string
	oauth := &OAuth{ClientID: "https://client.example/meta", RefreshToken: "ort_1", OnTokens: func(t OAuthTokens) { saved = append(saved, t.RefreshToken) }}
	c := newClient(t, Options{BaseURL: server.URL, AccessToken: "oat_1", OAuth: oauth})
	if me, err := c.Whoami(ctx); err != nil || me.Name != "Ana" {
		t.Fatalf("whoami: %v", err)
	}
	got := requests()
	if len(got) != 3 || got[0].path != "/mcp" || got[1].path != "/oauth/token" || got[2].header.Get("Authorization") != "Bearer oat_2" {
		t.Fatalf("requests %+v", got)
	}
	if !reflect.DeepEqual(saved, []string{"ort_2"}) {
		t.Fatalf("saved %v", saved)
	}

	server, requests = fakeServer(t, tokens("oat_1", "ort_2", 0), rpc(map[string]any{"name": "A"}), tokens("oat_2", "ort_3", 3600), rpc(map[string]any{"name": "B"}), rpc(map[string]any{"name": "C"}))
	c = newClient(t, Options{BaseURL: server.URL, OAuth: &OAuth{ClientID: "c", RefreshToken: "ort_1"}})
	if _, err := c.Whoami(ctx); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := c.Whoami(ctx); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	var refreshes []string
	for _, r := range requests() {
		if r.path == "/oauth/token" {
			refreshes = append(refreshes, r.header.Get("Content-Type"))
		}
	}
	if len(refreshes) != 2 {
		t.Fatalf("a token out of date is renewed once for calls made together: %d refreshes", len(refreshes))
	}

	server, requests = fakeServer(t, refusedToken, reply{status: 400, body: map[string]any{"error": "invalid_grant", "error_description": "This refresh token was already used"}})
	c = newClient(t, Options{BaseURL: server.URL, AccessToken: "oat_1", OAuth: &OAuth{ClientID: "c", RefreshToken: "ort_1"}})
	if _, err := c.Whoami(ctx); !errors.Is(err, ErrUnauthorized) || len(requests()) != 2 {
		t.Fatalf("a refused refresh: %v, %d requests", err, len(requests()))
	}
}

func TestReviewFixes(t *testing.T) {
	ctx := context.Background()
	whoami := map[string]any{"jsonrpc": "2.0", "id": 1, "result": map[string]any{"content": []any{}, "structuredContent": map[string]any{"name": "Ana"}}}

	var mu sync.Mutex
	refreshes := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/oauth/token" {
			mu.Lock()
			refreshes++
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "oat_2", "refresh_token": "ort_2", "token_type": "Bearer", "expires_in": 3600, "scope": "read write"})
			return
		}
		if r.Header.Get("Authorization") != "Bearer oat_2" {
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]any{"message": "expired"}})
			return
		}
		_ = json.NewEncoder(w).Encode(whoami)
	}))
	t.Cleanup(server.Close)
	var c *Client
	c = newClient(t, Options{BaseURL: server.URL, AccessToken: "oat_1", OAuth: &OAuth{ClientID: "c", RefreshToken: "ort_1", OnTokens: func(OAuthTokens) {
		if _, err := c.Whoami(ctx); err != nil {
			t.Errorf("a call from OnTokens: %v", err)
		}
	}}})
	var wg sync.WaitGroup
	for range 3 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := c.Whoami(ctx); err != nil {
				t.Error(err)
			}
		}()
	}
	wg.Wait()
	if refreshes != 1 {
		t.Fatalf("calls refused together renewed the token %d times", refreshes)
	}
	if _, err := c.ActingAs("bob@example.com").Whoami(ctx); !errors.Is(err, ErrBadRequest) {
		t.Fatalf("act-as on an OAuth connection: %v", err)
	}

	down, _ := fakeServer(t, reply{status: 503, body: map[string]any{"error": "temporarily_unavailable"}})
	if _, err := newClient(t, Options{BaseURL: down.URL, OAuth: &OAuth{ClientID: "c", RefreshToken: "ort_1"}, Retry: &RetryPolicy{}}).Whoami(ctx); !errors.Is(err, ErrServer) {
		t.Fatalf("a token endpoint that is down: %v", err)
	}
	waiting, requests := fakeServer(t, reply{status: 503, body: map[string]any{"error": map[string]any{"message": "not enabled yet", "code": "not_enabled"}}})
	if _, err := newClient(t, Options{BaseURL: waiting.URL}).ListVersions(ctx, "art_1"); !errors.Is(err, ErrServer) || len(requests()) != 1 {
		t.Fatalf("a migration not applied is not retried: %v, %d requests", err, len(requests()))
	}
	limited := map[string]any{"jsonrpc": "2.0", "id": 1, "result": map[string]any{"isError": true, "content": []any{}, "structuredContent": map[string]any{"error": map[string]any{"status": 429, "message": "slow", "retry_after": 0}}}}
	mcp, requests := fakeServer(t, reply{body: limited}, reply{body: whoami})
	slow := &RetryPolicy{MaxRetries: 1, BaseDelay: time.Minute, MaxDelay: time.Minute}
	if _, err := newClient(t, Options{BaseURL: mcp.URL, Transport: TransportMCP, Retry: slow}).Whoami(ctx); err != nil || len(requests()) != 2 {
		t.Fatalf("an MCP rate limit waits its retry_after: %v, %d requests", err, len(requests()))
	}
	if err := CheckFiles([]UploadFile{{Path: "index.html"}, {Path: "a.bin", Content: "QQ=", Encoding: FileEncodingBase64}}, Limits{}); !errors.Is(err, ErrBadRequest) {
		t.Fatalf("base64 padding the server would not read: %v", err)
	}
}

func TestRetryDelayBounds(t *testing.T) {
	c := newClient(t, Options{BaseURL: "https://a.example", Retry: &RetryPolicy{MaxRetries: 100}})
	if c.retry.BaseDelay != DefaultRetryPolicy.BaseDelay || c.retry.MaxDelay != DefaultRetryPolicy.MaxDelay {
		t.Fatalf("default delays: %+v", c.retry)
	}
	busy := &Error{Status: 503, kind: ErrServer}
	for _, attempt := range []int{0, 34, 35, 62, 63, 99} {
		delay, again := c.retryDelay(busy, opWhoami.idempotent, attempt)
		if !again || delay <= 0 || delay > c.retry.MaxDelay {
			t.Fatalf("attempt %d: delay %v, retry %v", attempt, delay, again)
		}
	}
	limited := &Error{Status: 429, kind: ErrRateLimited, RetryAfter: time.Minute, retryAfterKnown: true}
	if delay, again := c.retryDelay(limited, opWhoami.idempotent, 0); !again || delay != time.Minute {
		t.Fatalf("Retry-After: %v, %v", delay, again)
	}
	disabled := newClient(t, Options{BaseURL: "https://a.example", Retry: &RetryPolicy{}})
	if _, again := disabled.retryDelay(busy, opWhoami.idempotent, 0); again {
		t.Fatal("zero policy must disable retries")
	}
}

func TestIteratorCanBeReusedConcurrently(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("cursor") == "c2" {
			_ = json.NewEncoder(w).Encode(map[string]any{"artifacts": []any{map[string]any{"id": "art_2"}}, "next_cursor": nil})
		} else {
			_ = json.NewEncoder(w).Encode(map[string]any{"artifacts": []any{map[string]any{"id": "art_1"}}, "next_cursor": "c2"})
		}
	}))
	defer server.Close()
	c := newClient(t, Options{BaseURL: server.URL})
	seq := c.Artifacts(context.Background(), ListArtifactsParams{})
	collect := func() []string {
		var ids []string
		for artifact, err := range seq {
			if err != nil {
				t.Error(err)
				return nil
			}
			ids = append(ids, artifact.ID)
		}
		return ids
	}
	for range 2 {
		if ids := collect(); !reflect.DeepEqual(ids, []string{"art_1", "art_2"}) {
			t.Fatalf("reused sequence: %v", ids)
		}
	}
	for artifact, err := range seq {
		if err != nil || artifact.ID != "art_1" {
			t.Fatalf("first: %+v %v", artifact, err)
		}
		break
	}
	results := make(chan []string, 2)
	for range 2 {
		go func() { results <- collect() }()
	}
	for range 2 {
		if ids := <-results; !reflect.DeepEqual(ids, []string{"art_1", "art_2"}) {
			t.Fatalf("concurrent sequence: %v", ids)
		}
	}
}

func TestRefreshSurvivesCallerCancellation(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-release
		_ = json.NewEncoder(w).Encode(OAuthTokens{AccessToken: "oat_2", RefreshToken: "ort_2", ExpiresIn: 3600})
	}))
	defer server.Close()
	defer close(release)
	saved := make(chan OAuthTokens, 1)
	c := newClient(t, Options{BaseURL: server.URL, OAuth: &OAuth{ClientID: "c", RefreshToken: "ort_1", OnTokens: func(tokens OAuthTokens) { saved <- tokens }}})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	result := make(chan error, 1)
	go func() { result <- c.renew(ctx, "") }()
	<-started
	cancel()
	select {
	case err := <-result:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("cancelled refresh: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("caller blocked by refresh")
	}
	waiter, stop := context.WithCancel(context.Background())
	waiting := make(chan error, 1)
	go func() {
		token, stale := c.tokens.current()
		if !stale {
			waiting <- errors.New("expected stale token")
			return
		}
		waiting <- c.renew(waiter, token)
	}()
	stop()
	select {
	case err := <-waiting:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("cancelled waiter: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("waiter blocked by refresh")
	}
	c.tokens.mu.Lock()
	flight := c.tokens.refreshing
	c.tokens.mu.Unlock()
	release <- struct{}{}
	select {
	case tokens := <-saved:
		if tokens.RefreshToken != "ort_2" {
			t.Fatalf("saved tokens: %+v", tokens)
		}
	case <-time.After(time.Second):
		t.Fatal("rotated token not saved")
	}
	<-flight.done
	c.tokens.mu.Lock()
	defer c.tokens.mu.Unlock()
	if c.tokens.access != "oat_2" || c.tokens.refresh != "ort_2" {
		t.Fatalf("current tokens: %+v", c.tokens)
	}
}

func TestCreateKeyWithEmptyLists(t *testing.T) {
	ctx := context.Background()
	made := map[string]any{"secret": "sk_art_x", "key": map[string]any{"id": "key_1"}}
	server, requests := fakeServer(t, reply{status: http.StatusCreated, body: made}, reply{status: http.StatusCreated, body: made})
	c := newClient(t, Options{BaseURL: server.URL, APIKey: "sk_art_x"})
	if _, err := c.CreateKey(ctx, CreateKeyRequest{Name: "probe", Tools: []string{}, Projects: []string{}, Artifacts: []string{}}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.CreateKey(ctx, CreateKeyRequest{Name: "copy"}); err != nil {
		t.Fatal(err)
	}
	got := requests()
	// Each empty list must reach the server: dropped, it reads as no limit at all.
	for _, field := range []string{"tools", "projects", "artifacts"} {
		if list, sent := got[0].body[field]; !sent || !reflect.DeepEqual(list, []any{}) {
			t.Fatalf("an empty %s list was not sent: %v", field, got[0].body)
		}
		if _, sent := got[1].body[field]; sent {
			t.Fatalf("a %s list was sent though none was set: %v", field, got[1].body)
		}
	}
}

func TestDownloadLinkExpired(t *testing.T) {
	server, requests := fakeServer(t)
	c := newClient(t, Options{BaseURL: server.URL, APIKey: "sk_art_x"})
	link := &DownloadLink{URL: server.URL + "/t/token/", ExpiresAt: time.Now().Add(-time.Minute).UTC().Format(time.RFC3339)}
	if _, err := c.DownloadFile(context.Background(), link, FileEntry{Path: "index.html", Bytes: 1}); !errors.Is(err, ErrUnauthorized) || !strings.Contains(err.Error(), "expired") {
		t.Fatalf("a lapsed link: %v", err)
	}
	if len(requests()) != 0 {
		t.Fatal("a lapsed link was sent")
	}
}

func TestEntries(t *testing.T) {
	ctx := context.Background()
	made := map[string]any{"id": "art_e", "version": 1, "title": "Decisions", "entry": map[string]any{"format": "markdown", "stale": false}}
	conflict := map[string]any{"error": map[string]any{"message": "Someone wrote this entry since version 1", "code": "version_conflict", "current_version": 3}}
	server, requests := fakeServer(t, reply{status: http.StatusCreated, body: made}, reply{status: http.StatusConflict, body: conflict})
	c := newClient(t, Options{BaseURL: server.URL, APIKey: "sk_art_x"})
	entry, err := c.CreateEntry(ctx, CreateEntryRequest{Title: "Decisions", Format: EntryFormatMarkdown, Content: "# Decisions\n"})
	if err != nil || entry.ID != "art_e" || entry.Entry == nil || entry.Entry.Format != EntryFormatMarkdown {
		t.Fatalf("created %+v, %v", entry, err)
	}
	_, err = c.WriteEntry(ctx, "art_e", WriteEntryRequest{Content: json.RawMessage(`{"owner":"Ana"}`), ExpectedVersion: 1})
	var refused *Error
	if !errors.Is(err, ErrVersionConflict) || !errors.As(err, &refused) || refused.CurrentVersion != 3 {
		t.Fatalf("a stale write: %v", err)
	}
	got := requests()
	if got[0].method != http.MethodPost || got[0].path != "/api/v1/entries" || got[0].body["format"] != "markdown" || got[0].body["content"] != "# Decisions\n" {
		t.Fatalf("create %+v", got[0])
	}
	if got[1].method != http.MethodPut || got[1].path != "/api/v1/entries/art_e" || got[1].body["expected_version"] != float64(1) || !reflect.DeepEqual(got[1].body["content"], map[string]any{"owner": "Ana"}) {
		t.Fatalf("write %+v", got[1])
	}
}

func TestDataFiles(t *testing.T) {
	type got struct {
		method, uri, contentType string
		body                     []byte
	}
	var mu sync.Mutex
	var requests []got
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		requests = append(requests, got{r.Method, r.RequestURI, r.Header.Get("Content-Type"), body})
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"artifact_id":"art_1","created":true,"deleted":true,"path":"data/latest.json","file":{"path":"data/latest.json","version":1}}`)
	}))
	t.Cleanup(server.Close)
	c := newClient(t, Options{BaseURL: server.URL})
	ctx := context.Background()
	none := 0
	written, err := c.WriteDataFile(ctx, "art_1", "data/latest.json", []byte{0xff, '{', '}'}, DataFileParams{ExpectedVersion: &none})
	if err != nil || written.File.Version != 1 {
		t.Fatalf("write: %v %+v", err, written)
	}
	if _, err := c.DeleteDataFile(ctx, "art_1", "data/latest.json", DataFileParams{}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.WriteDataFile(ctx, "art_1", "data/../index.html", []byte("x"), DataFileParams{}); !errors.Is(err, ErrBadRequest) {
		t.Fatalf("a path with a .. segment was sent: %v", err)
	}
	mu.Lock()
	// The path keeps its slashes, as the server's route reads it, and the bytes go as they are.
	want := []got{
		{http.MethodPut, "/api/v1/artifacts/art_1/data-files/data/latest.json?expected_version=0", "application/octet-stream", []byte{0xff, '{', '}'}},
		{http.MethodDelete, "/api/v1/artifacts/art_1/data-files/data/latest.json", "", []byte{}},
	}
	if !reflect.DeepEqual(requests, want) {
		t.Fatalf("requests %+v, want %+v", requests, want)
	}
	mu.Unlock()

	// Over MCP the bytes go as base64 content.
	mcp, sent := fakeServer(t, reply{body: map[string]any{"jsonrpc": "2.0", "id": 1, "result": map[string]any{"content": []any{}, "structuredContent": map[string]any{"artifact_id": "art_1", "created": true, "file": map[string]any{"path": "data/chart.png", "version": 1}}}}})
	if _, err := newClient(t, Options{BaseURL: mcp.URL, AccessToken: "oat_test"}).WriteDataFile(ctx, "art_1", "data/chart.png", []byte{0x89, 'P'}, DataFileParams{}); err != nil {
		t.Fatal(err)
	}
	args := sent()[0].body["params"].(map[string]any)["arguments"]
	if !reflect.DeepEqual(args, map[string]any{"artifact_id": "art_1", "path": "data/chart.png", "content": "iVA=", "encoding": "base64"}) {
		t.Fatalf("write_data_file arguments %v", args)
	}
}
