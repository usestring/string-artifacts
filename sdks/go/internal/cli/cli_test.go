package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	artifacts "github.com/usestring/string-artifacts/sdks/go"
)

func testApp(t *testing.T, env map[string]string) (*app, *bytes.Buffer, *bytes.Buffer) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	getenv := func(name string) string { return env[name] }
	return &app{ctx: context.Background(), env: Env{Stdin: strings.NewReader(""), Stdout: &stdout, Stderr: &stderr, Getenv: getenv, Version: "test"}}, &stdout, &stderr
}

func run(t *testing.T, env map[string]string, args ...string) (int, string, string) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	code := Main(context.Background(), Env{Args: args, Stdin: strings.NewReader(""), Stdout: &stdout, Stderr: &stderr, Getenv: func(name string) string { return env[name] }, Version: "1.2.3"})
	return code, stdout.String(), stderr.String()
}

func TestArtifactRef(t *testing.T) {
	cases := []struct {
		ref     string
		id      string
		version int
	}{
		{"art_abc-1", "art_abc-1", 0},
		{"art_abc@3", "art_abc", 3},
		{"https://artifacts.example.com/a/art_abc", "art_abc", 0},
		{"https://artifacts.example.com/a/art_abc?v=2", "art_abc", 2},
	}
	for _, tc := range cases {
		id, version, err := artifactRef(tc.ref)
		if err != nil || id != tc.id || version != tc.version {
			t.Errorf("%s: %s %d %v", tc.ref, id, version, err)
		}
	}
	for _, bad := range []string{"", "report.html", "art_x@0", "art_x@two", "https://a.example/a/../keys", "art_../x"} {
		if _, _, err := artifactRef(bad); !errors.As(err, &usageError{}) {
			t.Errorf("%q: %v", bad, err)
		}
	}
}

func TestWhen(t *testing.T) {
	now := time.Date(2026, 10, 20, 9, 0, 0, 0, time.UTC)
	cases := map[string]string{
		"":                          "",
		"30m":                       "2026-10-20T09:30:00Z",
		"12h":                       "2026-10-20T21:00:00Z",
		"7d":                        "2026-10-27T09:00:00Z",
		"2w":                        "2026-11-03T09:00:00Z",
		"2026-12-31":                "2026-12-31T23:59:59Z",
		"2026-12-31T17:00:00+02:00": "2026-12-31T15:00:00Z",
	}
	for value, want := range cases {
		if got, err := when(value, now); err != nil || got != want {
			t.Errorf("%q: %q %v", value, got, err)
		}
	}
	for _, bad := range []string{"0d", "7y", "tomorrow", "2026-13-01", "2026-01-31", "2001-01-01T00:00:00Z", "99999999w", "99999999999999999999d"} {
		if _, err := when(bad, now); err == nil {
			t.Errorf("%q was taken", bad)
		}
	}
}

func TestTitleAndSlug(t *testing.T) {
	page := []artifacts.UploadFile{{Path: "index.html", Content: "<html><head><TITLE>\n Q4 &amp; feed\n health </TITLE>"}}
	if got := titleOf(page, "site"); got != "Q4 & feed health" {
		t.Errorf("title %q", got)
	}
	if got := titleOf([]artifacts.UploadFile{{Path: "index.html", Content: "<p>no title</p>"}}, filepath.Join("work", "weekly-report.html")); got != "weekly-report" {
		t.Errorf("fallback %q", got)
	}
	versioned := filepath.Join(t.TempDir(), "v1.2")
	if err := os.Mkdir(versioned, 0o755); err != nil {
		t.Fatal(err)
	}
	if got := titleOf(nil, versioned); got != "v1.2" {
		t.Errorf("a folder's name keeps its dots: %q", got)
	}
	if got := titleOf(nil, "."); got == "" || got == "." {
		t.Errorf("the current folder's title %q", got)
	}
	if got := slug("Q4 feed health: the 5 worst!"); got != "q4-feed-health-the-5-worst" {
		t.Errorf("slug %q", got)
	}
	if got := slug("¡¿"); got != "" {
		t.Errorf("slug %q", got)
	}
}

func TestFlagsGoAnywhere(t *testing.T) {
	a, _, _ := testApp(t, nil)
	fs := a.flags("publish", "", "")
	title := fs.String("title", "", "")
	rest, err := parse(fs, []string{"site", "--title", "T", "--json", "more", "--", "--not-a-flag"}, 1, 3, "test")
	if err != nil || *title != "T" || !a.json || !reflect.DeepEqual(rest, []string{"site", "more", "--not-a-flag"}) {
		t.Fatalf("%v %q %v %v", rest, *title, a.json, err)
	}
	if _, err := parse(a.flags("x", "", ""), []string{"--nope"}, 0, 0, "nothing"); !errors.As(err, &usageError{}) {
		t.Fatalf("an unknown flag: %v", err)
	}
}

