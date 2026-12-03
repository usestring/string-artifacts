# Security policy

## Reporting a vulnerability

Report vulnerabilities privately through GitHub: open the repository's **Security** tab and choose
**Report a vulnerability**. The report stays between you and the maintainers until a fix is
published. Please do not open a public issue, discussion or pull request for a security problem.

A useful report includes:

- the version or commit, and where it runs (Cloudflare Workers, the Docker image, or Bun)
- steps to reproduce, or a proof of concept
- what an attacker gains, and what access they need first

We acknowledge the report, confirm or dispute it, and agree a disclosure date with you. When a report
is confirmed, you are credited in the advisory unless you ask not to be.

## Supported versions

Fixes land on `main` and in the next release. The latest release is supported; older ones are not
patched, so upgrade to get a fix.

## Scope

String Artifacts serves pages that people and agents publish: HTML, CSS and JavaScript nobody
reviewed. Running that script is the product, so it is untrusted by design and runs only on the
content host, in a sandbox without `allow-same-origin`.
[`docs/security-model.md`](docs/security-model.md) describes the boundaries and what they do not
cover.

The cross-site scripting surface is where we most want reports:

- script that runs on the app host, the one that holds sign-in sessions: through a title,
  description, file name, provenance field or any other published text the gallery, viewer, agents
  or admin pages show
- artifact content that reaches the app host's cookies, session, storage or pages, or another
  artifact's files, from inside the sandbox

Also in scope:

- reading, listing or changing anything `authorize()` should refuse, or telling a missing artifact
  from one you may not see
- an API key doing more than its scope and restrictions allow, or an agent doing more than its
  sponsor holds
- choosing whom to act as (`X-Act-As`) from anything a model sends, or admin powers through an API key
- a view token, share link, password pass or session that opens more, or lasts longer, than it should
- a secret, key or password in a log, an event or an error message

Out of scope: content an instance's users publish (report it with the instance's own report link),
volumetric denial of service, the weaker isolation of a content host that shares the app host's
registrable domain (documented), missing rate limits on a self-hosted install that runs without the
documented settings, and issues in dependencies with no path through this code.
