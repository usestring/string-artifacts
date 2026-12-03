# Contributing

Issues and pull requests are welcome. For a large change, open an issue first so the design can be
agreed before the code is written. Report a security problem privately instead, as
[`SECURITY.md`](SECURITY.md) describes.

## Building and testing

You need Bun 1.4 or newer. Docker runs the other stores and the image checks.

```bash
bun install
bun run typecheck
bun run test        # over bun:sqlite built from migrations/, an in-memory file store and fake sign-in
bun run preview     # the real server on sample data at http://localhost:8787, no account needed
```

`STORE` (`d1`, `sqlite` or `postgres`) and `BLOBS` (`r2`, `fs` or `s3`) run the same suite over other
stores, and it passes on every pair. [`docs/development.md`](docs/development.md) has the two containers that match
the defaults, and `scripts/docker_smoke.sh <image>` checks a built image end to end.

The SDKs need Go and Rust as well. `sdks/check.sh` runs their codegen check, each SDK's tests and linters, and the
contract suite ([`sdks/README.md`](sdks/README.md#the-contract-suite)). `ARTIFACTS_E2E=1 go test ./cmd/artifacts`
from `sdks/go` runs the `artifacts` command end to end ([its tests](sdks/go/cmd/artifacts/README.md#tests)).

CI runs all of these on every pull request, plus a secret scan of the whole history and CodeQL. It needs no secrets,
so it runs on a fork as is.

## Pull requests

- One concern per pull request. Say what changed and why, and how you checked it.
- Pull requests are squash-merged, so the title becomes the commit on `main`, and releases are cut
  from those titles: write it as a [conventional commit](https://www.conventionalcommits.org/), such as
  `feat: add folder icons` or `fix: keep the share link's expiry on reissue`.
- Sign off every commit (`git commit -s`), as the
  [Developer Certificate of Origin](#developer-certificate-of-origin) below describes.
- Add or update tests with the change, including each way it refuses.
- Agents and services call the MCP tools and REST routes, so never rename or remove a tool, route,
  argument or response field. Add new ones beside them.
- A migration is a new numbered file in `migrations/` with its Postgres twin of the same name in
  `migrations/postgres/`. Never edit one that has shipped. Code must work both before and after it
  runs: check for what it adds (`hasTable`, `hasColumn`), as the existing features do.
- Update `README.md`, or the page under `docs/` that covers it, when behaviour changes, and
  [`docs/security-model.md`](docs/security-model.md) when a boundary does. Write for people running an instance
  of their own, as [`AGENTS.md`](AGENTS.md) describes.

## Developer Certificate of Origin

You contribute under the Apache License 2.0 that covers this repository ([`LICENSE`](LICENSE)). As its
section 5 provides, what you submit is licensed on the same terms as the rest of the code (inbound =
outbound), and there is no separate agreement to sign. Instead, you sign off every commit, which
certifies the [Developer Certificate of Origin](https://developercertificate.org/) (DCO) 1.1 for it:

```text
Developer Certificate of Origin
Version 1.1

Copyright (C) 2004, 2006 The Linux Foundation and its contributors.

Everyone is permitted to copy and distribute verbatim copies of this
license document, but changing it is not allowed.


Developer's Certificate of Origin 1.1

By making a contribution to this project, I certify that:

(a) The contribution was created in whole or in part by me and I
    have the right to submit it under the open source license
    indicated in the file; or

(b) The contribution is based upon previous work that, to the best
    of my knowledge, is covered under an appropriate open source
    license and I have the right under that license to submit that
    work with modifications, whether created in whole or in part
    by me, under the same open source license (unless I am
    permitted to submit under a different license), as indicated
    in the file; or

(c) The contribution was provided directly to me by some other
    person who certified (a), (b) or (c) and I have not modified
    it.

(d) I understand and agree that this project and the contribution
    are public and that a record of the contribution (including all
    personal information I submit with it, including my sign-off) is
    maintained indefinitely and may be redistributed consistent with
    this project or the open source license(s) involved.
```

A sign-off is a line at the end of the commit message with your real name and email address. Anonymous
contributions can't be accepted.

```text
Signed-off-by: Jane Doe <jane.doe@example.com>
```

`git commit -s` (`--signoff`) adds it from your `user.name` and `user.email`. A check on every pull request
fails when a commit has no sign-off that matches its author's name and email. To sign off commits you have
already made, amend them and push the branch again:

```bash
git commit --amend --no-edit --signoff   # the last commit
git rebase --signoff HEAD~3              # the last three commits
git push --force-with-lease
```