func TestExitStatuses(t *testing.T) {
	cases := []struct {
		err  error
		code int
		kind string
	}{
		{usagef("x"), exitUsage, "usage"},
		{signInError{"x"}, exitUnauthorized, "unauthorized"},
		{fmt.Errorf("x: %w", artifacts.ErrForbidden), exitForbidden, "forbidden"},
		{notFoundError{"x"}, exitNotFound, "not_found"},
		{fmt.Errorf("x: %w", artifacts.ErrGone), exitNotFound, "gone"},
		{fmt.Errorf("x: %w", artifacts.ErrVersionConflict), exitConflict, "version_conflict"},
		{fmt.Errorf("x: %w", artifacts.ErrConflict), exitConflict, "conflict"},
		{reported{"x", exitConflict, "conflict"}, exitConflict, "conflict"},
		{fmt.Errorf("x: %w", artifacts.ErrServer), exitFailure, "server"},
		{errors.New("x"), exitFailure, "failed"},
	}
	for _, tc := range cases {
		if code, kind := kindOf(tc.err); code != tc.code || kind != tc.kind {
			t.Errorf("%v: %d %s", tc.err, code, kind)
		}
	}
}

func TestCommandLine(t *testing.T) {
	code, stdout, _ := run(t, nil, "version", "--json")
	if code != 0 || !strings.Contains(stdout, `"version": "1.2.3"`) {
		t.Fatalf("version: %d %s", code, stdout)
	}
	if code, stdout, _ := run(t, nil, "help", "pull"); code != 0 || !strings.Contains(stdout, "Usage: artifacts pull") {
		t.Fatalf("help pull: %d %s", code, stdout)
	}
	if code, stdout, _ := run(t, nil, "keys", "--help"); code != 0 || !strings.Contains(stdout, "artifacts keys create|list|revoke") {
		t.Fatalf("keys --help: %d %s", code, stdout)
	}
	if code, _, stderr := run(t, nil, "nope"); code != exitUsage || !strings.Contains(stderr, `there is no command "nope"`) {
		t.Fatalf("nope: %d %s", code, stderr)
	}
	config := t.TempDir()
	code, stdout, _ = run(t, map[string]string{"ARTIFACTS_CONFIG_DIR": config}, "whoami", "--json")
	var printed struct {
		Error struct{ Kind, Message string } `json:"error"`
	}
	if code != exitUnauthorized || json.Unmarshal([]byte(stdout), &printed) != nil || printed.Error.Kind != "unauthorized" {
		t.Fatalf("whoami signed out: %d %s", code, stdout)
	}
	if code, _, stderr := run(t, map[string]string{"ARTIFACTS_KEY": "sk_art_x"}, "whoami"); code != exitUsage || !strings.Contains(stderr, "ARTIFACTS_URL") {
		t.Fatalf("a key with no server: %d %s", code, stderr)
	}
	if code, _, stderr := run(t, nil, "share", "art_x", "--one-time", "--max-opens", "3"); code != exitUsage || !strings.Contains(stderr, "one of them") {
		t.Fatalf("share --one-time --max-opens: %d %s", code, stderr)
	}
}

