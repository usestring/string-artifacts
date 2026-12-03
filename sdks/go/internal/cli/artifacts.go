package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"

	artifacts "github.com/usestring/string-artifacts/sdks/go"
)

func visibilityOf(value string) (artifacts.Visibility, error) {
	switch artifacts.Visibility(value) {
	case "", artifacts.VisibilityPrivate, artifacts.VisibilityOrg, artifacts.VisibilityPublic:
		return artifacts.Visibility(value), nil
	}
	return "", usagef("visibility is private, org or public, not %q", value)
}

var provenanceName = regexp.MustCompile(`^[a-z0-9-]{1,40}$`)

// provenance is what ARTIFACTS_AGENT and ARTIFACTS_CHANNEL declare about how a version was made, such as claude-code
// and terminal; nil when neither is set.
func (a *app) provenance() *artifacts.Provenance {
	agent, channel := a.env.Getenv("ARTIFACTS_AGENT"), a.env.Getenv("ARTIFACTS_CHANNEL")
	if !provenanceName.MatchString(agent) {
		agent = ""
	}
	if !provenanceName.MatchString(channel) {
		channel = ""
	}
	if agent == "" && channel == "" {
		return nil
	}
	return &artifacts.Provenance{Agent: agent, Channel: channel}
}

// filesOf is what publishing path sends: a folder's files, one .html file as index.html, or the page on stdin for -.
func (a *app) filesOf(path string) ([]artifacts.UploadFile, error) {
	if path != "-" {
		return artifacts.FilesFromPath(path, a.limits())
	}
	data, err := io.ReadAll(a.env.Stdin)
	if err != nil {
		return nil, err
	}
	return []artifacts.UploadFile{artifacts.NewUploadFile(artifacts.EntryFile, data)}, nil
}

var titleTag = regexp.MustCompile(`(?is)<title[^>]*>(.*?)</title>`)

// titleOf is a new artifact's title when none is given: its page's <title>, else the name of what was published.
func titleOf(files []artifacts.UploadFile, path string) string {
	for _, file := range files {
		if file.Path != artifacts.EntryFile || file.Encoding == artifacts.FileEncodingBase64 {
			continue
		}
		if match := titleTag.FindStringSubmatch(file.Content); match != nil {
			if title := strings.Join(strings.Fields(html.UnescapeString(match[1])), " "); title != "" {
				return title
			}
		}
	}
	if path == "-" {
		return "Untitled"
	}
	if abs, err := filepath.Abs(path); err == nil {
		path = abs
	}
	name := filepath.Base(path)
	if info, err := os.Stat(path); err != nil || !info.IsDir() {
		name = strings.TrimSuffix(name, filepath.Ext(name))
	}
	return name
}

