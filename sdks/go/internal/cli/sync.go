package cli

import (
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	artifacts "github.com/usestring/string-artifacts/sdks/go"
	"github.com/usestring/string-artifacts/sdks/go/internal/tree"
)

// A synced folder keeps what it last agreed with the server in .artifacts/sync.json: for each artifact, where it is
// here, the version it is pinned at and the sha256 of each of its files then. A page is a folder of its files, and a
// knowledge entry one Markdown or JSON file at the top. A side changed when it differs from the pin. A change on one
// side goes to the other, a publish naming the pinned version as expected_version, so an edit made meanwhile is a
// conflict rather than overwritten; a change on both sides is a conflict the person settles.
const (
	syncDir   = ".artifacts"
	syncState = "sync.json"
	syncLock  = "sync.lock"
)

type syncFile struct {
	Server    string          `json:"server"`
	ProjectID string          `json:"project_id"`
	Project   string          `json:"project"`
	Artifacts map[string]*pin `json:"artifacts"`
}

type pin struct {
	// Dir is a page's folder, or an entry's file.
	Dir     string `json:"dir"`
	Title   string `json:"title"`
	Version int    `json:"version"`
	// Files is each file's sha256 by its path in Dir; an entry's one file is "".
	Files map[string]string `json:"files"`
	// Entry is an entry's format; empty for a page.
	Entry artifacts.EntryFormat `json:"entry,omitempty"`
	// Pending is the review a new artifact made here waits on: it has no version until a person approves it.
	Pending *pending `json:"pending,omitempty"`
	// Untracked is an artifact that left the project, or that the caller can no longer open: its place here stays as
	// it is and is not published again, until the artifact is back or the place is gone.
	Untracked bool `json:"untracked,omitempty"`
}

type pending struct {
	ID  string `json:"id"`
	URL string `json:"url"`
}

// entryFormats are the knowledge entries a file at the top of a synced folder holds, by its extension.
var entryFormats = map[string]artifacts.EntryFormat{".md": artifacts.EntryFormatMarkdown, ".json": artifacts.EntryFormatJSON}

// sourceFiles are where an entry's versions keep its content; their other file, its page, is made from it.
var sourceFiles = map[artifacts.EntryFormat]string{artifacts.EntryFormatMarkdown: "entry.md", artifacts.EntryFormatJSON: "entry.json"}

// pathHere is where a file of a version goes in the artifact's place here, and whether it goes at all: an entry
// keeps only its source, as the file the pin names.
func (p *pin) pathHere(path string) (string, bool) {
	if p.Entry == "" {
		return path, true
	}
	return "", path == sourceFiles[p.Entry]
}

// hidden reports whether a path has a part starting with a dot, which publishing a folder leaves out.
func hidden(path string) bool { return strings.HasPrefix(path, ".") || strings.Contains(path, "/.") }

// isEntry reports whether files are the scan of an entry's file rather than of a folder.
func isEntry(files map[string]string) bool {
	_, ok := files[""]
	return ok
}

// syncAction is one thing sync did, or with --dry-run would do.
type syncAction struct {
	Action string `json:"action"`
	ID     string `json:"id,omitempty"`
	Dir    string `json:"dir,omitempty"`
	Title  string `json:"title,omitempty"`
	From   int    `json:"from_version,omitempty"`
	To     int    `json:"to_version,omitempty"`
	Reason string `json:"reason,omitempty"`
	// Warnings are the secrets the server found in what was sent.
	Warnings []artifacts.SecretFinding `json:"warnings,omitempty"`
}

type syncRun struct {
	a      *app
	client *artifacts.Client
	root   string
	state  *syncFile
	dryRun bool
	prefer string
	vis    artifacts.Visibility
	done   []syncAction
	same   int
}

