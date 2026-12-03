// Command release builds what a release of the artifacts command publishes, without publishing any of it: an archive
// of the binary for each platform with checksums.txt, the Homebrew formula, and the npm packages.
//
//	go run ./internal/release -version 1.0.0 -out dist
//
// A person then uploads and publishes them; cmd/artifacts/README.md has the commands.
package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"text/template"
	"time"
)

// A platform is a GOOS and GOARCH, and the names npm gives them.
type platform struct{ goos, goarch, npmOS, npmCPU string }

var platforms = []platform{
	{"darwin", "amd64", "darwin", "x64"},
	{"darwin", "arm64", "darwin", "arm64"},
	{"linux", "amd64", "linux", "x64"},
	{"linux", "arm64", "linux", "arm64"},
	{"windows", "amd64", "win32", "x64"},
	{"windows", "arm64", "win32", "arm64"},
}

// The npm package, and each platform's, which it depends on optionally so npm installs only the one that runs here.
const npmPackage = "@usestring/string-artifacts-cli"

//go:embed formula.rb.tmpl
var formulaTemplate string

//go:embed shim.js
var shim string

// archiveTime stamps every file in an archive, so the same source makes the same archive.
var archiveTime = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)

var semver = regexp.MustCompile(`^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$`)

func (p platform) archive() string {
	if p.goos == "windows" {
		return fmt.Sprintf("artifacts_%s_%s.zip", p.goos, p.goarch)
	}
	return fmt.Sprintf("artifacts_%s_%s.tar.gz", p.goos, p.goarch)
}

func (p platform) binary() string {
	if p.goos == "windows" {
		return "artifacts.exe"
	}
	return "artifacts"
}

func (p platform) npmName() string { return fmt.Sprintf("%s-%s-%s", npmPackage, p.npmOS, p.npmCPU) }

func main() {
	version := flag.String("version", "", "the version to stamp, such as 1.0.0")
	out := flag.String("out", "dist", "the folder to write to, which must not exist yet")
	repo := flag.String("repo", "usestring/string-artifacts", "the GitHub repository the release is made in")
	downloads := flag.String("download-url", "", "where the formula downloads the archives from (default: the release cli-v<version> of -repo)")
	targets := flag.String("targets", "all", "all, host, or a comma-separated list such as linux/amd64,darwin/arm64")
	flag.Parse()
	if err := build(*version, *out, *repo, *downloads, *targets); err != nil {
		fmt.Fprintf(os.Stderr, "release: %v\n", err)
		os.Exit(1)
	}
}

func chosen(targets string) ([]platform, error) {
	if targets == "all" {
		return platforms, nil
	}
	if targets == "host" {
		targets = runtime.GOOS + "/" + runtime.GOARCH
	}
	var picked []platform
	for _, target := range strings.Split(targets, ",") {
		found := false
		for _, p := range platforms {
			if p.goos+"/"+p.goarch == strings.TrimSpace(target) {
				picked, found = append(picked, p), true
			}
		}
		if !found {
			return nil, fmt.Errorf("there is no build for %s", target)
		}
	}
	return picked, nil
}

func build(version, out, repo, downloads, targets string) error {
	if !semver.MatchString(version) {
		return fmt.Errorf("-version is <major>.<minor>.<patch>, such as 1.0.0, not %q", version)
	}
	picked, err := chosen(targets)
	if err != nil {
		return err
	}
	if _, err := os.Stat(out); err == nil {
		return fmt.Errorf("%s exists already; name a new folder", out)
	}
	if downloads == "" {
		downloads = fmt.Sprintf("https://github.com/%s/releases/download/cli-v%s", repo, version)
	}
	license, err := os.ReadFile(filepath.Join("..", "..", "LICENSE"))
	if err != nil {
		return fmt.Errorf("read the license to ship: %w", err)
	}
	if err := os.MkdirAll(out, 0o755); err != nil {
		return err
	}
	sums := map[string]string{}
	for _, p := range picked {
		binary, err := compile(p, version)
		if err != nil {
			return err
		}
		archive, err := pack(p, binary, license)
		if err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(out, p.archive()), archive, 0o644); err != nil {
			return err
		}
		sum := sha256.Sum256(archive)
		sums[p.archive()] = hex.EncodeToString(sum[:])
		if err := npmPlatform(filepath.Join(out, "npm"), p, version, binary, license); err != nil {
			return err
		}
	}
	// The install scripts ship in the release too, so people download one pinned to the release and check it against
	// checksums.txt before running it, rather than piping a copy from a branch into a shell.
	for _, name := range []string{"install.sh", "install.ps1"} {
		script, err := os.ReadFile(filepath.Join("cmd", "artifacts", name))
		if err != nil {
			return fmt.Errorf("read the install script to ship: %w", err)
		}
		if err := os.WriteFile(filepath.Join(out, name), script, 0o644); err != nil {
			return err
		}
		sum := sha256.Sum256(script)
		sums[name] = hex.EncodeToString(sum[:])
	}
	if err := checksums(out, sums); err != nil {
		return err
	}
	if err := npmMain(filepath.Join(out, "npm"), picked, version, repo, license); err != nil {
		return err
	}
	return formula(out, version, repo, downloads, sums)
}