func (a *app) publish(args []string) error {
	fs := a.flags("publish", "<file.html|dir|-> [flags]", "Publish a page, or a folder with index.html at its top; with --id, its next version at the same address")
	title := fs.String("title", "", "the title, shown in the gallery and the browser tab (default: the page's <title>, or the file's name)")
	description := fs.String("description", "", "one or two sentences for the gallery card")
	visibility := fs.String("visibility", "", "private (a new artifact's default), org or public")
	project := fs.String("project", "", "the project to file a new artifact in: its id, or its path such as Reports/Weekly")
	message := fs.String("message", "", "what changed in this version")
	id := fs.String("id", "", "publish the next version of this artifact, by its id or address")
	expected := fs.Int("expected-version", 0, "with --id: refuse unless the artifact is still at this version, so no one's edit is overwritten")
	state := fs.Bool("state", false, "then add the saved data and data files pull --state kept in the folder's "+stateFile+", and turn saved state on with its rules if it is off")
	rest, err := parse(fs, args, 1, 1, "one file, folder, or - for stdin")
	if err != nil {
		return err
	}
	vis, err := visibilityOf(*visibility)
	if err != nil {
		return err
	}
	if *id != "" && *project != "" {
		return usagef("--project files a new artifact; move one on the web, or with move_artifact")
	}
	if *id == "" && *expected != 0 {
		return usagef("--expected-version goes with --id")
	}
	var saved *artifacts.SavedState
	if *state {
		if saved, err = readSaved(rest[0]); err != nil {
			return err
		}
	}
	files, err := a.filesOf(rest[0])
	if err != nil {
		return err
	}
	client, err := a.client()
	if err != nil {
		return err
	}
	var result *artifacts.PublishResult
	if *id != "" {
		artifactID, version, err := artifactRef(*id)
		if err != nil {
			return err
		}
		if version != 0 {
			return usagef("--id takes an artifact without a version; --expected-version names the one you read")
		}
		request := artifacts.PublishVersionRequest{Title: *title, Files: files, Visibility: vis, Description: *description, Message: *message, ExpectedVersion: *expected, Provenance: a.provenance()}
		if result, err = client.PublishVersion(a.ctx, artifactID, request); err != nil {
			return err
		}
	} else {
		request := artifacts.PublishRequest{Title: *title, Files: files, Visibility: vis, Description: *description, Message: *message, Provenance: a.provenance()}
		if request.Title == "" {
			request.Title = titleOf(files, rest[0])
		}
		if request.ProjectID, err = a.projectID(client, *project); err != nil {
			return err
		}
		if result, err = client.PublishArtifact(a.ctx, request); err != nil {
			return err
		}
	}
	for _, warning := range result.Warnings {
		a.note("warning: %s line %d looks like a %s (%s); remove it and rotate it", warning.Path, warning.Line, warning.Kind, warning.Masked)
	}
	held := result.PendingReview != nil && result.PendingReview.Change != "visibility"
	output := struct {
		*artifacts.PublishResult
		StateImport *artifacts.StateImport `json:"state_import,omitempty"`
	}{PublishResult: result}
	if saved != nil && held {
		a.note("The saved data waits too: once the page is published, add %s to it with import_state.", stateFile)
	} else if saved != nil {
		if output.StateImport, err = a.importSaved(client, result, saved); err != nil {
			return err
		}
	}
	return a.print(output, func(w io.Writer) {
		if held {
			fmt.Fprintf(w, "Waiting for review before it publishes: %s\n", result.PendingReview.URL)
			return
		}
		fmt.Fprintf(w, "Published %q v%d (%s): %s\n", result.Title, result.Version, result.Visibility, result.URL)
		if imported := output.StateImport; imported != nil {
			fmt.Fprintf(w, "Added %d saved documents; %d were there already.\n", imported.Imported, imported.Skipped)
			if files := imported.DataFiles; files != nil {
				fmt.Fprintf(w, "Added %d data files; %d were there already.\n", files.Imported, files.Skipped)
			}
		}
		if review := result.PendingReview; review != nil {
			a.note("Making it %s waits for review at %s.", vis, review.URL)
		}
	})
}

