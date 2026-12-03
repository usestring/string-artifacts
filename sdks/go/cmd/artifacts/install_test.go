package main

import (
	"archive/tar"
	"compress/gzip"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// The install channels, each from a release built here and published nowhere. Homebrew and the image need brew and
// docker, so they run when ARTIFACTS_E2E_BREW and ARTIFACTS_E2E_DOCKER are set too.

const testVersion = "9.8.7"

func needE2E(t *testing.T) {
	t.Helper()
	if os.Getenv("ARTIFACTS_E2E") == "" {
		t.Skip("set ARTIFACTS_E2E=1 to build and install a release")
	}
}

// release builds a release of this platform alone, as a person builds a real one with every platform.
func release(t *testing.T, args ...string) string {
	t.Helper()
	out := filepath.Join(t.TempDir(), "dist")
	command := exec.Command("go", append([]string{"run", "./internal/release", "-version", testVersion, "-out", out, "-targets", "host"}, args...)...)
	command.Dir = filepath.Join("..", "..")
	command.Stdout, command.Stderr = os.Stderr, os.Stderr
	if err := command.Run(); err != nil {
		t.Fatalf("build the release: %v", err)
	}
	return out
}

func output(t *testing.T, command *exec.Cmd) (string, int) {
	t.Helper()
	raw, err := command.CombinedOutput()
	code := 0
	if exit, ok := err.(*exec.ExitError); ok {
		code = exit.ExitCode()
	} else if err != nil {
		t.Fatalf("run %v: %v", command.Args, err)
	}
	return string(raw), code
}

func executable(dir string) string {
	if runtime.GOOS == "windows" {
		return filepath.Join(dir, "artifacts.exe")
	}
	return filepath.Join(dir, "artifacts")
}

// installer runs install.sh, or install.ps1 on Windows, against a release served from dist.
func installer(t *testing.T, dist, into string) (string, int) {
	t.Helper()
	server := httptest.NewServer(http.FileServer(http.Dir(dist)))
	defer server.Close()
	var command *exec.Cmd
	if runtime.GOOS == "windows" {
		shell := "pwsh"
		if _, err := exec.LookPath(shell); err != nil {
			shell = "powershell"
		}
		command = exec.Command(shell, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "install.ps1")
	} else {
		command = exec.Command("sh", "install.sh")
	}
	command.Env = append(os.Environ(), "ARTIFACTS_DOWNLOAD_URL="+server.URL, "ARTIFACTS_INSTALL_DIR="+into, "ARTIFACTS_NO_MODIFY_PATH=1", "ARTIFACTS_VERSION=")
	return output(t, command)
}

func TestInstallScript(t *testing.T) {
	needE2E(t)
	dist := release(t)
	into := t.TempDir()
	said, code := installer(t, dist, into)
	if code != 0 || !strings.Contains(said, "Installed artifacts "+testVersion) {
		t.Fatalf("the installer exited %d: %s", code, said)
	}
	if got, code := output(t, exec.Command(executable(into), "--version")); code != 0 || strings.TrimSpace(got) != "artifacts "+testVersion {
		t.Fatalf("the installed command says %q", got)
	}

	// An archive that does not match checksums.txt installs nothing.
	sums := filepath.Join(dist, "checksums.txt")
	raw, err := os.ReadFile(sums)
	if err != nil {
		t.Fatal(err)
	}
	tampered := "0000000000000000000000000000000000000000000000000000000000000000" + string(raw)[64:]
	if err := os.WriteFile(sums, []byte(tampered), 0o644); err != nil {
		t.Fatal(err)
	}
	untouched := t.TempDir()
	if said, code := installer(t, dist, untouched); code == 0 || !strings.Contains(said, "does not match its checksum") {
		t.Fatalf("a tampered release installed (%d): %s", code, said)
	}
	if _, err := os.Stat(executable(untouched)); err == nil {
		t.Fatal("a tampered release left a binary behind")
	}
}

func TestGoInstall(t *testing.T) {
	needE2E(t)
	bin := t.TempDir()
	install := exec.Command("go", "install", ".")
	install.Env = append(os.Environ(), "GOBIN="+bin)
	if said, code := output(t, install); code != 0 {
		t.Fatalf("go install: %s", said)
	}
	if got, code := output(t, exec.Command(executable(bin), "--version")); code != 0 || !strings.HasPrefix(got, "artifacts ") {
		t.Fatalf("go install made %q", got)
	}
}

// unpack extracts an npm tarball's package folder to dest, as npm installs it.
func unpack(t *testing.T, tarball, dest string) {
	t.Helper()
	file, err := os.Open(tarball)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	compressed, err := gzip.NewReader(file)
	if err != nil {
		t.Fatal(err)
	}
	archive := tar.NewReader(compressed)
	for {
		header, err := archive.Next()
		if err == io.EOF {
			return
		}
		if err != nil {
			t.Fatal(err)
		}
		name, found := strings.CutPrefix(header.Name, "package/")
		if !found || header.Typeflag != tar.TypeReg {
			continue
		}
		target := filepath.Join(dest, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(archive)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(target, data, os.FileMode(header.Mode)&0o777); err != nil {
			t.Fatal(err)
		}
	}
}

func TestNpmPackage(t *testing.T) {
	needE2E(t)
	npm, err := exec.LookPath("npm")
	if err != nil {
		t.Skip("npm is not installed")
	}
	dist := release(t)
	packed := t.TempDir()
	project := t.TempDir()
	platforms := map[string]string{"darwin": "darwin", "linux": "linux", "windows": "win32"}
	cpus := map[string]string{"amd64": "x64", "arm64": "arm64"}
	for _, name := range []string{"string-artifacts-cli", "string-artifacts-cli-" + platforms[runtime.GOOS] + "-" + cpus[runtime.GOARCH]} {
		pack := exec.Command(npm, "pack", "--pack-destination", packed)
		pack.Dir = filepath.Join(dist, "npm", name)
		if said, code := output(t, pack); code != 0 {
			t.Fatalf("npm pack %s: %s", name, said)
		}
		tarballs, _ := filepath.Glob(filepath.Join(packed, "usestring-"+name+"-"+testVersion+".tgz"))
		if len(tarballs) != 1 {
			t.Fatalf("npm pack %s made %v", name, tarballs)
		}
		unpack(t, tarballs[0], filepath.Join(project, "node_modules", "@usestring", name))
	}
	shim := filepath.Join(project, "node_modules", "@usestring", "string-artifacts-cli", "bin", "artifacts.js")
	if got, code := output(t, exec.Command("node", shim, "--version")); code != 0 || strings.TrimSpace(got) != "artifacts "+testVersion {
		t.Fatalf("the npm package's command says %q (%d)", got, code)
	}
	signedOut := exec.Command("node", shim, "whoami")
	signedOut.Env = append(os.Environ(), "ARTIFACTS_CONFIG_DIR="+t.TempDir(), "ARTIFACTS_KEY=")
	if got, code := output(t, signedOut); code != 3 || !strings.Contains(got, "not signed in") {
		t.Fatalf("the npm package passed on exit %d: %s", code, got)
	}
}

func TestHomebrewFormula(t *testing.T) {
	needE2E(t)
	if os.Getenv("ARTIFACTS_E2E_BREW") == "" {
		t.Skip("set ARTIFACTS_E2E_BREW=1 to install the formula with brew")
	}
	out := filepath.Join(t.TempDir(), "downloads")
	dist := release(t, "-download-url", "file://"+filepath.ToSlash(out))
	if err := os.Rename(dist, out); err != nil {
		t.Fatal(err)
	}
	brew := func(args ...string) (string, int) {
		command := exec.Command("brew", args...)
		command.Env = append(os.Environ(), "HOMEBREW_NO_AUTO_UPDATE=1", "HOMEBREW_NO_INSTALL_FROM_API=1", "HOMEBREW_NO_ANALYTICS=1")
		return output(t, command)
	}
	const tap = "usestring-e2e/artifacts"
	if said, code := brew("tap-new", "--no-git", tap); code != 0 {
		t.Fatalf("brew tap-new: %s", said)
	}
	t.Cleanup(func() {
		brew("uninstall", "--force", tap+"/artifacts")
		brew("untap", "--force", tap)
	})
	repository, code := brew("--repository", tap)
	if code != 0 {
		t.Fatalf("brew --repository: %s", repository)
	}
	formula, err := os.ReadFile(filepath.Join(out, "homebrew", "artifacts.rb"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(strings.TrimSpace(repository), "Formula", "artifacts.rb"), formula, 0o644); err != nil {
		t.Fatal(err)
	}
	if said, code := brew("install", "--formula", tap+"/artifacts"); code != 0 {
		t.Fatalf("brew install: %s", said)
	}
	if said, code := brew("test", tap+"/artifacts"); code != 0 {
		t.Fatalf("brew test: %s", said)
	}
}

func TestDockerImage(t *testing.T) {
	needE2E(t)
	if os.Getenv("ARTIFACTS_E2E_DOCKER") == "" {
		t.Skip("set ARTIFACTS_E2E_DOCKER=1 to build the image with docker")
	}
	const tag = "string-artifacts-cli:e2e"
	build := exec.Command("docker", "build", "-f", "cmd/artifacts/Dockerfile", "--build-arg", "VERSION="+testVersion, "-t", tag, ".")
	build.Dir = filepath.Join("..", "..")
	if said, code := output(t, build); code != 0 {
		t.Fatalf("docker build: %s", said)
	}
	t.Cleanup(func() { _ = exec.Command("docker", "rmi", "-f", tag).Run() })
	if got, code := output(t, exec.Command("docker", "run", "--rm", tag, "--version")); code != 0 || strings.TrimSpace(got) != "artifacts "+testVersion {
		t.Fatalf("the image's command says %q", got)
	}
	if runtime.GOOS != "linux" {
		return
	}
	p := startPreview(t)
	whoami := exec.Command("docker", "run", "--rm", "--network", "host", "-e", "ARTIFACTS_URL="+p.server, "-e", "ARTIFACTS_KEY="+p.keys.Admin, tag, "whoami", "--json")
	if got, code := output(t, whoami); code != 0 || !strings.Contains(got, "rowan@string.example") {
		t.Fatalf("the image against the preview (%d): %s", code, got)
	}
}
