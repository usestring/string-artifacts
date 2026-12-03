package main

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"
)

// The end-to-end tests run the built command against scripts/preview_server.ts, the real Worker on in-memory sample
// data, which needs bun. They run when ARTIFACTS_E2E is set, on Linux, macOS and
// Windows:
//
//	bun install && cd sdks/go && ARTIFACTS_E2E=1 go test ./cmd/artifacts

// preview is a running preview server and the sample keys it wrote.
type preview struct {
	server string
	keys   previewSecrets
}

type previewSecrets struct {
	Admin string `json:"admin"`
	Agent string `json:"agent"`
	// Maker may call create_key, which a key does only when its tools name it.
	Maker string `json:"maker"`
}

type previewKeys struct {
	Keys previewSecrets `json:"keys"`
}

// artifactsRoot is the repository root, four levels up from this one.
func artifactsRoot(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs(filepath.Join("..", "..", "..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "scripts", "preview_server.ts")); err != nil {
		t.Fatalf("%s is not the repository root: %v", root, err)
	}
	return root
}

func freePort(t *testing.T) int {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	return listener.Addr().(*net.TCPAddr).Port
}

// startPreview starts the preview server and waits for it to say where it listens.
func startPreview(t *testing.T) *preview {
	t.Helper()
	keysFile := filepath.Join(t.TempDir(), "keys.json")
	port := freePort(t)
	command := exec.Command("bun", "scripts/preview_server.ts")
	command.Dir = artifactsRoot(t)
	command.Env = append(os.Environ(), fmt.Sprintf("PORT=%d", port), "PREVIEW_KEYS="+keysFile, "KEY_WRITES_PER_MINUTE=100000", "KEY_READS_PER_MINUTE=100000")
	command.Stderr = os.Stderr
	stdout, err := command.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := command.Start(); err != nil {
		t.Fatalf("start the preview server (is bun installed, and bun install run at the repository root?): %v", err)
	}
	t.Cleanup(func() {
		_ = command.Process.Kill()
		_ = command.Wait()
	})
	ready := make(chan string, 1)
	go func() {
		lines := bufio.NewScanner(stdout)
		for lines.Scan() {
			if address, found := strings.CutPrefix(lines.Text(), "preview: "); found {
				ready <- address
			}
		}
		close(ready)
	}()
	p := &preview{}
	select {
	case address, ok := <-ready:
		if !ok {
			t.Fatal("the preview server stopped before it was ready")
		}
		p.server = address
	case <-time.After(2 * time.Minute):
		t.Fatal("the preview server was not ready within two minutes")
	}
	// The server writes its keys before it says it is ready.
	var written previewKeys
	raw, err := os.ReadFile(keysFile)
	if err == nil {
		err = json.Unmarshal(raw, &written)
	}
	if err != nil || written.Keys.Admin == "" {
		t.Fatalf("the preview server wrote no keys to %s: %v", keysFile, err)
	}
	p.keys = written.Keys
	return p
}

// buildCommand builds this command into a temporary directory.
func buildCommand(t *testing.T) string {
	t.Helper()
	binary := filepath.Join(t.TempDir(), "artifacts")
	if runtime.GOOS == "windows" {
		binary += ".exe"
	}
	build := exec.Command("go", "build", "-o", binary, ".")
	build.Stderr = os.Stderr
	if err := build.Run(); err != nil {
		t.Fatalf("go build: %v", err)
	}
	return binary
}

// cli runs the built command with its own profiles directory.
type runner struct {
	t      *testing.T
	binary string
	config string
	env    []string
}

type result struct {
	stdout, stderr string
	code           int
}

func (c *runner) run(stdin string, args ...string) result {
	c.t.Helper()
	command := exec.Command(c.binary, args...)
	command.Env = append(os.Environ(), "ARTIFACTS_CONFIG_DIR="+c.config, "ARTIFACTS_KEY=", "ARTIFACTS_URL=", "ARTIFACTS_PROFILE=")
	command.Env = append(command.Env, c.env...)
	command.Stdin = strings.NewReader(stdin)
	var stdout, stderr bytes.Buffer
	command.Stdout, command.Stderr = &stdout, &stderr
	err := command.Run()
	code := 0
	if exit, ok := err.(*exec.ExitError); ok {
		code = exit.ExitCode()
	} else if err != nil {
		c.t.Fatalf("run artifacts %v: %v", args, err)
	}
	return result{stdout.String(), stderr.String(), code}
}

// ok runs a command that has to succeed and decodes its --json output into out.
func (c *runner) ok(out any, args ...string) {
	c.t.Helper()
	got := c.run("", append(args, "--json")...)
	if got.code != 0 {
		c.t.Fatalf("artifacts %v exited %d: %s%s", args, got.code, got.stdout, got.stderr)
	}
	if out != nil {
		if err := json.Unmarshal([]byte(got.stdout), out); err != nil {
			c.t.Fatalf("artifacts %v printed no JSON (%v): %s", args, err, got.stdout)
		}
	}
}

// fails runs a command that has to fail with code, and returns the error it printed with --json.
func (c *runner) fails(code int, args ...string) map[string]any {
	c.t.Helper()
	got := c.run("", append(args, "--json")...)
	if got.code != code {
		c.t.Fatalf("artifacts %v exited %d, want %d: %s%s", args, got.code, code, got.stdout, got.stderr)
	}
	var printed struct {
		Error map[string]any `json:"error"`
	}
	if err := json.Unmarshal([]byte(got.stdout), &printed); err != nil {
		c.t.Fatalf("artifacts %v printed no JSON error (%v): %s", args, err, got.stdout)
	}
	return printed.Error
}

func get(t *testing.T, address string) (int, []byte) {
	t.Helper()
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Get(address)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, _ := io.ReadAll(response.Body)
	return response.StatusCode, body
}

// api calls the preview's REST API with the key the command signs in with.
func api(t *testing.T, p *preview, method, path, body string) (int, []byte) {
	t.Helper()
	request, err := http.NewRequest(method, p.server+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+p.keys.Admin)
	request.Header.Set("Content-Type", "application/json")
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	data, _ := io.ReadAll(response.Body)
	return response.StatusCode, data
}

// savedDocuments is an artifact's shared saved data as list_state returns it, each document's data as the server wrote it.
func savedDocuments(t *testing.T, p *preview, id string) []map[string]json.RawMessage {
	t.Helper()
	status, body := api(t, p, http.MethodGet, "/api/v1/artifacts/"+id+"/state", "")
	var listed struct {
		Documents []map[string]json.RawMessage `json:"documents"`
	}
	if err := json.Unmarshal(body, &listed); status != http.StatusOK || err != nil {
		t.Fatalf("list_state answered %d: %s", status, body)
	}
	for _, document := range listed.Documents {
		for _, who := range []string{"created_by", "updated_by", "mine"} {
			delete(document, who)
		}
	}
	return listed.Documents
}

// listedDataFile is a data file as list_data_files lists it, without who wrote it.
type listedDataFile struct {
	Path      string `json:"path"`
	Bytes     int    `json:"bytes"`
	SHA256    string `json:"sha256"`
	Version   int    `json:"version"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
}

// dataFiles is an artifact's data files as list_data_files lists them.
func dataFiles(t *testing.T, p *preview, id string) []listedDataFile {
	t.Helper()
	status, body := api(t, p, http.MethodGet, "/api/v1/artifacts/"+id+"/data-files", "")
	var listed struct {
		Files []listedDataFile `json:"files"`
	}
	if err := json.Unmarshal(body, &listed); status != http.StatusOK || err != nil {
		t.Fatalf("list_data_files answered %d: %s", status, body)
	}
	return listed.Files
}

func countActions(actions []struct{ Action, Dir string }, action string) int {
	n := 0
	for _, done := range actions {
		if done.Action == action {
			n++
		}
	}
	return n
}

// post sends a form with no fields from the app's own pages, as a browser's button does.
func post(t *testing.T, address, origin string) int {
	t.Helper()
	request, err := http.NewRequest(http.MethodPost, address, strings.NewReader(""))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	request.Header.Set("Origin", origin)
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	response, err := client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	response.Body.Close()
	return response.StatusCode
}

func writeFiles(t *testing.T, dir string, files map[string][]byte) {
	t.Helper()
	for path, data := range files {
		target := filepath.Join(dir, filepath.FromSlash(path))
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(target, data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestEndToEnd(t *testing.T) {
	if os.Getenv("ARTIFACTS_E2E") == "" {
		t.Skip("set ARTIFACTS_E2E=1 to run the command against bun scripts/preview_server.ts")
	}
	p := startPreview(t)
	c := &runner{t: t, binary: buildCommand(t), config: t.TempDir()}
	work := t.TempDir()

	t.Run("signs in with a key read from stdin", func(t *testing.T) {
		if got := c.run(p.keys.Admin+"\n", "login", "--server", p.server, "--key"); got.code != 0 {
			t.Fatalf("login exited %d: %s", got.code, got.stderr)
		}
		var me struct {
			Auth   string `json:"auth"`
			Whoami struct {
				Email string `json:"email"`
				Scope string `json:"scope"`
			} `json:"whoami"`
		}
		c.ok(&me, "whoami")
		if me.Auth != "key" || me.Whoami.Email != "rowan@string.example" || me.Whoami.Scope != "write" {
			t.Fatalf("whoami %+v", me)
		}
	})

	// The acceptance path: publish, share with an expiry, pull and delete.
	blob := make([]byte, 4096)
	_, _ = rand.Read(blob)
	site := filepath.Join(work, "site")
	writeFiles(t, site, map[string][]byte{
		"index.html":      []byte(`<!doctype html><title>End to end</title><link rel="stylesheet" href="assets/site.css"><h1>v1</h1>`),
		"assets/site.css": []byte("h1{color:red}"),
		"assets/blob.bin": blob,
	})
	var published struct {
		ID         string `json:"id"`
		Title      string `json:"title"`
		Version    int    `json:"version"`
		Visibility string `json:"visibility"`
	}
	c.ok(&published, "publish", site)
	if published.Title != "End to end" || published.Version != 1 || published.Visibility != "private" {
		t.Fatalf("published %+v", published)
	}
	id := published.ID

	t.Run("publishes a version, and refuses one that would overwrite another", func(t *testing.T) {
		writeFiles(t, site, map[string][]byte{"index.html": []byte(`<!doctype html><title>End to end</title><h1>v2</h1>`)})
		c.ok(&published, "publish", site, "--id", id, "--expected-version", "1", "--message", "second")
		if published.Version != 2 {
			t.Fatalf("version %d", published.Version)
		}
		refused := c.fails(6, "publish", site, "--id", id, "--expected-version", "1")
		if refused["kind"] != "version_conflict" || refused["current_version"] != float64(2) {
			t.Fatalf("refused %v", refused)
		}
		var versions struct {
			Versions []struct {
				Version int    `json:"version"`
				Message string `json:"message"`
			} `json:"versions"`
		}
		c.ok(&versions, "versions", id)
		if len(versions.Versions) != 2 || versions.Versions[0].Message != "second" {
			t.Fatalf("versions %+v", versions)
		}
		var diff struct {
			Diff  string `json:"diff"`
			Files []struct {
				Path, Status string
			} `json:"files"`
		}
		c.ok(&diff, "diff", id)
		if !strings.Contains(diff.Diff, "-<!doctype html>") || !strings.Contains(diff.Diff, "<h1>v2</h1>") {
			t.Fatalf("diff %+v", diff)
		}
		var listed struct {
			Artifacts []struct{ ID string } `json:"artifacts"`
		}
		c.ok(&listed, "list", "--scope", "mine", "--all")
		if !strings.Contains(fmt.Sprint(listed.Artifacts), id) {
			t.Fatalf("%s is not listed: %+v", id, listed)
		}
	})

	var link struct {
		MadePublic bool   `json:"made_public"`
		PublicMode string `json:"public_mode"`
		Link       struct {
			ID        string `json:"id"`
			URL       string `json:"url"`
			ExpiresAt string `json:"expires_at"`
		} `json:"link"`
	}
	t.Run("shares through a link with an expiry, and a one-time link for a recipient", func(t *testing.T) {
		c.ok(&link, "share", id, "--expires", "1h")
		expires, err := time.Parse(time.RFC3339, link.Link.ExpiresAt)
		if err != nil || time.Until(expires) < 55*time.Minute || time.Until(expires) > 65*time.Minute {
			t.Fatalf("expires %q", link.Link.ExpiresAt)
		}
		if !link.MadePublic || link.PublicMode != "link" {
			t.Fatalf("share %+v", link)
		}
		if status, body := get(t, link.Link.URL); status != http.StatusOK || !strings.Contains(string(body), "End to end") {
			t.Fatalf("the link answered %d", status)
		}
		if status, _ := get(t, p.server+"/a/"+id); status != http.StatusFound {
			t.Fatalf("the address answered %d to someone signed out, not a sign-in redirect", status)
		}
		var once struct {
			Link struct {
				URL     string `json:"url"`
				Label   string `json:"label"`
				MaxUses int    `json:"max_uses"`
			} `json:"link"`
		}
		c.ok(&once, "share", id, "--label", "Acme", "--one-time")
		if once.Link.Label != "Acme" || once.Link.MaxUses != 1 || once.Link.URL == link.Link.URL {
			t.Fatalf("a one-time link %+v", once.Link)
		}
		// A link with a use limit shows a page to open it, and spends the use on the post that button sends.
		if status, body := get(t, once.Link.URL); status != http.StatusOK || !strings.Contains(string(body), "Open the shared page") {
			t.Fatalf("a one-time link answered %d", status)
		}
		if status := post(t, once.Link.URL, p.server); status != http.StatusSeeOther {
			t.Fatalf("spending a one-time link's use answered %d", status)
		}
		if status := post(t, once.Link.URL, p.server); status != http.StatusGone {
			t.Fatalf("a one-time link answered %d to a second browser", status)
		}
	})

	t.Run("pulls a past version byte for byte", func(t *testing.T) {
		out := filepath.Join(work, "pulled")
		var pulled struct {
			Version int                     `json:"version"`
			Files   []struct{ Path string } `json:"files"`
		}
		c.ok(&pulled, "pull", id+"@1", "--out", out)
		if pulled.Version != 1 || len(pulled.Files) != 3 {
			t.Fatalf("pulled %+v", pulled)
		}
		if got := readFile(t, filepath.Join(out, "assets", "blob.bin")); got != string(blob) {
			t.Fatal("the binary file came back changed")
		}
		if got := readFile(t, filepath.Join(out, "index.html")); !strings.Contains(got, "<h1>v1</h1>") {
			t.Fatalf("index.html %q", got)
		}
		if refused := c.fails(2, "pull", id, "--out", out); !strings.Contains(fmt.Sprint(refused["message"]), "--force") {
			t.Fatalf("pulled into a folder that is not empty: %v", refused)
		}
	})

	t.Run("pulls a page with its saved data and publishes both again", func(t *testing.T) {
		for path, body := range map[string]string{
			"votes/ana":   `{"data":{"z":1,"a":[2,3.5,null],"pick":"<soup> & bread"}}`,
			"notes/first": `{"data":"a note"}`,
		} {
			if status, answer := api(t, p, http.MethodPut, "/api/v1/artifacts/"+id+"/state/"+path, body); status != http.StatusOK {
				t.Fatalf("saving %s answered %d: %s", path, status, answer)
			}
		}
		if status, answer := api(t, p, http.MethodPatch, "/api/v1/artifacts/"+id, `{"state":{"read":"viewers","write":"org"}}`); status != http.StatusOK {
			t.Fatalf("turning saved state on answered %d: %s", status, answer)
		}
		// Two data files, one of them an image whose bytes are no text.
		chart := make([]byte, 256)
		for n := range chart {
			chart[n] = byte(n)
		}
		for path, body := range map[string]string{"data/latest.json": `{"sales":2}`, "data/chart.png": string(chart)} {
			if status, answer := api(t, p, http.MethodPut, "/api/v1/artifacts/"+id+"/data-files/"+path, body); status != http.StatusOK {
				t.Fatalf("writing %s answered %d: %s", path, status, answer)
			}
		}
		out := filepath.Join(work, "with-state")
		var pulled struct {
			State struct {
				Documents int    `json:"documents"`
				DataFiles int    `json:"data_files"`
				File      string `json:"file"`
			} `json:"state"`
		}
		c.ok(&pulled, "pull", id, "--out", out, "--state")
		if pulled.State.Documents != 2 || pulled.State.DataFiles != 2 || pulled.State.File != filepath.Join(out, ".artifacts", "state.json") {
			t.Fatalf("pulled %+v", pulled)
		}
		if kept := readFile(t, pulled.State.File); !strings.Contains(kept, `"pick": "<soup> & bread"`) || !strings.Contains(kept, `"path": "data/chart.png"`) {
			t.Fatalf("the saved data reads %s", kept)
		}

		type counts struct {
			Imported int `json:"imported"`
			Skipped  int `json:"skipped"`
		}
		var copied struct {
			ID          string `json:"id"`
			StateImport struct {
				counts
				DataFiles *counts `json:"data_files"`
			} `json:"state_import"`
		}
		c.ok(&copied, "publish", out, "--title", "With saved data", "--state")
		if copied.StateImport.counts != (counts{2, 0}) || copied.StateImport.DataFiles == nil || *copied.StateImport.DataFiles != (counts{2, 0}) {
			t.Fatalf("published %+v", copied)
		}
		if got, want := savedDocuments(t, p, copied.ID), savedDocuments(t, p, id); !reflect.DeepEqual(got, want) {
			t.Fatalf("the copy saved %s, not %s", got, want)
		}
		// Each data file comes back at its path with the same bytes, version and times.
		if got, want := dataFiles(t, p, copied.ID), dataFiles(t, p, id); len(got) != 2 || !reflect.DeepEqual(got, want) {
			t.Fatalf("the copy holds data files %+v, not %+v", got, want)
		}
		var read struct {
			State *struct {
				Read         string `json:"read"`
				Write        string `json:"write"`
				LocalStorage string `json:"local_storage"`
			} `json:"state"`
		}
		status, answer := api(t, p, http.MethodGet, "/api/v1/artifacts/"+copied.ID, "")
		if err := json.Unmarshal(answer, &read); status != http.StatusOK || err != nil || read.State == nil || *read.State != struct {
			Read         string `json:"read"`
			Write        string `json:"write"`
			LocalStorage string `json:"local_storage"`
		}{"viewers", "org", "private"} {
			t.Fatalf("the copy's saved state is not on as it was: %d %s", status, answer)
		}
		// The folder's own files are what was published: the saved data stays out of them.
		var files struct {
			Files []struct{ Path string } `json:"files"`
		}
		c.ok(&files, "pull", copied.ID, "--out", filepath.Join(work, "copy"))
		if len(files.Files) != 3 {
			t.Fatalf("the copy holds %+v", files.Files)
		}

		c.ok(&copied, "publish", out, "--id", copied.ID, "--state")
		if copied.StateImport.counts != (counts{0, 2}) || copied.StateImport.DataFiles == nil || *copied.StateImport.DataFiles != (counts{0, 2}) {
			t.Fatalf("publishing it again imported %+v", copied.StateImport)
		}
		if refused := c.fails(2, "publish", filepath.Join(work, "pulled"), "--state"); !strings.Contains(fmt.Sprint(refused["message"]), ".artifacts/state.json") {
			t.Fatalf("published a folder without saved data: %v", refused)
		}

		// The page publishes before its saved data goes, so a refusal of the data names the page it made.
		broken := filepath.Join(work, "broken")
		writeFiles(t, broken, map[string][]byte{
			"index.html":            []byte("<h1>Broken saved data</h1>"),
			".artifacts/state.json": []byte(`{"rules":null,"documents":[{"collection":"votes","id":"not an id","data":1}]}`),
		})
		refused := c.fails(1, "publish", broken, "--state")
		made, why, named := strings.Cut(fmt.Sprint(refused["message"]), ", but adding its saved data failed: ")
		made, published := strings.CutPrefix(made, "published ")
		if !named || !published || refused["kind"] != "bad_request" || !strings.HasPrefix(why, "documents[0]: id must be") {
			t.Fatalf("refused saved data reads %v", refused)
		}
		var page struct {
			ID string `json:"id"`
		}
		if status, answer := api(t, p, http.MethodGet, "/api/v1/artifacts/"+made, ""); status != http.StatusOK || json.Unmarshal(answer, &page) != nil || page.ID != made {
			t.Fatalf("the error names %q, which reads %d %s", made, status, answer)
		}
	})

	t.Run("opens, revokes the link, deletes and restores", func(t *testing.T) {
		var opened struct{ URL string }
		c.ok(&opened, "open", id, "--print")
		if opened.URL != p.server+"/a/"+id {
			t.Fatalf("open %q", opened.URL)
		}
		c.ok(nil, "revoke", id)
		if status, _ := get(t, link.Link.URL); status != http.StatusGone {
			t.Fatalf("a revoked link answered %d", status)
		}
		c.ok(nil, "delete", id)
		if refused := c.fails(5, "versions", id); refused["kind"] != "gone" {
			t.Fatalf("a deleted artifact: %v", refused)
		}
		c.ok(nil, "restore", id)
		c.ok(nil, "delete", id, "--purge")
		c.fails(5, "versions", id)
	})

	t.Run("exit statuses tell failures apart", func(t *testing.T) {
		if refused := c.fails(5, "versions", "art_missing"); refused["kind"] != "not_found" {
			t.Fatalf("missing: %v", refused)
		}
		c.fails(2, "publish")
		c.fails(2, "share", "not-an-id")
		agent := &runner{t: t, binary: c.binary, config: t.TempDir(), env: []string{"ARTIFACTS_URL=" + p.server, "ARTIFACTS_KEY=" + p.keys.Agent}}
		if refused := agent.fails(4, "delete", "art_anything"); !strings.Contains(fmt.Sprint(refused["message"]), "may not call delete_artifact") {
			t.Fatalf("forbidden: %v", refused)
		}
		stranger := &runner{t: t, binary: c.binary, config: t.TempDir(), env: []string{"ARTIFACTS_URL=" + p.server, "ARTIFACTS_KEY=sk_art_unknown"}}
		stranger.fails(3, "whoami")
		nobody := &runner{t: t, binary: c.binary, config: t.TempDir()}
		nobody.fails(3, "list")
	})

	t.Run("makes, lists and revokes keys", func(t *testing.T) {
		if refused := c.fails(4, "keys", "create", "x"); !strings.Contains(fmt.Sprint(refused["message"]), "create_key") {
			t.Fatalf("a key allowed every tool made a key: %v", refused)
		}
		c := &runner{t: t, binary: c.binary, config: t.TempDir(), env: []string{"ARTIFACTS_URL=" + p.server, "ARTIFACTS_KEY=" + p.keys.Maker}}
		var made struct {
			Secret string `json:"secret"`
			Key    struct {
				ID           string `json:"id"`
				Scope        string `json:"scope"`
				Restrictions struct {
					Tools []string `json:"tools"`
				} `json:"restrictions"`
			} `json:"key"`
		}
		c.ok(&made, "keys", "create", "ci", "--write", "--expires", "7d", "--tools", "publish_artifact,whoami")
		// whoami needs no naming, since every key may call it.
		if !strings.HasPrefix(made.Secret, "sk_art_") || made.Key.Scope != "write" || !reflect.DeepEqual(made.Key.Restrictions.Tools, []string{"publish_artifact"}) {
			t.Fatalf("made %+v", made)
		}
		var keys struct {
			Keys []struct{ ID string } `json:"keys"`
		}
		c.ok(&keys, "keys", "list")
		if !strings.Contains(fmt.Sprint(keys.Keys), made.Key.ID) {
			t.Fatalf("keys %+v", keys)
		}
		ci := &runner{t: t, binary: c.binary, config: t.TempDir(), env: []string{"ARTIFACTS_URL=" + p.server, "ARTIFACTS_KEY=" + made.Secret}}
		ci.ok(nil, "whoami")
		ci.fails(4, "list")
		c.ok(nil, "keys", "revoke", made.Key.ID)
		ci.fails(3, "whoami")
	})

	t.Run("syncs two folders with a project both ways, pages and knowledge entries, and stops at a conflict", func(t *testing.T) {
		var project struct{ ID, Path string }
		c.ok(&project, "projects", "create", "End to end sync")
		here, there := filepath.Join(work, "here"), filepath.Join(work, "there")
		writeFiles(t, here, map[string][]byte{"notes/index.html": []byte("<title>Notes</title><p>one</p>"), "notes/data.csv": []byte("a,b\n1,2\n")})
		type syncResult struct {
			Actions []struct {
				Action, Dir string
			} `json:"actions"`
			Conflicts int `json:"conflicts"`
		}
		var synced syncResult
		c.ok(&synced, "sync", here, "--project", project.Path)
		if len(synced.Actions) != 1 || synced.Actions[0].Action != "created" {
			t.Fatalf("first sync %+v", synced)
		}
		c.ok(&synced, "sync", there, "--project", project.ID)
		if len(synced.Actions) != 1 || synced.Actions[0].Action != "pulled" || readFile(t, filepath.Join(there, "notes", "data.csv")) != "a,b\n1,2\n" {
			t.Fatalf("second folder %+v", synced)
		}
		writeFiles(t, filepath.Join(there, "notes"), map[string][]byte{"index.html": []byte("<title>Notes</title><p>two</p>")})
		c.ok(&synced, "sync", there)
		unchanged, long := filepath.Join(here, "notes", "data.csv"), time.Date(2001, 1, 1, 0, 0, 0, 0, time.UTC)
		if err := os.Chtimes(unchanged, long, long); err != nil {
			t.Fatal(err)
		}
		c.ok(&synced, "sync", here)
		if synced.Actions[0].Action != "pulled" || !strings.Contains(readFile(t, filepath.Join(here, "notes", "index.html")), "two") {
			t.Fatalf("an edit did not come back: %+v", synced)
		}
		if info, err := os.Stat(unchanged); err != nil || !info.ModTime().Equal(long) {
			t.Fatalf("a pull wrote a file that had not changed: %v", err)
		}
		writeFiles(t, filepath.Join(here, "notes"), map[string][]byte{"index.html": []byte("<title>Notes</title><p>three here</p>")})
		writeFiles(t, filepath.Join(there, "notes"), map[string][]byte{"index.html": []byte("<title>Notes</title><p>three there</p>")})
		c.ok(nil, "sync", here)
		got := c.run("", "sync", there, "--json")
		if got.code != 6 || json.Unmarshal([]byte(got.stdout), &synced) != nil || synced.Conflicts != 1 {
			t.Fatalf("a conflict exited %d: %s", got.code, got.stdout)
		}
		if !strings.Contains(readFile(t, filepath.Join(there, "notes", "index.html")), "three there") {
			t.Fatal("a conflict overwrote the folder")
		}
		c.ok(&synced, "sync", there, "--prefer", "remote")
		if !strings.Contains(readFile(t, filepath.Join(there, "notes", "index.html")), "three here") {
			t.Fatal("--prefer remote did not take the server's version")
		}
		backups, _ := filepath.Glob(filepath.Join(there, ".artifacts", "backup", "*", "notes", "index.html"))
		if len(backups) != 1 || !strings.Contains(readFile(t, backups[0]), "three there") {
			t.Fatalf("the replaced version was not kept: %v", backups)
		}

		// A Markdown or JSON file at the top is a knowledge entry, kept in step the same way.
		decisions := "# Decisions\n\n- Ship the command\n"
		writeFiles(t, here, map[string][]byte{"Decisions.md": []byte(decisions), "owners.json": []byte(`{"feeds": "Ana"}`)})
		c.ok(&synced, "sync", here)
		if created := countActions(synced.Actions, "created"); created != 2 {
			t.Fatalf("entries made: %+v", synced)
		}
		var listing struct {
			Artifacts []struct {
				Title string
				Entry *struct{ Format string } `json:"entry"`
			} `json:"artifacts"`
		}
		c.ok(&listing, "list", "--project", project.ID)
		formats := map[string]string{}
		for _, listed := range listing.Artifacts {
			if listed.Entry != nil {
				formats[listed.Title] = listed.Entry.Format
			}
		}
		if formats["Decisions"] != "markdown" || formats["owners"] != "json" {
			t.Fatalf("entries listed %v", formats)
		}
		c.ok(&synced, "sync", there)
		var owners map[string]string
		if readFile(t, filepath.Join(there, "Decisions.md")) != decisions || json.Unmarshal([]byte(readFile(t, filepath.Join(there, "owners.json"))), &owners) != nil || owners["feeds"] != "Ana" {
			t.Fatalf("entries did not come down: %+v", synced)
		}
		writeFiles(t, there, map[string][]byte{"Decisions.md": []byte(decisions + "- Sync entries\n")})
		c.ok(&synced, "sync", there)
		if countActions(synced.Actions, "pushed") != 1 {
			t.Fatalf("an edited entry was not written: %+v", synced)
		}
		c.ok(&synced, "sync", here)
		if countActions(synced.Actions, "pulled") != 1 || !strings.HasSuffix(readFile(t, filepath.Join(here, "Decisions.md")), "- Sync entries\n") {
			t.Fatalf("an entry's edit did not come back: %+v", synced)
		}
		c.ok(&synced, "sync", here)
		if len(synced.Actions) != 0 {
			t.Fatalf("a folder in step synced again: %+v", synced)
		}
	})

	t.Run("signs in in the browser, and signing out ends the connection", func(t *testing.T) {
		web := &runner{t: t, binary: c.binary, config: c.config}
		signIn(t, web, p.server)
		var me struct {
			Auth   string                 `json:"auth"`
			Whoami struct{ Email string } `json:"whoami"`
		}
		web.ok(&me, "whoami", "--profile", "web")
		if me.Auth != "browser" || me.Whoami.Email != "rowan@string.example" {
			t.Fatalf("whoami %+v", me)
		}
		page := filepath.Join(work, "web.html")
		writeFiles(t, work, map[string][]byte{"web.html": []byte("<title>From the browser sign-in</title>")})
		web.ok(nil, "publish", page, "--profile", "web")

		// An access token about to run out is renewed before the command, and the new pair is saved.
		configFile := filepath.Join(c.config, "config.json")
		var saved map[string]any
		_ = json.Unmarshal([]byte(readFile(t, configFile)), &saved)
		oauth := saved["profiles"].(map[string]any)["web"].(map[string]any)["oauth"].(map[string]any)
		before := oauth["refresh_token"]
		oauth["expires_at"] = time.Now().Add(-time.Minute).UTC().Format(time.RFC3339)
		raw, _ := json.Marshal(saved)
		writeFiles(t, c.config, map[string][]byte{"config.json": raw})
		web.ok(nil, "whoami", "--profile", "web")
		_ = json.Unmarshal([]byte(readFile(t, configFile)), &saved)
		if after := saved["profiles"].(map[string]any)["web"].(map[string]any)["oauth"].(map[string]any)["refresh_token"]; after == before {
			t.Fatal("the refresh token was not renewed and saved")
		}

		var out struct{ Revoked bool }
		web.ok(&out, "logout", "--profile", "web")
		if !out.Revoked {
			t.Fatal("logout did not end the connection")
		}
		web.fails(3, "whoami", "--profile", "web")
		var keys struct {
			Keys []struct {
				Kind      string  `json:"kind"`
				RevokedAt *string `json:"revoked_at"`
			} `json:"keys"`
		}
		c.ok(&keys, "keys", "list", "--all")
		ended := false
		for _, key := range keys.Keys {
			ended = ended || (key.Kind == "oauth" && key.RevokedAt != nil)
		}
		if !ended {
			t.Fatalf("no revoked connection in %+v", keys)
		}
	})
}

var signInAddress = regexp.MustCompile(`https?://\S+/oauth/authorize\?\S+`)
var hiddenInput = regexp.MustCompile(`<input type="hidden" name="([^"]+)" value="([^"]*)">`)
var toolBox = regexp.MustCompile(`<input type="checkbox" name="tool" value="([a-z_]+)"`)

// signIn runs artifacts login and does what a person does in the browser: signs in through the preview's stand-in
// for its login provider, and allows a connection that acts as them, with every tool and no visibility cap.
func signIn(t *testing.T, c *runner, server string) {
	t.Helper()
	command := exec.Command(c.binary, "login", "--server", server, "--profile", "web", "--no-browser")
	command.Env = append(os.Environ(), "ARTIFACTS_CONFIG_DIR="+c.config, "ARTIFACTS_KEY=", "ARTIFACTS_URL=")
	stderr, err := command.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}
	var stdout bytes.Buffer
	command.Stdout = &stdout
	if err := command.Start(); err != nil {
		t.Fatal(err)
	}
	addresses := make(chan string, 1)
	go func() {
		lines := bufio.NewScanner(stderr)
		for lines.Scan() {
			if found := signInAddress.FindString(lines.Text()); found != "" {
				addresses <- found
			}
		}
	}()
	var authorize string
	select {
	case authorize = <-addresses:
	case <-time.After(30 * time.Second):
		_ = command.Process.Kill()
		t.Fatal("artifacts login printed no sign-in address")
	}

	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	cookie := ""
	send := func(method, address string, form url.Values) *http.Response {
		t.Helper()
		var body io.Reader
		if form != nil {
			body = strings.NewReader(form.Encode())
		}
		request, err := http.NewRequest(method, address, body)
		if err != nil {
			t.Fatal(err)
		}
		if form != nil {
			request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
			request.Header.Set("Origin", server)
		}
		if cookie != "" {
			request.Header.Set("Cookie", cookie)
		}
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		return response
	}
	signedOut := send(http.MethodGet, authorize, nil)
	signedOut.Body.Close()
	login, err := url.Parse(signedOut.Header.Get("Location"))
	if err != nil || login.Path != "/auth/login" {
		t.Fatalf("a signed-out consent page went to %q", signedOut.Header.Get("Location"))
	}
	session := send(http.MethodGet, server+"/__preview/login?return="+url.QueryEscape(login.Query().Get("return")), nil)
	session.Body.Close()
	cookie = strings.SplitN(session.Header.Get("Set-Cookie"), ";", 2)[0]
	consent := send(http.MethodGet, server+session.Header.Get("Location"), nil)
	page, _ := io.ReadAll(consent.Body)
	consent.Body.Close()
	if consent.StatusCode != http.StatusOK {
		t.Fatalf("the consent page answered %d: %s", consent.StatusCode, page)
	}
	form := url.Values{"acts_as": {"me"}, "access": {"write"}, "tools_offered": {"1"}, "max_visibility": {"public"}, "expires_days": {"90"}, "decision": {"allow"}}
	for _, field := range hiddenInput.FindAllStringSubmatch(string(page), -1) {
		form.Add(field[1], strings.ReplaceAll(field[2], "&amp;", "&"))
	}
	for _, tool := range toolBox.FindAllStringSubmatch(string(page), -1) {
		form.Add("tool", tool[1])
	}
	allowed := send(http.MethodPost, server+"/oauth/authorize", form)
	allowed.Body.Close()
	back := allowed.Header.Get("Location")
	if !strings.HasPrefix(back, "http://127.0.0.1:") {
		t.Fatalf("allowing answered %d and went to %q", allowed.StatusCode, back)
	}
	returned := send(http.MethodGet, back, nil)
	returned.Body.Close()
	if err := command.Wait(); err != nil {
		t.Fatalf("artifacts login: %v: %s", err, stdout.String())
	}
	if !strings.Contains(stdout.String(), "Signed in to "+server) {
		t.Fatalf("login said %q", stdout.String())
	}
}