func (a *app) importURL(args []string) error {
	fs := a.flags("import", "<https address> [flags]", "Publish a copy of a public page, or of a PDF, image, Markdown, CSV, JSON or text file, from its address; with --id, as that artifact's next version")
	title := fs.String("title", "", "the title, shown in the gallery and the browser tab (default: the page's <title>, or its address)")
	description := fs.String("description", "", "one or two sentences for the gallery card")
	visibility := fs.String("visibility", "", "private (a new artifact's default), org or public")
	project := fs.String("project", "", "the project to file a new artifact in: its id, or its path such as Reports/Weekly")
	message := fs.String("message", "", "what changed in this version")
	id := fs.String("id", "", "import the page as the next version of this artifact, by its id or address")
	expected := fs.Int("expected-version", 0, "with --id: refuse unless the artifact is still at this version, so no one's edit is overwritten")
	rest, err := parse(fs, args, 1, 1, "the https address of a page")
	if err != nil {
		return err
	}
	if !strings.HasPrefix(strings.ToLower(rest[0]), "https://") {
		return usagef("artifacts import takes an https address, not %q", rest[0])
	}
	vis, err := visibilityOf(*visibility)
	if err != nil {
		return err
	}
	if *id != "" && *project != "" {
		return usagef("--project files a new artifact; move one on the web, or with move_artifact")
	}
	if *id == "" && *expected != 0 {
		return usagef("--expected-version goes with --id")
	}
	client, err := a.client()
	if err != nil {
		return err
	}
	var result *artifacts.ImportResult
	if *id != "" {
		artifactID, version, err := artifactRef(*id)
		if err != nil {
			return err
		}
		if version != 0 {
			return usagef("--id takes an artifact without a version; --expected-version names the one you read")
		}
		request := artifacts.ImportVersionRequest{URL: rest[0], Title: *title, Visibility: vis, Description: *description, Message: *message, ExpectedVersion: *expected, Provenance: a.provenance()}
		if result, err = client.ImportVersion(a.ctx, artifactID, request); err != nil {
			return err
		}
	} else {
		request := artifacts.ImportRequest{URL: rest[0], Title: *title, Visibility: vis, Description: *description, Message: *message, Provenance: a.provenance()}
		if request.ProjectID, err = a.projectID(client, *project); err != nil {
			return err
		}
		if result, err = client.ImportURL(a.ctx, request); err != nil {
			return err
		}
	}
	for _, warning := range result.Warnings {
		a.note("warning: %s line %d looks like a %s (%s); remove it and rotate it", warning.Path, warning.Line, warning.Kind, warning.Masked)
	}
	held := result.PendingReview != nil && result.PendingReview.Change != "visibility"
	return a.print(result, func(w io.Writer) {
		if held {
			fmt.Fprintf(w, "Waiting for review before it publishes: %s\n", result.PendingReview.URL)
			return
		}
		imported := result.Import
		fmt.Fprintf(w, "Imported %q v%d (%s): %s\n", result.Title, result.Version, result.Visibility, result.URL)
		fmt.Fprintf(w, "%d files, %d bytes, from %s\n", imported.Files, imported.Bytes, imported.FetchedURL)
		for _, left := range imported.NotImported {
			a.note("left at its address: %s (%s)", left.URL, left.Reason)
		}
		if more := imported.NotImportedTotal - len(imported.NotImported); more > 0 {
			a.note("and %d more left at their addresses", more)
		}
		if review := result.PendingReview; review != nil {
			a.note("Making it %s waits for review at %s.", vis, review.URL)
		}
	})
}

// stateFile is where pull --state keeps an artifact's shared saved data in the folder it writes, and publish --state
// reads it: under .artifacts, which publishing a folder leaves out.
const stateFile = syncDir + "/state.json"

// importBatch is the most documents one import_state call takes.
const importBatch = 1000

// readSaved is the saved data pull --state kept in dir.
func readSaved(dir string) (*artifacts.SavedState, error) {
	if info, err := os.Stat(dir); err != nil || !info.IsDir() {
		return nil, usagef("--state publishes a folder that pull --state wrote, and %s is not a folder", dir)
	}
	data, err := os.ReadFile(filepath.Join(dir, filepath.FromSlash(stateFile)))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, usagef("%s has no %s: --state publishes a folder that pull --state wrote", dir, stateFile)
	}
	if err != nil {
		return nil, err
	}
	var saved artifacts.SavedState
	if err := json.Unmarshal(data, &saved); err != nil {
		return nil, fmt.Errorf("%s: %w", filepath.Join(dir, stateFile), err)
	}
	return &saved, nil
}

// writeSaved keeps a download's saved data in dir for publish --state, each document's data as the server sent it.
func writeSaved(dir string, saved *artifacts.SavedState) error {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetIndent("", "  ")
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(saved); err != nil {
		return err
	}
	return write(dir, map[string][]byte{stateFile: out.Bytes()})
}

