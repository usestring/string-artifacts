# artifacts

[String Artifacts](../../../../README.md) from a terminal: publish, list, pull, share and sync pages, for people,
for agents such as Claude Code and Codex, and for CI. One static binary for macOS, Linux and Windows, written on the
[Go SDK](../../README.md).

```bash
artifacts login --server https://artifacts.example.com
artifacts publish ./report --title "Weekly report"     # a folder with index.html at its top, or one .html file
artifacts import https://example.com/launch-notes      # a copy of a public page, with what it needs to render
artifacts share art_Xyz --expires 7d                    # a link anyone can open, for a week
artifacts share art_Xyz --label "Acme" --one-time       # one more link, for one recipient's browser
artifacts pull art_Xyz@3 --out ./report-v3
artifacts sync ./notes --project "Reports/Weekly"       # a folder and a project, both ways, pages and notes
```

## Install

| Channel | Command |
| --- | --- |
| Homebrew | `brew install usestring/tap/artifacts` |
| npm | `npx @usestring/string-artifacts-cli <command>`, or `npm install -g @usestring/string-artifacts-cli` |
| Go | `go install github.com/usestring/string-artifacts/sdks/go/cmd/artifacts@latest` |
| Docker | `docker run --rm -e ARTIFACTS_URL -e ARTIFACTS_KEY -v "$PWD:/work" --user "$(id -u):$(id -g)" ghcr.io/usestring/string-artifacts-cli publish /work/report` |
| Release archive or script | Download from a release and check it against that release's `checksums.txt` before running it, below |