func TestStoreKeepsEveryWrite(t *testing.T) {
	s := &store{t.TempDir()}
	var wait sync.WaitGroup
	for i := range 20 {
		wait.Add(1)
		go func() {
			defer wait.Done()
			err := s.update(func(cfg *config) error {
				cfg.Profiles[fmt.Sprintf("p%d", i)] = &profile{Server: "https://a.example"}
				return nil
			})
			if err != nil {
				t.Error(err)
			}
		}()
	}
	wait.Wait()
	cfg, err := s.load()
	if err != nil || len(cfg.Profiles) != 20 {
		t.Fatalf("%d profiles: %v", len(cfg.Profiles), err)
	}
	if info, err := os.Stat(s.path()); err != nil || (info.Mode().Perm()&0o077 != 0 && os.PathSeparator == '/') {
		t.Fatalf("the profiles file is readable by others: %v %v", info.Mode(), err)
	}

	stale := filepath.Join(s.dir, lockFile)
	if err := os.WriteFile(stale, []byte("1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-time.Hour)
	_ = os.Chtimes(stale, old, old)
	if err := s.update(func(*config) error { return nil }); err != nil {
		t.Fatalf("a lock left by a command that died: %v", err)
	}
}

// fakeServer is an OAuth token endpoint and an MCP endpoint that answers whoami, counting each refresh token's uses.
func fakeServer(t *testing.T) (*httptest.Server, *sync.Map, *atomic.Int32) {
	t.Helper()
	uses := &sync.Map{}
	refreshes := &atomic.Int32{}
	var next atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/oauth/token":
			_ = r.ParseForm()
			token := r.Form.Get("refresh_token")
			count, _ := uses.LoadOrStore(token, &atomic.Int32{})
			if count.(*atomic.Int32).Add(1) > 1 {
				w.WriteHeader(http.StatusBadRequest)
				fmt.Fprint(w, `{"error":"invalid_grant","error_description":"This refresh token was already used"}`)
				return
			}
			refreshes.Add(1)
			n := next.Add(1)
			fmt.Fprintf(w, `{"access_token":"oat_%d","refresh_token":"ort_%d","token_type":"Bearer","expires_in":3600,"scope":"read write"}`, n, n)
		case "/mcp":
			body, _ := io.ReadAll(r.Body)
			var call struct {
				ID int `json:"id"`
			}
			_ = json.Unmarshal(body, &call)
			fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%d,"result":{"content":[],"structuredContent":{"name":"Ana","email":"ana@example.com","kind":"user","role":"staff","scope":"write","grants":[],"tools":[]}}}`, call.ID)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	return server, uses, refreshes
}

func TestAnExpiringConnectionIsRenewedOnceAcrossCommands(t *testing.T) {
	server, _, refreshes := fakeServer(t)
	dir := t.TempDir()
	s := &store{dir}
	expired := time.Now().Add(-time.Minute).UTC().Format(time.RFC3339)
	err := s.update(func(cfg *config) error {
		cfg.Profiles["web"] = &profile{Server: server.URL, OAuth: &oauthAuth{ClientID: "cli_1", AccessToken: "oat_old", RefreshToken: "ort_old", ExpiresAt: expired}}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	var wait sync.WaitGroup
	tokens := make([]string, 8)
	for i := range tokens {
		wait.Add(1)
		go func() {
			defer wait.Done()
			a, _, _ := testApp(t, map[string]string{"ARTIFACTS_CONFIG_DIR": dir, "ARTIFACTS_PROFILE": "web"})
			session, err := a.connect()
			if err != nil {
				t.Error(err)
				return
			}
			if _, err := session.client.Whoami(context.Background()); err != nil {
				t.Error(err)
			}
			cfg, _ := s.load()
			tokens[i] = cfg.Profiles["web"].OAuth.AccessToken
		}()
	}
	wait.Wait()
	if refreshes.Load() != 1 {
		t.Fatalf("%d refreshes for one expired token", refreshes.Load())
	}
	cfg, _ := s.load()
	if got := cfg.Profiles["web"].OAuth; got.AccessToken != "oat_1" || got.RefreshToken != "ort_1" || !fresh(got) {
		t.Fatalf("saved %+v", got)
	}
}

func TestAnEndedConnectionAsksToSignInAgain(t *testing.T) {
	server, uses, _ := fakeServer(t)
	used := &atomic.Int32{}
	used.Store(1)
	uses.Store("ort_spent", used)
	dir := t.TempDir()
	s := &store{dir}
	_ = s.update(func(cfg *config) error {
		cfg.Profiles["default"] = &profile{Server: server.URL, OAuth: &oauthAuth{ClientID: "cli_1", AccessToken: "oat_old", RefreshToken: "ort_spent", ExpiresAt: "2001-01-01T00:00:00Z"}}
		return nil
	})
	code, _, stderr := run(t, map[string]string{"ARTIFACTS_CONFIG_DIR": dir}, "whoami")
	if code != exitUnauthorized || !strings.Contains(stderr, "has ended or expired; run artifacts login") {
		t.Fatalf("%d %s", code, stderr)
	}
}

func TestPlaceFor(t *testing.T) {
	taken := map[string]bool{"Weekly report.md": true, "notes": true, "plan": true}
	cases := []struct {
		title  string
		format artifacts.EntryFormat
		want   string
	}{
		{"Q3 Plan", "", "q3-plan"},
		{"Plan", "", "plan-x1"},
		{"Notes", "", "notes-x1"},
		{"...", "", "art_x1"},
		{"Decisions: Q3/Q4", artifacts.EntryFormatMarkdown, "Decisions- Q3-Q4.md"},
		{"weekly REPORT", artifacts.EntryFormatMarkdown, "weekly REPORT-x1.md"},
		{"Owners", artifacts.EntryFormatJSON, "Owners.json"},
		{"CON", artifacts.EntryFormatMarkdown, "art_x1.md"},
	}
	for _, tc := range cases {
		listed := artifacts.ListedArtifact{ArtifactSummary: artifacts.ArtifactSummary{ID: "art_x1", Title: tc.title}}
		if got := placeFor(listed, tc.format, taken); got != tc.want {
			t.Errorf("%q (%s): %q, want %q", tc.title, tc.format, got, tc.want)
		}
	}
}

func TestRenewingTransport(t *testing.T) {
	var seen []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		seen = append(seen, r.Header.Get("Authorization")+" "+string(body))
		if r.Header.Get("Authorization") != "Bearer oat_new" {
			w.WriteHeader(http.StatusUnauthorized)
		}
	}))
	t.Cleanup(server.Close)
	renewals := 0
	client := &http.Client{Transport: &renewing{base: http.DefaultTransport, token: "oat_old", renew: func(refused string) (string, error) {
		renewals++
		return "oat_new", nil
	}}}
	request, _ := http.NewRequest(http.MethodPost, server.URL+"/mcp", strings.NewReader("call"))
	request.Header.Set("Authorization", "Bearer oat_old")
	response, err := client.Do(request)
	if err != nil || response.StatusCode != http.StatusOK || renewals != 1 || !reflect.DeepEqual(seen, []string{"Bearer oat_old call", "Bearer oat_new call"}) {
		t.Fatalf("a lapsed token was not renewed and the call sent again: %v %v %d", err, seen, renewals)
	}
	seen = nil
	download, _ := http.NewRequest(http.MethodGet, server.URL+"/t/token/index.html", nil)
	if _, err := client.Do(download); err != nil || seen[0] != " " || renewals != 1 {
		t.Fatalf("a call that carries no token got one: %v %v", err, seen)
	}
}

func TestEnvironmentKeyGoesOnlyToItsServer(t *testing.T) {
	dir := t.TempDir()
	s := &store{dir}
	if err := s.save(&config{Profiles: map[string]*profile{"partner": {Server: "https://partner.example", Key: "sk_art_partner"}}}); err != nil {
		t.Fatal(err)
	}
	env := map[string]string{"ARTIFACTS_CONFIG_DIR": dir, "ARTIFACTS_KEY": "sk_art_env"}
	a, _, _ := testApp(t, env)
	if _, err := a.server(); !errors.As(err, &usageError{}) {
		t.Fatalf("ARTIFACTS_KEY without ARTIFACTS_URL went to a profile's server: %v", err)
	}
	a.profile = "partner"
	if server, err := a.server(); err != nil || server != "https://partner.example" || a.usesEnvKey() {
		t.Fatalf("--profile beside ARTIFACTS_KEY: %q %v", server, err)
	}
}

func TestFlagsAloneGoToTheFallback(t *testing.T) {
	code, _, stderr := run(t, map[string]string{"ARTIFACTS_CONFIG_DIR": t.TempDir()}, "projects", "--all")
	if code != exitUnauthorized {
		t.Fatalf("projects --all: %d %s", code, stderr)
	}
}

func TestLockIsOnlyItsHolders(t *testing.T) {
	path := filepath.Join(t.TempDir(), "sync.lock")
	unlock, err := takeLock(path)
	if err != nil {
		t.Fatal(err)
	}
	// Another command took the lock over meanwhile, as one may when it goes stale.
	if err := os.WriteFile(path, []byte("other\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	unlock()
	if held, err := os.ReadFile(path); err != nil || string(held) != "other\n" {
		t.Fatalf("unlock removed another command's lock: %q %v", held, err)
	}
}

func TestWriteThroughNoLink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("making a link needs privileges on Windows")
	}
	dir, outside := t.TempDir(), t.TempDir()
	if err := os.Symlink(outside, filepath.Join(dir, "assets")); err != nil {
		t.Fatal(err)
	}
	if err := write(dir, map[string][]byte{"assets/app.js": []byte("x")}); err == nil {
		t.Fatal("wrote through a link")
	}
	if entries, _ := os.ReadDir(outside); len(entries) != 0 {
		t.Fatalf("wrote outside the folder: %v", entries)
	}
}

func TestEach(t *testing.T) {
	squares := make([]int, 50)
	err := each(context.Background(), len(squares), 4, func(_ context.Context, i int) error {
		squares[i] = i * i
		return nil
	})
	if err != nil || squares[49] != 49*49 {
		t.Fatalf("squares %v, %v", squares, err)
	}
	stop := errors.New("stop")
	ran := 0
	err = each(context.Background(), 10, 1, func(context.Context, int) error {
		ran++
		return stop
	})
	if !errors.Is(err, stop) || ran != 1 {
		t.Fatalf("after the first error: %d ran, %v", ran, err)
	}
}