// importSaved adds saved data to the artifact a publish made, a batch at a time, its data files whole with the first,
// then turns saved state on there with the rules it had, when it is off: after the documents, so no viewer meets the
// page before its data.
func (a *app) importSaved(client *artifacts.Client, published *artifacts.PublishResult, saved *artifacts.SavedState) (*artifacts.StateImport, error) {
	total := &artifacts.StateImport{ArtifactID: published.ID}
	batches := (len(saved.Documents) + importBatch - 1) / importBatch
	if len(saved.DataFiles) > 0 {
		total.DataFiles = &artifacts.DataFileImport{}
		batches = max(batches, 1)
	}
	for batch := range batches {
		start := batch * importBatch
		// WHY: an import takes a list of documents, however short, where a nil slice would send null.
		request := artifacts.ImportStateRequest{Documents: append([]artifacts.SavedDocument{}, saved.Documents[start:min(start+importBatch, len(saved.Documents))]...)}
		if batch == 0 {
			request.DataFiles = saved.DataFiles
		}
		got, err := client.ImportState(a.ctx, published.ID, request)
		if err != nil {
			return nil, fmt.Errorf("published %s, but adding its saved data failed: %w", published.ID, err)
		}
		total.Imported += got.Imported
		total.Skipped += got.Skipped
		if len(request.DataFiles) == 0 {
			continue
		}
		// WHY: a server from before data files could be imported reads past them, and the page would read its version's files.
		if got.DataFiles == nil {
			return nil, fmt.Errorf("published %s and added %d saved documents, but this server does not import data files: its import_state takes no data_files", published.ID, total.Imported)
		}
		total.DataFiles.Imported += got.DataFiles.Imported
		total.DataFiles.Skipped += got.DataFiles.Skipped
	}
	if saved.Rules == nil || published.State != nil {
		return total, nil
	}
	setting := &artifacts.StateSetting{Read: saved.Rules.Read, Write: saved.Rules.Write}
	if saved.Rules.LocalStorage != nil {
		setting.LocalStorage = *saved.Rules.LocalStorage
	}
	if _, err := client.UpdateArtifactSettings(a.ctx, published.ID, artifacts.SettingsRequest{State: setting}); err != nil {
		return nil, fmt.Errorf("published %s and added %d saved documents, but turning saved state on failed: %w", published.ID, total.Imported, err)
	}
	return total, nil
}

func (a *app) list(args []string) error {
	fs := a.flags("list", "[flags]", "List artifacts, newest first")
	scope := fs.String("scope", "", "all (default), mine, org, public, shared or trash")
	project := fs.String("project", "", "only this project and the projects inside it: its id or path")
	query := fs.String("query", "", "only titles containing this text")
	owner := fs.String("owner", "", "only artifacts this email owns")
	sort := fs.String("sort", "", "updated (default), created or title")
	favorite := fs.Bool("favorite", false, "only what you starred")
	limit := fs.Int("limit", 0, "how many, 1 to 100 (default 25)")
	cursor := fs.String("cursor", "", "next_cursor from the page before")
	all := fs.Bool("all", false, "every page, not just the first")
	if _, err := parse(fs, args, 0, 0, "no arguments"); err != nil {
		return err
	}
	client, err := a.client()
	if err != nil {
		return err
	}
	params := artifacts.ListArtifactsParams{Scope: artifacts.ListScope(*scope), Owner: *owner, Query: *query, Favorite: *favorite, Sort: artifacts.ListSort(*sort), Limit: *limit, Cursor: *cursor}
	if params.ProjectID, err = a.projectID(client, *project); err != nil {
		return err
	}
	page := &artifacts.ArtifactList{Artifacts: []artifacts.ListedArtifact{}}
	if *all {
		for listed, err := range client.Artifacts(a.ctx, params) {
			if err != nil {
				return err
			}
			page.Artifacts = append(page.Artifacts, listed)
		}
	} else if page, err = client.ListArtifacts(a.ctx, params); err != nil {
		return err
	}
	return a.print(page, func(w io.Writer) {
		table := newTable(w, "ID", "VERSION", "VISIBILITY", "UPDATED", "TITLE")
		for _, listed := range page.Artifacts {
			table.row(listed.ID, fmt.Sprintf("v%d", listed.Version), string(listed.Visibility), stamp(listed.UpdatedAt), listed.Title)
		}
		table.flush()
		if page.NextCursor != nil && *page.NextCursor != "" {
			a.note("More: --cursor %s, or --all for every page.", *page.NextCursor)
		}
	})
}

func (a *app) open(args []string) error {
	fs := a.flags("open", "<id> [--version N] [--print]", "Open an artifact in the browser")
	version := fs.Int("version", 0, "a past version (default: the current one)")
	printOnly := fs.Bool("print", false, "print its address instead of opening it")
	rest, err := parse(fs, args, 1, 1, "one artifact id or address")
	if err != nil {
		return err
	}
	id, at, err := artifactRef(rest[0])
	if err != nil {
		return err
	}
	if *version > 0 {
		at = *version
	}
	server, err := a.server()
	if err != nil {
		return err
	}
	address := fmt.Sprintf("%s/a/%s", strings.TrimRight(server, "/"), id)
	if at > 0 {
		address += fmt.Sprintf("?v=%d", at)
	}
	opened := false
	if !*printOnly {
		if err := a.openBrowser(address); err != nil {
			a.note("Could not open a browser (%v).", err)
		} else {
			opened = true
		}
	}
	return a.print(map[string]any{"url": address, "opened": opened}, func(w io.Writer) { fmt.Fprintln(w, address) })
}