Set `version` to a release of the command (tagged `cli-v<version>` on the
[releases page](https://github.com/usestring/string-artifacts/releases)). On macOS or Linux, download the release's
install script and checksums, check the script, then run it:

```bash
version=1.0.0
base="https://github.com/usestring/string-artifacts/releases/download/cli-v$version"
curl -fsSLO "$base/install.sh" &&
  curl -fsSLO "$base/checksums.txt" &&
  (grep ' install.sh$' checksums.txt | shasum -a 256 -c -) &&
  ARTIFACTS_VERSION="$version" sh install.sh
```

On Windows, in PowerShell:

```powershell
$version = "1.0.0"
$base = "https://github.com/usestring/string-artifacts/releases/download/cli-v$version"
Invoke-WebRequest "$base/install.ps1" -OutFile install.ps1; Invoke-WebRequest "$base/checksums.txt" -OutFile checksums.txt
$expected = (Get-Content checksums.txt | Where-Object { $_ -match '  install\.ps1$' } | Select-Object -First 1).Split(" ")[0]
if ((Get-FileHash -Algorithm SHA256 install.ps1).Hash.ToLower() -ne $expected) { throw "install.ps1 does not match checksums.txt" }
$env:ARTIFACTS_VERSION = $version; powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
```

To skip the script, download `artifacts_<os>_<arch>.tar.gz` (`.zip` on Windows) and `checksums.txt` the same way,
run `grep ' artifacts_<os>_<arch>.tar.gz$' checksums.txt | shasum -a 256 -c -`, then extract the `artifacts` binary
onto your PATH.

The scripts also check the archive against the release's `checksums.txt` before installing anything. They take
`ARTIFACTS_VERSION` (default: the newest release), `ARTIFACTS_INSTALL_DIR` (default `~/.local/bin`, or
`%LOCALAPPDATA%\Programs\artifacts`, which the Windows script adds to your PATH unless `ARTIFACTS_NO_MODIFY_PATH=1`)
and `ARTIFACTS_DOWNLOAD_URL`, a mirror holding a release's files.

## Signing in

`artifacts login --server URL` signs in in the browser, as an OAuth connection the server's consent page makes. Choose
**Me** to publish as yourself, or a new agent that holds only the roles you give it, and read only or read and write.
A new connection leaves out the tools that delete, and `create_key`, unless you tick them, and caps pages at org
unless you raise it. On a machine whose browser is elsewhere, `--no-browser` prints the address; paste back the address
the browser ends on, the one that does not load.

| Where | How |
| --- | --- |
| A laptop | `artifacts login --server URL`, in the browser |
| A server or CI that keeps a profile | `artifacts login --server URL --key < key.txt` |
| CI that keeps nothing | set `ARTIFACTS_URL` and `ARTIFACTS_KEY`; no login |

Keys come from the server's Agents page, or from `artifacts keys create`, which only a key or connection with "Make an
API key" ticked may run: no key gets it by default. A profile is one server and how to call it; `--profile NAME` or
`ARTIFACTS_PROFILE` picks one, and `artifacts profiles use NAME` sets the default. `ARTIFACTS_KEY` goes only to
`ARTIFACTS_URL`, never to a profile's server, and `--profile` uses the profile even when it is set. `artifacts logout`
forgets a profile and ends its browser connection; with `--revoke` it also revokes a profile's key on the server, and
signs out even when that is refused.

Profiles live in `config.json` in the user configuration directory (`~/.config/string-artifacts` on Linux,
`~/Library/Application Support/string-artifacts` on macOS, `%AppData%\string-artifacts` on Windows), or in
`ARTIFACTS_CONFIG_DIR`. The file holds keys and tokens, so it is readable by its owner alone. A browser connection's
access token lasts an hour and is renewed from its refresh token, which works once: a program that shares the file
takes `config.lock` beside it (create it exclusively, and delete it when done), reads the file again, renews only if
the token there has run out too, and saves before letting go. A command still running when its token runs out renews
it the same way and carries on.

## Commands

| Command | What it does |
| --- | --- |
| `login`, `logout`, `whoami`, `profiles` | Sign in and out, show who a profile acts as and what its key may do, list or pick profiles |
| `publish <file.html\|dir\|->` | A new artifact (`--title`, `--description`, `--visibility`, `--project`), or with `--id` its next version; `--expected-version` refuses to overwrite a version you never read. `-` reads the page from stdin. `--state` then adds the saved data and data files `pull --state` kept in the folder, and turns saved state on with its rules where it is off |
| `import <https address>` | A copy of a public page with the files it needs, or of a PDF, image, Markdown, CSV, JSON or text file, fetched by the server: a new artifact (`--title`, `--description`, `--visibility`, `--project`), or with `--id` its next version (`--expected-version`). Prints what it left at its address, and why, on stderr |
| `list` | `--scope all\|mine\|org\|public\|shared\|trash`, `--project`, `--query`, `--owner`, `--sort`, `--limit`, `--cursor`, or `--all` pages |
| `open <id>` | Opens it in the browser; `--print` prints its address |
| `pull <id>[@version]` | Every file of a version, into `--out` (default: a folder named after the title). `--state`, for its editors, also keeps its shared saved data and its data files in the folder's `.artifacts/state.json`, which publishing leaves out |
| `versions <id>`, `diff <id> [FROM [TO]]` | Its versions; what changed between two of them (default: the current one and the one before), `--path` for a file other than index.html |
| `delete <id>`, `restore <id>` | To the trash and back; `delete --purge` deletes it for good |
| `share <id>` | Makes it public, and gives its public link `--expires` (`7d`, `12h`, `2026-12-31`), `--password` (read from stdin), and `--one-time` or `--max-opens N`, how many browsers may open it. `--label NAME` makes one more link, for a recipient, with its own limits. A link with any of these makes the page open only through its links |
| `revoke <id> [LINK-ID]` | Turns a link off for good; `--reissue` makes a new one in its place, with the same label and limits |
| `sync <dir> --project P` | Below |
| `keys list\|create\|revoke` | Keys that act as you or as an agent you made (`--agent`); `create NAME --write --expires 90d --tools a,b --max-visibility org --project P` prints the key once on stdout |
| `projects [list\|create]` | `--parent`, `--all` for every level; `create NAME --parent P` |

An artifact is named by its id (`art_…`), `id@version`, or its address. A project is named by its id (`prj_…`) or its
path, such as `Reports/Weekly`.

## For scripts and agents

Every command takes `--json` and then writes one JSON value on stdout: the result, or `{"error": {"kind", "message",
"status", "code", "current_version"}}`. Notes for people go to stderr. The exit status tells failures apart:

| Status | Meaning | `kind` |
| --- | --- | --- |
| 0 | done | |
| 1 | failed: the server, the connection, a quota or a bad request | `server`, `connection`, `too_large`, `rate_limited`, `bad_request`, `failed` |
| 2 | the command was used wrongly | `usage` |
| 3 | not signed in, or the key or sign-in was refused | `unauthorized` |
| 4 | forbidden: too low a role, or a key that may not call the tool | `forbidden` |
| 5 | not found, or deleted | `not_found`, `gone` |
| 6 | conflict: a version published meanwhile, or sync conflicts | `version_conflict`, `conflict` |

`ARTIFACTS_AGENT` and `ARTIFACTS_CHANNEL` (lowercase letters, digits and hyphens, such as `claude-code` and
`terminal`) record how each version was made, as `publish_artifact`'s `provenance` does. `ARTIFACTS_MAX_FILES` and
`ARTIFACTS_MAX_MEGABYTES` match an instance that sets its own limits, which the command checks before sending.

## Sync

`artifacts sync DIR --project P` keeps a folder and a project alike, both ways, so people can work on the same files in
Obsidian, VS Code or any editor. Each page filed in the project is a folder of its files, named after its title, and
each knowledge entry is a Markdown (`.md`) or JSON (`.json`) file at the top, named by its title as it is. Projects
inside it are not synced.

- A folder new here with an `index.html` at its top is published into the project (`--visibility`, private unless
  given). One without is skipped. A `.md` or `.json` file new here becomes an entry titled by its name; a JSON file
  that does not parse is reported and left alone.
- `DIR/.artifacts/sync.json` pins each artifact: its folder or file, the version last synced and the sha256 of each
  file then. A side changed when it differs from its pin.
- A change on one side goes to the other. A publish names the pinned version as `expected_version`, so a version
  published meanwhile is a conflict, never overwritten.
- A change on both sides is a conflict: sync changes neither side, finishes the rest and exits 6. `--prefer local`
  publishes the folder over the server's version, which stays in the history; `--prefer remote` replaces the folder,
  after copying it to `DIR/.artifacts/backup`. Both sides alike need no settling.
- A folder deleted here moves its artifact to the trash, where `artifacts restore` brings it back. An artifact deleted
  there deletes its folder, after the same backup. One that moved out of the project, or that you can no longer open,
  stops syncing and its folder stays.
- A change that waits for a person's review is reported as held, with the review's address. A change to a page or
  entry is sent again by the next sync, in place of the one waiting; a new one is not, and syncs once approved.
- `--dry-run` says what would change. Dot files and folders are never synced.

## Releasing

Nothing is published from here. `go run ./internal/release -version 1.0.0 -out dist`, from `sdks/go`, builds what a
release needs: `artifacts_<os>_<arch>.tar.gz` (and `.zip` for Windows) for macOS, Linux and Windows on amd64 and arm64,
`install.sh` and `install.ps1`, `checksums.txt` covering all of those, the Homebrew formula in
`dist/homebrew/artifacts.rb`, and the npm packages in `dist/npm`. A person then publishes each release, from the
public repository at the release's commit:

1. The release: `gh release create cli-v1.0.0 dist/*.tar.gz dist/*.zip dist/install.sh dist/install.ps1 dist/checksums.txt --repo usestring/string-artifacts --title "artifacts 1.0.0"`
2. Go: `git tag -s sdks/go/v1.0.0 -m "Go SDK and artifacts 1.0.0" && git push origin sdks/go/v1.0.0`, then
   `GOPROXY=https://proxy.golang.org go list -m github.com/usestring/string-artifacts/sdks/go@v1.0.0`
3. Homebrew: copy `dist/homebrew/artifacts.rb` to `Formula/artifacts.rb` in `usestring/homebrew-tap`, then commit and
   push it. That public repository is the tap `brew install usestring/tap/artifacts` reads; the first time, make it
   with `gh repo create usestring/homebrew-tap --public --clone`
4. npm: each platform package first, then the one people install:
   `for p in dist/npm/string-artifacts-cli-*; do (cd "$p" && npm publish --access public); done && (cd dist/npm/string-artifacts-cli && npm publish --access public)`
5. The image: `docker buildx build --platform linux/amd64,linux/arm64 --build-arg VERSION=1.0.0 -f cmd/artifacts/Dockerfile -t ghcr.io/usestring/string-artifacts-cli:1.0.0 -t ghcr.io/usestring/string-artifacts-cli:latest --push .`,
   then, the first time, make the `string-artifacts-cli` package public in its settings on GitHub, since GHCR makes a
   new package private

The TypeScript SDK and the Rust crate are released beside these:
[Versions and releases](../../../README.md#versions-and-releases).

## Tests

`go test ./...` from `sdks/go` runs the unit tests. With `ARTIFACTS_E2E=1`, after `bun install` at the repository root,
`go test ./cmd/artifacts` builds the command, starts `scripts/preview_server.ts` and runs every command against it,
signing in in the browser too, then builds a release for this platform and installs it by script, `go install` and
npm; `ARTIFACTS_E2E_BREW=1` adds Homebrew and `ARTIFACTS_E2E_DOCKER=1` the image. It runs on Linux, macOS
and Windows. CI runs it on Linux with the image, in the `cli` job of
[`.github/workflows/ci.yml`](../../../../.github/workflows/ci.yml), and the unit tests in its `sdks` job.
