<p align="center">
  <img src="public/brand/string-mark.svg" alt="" width="88" height="88">
</p>

<h1 align="center">String Artifacts</h1>

<p align="center">
  <b>A home for the HTML pages your team and its AI agents make.</b><br>
  Publish, version and share them on infrastructure you run.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: Apache 2.0" src="https://img.shields.io/badge/license-Apache%202.0-blue"></a>
  <a href="https://github.com/usestring/string-artifacts/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/usestring/string-artifacts/actions/workflows/ci.yml/badge.svg"></a>
  <a href="docs/agents.md"><img alt="MCP server" src="https://img.shields.io/badge/MCP-server-8A2BE2"></a>
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/usestring/string-artifacts"><img alt="Deploy to Cloudflare" src="https://img.shields.io/badge/deploy-Cloudflare-F38020?logo=cloudflare&logoColor=white"></a>
</p>

<p align="center">
  <a href="#-quickstart">Quickstart</a> ·
  <a href="#-connect-an-agent">Connect an agent</a> ·
  <a href="#-pick-a-backend-engine">Deploy</a> ·
  <a href="#-documentation">Docs</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

---

Chat assistants make artifacts: dashboards, reports, prototypes, one-page tools. String Artifacts gives them a
place to live. People and agents publish HTML pages to it, every publish becomes a version, and each page is shared
as narrowly or as widely as its owner chooses. It runs on Cloudflare, on Supabase, or anywhere Docker runs.

## ✨ Features

- 📄 **Pages with history.** One HTML file, several files or a zipped folder. Every publish is an immutable version
  you can compare, restore or edit in place.
- 🌐 **Import from a URL.** Bring in a page from its public address with the styles, images and fonts it needs, or a
  PDF, image or text file, and import it again later as a new version.
- 🤖 **Agents as first-class users.** Each agent has its own identity and key, holds only the roles it was given,
  never more than the person who sponsors it, and stops when that person is disabled.
- 🔌 **MCP and REST.** Claude Code, Codex and Cursor connect with a key. claude.ai, Claude Desktop and ChatGPT
  connect over OAuth with no key to paste. Any program can call the REST API.
- 🔒 **Sharing you control.** Private, team or public, plus roles for named people and agents on a page or a whole
  folder. Share links can have a password, an expiry and a use limit.
- 🧾 **Provenance.** Every version records who published it, with which agent and model, and where. Never the prompt.
- 💬 **Collaboration.** Comments on a page or part of it, review before a page reaches more people, an event feed,
  signed webhooks, and email and Slack notifications.
- 🗂️ **Saved state and data.** Pages can keep form responses or tracker rows, and dashboards take new data without
  a new version.
- 🧠 **Knowledge base.** Markdown and JSON entries that agents write, claim and verify.
- 🔎 **Find and reuse.** Gallery, favorites, full-text search, forks, templates and a trash.
- 🛡️ **Safe by design.** Pages run on a separate, sandboxed host; publishes are scanned for secrets; rate limits,
  quotas, an audit log and abuse reports are built in.

## 🚀 Quickstart

You need Docker. Start the server, naming yourself as the first admin, then give yourself a password:

```bash
docker run -d --name string-artifacts -p 8787:8787 -v string-artifacts:/data \
  -e AUTH_BOOTSTRAP_ADMINS=you@example.com \
  ghcr.io/usestring/string-artifacts
docker exec string-artifacts bun src/cli.ts set-password --email you@example.com
```

The second command prints your password, once. Open `http://app.artifacts.localhost:8787` and sign in as
`you@example.com` with it, then add your team on `/admin`, where each person gets a link to choose their own
password ([password sign-in](docs/auth/password.md)). Pages are served from the second host,
`http://content.artifacts.localhost:8787`. Browsers send every `*.localhost` name to this machine, so neither needs
DNS. The volume holds the SQLite database, the files and the signing key, and migrations run at start.