var reservedName = regexp.MustCompile(`(?i)^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$`)

// localPaths checks that every file of a version can be written here as it is: Windows refuses some names, and on
// macOS and Windows two paths that differ only in case would be one file.
func localPaths(files []artifacts.FileEntry) error {
	folded := map[string]string{}
	for _, file := range files {
		if err := artifacts.CheckPath(file.Path); err != nil {
			return err
		}
		if runtime.GOOS == "windows" {
			for _, segment := range strings.Split(file.Path, "/") {
				if reservedName.MatchString(segment) || strings.HasSuffix(segment, ".") {
					return fmt.Errorf("%s cannot be written on Windows, which reserves the name %s", file.Path, segment)
				}
			}
		}
		if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
			key := strings.ToLower(file.Path)
			if other, clash := folded[key]; clash {
				return fmt.Errorf("%s and %s differ only in case, which this file system cannot keep apart", other, file.Path)
			}
			folded[key] = file.Path
		}
	}
	return nil
}

// remote is a version to download: its files, and its download link, or, from a server or key without
// download_artifact, its first read through read_artifact, which returns at most 1 MB of text or 512 KB of anything
// else inline.
type remote struct {
	id, title string
	version   int
	files     []artifacts.FileEntry
	link      *artifacts.DownloadLink
	read      *artifacts.ReadResult
}

// locate finds a version's files, through download_artifact or else read_artifact.
func (a *app) locate(client *artifacts.Client, id string, version int) (*remote, error) {
	link, err := client.DownloadArtifact(a.ctx, id, version)
	if err == nil {
		return linked(link)
	}
	if !errors.Is(err, artifacts.ErrNotFound) && !errors.Is(err, artifacts.ErrForbidden) && !errors.Is(err, artifacts.ErrBadRequest) {
		return nil, err
	}
	read, err := client.ReadArtifact(a.ctx, id, artifacts.ReadArtifactParams{Version: version})
	if err != nil {
		return nil, err
	}
	if err := localPaths(read.Files); err != nil {
		return nil, err
	}
	return &remote{id: read.ID, title: read.Title, version: read.Version.Version, files: read.Files, read: read}, nil
}

// linked is the version a download link reads, once its files are known to fit this file system.
func linked(link *artifacts.DownloadLink) (*remote, error) {
	if err := localPaths(link.Files); err != nil {
		return nil, err
	}
	return &remote{id: link.ID, title: link.Title, version: link.Version, files: link.Files, link: link}, nil
}