func digest(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func hashFile(path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return "", err
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

// scan is the sha256 of every file publishing dir would send.
func scan(dir string) (map[string]string, error) {
	files := map[string]string{}
	err := tree.Walk(dir, func(path, rel string, _ fs.DirEntry) error {
		sum, err := hashFile(path)
		files[rel] = sum
		return err
	})
	return files, err
}

// sent is the sha256 of each file a publish sent, decoded as the server stores it.
func sent(files []artifacts.UploadFile) (map[string]string, error) {
	sums := map[string]string{}
	for _, file := range files {
		data := []byte(file.Content)
		if file.Encoding == artifacts.FileEncodingBase64 {
			decoded, err := base64.StdEncoding.DecodeString(file.Content)
			if err != nil {
				return nil, err
			}
			data = decoded
		}
		sums[file.Path] = digest(data)
	}
	return sums, nil
}

func (r *syncRun) statePath() string { return filepath.Join(r.root, syncDir, syncState) }

func (r *syncRun) save() error {
	if r.dryRun {
		return nil
	}
	return writeJSON(r.statePath(), r.state)
}

func (r *syncRun) record(action syncAction) error {
	r.done = append(r.done, action)
	return r.save()
}

func (a *app) sync(args []string) error {
	fs := a.flags("sync", "<dir> --project P [flags]", "Sync a folder with a project both ways: each page filed in the project is a folder of its files, and each knowledge entry a Markdown or JSON file")
	project := fs.String("project", "", "the project, by id or path; needed the first time, then kept in <dir>/.artifacts/sync.json")
	dryRun := fs.Bool("dry-run", false, "say what would change without changing anything")
	prefer := fs.String("prefer", "", "settle conflicts: local publishes what is here over the server's, remote replaces what is here (kept in .artifacts/backup)")
	visibility := fs.String("visibility", "private", "who can open the pages and entries new folders and files make: private, org or public")
	rest, err := parse(fs, args, 1, 1, "one folder")
	if err != nil {
		return err
	}
	if *prefer != "" && *prefer != "local" && *prefer != "remote" {
		return usagef("--prefer is local or remote, not %q", *prefer)
	}
	vis, err := visibilityOf(*visibility)
	if err != nil {
		return err
	}
	s, err := a.connect()
	if err != nil {
		return err
	}
	r := &syncRun{a: a, client: s.client, root: rest[0], dryRun: *dryRun, prefer: *prefer, vis: vis, done: []syncAction{}}
	if err := os.MkdirAll(filepath.Join(r.root, syncDir), 0o755); err != nil {
		return err
	}
	unlock, err := takeLock(filepath.Join(r.root, syncDir, syncLock))
	if err != nil {
		return err
	}
	defer unlock()
	if err := r.load(s.server, *project); err != nil {
		return err
	}
	if err := r.run(); err != nil {
		return err
	}
	counts := map[string]int{}
	for _, action := range r.done {
		counts[action.Action]++
	}
	result := map[string]any{"dir": r.root, "project": map[string]string{"id": r.state.ProjectID, "path": r.state.Project}, "dry_run": r.dryRun, "actions": r.done, "unchanged": r.same, "conflicts": counts["conflict"], "failed": counts["failed"]}
	if err := a.print(result, r.report); err != nil {
		return err
	}
	switch {
	case counts["conflict"] > 0:
		return reported{fmt.Sprintf("%d conflicts; nothing was overwritten. Settle them with --prefer local or --prefer remote.", counts["conflict"]), exitConflict, "conflict"}
	case counts["failed"] > 0:
		return reported{fmt.Sprintf("%d artifacts did not sync; the rest did.", counts["failed"]), exitFailure, "failed"}
	}
	return nil
}

// failed records what went wrong with one artifact, a refusal or something this file system cannot hold, and carries
// on with the rest. A stopped run, an ended sign-in, a lost connection and a busy or failing server stop it.
func (r *syncRun) failed(base syncAction, err error) error {
	var refused *artifacts.Error
	known := errors.As(err, &refused)
	switch {
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded), errors.Is(err, artifacts.ErrUnauthorized),
		errors.Is(err, artifacts.ErrConnection), errors.Is(err, artifacts.ErrRateLimited):
		return err
	// A server waiting on a migration refuses only what needs it, such as knowledge entries.
	case errors.Is(err, artifacts.ErrServer) && !(known && refused.Code == "not_enabled"):
		return err
	case known:
		return r.notSent(base, refused.Message)
	}
	return r.notSent(base, err.Error())
}

// skip records something sync leaves alone, and why.
func (r *syncRun) skip(base syncAction, reason string) error {
	base.Action, base.Reason = "skipped", reason
	r.done = append(r.done, base)
	return nil
}

// notSent records something that did not sync, and why, and carries on with the rest.
func (r *syncRun) notSent(base syncAction, reason string) error {
	base.Action, base.Reason = "failed", reason
	r.done = append(r.done, base)
	return nil
}

// held records a change that waits for a person's review at url. A change to a page or entry is sent again by the
// next sync, in place of the one waiting, until someone decides.
func (r *syncRun) held(base syncAction, url string) error {
	base.Action, base.Reason = "held", "waiting for review at "+url
	r.done = append(r.done, base)
	return nil
}

// raced records a publish refused because the artifact moved on while this sync ran.
func (r *syncRun) raced(base syncAction) error {
	base.Action, base.From, base.Reason = "conflict", 0, "published there while this sync ran; sync again"
	r.done = append(r.done, base)
	return nil
}

func (r *syncRun) report(w io.Writer) {
	verb := map[string]string{"pulled": "pulled", "pushed": "pushed", "created": "created", "held": "held", "deleted_here": "deleted here", "deleted_there": "deleted there", "untracked": "stopped syncing", "conflict": "conflict", "skipped": "skipped", "failed": "failed"}
	if r.dryRun {
		fmt.Fprintln(w, "Would do:")
	}
	for _, action := range r.done {
		line := fmt.Sprintf("%-15s %s", verb[action.Action], cmp.Or(action.Dir, action.Title))
		if action.To != 0 {
			if action.From != 0 {
				line += fmt.Sprintf("  v%d → v%d", action.From, action.To)
			} else {
				line += fmt.Sprintf("  v%d", action.To)
			}
		}
		if action.Reason != "" {
			line += ": " + action.Reason
		}
		fmt.Fprintln(w, line)
		for _, warning := range action.Warnings {
			fmt.Fprintf(w, "  warning: %s line %d looks like a %s (%s); remove it and rotate it\n", warning.Path, warning.Line, warning.Kind, warning.Masked)
		}
	}
	fmt.Fprintf(w, "%d unchanged, with %s on %s.\n", r.same, r.state.Project, r.client.BaseURL())
}

// load reads the folder's pins, or starts them for the project named the first time.
func (r *syncRun) load(server, project string) error {
	raw, err := os.ReadFile(r.statePath())
	switch {
	case err == nil:
		r.state = &syncFile{}
		if err := json.Unmarshal(raw, r.state); err != nil {
			return fmt.Errorf("%s is not valid JSON: %w", r.statePath(), err)
		}
		if r.state.Server != server {
			return usagef("%s syncs with %s; use the profile for that server", r.root, r.state.Server)
		}
		if project != "" && project != r.state.ProjectID && strings.Trim(project, "/") != r.state.Project {
			found, err := r.a.findProject(r.client, project)
			if err != nil {
				return err
			}
			if found.ID != r.state.ProjectID {
				return usagef("%s syncs with project %s; sync another folder with %s", r.root, r.state.Project, found.Path)
			}
		}
		if r.state.Artifacts == nil {
			r.state.Artifacts = map[string]*pin{}
		}
		return nil
	case !errors.Is(err, fs.ErrNotExist):
		return err
	case project == "":
		return usagef("name the project the first time: artifacts sync %s --project P", r.root)
	}
	found, err := r.a.findProject(r.client, project)
	if err != nil {
		return err
	}
	r.state = &syncFile{Server: server, ProjectID: found.ID, Project: found.Path, Artifacts: map[string]*pin{}}
	return r.save()
}

func (r *syncRun) run() error {
	remote := map[string]artifacts.ListedArtifact{}
	children := false
	for listed, err := range r.client.Artifacts(r.a.ctx, artifacts.ListArtifactsParams{ProjectID: r.state.ProjectID, IncludeChildren: &children, Limit: 100}) {
		if err != nil {
			return err
		}
		remote[listed.ID] = listed
	}
	entries, err := os.ReadDir(r.root)
	if err != nil {
		return err
	}
	local := map[string]map[string]string{}
	// taken is every name at the top, links and files sync leaves alone included, so a new place is never one of them.
	taken := map[string]bool{}
	for _, entry := range entries {
		name := entry.Name()
		taken[name] = true
		switch {
		case strings.HasPrefix(name, "."):
			continue
		case entry.IsDir():
			local[name], err = scan(filepath.Join(r.root, name))
		case entry.Type().IsRegular() && entryFormats[strings.ToLower(filepath.Ext(name))] != "":
			var sum string
			sum, err = hashFile(filepath.Join(r.root, name))
			local[name] = map[string]string{"": sum}
		}
		if err != nil {
			return err
		}
	}
	// pinned and seen are the places and the artifacts sync.json held when the run began.
	pinned, seen := map[string]bool{}, map[string]bool{}
	for _, id := range slices.Sorted(maps.Keys(r.state.Artifacts)) {
		p := r.state.Artifacts[id]
		pinned[p.Dir], seen[id], taken[p.Dir] = true, true, true
		listed, there := remote[id]
		files, here := local[p.Dir]
		if err := r.tracked(id, p, listed, there, files, here); err != nil {
			return err
		}
	}
	for _, id := range slices.Sorted(maps.Keys(remote)) {
		if seen[id] {
			continue
		}
		listed := remote[id]
		var format artifacts.EntryFormat
		if listed.Entry != nil {
			if format = listed.Entry.Format; sourceFiles[format] == "" {
				_ = r.skip(syncAction{ID: id, Title: listed.Title}, fmt.Sprintf("a knowledge entry in %s, which sync does not know", format))
				continue
			}
		}
		place := placeFor(listed, format, taken)
		pinned[place], taken[place] = true, true
		if err := r.pull(id, &pin{Dir: place, Title: listed.Title, Files: map[string]string{}, Entry: format}, listed.Version, syncAction{ID: id, Dir: place, Title: listed.Title}, nil, nil); err != nil {
			return err
		}
	}
	for _, name := range slices.Sorted(maps.Keys(local)) {
		if pinned[name] {
			continue
		}
		if err := r.create(name, local[name]); err != nil {
			return err
		}
	}
	return nil
}

// unsafeName is what file systems refuse in a file's name, or read as a path.
var unsafeName = regexp.MustCompile(`[<>:"/\\|?*\x00-\x1f]+`)

// placeFor is where an artifact new here goes: a page's folder, its title as a slug, or an entry's file, its title as
// it is, since notes link to each other by file name. A name already taken, in any case, gets the artifact's id.
func placeFor(listed artifacts.ListedArtifact, format artifacts.EntryFormat, taken map[string]bool) string {
	name, ext := slug(listed.Title), ""
	if format != "" {
		name = strings.Trim(unsafeName.ReplaceAllString(listed.Title, "-"), " .-")
		if utf8.RuneCountInString(name) > 100 {
			name = strings.TrimRight(string([]rune(name)[:100]), " .-")
		}
		for extension, known := range entryFormats {
			if known == format {
				ext = extension
			}
		}
	}
	if name == "" || reservedName.MatchString(name) {
		return listed.ID + ext
	}
	for existing := range taken {
		if strings.EqualFold(existing, name+ext) {
			return name + "-" + strings.TrimPrefix(listed.ID, "art_") + ext
		}
	}
	return name + ext
}

func (r *syncRun) tracked(id string, p *pin, listed artifacts.ListedArtifact, there bool, files map[string]string, here bool) error {
	base := syncAction{ID: id, Dir: p.Dir, Title: p.Title}
	if p.Untracked {
		switch {
		case there:
			p.Untracked = false
		case here:
			return nil
		default:
			delete(r.state.Artifacts, id)
			return r.save()
		}
	}
	if p.Pending != nil && !there {
		review, err := r.client.GetReviewRequest(r.a.ctx, p.Pending.ID)
		if err == nil && (review.Status == "rejected" || review.Status == "superseded") {
			// Turned down, it never came to be: what is here is new again, and the next sync sends it afresh.
			if !r.dryRun {
				delete(r.state.Artifacts, id)
			}
			base.Action, base.Reason = "untracked", "its review was "+review.Status+"; the next sync sends it again"
			return r.record(base)
		}
		return r.held(base, p.Pending.URL)
	}
	changedHere := here && !maps.Equal(files, p.Files)
	switch {
	case there && here && listed.Version == p.Version && !changedHere:
		r.same++
		return nil
	case there && here && listed.Version == p.Version:
		return r.push(id, p, p.Version, base)
	case there && here && !changedHere:
		return r.pull(id, p, listed.Version, base, files, nil)
	case there && here:
		return r.both(id, p, listed, files, base)
	case there:
		if listed.Version == p.Version {
			return r.deleteThere(id, base)
		}
		return r.conflict(base, fmt.Sprintf("deleted here, and v%d published there since v%d", listed.Version, p.Version), func() error {
			if r.prefer == "local" {
				return r.deleteThere(id, base)
			}
			return r.pull(id, p, listed.Version, base, nil, nil)
		})
	case here:
		return r.goneThere(id, p, files, base)
	}
	delete(r.state.Artifacts, id)
	return r.record(syncAction{Action: "untracked", ID: id, Dir: p.Dir, Title: p.Title, Reason: "gone from both sides"})
}

// conflict settles a conflict as --prefer says, or records it and changes nothing.
func (r *syncRun) conflict(base syncAction, reason string, settle func() error) error {
	if r.prefer == "" {
		base.Action, base.Reason = "conflict", reason
		r.done = append(r.done, base)
		return nil
	}
	return settle()
}

// both settles a place here and an artifact that both changed since the pin: alike, they need only a new pin.
func (r *syncRun) both(id string, p *pin, listed artifacts.ListedArtifact, files map[string]string, base syncAction) error {
	link, err := r.client.DownloadArtifact(r.a.ctx, id, listed.Version)
	if err == nil {
		theirs, complete := map[string]string{}, true
		for _, file := range link.Files {
			path, ok := p.pathHere(file.Path)
			switch {
			case !ok:
			case file.SHA256 == nil:
				complete = false
			default:
				theirs[path] = *file.SHA256
			}
		}
		if complete && maps.Equal(theirs, files) {
			base.Action, base.From, base.To, base.Reason = "pulled", p.Version, listed.Version, "both sides made the same change"
			if !r.dryRun {
				r.state.Artifacts[id] = &pin{Dir: p.Dir, Title: listed.Title, Version: listed.Version, Files: files, Entry: p.Entry}
			}
			return r.record(base)
		}
	}
	return r.conflict(base, fmt.Sprintf("changed here, and v%d published there since v%d", listed.Version, p.Version), func() error {
		if r.prefer == "local" {
			return r.push(id, p, listed.Version, base)
		}
		return r.pull(id, p, listed.Version, base, files, link)
	})
}

// goneThere is a pinned artifact the project no longer lists: deleted, moved elsewhere, or no longer the caller's to
// see. Only a deletion deletes it here, and only while it is as it was pinned.
func (r *syncRun) goneThere(id string, p *pin, files map[string]string, base syncAction) error {
	_, err := r.client.ListVersions(r.a.ctx, id)
	switch {
	case errors.Is(err, artifacts.ErrGone):
		if maps.Equal(files, p.Files) {
			return r.deleteHere(id, p, base, files)
		}
		return r.conflict(base, "changed here, and deleted there", func() error {
			if r.prefer == "local" {
				delete(r.state.Artifacts, id)
				return r.publishNew(p.Dir, base.Title, p.Entry)
			}
			return r.deleteHere(id, p, base, files)
		})
	case err == nil || errors.Is(err, artifacts.ErrNotFound):
		reason := "moved out of the project; what is here stays as it is"
		if err != nil {
			reason = "no longer one you can open; what is here stays as it is"
		}
		if !r.dryRun {
			p.Untracked = true
		}
		base.Action, base.Reason = "untracked", reason
		return r.record(base)
	}
	return err
}

// pull brings a version's files to the artifact's place here, which holds have: it downloads only the files that
// differ, through link when the caller has one, and removes the ones the version lacks. A place that is not as it was
// pinned has its changes kept in .artifacts/backup first.
func (r *syncRun) pull(id string, p *pin, version int, base syncAction, have map[string]string, link *artifacts.DownloadLink) error {
	base.Action, base.From, base.To = "pulled", p.Version, version
	if r.dryRun {
		return r.record(base)
	}
	var v *remote
	var err error
	if link != nil {
		v, err = linked(link)
	} else {
		v, err = r.a.locate(r.client, id, version)
	}
	if err != nil {
		return r.failed(base, err)
	}
	if info, err := os.Lstat(filepath.Join(r.root, p.Dir)); err == nil && info.Mode()&fs.ModeSymlink != 0 {
		return r.notSent(base, p.Dir+" is a link, and sync writes through none")
	}
	for _, file := range v.files {
		if hidden(file.Path) {
			return r.skip(base, file.Path+" starts with a dot, which sync leaves out, so its next push would drop it")
		}
	}
	files := map[string]string{}
	var want []artifacts.FileEntry
	for _, file := range v.files {
		path, ok := p.pathHere(file.Path)
		switch {
		case !ok:
		case file.SHA256 != nil && have[path] == *file.SHA256:
			files[path] = *file.SHA256
		default:
			want = append(want, file)
		}
	}
	fetched, err := r.a.fetch(r.client, v, want)
	if err != nil {
		return r.failed(base, err)
	}
	data := map[string][]byte{}
	for source, content := range fetched {
		path, _ := p.pathHere(source)
		data[path], files[path] = content, digest(content)
	}
	if !maps.Equal(have, p.Files) {
		if err := r.backup(p.Dir, have); err != nil {
			return r.failed(base, err)
		}
	}
	dir := filepath.Join(r.root, p.Dir)
	for path := range have {
		if _, kept := files[path]; !kept {
			if err := os.Remove(filepath.Join(dir, filepath.FromSlash(path))); err != nil && !errors.Is(err, fs.ErrNotExist) {
				return r.failed(base, err)
			}
		}
	}
	removeEmpty(dir)
	if err := write(dir, data); err != nil {
		return r.failed(base, err)
	}
	r.state.Artifacts[id] = &pin{Dir: p.Dir, Title: v.title, Version: v.version, Files: files, Entry: p.Entry}
	base.Title, base.To = v.title, v.version
	return r.record(base)
}

// push publishes what is here as the next version, refused unless the artifact is still at expected.
func (r *syncRun) push(id string, p *pin, expected int, base syncAction) error {
	base.Action, base.From = "pushed", p.Version
	if r.dryRun {
		base.To = expected + 1
		return r.record(base)
	}
	var published *artifacts.PublishResult
	var sums map[string]string
	if p.Entry != "" {
		content, sum, err := r.entryContent(p.Dir, p.Entry)
		if err != nil {
			return r.notSent(base, err.Error())
		}
		request := artifacts.WriteEntryRequest{Content: content, ExpectedVersion: expected, Message: "Synced from " + p.Dir, Provenance: r.a.provenance()}
		written, err := r.client.WriteEntry(r.a.ctx, id, request)
		if errors.Is(err, artifacts.ErrVersionConflict) {
			return r.raced(base)
		}
		if err != nil {
			return r.failed(base, err)
		}
		published, sums = &written.PublishResult, map[string]string{"": sum}
	} else {
		files, err := artifacts.FilesFromDir(filepath.Join(r.root, p.Dir), r.a.limits())
		if err != nil {
			return r.failed(base, err)
		}
		request := artifacts.PublishVersionRequest{Files: files, ExpectedVersion: expected, Message: "Synced from " + p.Dir, Provenance: r.a.provenance()}
		published, err = r.client.PublishVersion(r.a.ctx, id, request)
		if errors.Is(err, artifacts.ErrVersionConflict) {
			return r.raced(base)
		}
		if err != nil {
			return r.failed(base, err)
		}
		if sums, err = sent(files); err != nil {
			return err
		}
	}
	if published.PendingReview != nil {
		return r.held(base, published.PendingReview.URL)
	}
	r.state.Artifacts[id] = &pin{Dir: p.Dir, Title: published.Title, Version: published.Version, Files: sums, Entry: p.Entry}
	base.To, base.Warnings = published.Version, published.Warnings
	return r.record(base)
}

// entryContent is what an entry's file here holds, as write_entry takes it, and its sha256.
func (r *syncRun) entryContent(name string, format artifacts.EntryFormat) (any, string, error) {
	data, err := os.ReadFile(filepath.Join(r.root, name))
	if err != nil {
		return nil, "", err
	}
	if format == artifacts.EntryFormatMarkdown {
		return string(data), digest(data), nil
	}
	if !json.Valid(data) {
		return nil, "", fmt.Errorf("%s is not valid JSON", name)
	}
	return json.RawMessage(data), digest(data), nil
}

// create publishes what is new here as a new artifact in the project: a folder with an index.html at its top as a
// page, and a Markdown or JSON file as a knowledge entry.
func (r *syncRun) create(name string, files map[string]string) error {
	if isEntry(files) {
		return r.publishNew(name, "", entryFormats[strings.ToLower(filepath.Ext(name))])
	}
	if _, ok := files[artifacts.EntryFile]; !ok {
		return r.skip(syncAction{Dir: name}, "no index.html at its top")
	}
	return r.publishNew(name, "", "")
}

func (r *syncRun) publishNew(name, title string, format artifacts.EntryFormat) error {
	action := syncAction{Action: "created", Dir: name}
	if r.dryRun {
		return r.record(action)
	}
	var made *artifacts.PublishResult
	var sums map[string]string
	if format != "" {
		content, sum, err := r.entryContent(name, format)
		if err != nil {
			return r.notSent(action, err.Error())
		}
		title = cmp.Or(title, strings.TrimSuffix(name, filepath.Ext(name)))
		request := artifacts.CreateEntryRequest{Title: title, Format: format, Content: content, ProjectID: r.state.ProjectID, Visibility: r.vis, Message: "Synced from " + name, Provenance: r.a.provenance()}
		written, err := r.client.CreateEntry(r.a.ctx, request)
		if err != nil {
			return r.failed(action, err)
		}
		made, sums = &written.PublishResult, map[string]string{"": sum}
	} else {
		files, err := artifacts.FilesFromDir(filepath.Join(r.root, name), r.a.limits())
		if err != nil {
			return r.failed(action, err)
		}
		title = cmp.Or(title, titleOf(files, name))
		request := artifacts.PublishRequest{Title: title, Files: files, Visibility: r.vis, ProjectID: r.state.ProjectID, Message: "Synced from " + name, Provenance: r.a.provenance()}
		if made, err = r.client.PublishArtifact(r.a.ctx, request); err != nil {
			return r.failed(action, err)
		}
		if sums, err = sent(files); err != nil {
			return err
		}
	}
	p := &pin{Dir: name, Title: cmp.Or(made.Title, title), Version: made.Version, Files: sums, Entry: format}
	action.ID, action.Title, action.To, action.Warnings = made.ID, p.Title, made.Version, made.Warnings
	switch review := made.PendingReview; {
	case review == nil:
	case review.Change == "visibility":
		// Published as it was, less visible: only making it as visible as asked waits.
		action.Reason = "making it " + string(r.vis) + " waits for review at " + review.URL
	default:
		// It waits whole, so it is pinned at no version and not made again; once approved it syncs as any other.
		p.Version, p.Pending = 0, &pending{ID: review.ID, URL: review.URL}
		action.Action, action.To, action.Reason = "held", 0, "waiting for review at "+review.URL
	}
	r.state.Artifacts[made.ID] = p
	return r.record(action)
}

func (r *syncRun) deleteThere(id string, base syncAction) error {
	base.Action, base.Reason = "deleted_there", "deleted here; it is in the trash, where restore brings it back"
	if !r.dryRun {
		if _, err := r.client.DeleteArtifact(r.a.ctx, id); err != nil && !errors.Is(err, artifacts.ErrGone) {
			return r.failed(base, err)
		}
		delete(r.state.Artifacts, id)
	}
	return r.record(base)
}

// deleteHere removes the artifact's files here, have, after a copy to .artifacts/backup, and the folders they leave
// empty.
func (r *syncRun) deleteHere(id string, p *pin, base syncAction, have map[string]string) error {
	base.Action, base.Reason = "deleted_here", "deleted there"
	if !r.dryRun {
		if err := r.backup(p.Dir, have); err != nil {
			return err
		}
		dir := filepath.Join(r.root, p.Dir)
		for path := range have {
			if err := os.Remove(filepath.Join(dir, filepath.FromSlash(path))); err != nil && !errors.Is(err, fs.ErrNotExist) {
				return err
			}
		}
		removeEmpty(dir)
		delete(r.state.Artifacts, id)
	}
	return r.record(base)
}

// backup copies an artifact's files here to .artifacts/backup/<time>/<place> before sync replaces or deletes them.
func (r *syncRun) backup(dir string, files map[string]string) error {
	data := map[string][]byte{}
	for path := range files {
		content, err := os.ReadFile(filepath.Join(r.root, dir, filepath.FromSlash(path)))
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		data[path] = content
	}
	if len(data) == 0 {
		return nil
	}
	target := filepath.Join(r.root, syncDir, "backup", time.Now().UTC().Format("20060102T150405Z"), dir)
	if err := write(target, data); err != nil {
		return err
	}
	r.a.note("Kept a copy of %s in %s.", dir, target)
	return nil
}

// removeEmpty removes the folders under dir, and dir itself, that hold nothing.
func removeEmpty(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() {
			removeEmpty(filepath.Join(dir, entry.Name()))
		}
	}
	if entries, err := os.ReadDir(dir); err == nil && len(entries) == 0 {
		os.Remove(dir)
	}
}