// compile builds a static binary for p, stamped with the version.
func compile(p platform, version string) ([]byte, error) {
	dir, err := os.MkdirTemp("", "artifacts-release-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	target := filepath.Join(dir, p.binary())
	command := exec.Command("go", "build", "-trimpath", "-ldflags", "-s -w -X main.version="+version, "-o", target, "./cmd/artifacts")
	command.Env = append(os.Environ(), "CGO_ENABLED=0", "GOOS="+p.goos, "GOARCH="+p.goarch)
	command.Stdout, command.Stderr = os.Stderr, os.Stderr
	if err := command.Run(); err != nil {
		return nil, fmt.Errorf("build for %s/%s: %w", p.goos, p.goarch, err)
	}
	return os.ReadFile(target)
}

// pack is the archive a platform downloads: the binary at its top, and the license.
func pack(p platform, binary, license []byte) ([]byte, error) {
	var buffer bytes.Buffer
	files := []struct {
		name string
		mode fs.FileMode
		data []byte
	}{{p.binary(), 0o755, binary}, {"LICENSE", 0o644, license}}
	if p.goos == "windows" {
		archive := zip.NewWriter(&buffer)
		for _, file := range files {
			header := &zip.FileHeader{Name: file.name, Method: zip.Deflate, Modified: archiveTime}
			header.SetMode(file.mode)
			w, err := archive.CreateHeader(header)
			if err != nil {
				return nil, err
			}
			if _, err := w.Write(file.data); err != nil {
				return nil, err
			}
		}
		if err := archive.Close(); err != nil {
			return nil, err
		}
		return buffer.Bytes(), nil
	}
	compressed := gzip.NewWriter(&buffer)
	compressed.ModTime = archiveTime
	archive := tar.NewWriter(compressed)
	for _, file := range files {
		header := &tar.Header{Name: file.name, Mode: int64(file.mode), Size: int64(len(file.data)), ModTime: archiveTime, Typeflag: tar.TypeReg, Format: tar.FormatPAX}
		if err := archive.WriteHeader(header); err != nil {
			return nil, err
		}
		if _, err := archive.Write(file.data); err != nil {
			return nil, err
		}
	}
	if err := archive.Close(); err != nil {
		return nil, err
	}
	if err := compressed.Close(); err != nil {
		return nil, err
	}
	return buffer.Bytes(), nil
}

func checksums(out string, sums map[string]string) error {
	var lines strings.Builder
	for _, name := range slices.Sorted(maps.Keys(sums)) {
		fmt.Fprintf(&lines, "%s  %s\n", sums[name], name)
	}
	return os.WriteFile(filepath.Join(out, "checksums.txt"), []byte(lines.String()), 0o644)
}

// manifest is a package.json, its fields in the order npm writes them.
type manifest struct {
	Name                 string            `json:"name"`
	Version              string            `json:"version"`
	Description          string            `json:"description"`
	License              string            `json:"license"`
	Repository           map[string]string `json:"repository,omitempty"`
	Bin                  map[string]string `json:"bin,omitempty"`
	OS                   []string          `json:"os,omitempty"`
	CPU                  []string          `json:"cpu,omitempty"`
	Files                []string          `json:"files"`
	Engines              map[string]string `json:"engines,omitempty"`
	PreferUnplugged      bool              `json:"preferUnplugged,omitempty"`
	OptionalDependencies map[string]string `json:"optionalDependencies,omitempty"`
}

func writeManifest(path string, m manifest) error {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	encoder.SetIndent("", "  ")
	if err := encoder.Encode(m); err != nil {
		return err
	}
	return os.WriteFile(path, buffer.Bytes(), 0o644)
}

// npmPlatform is the package holding one platform's binary, which npm installs only on that platform.
func npmPlatform(root string, p platform, version string, binary, license []byte) error {
	dir := filepath.Join(root, strings.TrimPrefix(p.npmName(), "@usestring/"))
	if err := os.MkdirAll(filepath.Join(dir, "bin"), 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, "bin", p.binary()), binary, 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, "LICENSE"), license, 0o644); err != nil {
		return err
	}
	readme := fmt.Sprintf("# %s\n\nThe artifacts command for %s on %s. Install %s, which picks this package for you.\n", p.npmName(), p.npmCPU, p.npmOS, npmPackage)
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte(readme), 0o644); err != nil {
		return err
	}
	return writeManifest(filepath.Join(dir, "package.json"), manifest{
		Name:            p.npmName(),
		Version:         version,
		Description:     fmt.Sprintf("The artifacts command of String Artifacts for %s on %s", p.npmCPU, p.npmOS),
		License:         "Apache-2.0",
		OS:              []string{p.npmOS},
		CPU:             []string{p.npmCPU},
		Files:           []string{"bin", "LICENSE"},
		PreferUnplugged: true,
	})
}