// fetch downloads files of a version, a few at a time.
func (a *app) fetch(client *artifacts.Client, v *remote, files []artifacts.FileEntry) (map[string][]byte, error) {
	data := make([][]byte, len(files))
	workers := 6
	if v.link == nil {
		// Each read counts against the key's reads per minute.
		workers = 2
	}
	err := each(a.ctx, len(files), workers, func(ctx context.Context, i int) (err error) {
		if v.link != nil {
			data[i], err = client.DownloadFile(ctx, v.link, files[i])
		} else {
			data[i], err = readFile(ctx, client, v, files[i].Path)
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	out := make(map[string][]byte, len(files))
	for i, file := range files {
		out[file.Path] = data[i]
	}
	return out, nil
}

func readFile(ctx context.Context, client *artifacts.Client, v *remote, path string) ([]byte, error) {
	read := v.read
	if path != read.File.Path {
		var err error
		if read, err = client.ReadArtifact(ctx, v.id, artifacts.ReadArtifactParams{Version: v.version, Path: path}); err != nil {
			return nil, err
		}
	}
	if !read.File.Inline() {
		return nil, fmt.Errorf("%s is too large to read inline, and this server or key cannot make download links (download_artifact)", path)
	}
	return read.File.Data()
}

// write puts files into dir, making the folders they need. It writes through no link below dir, so nothing outside
// it changes.
func write(dir string, data map[string][]byte) error {
	for path, content := range data {
		target := filepath.Join(dir, filepath.FromSlash(path))
		for at := target; at != dir && at != filepath.Dir(at); at = filepath.Dir(at) {
			if info, err := os.Lstat(at); err == nil && info.Mode()&fs.ModeSymlink != 0 {
				return fmt.Errorf("%s is a link, and nothing is written through one", at)
			}
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(target, content, 0o644); err != nil {
			return err
		}
	}
	return nil
}

// writable refuses a folder that holds files already, unless force says to write over them.
func writable(dir string, force bool) error {
	if entries, err := os.ReadDir(dir); err == nil && len(entries) > 0 && !force {
		return usagef("%s is not empty; pass --force to write over files of the same name, or --out another folder", dir)
	}
	return nil
}

func (a *app) pull(args []string) error {
	fs := a.flags("pull", "<id>[@version] [--out DIR] [--state]", "Download every file of an artifact's version into a folder")
	out := fs.String("out", "", "the folder to write to (default: one named after the title)")
	force := fs.Bool("force", false, "write into a folder that is not empty, over files of the same name")
	state := fs.Bool("state", false, "also keep the artifact's shared saved data and its data files in the folder's "+stateFile+", for publish --state; needs its editor role")
	rest, err := parse(fs, args, 1, 1, "one artifact id, id@version or address")
	if err != nil {
		return err
	}
	id, version, err := artifactRef(rest[0])
	if err != nil {
		return err
	}
	dir := *out
	if dir != "" {
		if err := writable(dir, *force); err != nil {
			return err
		}
	}
	client, err := a.client()
	if err != nil {
		return err
	}
	var v *remote
	if *state {
		v, err = a.locateWithState(client, id, version)
	} else {
		v, err = a.locate(client, id, version)
	}
	if err != nil {
		return err
	}
	if dir == "" {
		if dir = slug(v.title); dir == "" {
			dir = v.id
		}
		if err := writable(dir, *force); err != nil {
			return err
		}
	}
	data, err := a.fetch(client, v, v.files)
	if err != nil {
		return err
	}
	if err := write(dir, data); err != nil {
		return err
	}
	type pulledFile struct {
		Path  string `json:"path"`
		Bytes int    `json:"bytes"`
	}
	listed := []pulledFile{}
	for _, file := range v.files {
		listed = append(listed, pulledFile{file.Path, file.Bytes})
	}
	result := map[string]any{"id": v.id, "version": v.version, "title": v.title, "dir": dir, "files": listed}
	kept := ""
	if *state {
		if err := writeSaved(dir, v.link.State); err != nil {
			return err
		}
		saved := v.link.State
		result["state"] = map[string]any{"documents": len(saved.Documents), "data_files": len(saved.DataFiles), "file": filepath.Join(dir, filepath.FromSlash(stateFile))}
		kept = fmt.Sprintf(", and %d saved documents and %d data files in %s", len(saved.Documents), len(saved.DataFiles), stateFile)
	}
	return a.print(result, func(w io.Writer) {
		fmt.Fprintf(w, "Pulled %q v%d into %s (%d files%s).\n", v.title, v.version, dir, len(v.files), kept)
	})
}

// locateWithState is locate for pull --state: only a download link carries the saved data.
func (a *app) locateWithState(client *artifacts.Client, id string, version int) (*remote, error) {
	link, err := client.DownloadArtifactWithState(a.ctx, id, version)
	if err != nil {
		return nil, err
	}
	if link.State == nil {
		return nil, fmt.Errorf("this server does not export saved data: its download_artifact takes no include_state")
	}
	return linked(link)
}

func (a *app) versions(args []string) error {
	fs := a.flags("versions", "<id>", "List an artifact's versions, newest first")
	rest, err := parse(fs, args, 1, 1, "one artifact id or address")
	if err != nil {
		return err
	}
	id, _, err := artifactRef(rest[0])
	if err != nil {
		return err
	}
	client, err := a.client()
	if err != nil {
		return err
	}
	found, err := client.ListVersions(a.ctx, id)
	if err != nil {
		return err
	}
	return a.print(found, func(w io.Writer) {
		table := newTable(w, "VERSION", "PUBLISHED", "BY", "MESSAGE")
		for _, v := range found.Versions {
			table.row(fmt.Sprintf("v%d", v.Version), stamp(v.CreatedAt), v.PublishedBy, v.Message)
		}
		table.flush()
	})
}

func (a *app) diff(args []string) error {
	fs := a.flags("diff", "<id> [FROM [TO]] [--path FILE]", "Show what changed between two versions (default: the current one and the one before)")
	path := fs.String("path", "", "the file to diff line by line (default: index.html)")
	rest, err := parse(fs, args, 1, 3, "an artifact id, then optionally the versions FROM and TO")
	if err != nil {
		return err
	}
	id, _, err := artifactRef(rest[0])
	if err != nil {
		return err
	}
	numbers := []int{}
	for _, value := range rest[1:] {
		var n int
		if _, err := fmt.Sscanf(strings.TrimPrefix(value, "v"), "%d", &n); err != nil || n < 1 {
			return usagef("%q is not a version number", value)
		}
		numbers = append(numbers, n)
	}
	client, err := a.client()
	if err != nil {
		return err
	}
	from, to := 0, 0
	switch len(numbers) {
	case 2:
		from, to = numbers[0], numbers[1]
	default:
		found, err := client.ListVersions(a.ctx, id)
		if err != nil {
			return err
		}
		if len(found.Versions) == 0 {
			return fmt.Errorf("%s has no versions to compare", id)
		}
		to = found.Versions[0].Version
		if len(numbers) == 1 {
			from = numbers[0]
		} else if from = to - 1; from < 1 {
			return usagef("%s has one version; there is nothing to compare it with", id)
		}
	}
	changed, err := client.DiffVersions(a.ctx, id, artifacts.DiffParams{From: from, To: to, Path: *path})
	if err != nil {
		return err
	}
	return a.print(changed, func(w io.Writer) {
		fmt.Fprintf(w, "v%d → v%d\n", changed.From, changed.To)
		for _, file := range changed.Files {
			if file.Status != "same" {
				fmt.Fprintf(w, "  %-8s %s\n", file.Status, file.Path)
			}
		}
		switch {
		case changed.Diff != nil && *changed.Diff != "":
			fmt.Fprintf(w, "\n%s", *changed.Diff)
			if !strings.HasSuffix(*changed.Diff, "\n") {
				fmt.Fprintln(w)
			}
		case changed.Note != nil:
			fmt.Fprintf(w, "%s: %s\n", changed.Path, *changed.Note)
		}
	})
}

func (a *app) delete(args []string) error {
	fs := a.flags("delete", "<id> [--purge]", "Move an artifact to the trash, where restore brings it back; --purge deletes it for good")
	purge := fs.Bool("purge", false, "delete it for good now, with no way back")
	rest, err := parse(fs, args, 1, 1, "one artifact id or address")
	if err != nil {
		return err
	}
	id, _, err := artifactRef(rest[0])
	if err != nil {
		return err
	}
	client, err := a.client()
	if err != nil {
		return err
	}
	var result *artifacts.DeleteResult
	if *purge {
		result, err = client.PurgeArtifact(a.ctx, id)
	} else {
		result, err = client.DeleteArtifact(a.ctx, id)
	}
	if err != nil {
		return err
	}
	return a.print(result, func(w io.Writer) {
		if *purge {
			fmt.Fprintf(w, "Deleted %s for good.\n", id)
			return
		}
		fmt.Fprintf(w, "Moved %s to the trash; artifacts restore %s brings it back", id, id)
		if result.PurgeAfter != nil {
			fmt.Fprintf(w, " until %s", stamp(*result.PurgeAfter))
		}
		fmt.Fprintln(w, ".")
	})
}

func (a *app) restore(args []string) error {
	fs := a.flags("restore", "<id>", "Bring an artifact back from the trash, at the same address")
	rest, err := parse(fs, args, 1, 1, "one artifact id or address")
	if err != nil {
		return err
	}
	id, _, err := artifactRef(rest[0])
	if err != nil {
		return err
	}
	client, err := a.client()
	if err != nil {
		return err
	}
	result, err := client.RestoreArtifact(a.ctx, id)
	if err != nil {
		return err
	}
	return a.print(result, func(w io.Writer) { fmt.Fprintf(w, "Restored %q: %s\n", result.Title, result.URL) })
}
