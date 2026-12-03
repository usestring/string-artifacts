#!/usr/bin/env bash
# Every check the SDKs have, as the sdks job in .github/workflows/ci.yml runs them: their types current with
# openapi.yaml, each SDK's own tests and linters, then the contract suite against the preview server. Needs bun, Go,
# and Rust with clippy and rustfmt, and `bun install` already run at the repository root for the preview server. CI
# runs it on the oldest Go and Rust the SDKs support, go.mod's go line and Cargo.toml's rust-version.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

echo "== types against openapi.yaml"
bun sdks/codegen.ts --check

echo "== TypeScript"
(cd sdks/ts && bun install --frozen-lockfile && bun run typecheck && bun run test && bun run build)

echo "== Go"
(
  cd sdks/go
  unformatted=$(gofmt -l .)
  if [ -n "$unformatted" ]; then
    echo "gofmt would change: $unformatted" >&2
    exit 1
  fi
  go vet ./...
  go test ./...
)

echo "== Rust"
(cd sdks/rust && cargo fmt --check && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked)

echo "== contract suite"
bun test sdks/contract