// npmMain is the package people install, whose bin runs the binary of the platform package npm installed.
func npmMain(root string, picked []platform, version, repo string, license []byte) error {
	dir := filepath.Join(root, strings.TrimPrefix(npmPackage, "@usestring/"))
	if err := os.MkdirAll(filepath.Join(dir, "bin"), 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, "bin", "artifacts.js"), []byte(shim), 0o755); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(dir, "LICENSE"), license, 0o644); err != nil {
		return err
	}
	readme := fmt.Sprintf("# %s\n\nString Artifacts from a terminal: publish, list, pull, share and sync pages, for people, agents and CI.\n\n```bash\nnpx %s login --server https://artifacts.example.com\nnpx %s publish ./report --title \"Weekly report\"\n```\n\nThe full guide: https://github.com/%s/tree/main/sdks/go/cmd/artifacts\n", npmPackage, npmPackage, npmPackage, repo)
	if err := os.WriteFile(filepath.Join(dir, "README.md"), []byte(readme), 0o644); err != nil {
		return err
	}
	optional := map[string]string{}
	for _, p := range picked {
		optional[p.npmName()] = version
	}
	return writeManifest(filepath.Join(dir, "package.json"), manifest{
		Name:                 npmPackage,
		Version:              version,
		Description:          "String Artifacts from a terminal: publish, list, pull, share and sync pages",
		License:              "Apache-2.0",
		Repository:           map[string]string{"type": "git", "url": fmt.Sprintf("git+https://github.com/%s.git", repo), "directory": "sdks/go/cmd/artifacts"},
		Bin:                  map[string]string{"artifacts": "bin/artifacts.js"},
		Files:                []string{"bin", "LICENSE"},
		Engines:              map[string]string{"node": ">=18"},
		OptionalDependencies: optional,
	})
}

// formula is the Homebrew formula for a tap, which downloads each Mac and Linux archive from downloads.
func formula(out, version, repo, downloads string, sums map[string]string) error {
	parsed, err := template.New("formula").Parse(formulaTemplate)
	if err != nil {
		return err
	}
	type target struct{ URL, SHA256 string }
	at := func(goos, goarch string) *target {
		name := platform{goos: goos, goarch: goarch}.archive()
		if sums[name] == "" {
			return nil
		}
		return &target{strings.TrimRight(downloads, "/") + "/" + name, sums[name]}
	}
	data := map[string]any{
		"Version": version, "Repo": repo,
		"MacARM": at("darwin", "arm64"), "MacIntel": at("darwin", "amd64"),
		"LinuxARM": at("linux", "arm64"), "LinuxIntel": at("linux", "amd64"),
	}
	var rendered bytes.Buffer
	if err := parsed.Execute(&rendered, data); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Join(out, "homebrew"), 0o755); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(out, "homebrew", "artifacts.rb"), rendered.Bytes(), 0o644)
}