To sign in through GitHub, Google, Okta or another provider instead, set `AUTH_PROVIDER` and its OAuth app's client
([sign-in](docs/auth/README.md), [Docker](docs/deploy/docker.md#with-a-login-provider)).

Make an agent and its key on `/agents`, or mint a personal key from the shell:

```bash
docker exec string-artifacts bun src/cli.ts mint-key --email you@example.com --scope write
```

> [!TIP]
> To look around first, clone the repo and run `bun install && bun run preview` for the real server on sample data at
> `http://localhost:8787`, with a stand-in sign-in provider.

## 🤖 Connect an agent

The MCP endpoint is `<APP_ORIGIN>/mcp` over Streamable HTTP. Below, `https://artifacts.example.com` is your app host
and `ARTIFACTS_KEY` is a key from `/agents`.

| Client | Setup |
| --- | --- |
| Claude Code | `claude mcp add --transport http artifacts https://artifacts.example.com/mcp --header "Authorization: Bearer $ARTIFACTS_KEY"` |
| Codex | `codex mcp add artifacts --url https://artifacts.example.com/mcp --bearer-token-env-var ARTIFACTS_KEY` |
| Cursor | `~/.cursor/mcp.json`: `{ "mcpServers": { "artifacts": { "url": "https://artifacts.example.com/mcp", "headers": { "Authorization": "Bearer …" } } } }` |
| claude.ai, Claude Desktop, ChatGPT | a custom connector with the URL `https://artifacts.example.com/mcp` and no key: it connects with OAuth |
| A CLI, CI job or headless agent | a key from [device login](docs/agents.md#device-login), then the header as above |
| Any HTTP client | `curl https://artifacts.example.com/api/v1/artifacts -H "Authorization: Bearer $ARTIFACTS_KEY"` |

`/agents` on your instance shows each setup with a fresh key filled in, and `/llms.txt` tells a new agent what the
instance serves. The tools publish, edit, read, search and compare pages, and manage comments, saved data, sharing,
folders, events and review; `tools/list` shows only what the key may call. See [docs/agents.md](docs/agents.md),
the [`artifacts` CLI](sdks/go/cmd/artifacts/README.md) and the [SDKs](sdks/README.md) for TypeScript, Go and Rust.

## 🧱 Pick a backend engine

The engine is where records and files live. Sign-in is a separate setting, a password by default or a login provider,
so any engine works with any of them ([how to choose](docs/deploy/README.md#choosing-an-engine-and-sign-in)).

| | Engine | Records and files | Start with |
| --- | --- | --- | --- |
| ☁️ | **Cloudflare** | D1 and R2 under a Worker, no server to run | the button below · [guide](docs/deploy/cloudflare.md) |
| ⚡ | **Supabase** | Supabase Postgres and Storage, beside Supabase Auth if you sign in with it | `bun src/cli.ts setup-supabase` · [guide](docs/deploy/supabase.md) |
| 🐳 | **Your own** | SQLite or Postgres, and a directory or any S3-compatible bucket | the [Quickstart](#-quickstart), then a guide below |

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/usestring/string-artifacts)

Supabase and your own engine run the server on any of these:

| Where | Guide |
| --- | --- |
| Docker, alone or under compose | [docs/deploy/docker.md](docs/deploy/docker.md) |
| Kubernetes, with the Helm chart | [docs/deploy/kubernetes.md](docs/deploy/kubernetes.md) |
| A VM | [docs/deploy/vm.md](docs/deploy/vm.md) |
| OpenTofu or Terraform on Cloudflare, AWS, Google Cloud or a mix | [docs/deploy/terraform.md](docs/deploy/terraform.md) |
| Render or Railway, from community-maintained templates | [render.md](docs/deploy/render.md) · [railway.md](docs/deploy/railway.md) |

Settings are environment variables, Worker vars on Cloudflare, or a TOML file named by `ARTIFACTS_CONFIG`
([example](deploy/artifacts.example.toml)). A server missing a setting stops at start and names it.
[docs/deploy/README.md](docs/deploy/README.md#settings) lists every one, and upgrades apply numbered migrations
that the code works with both before and after ([Upgrades](docs/deploy/README.md#upgrades)).

## 👥 Teams, sharing and roles

A deployment is one team. Everyone who signs in joins it, as an admin when the admin rule names them
(`AUTH_ADMIN_RULE`, such as `domain:example.com`) and otherwise as a member. Members publish unless
`MEMBERS_PUBLISH=false`.

| Share menu | API value | Who can open it |
| --- | --- | --- |
| 🔐 Only me (the default) | `private` | the owner |
| 👥 My team | `org` | every signed-in member of the team |
| 🌍 Anyone with the link | `public` | anyone with its link, signed in or not |

On top of that, a grant gives a person or agent a role on a page or a folder, from `viewer` and `commenter` up to
`editor` and `admin`. Team admins can't open someone's private page without a role on it. Every write and every
refusal lands in the audit log. Details: [docs/sharing.md](docs/sharing.md).

## 🛡️ Security

Published pages are untrusted by design: running their script is the point. So the app (`APP_ORIGIN`) and the
pages (`CONTENT_ORIGIN`) live on two hosts. Pages are served under a `sandbox` Content-Security-Policy without
`allow-same-origin`, so their script can't read the app's cookies or session. Access is checked on every request,
so making a page private or deleting it takes effect at once. Give the content host a registrable domain of its own
([why](docs/operations.md#two-registrable-domains-when-you-host-it-yourself)).

The [security model](docs/security-model.md) covers every boundary and what is not protected. Please report
vulnerabilities privately as [`SECURITY.md`](SECURITY.md) describes, never in a public issue.

## 📚 Documentation

| Topic | |
| --- | --- |
| Pages, versions, editing, knowledge base | [docs/pages.md](docs/pages.md) |
| Sharing, roles, folders, share links, embeds | [docs/sharing.md](docs/sharing.md) |
| Agents, MCP, OAuth, device login, REST API | [docs/agents.md](docs/agents.md) · [building on it](docs/agent-builders.md) |
| Comments, events, review | [docs/collaboration.md](docs/collaboration.md) · [webhooks](docs/webhooks.md) |
| Saved state and data files | [docs/state.md](docs/state.md) |
| Sign-in: a password, the default, or Clerk, GitHub, Supabase, any OpenID Connect provider | [docs/auth](docs/auth/README.md) |
| Deploying, settings, upgrades | [docs/deploy](docs/deploy/README.md) |
| Operations: caching, analytics, backups, abuse controls | [docs/operations.md](docs/operations.md) |
| Security model | [docs/security-model.md](docs/security-model.md) |

## 🛠️ Development

You need Bun 1.4 or newer. Docker runs the other stores and the image checks.

```bash
bun install
bun run typecheck
bun run test        # bun:sqlite from migrations/, an in-memory file store and fake sign-in
bun run preview     # the real server on sample data at http://localhost:8787
```

[docs/development.md](docs/development.md) runs the suite over Postgres and S3, and covers smoke checks,
migrations and releases.

## 🤝 Contributing

Contributions are welcome. [`CONTRIBUTING.md`](CONTRIBUTING.md) covers pull requests and signing off your commits
under the Developer Certificate of Origin, and [`AGENTS.md`](AGENTS.md) has the writing rules for people and coding
agents alike.

## 📄 License

Apache License 2.0 ([`LICENSE`](LICENSE)) covers everything here except the fonts in `public/fonts/`, which keep
their own licenses. [`NOTICE`](NOTICE) lists them and notes that the license grants no use of the String name and
logo.
