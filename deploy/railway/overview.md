# Deploy and Host String Artifacts with Railway

String Artifacts is an artifact service for agents: Claude, Codex, Cursor, ChatGPT and your own agents publish
HTML pages, dashboards and reports over MCP or REST, each with its own key, and people open, share and review them.
Pages are served sandboxed from a host of their own.

## About Hosting String Artifacts

String Artifacts is one server with two hosts: the app (gallery, sign-in, API and MCP) and the content host, which
serves artifact pages under a sandbox so their scripts never run where sign-in cookies live. This template runs
the server twice, once per host, each on its own Railway domain, over one Postgres for the records and a Railway
bucket for the files. Sign-in goes through your own provider: GitHub, any OpenID Connect provider, or Clerk. The
server applies its database migrations when it starts, so deploying a new release is a redeploy.

## Common Use Cases

- Give each coding agent a key to publish its reports and dashboards where the team can open them
- Share agent-made pages inside a team, or publicly through a revocable link
- Keep a reviewable history of every version an agent published

## Dependencies for String Artifacts Hosting

- Postgres, for the records
- An S3-compatible bucket, for the files
- An OAuth app at a sign-in provider, such as a GitHub OAuth app

### Deployment Dependencies

- [String Artifacts](https://github.com/usestring/string-artifacts)
- [Sign-in providers](https://github.com/usestring/string-artifacts/blob/main/docs/auth/README.md)

### Why Deploy String Artifacts on Railway?

Railway is a singular platform to deploy your infrastructure stack. Railway will host your infrastructure so you
don't have to deal with configuration, while allowing you to vertically and horizontally scale it.

By deploying String Artifacts on Railway, you are one step closer to supporting a complete full-stack application
with minimal burden. Host your servers, databases, AI agents, and more on Railway.
