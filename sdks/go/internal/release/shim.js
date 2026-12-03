#!/usr/bin/env node
"use strict";
// Runs the artifacts binary from the package for this platform, which npm installed as an optional dependency.
const { spawn } = require("node:child_process");
const { chmodSync } = require("node:fs");
const { constants } = require("node:os");

const platform = `${process.platform}-${process.arch}`;
const executable = process.platform === "win32" ? "artifacts.exe" : "artifacts";
let binary;
try {
  binary = require.resolve(`@usestring/string-artifacts-cli-${platform}/bin/${executable}`);
} catch {
  console.error(`artifacts: there is no build for ${platform} here; reinstall without --omit=optional, or see https://github.com/usestring/string-artifacts/tree/main/sdks/go/cmd/artifacts`);
  process.exit(1);
}
if (process.platform !== "win32") {
  try {
    chmodSync(binary, 0o755);
  } catch {
    // An install npm made read-only keeps the mode the package gave it.
  }
}
const child = spawn(binary, process.argv.slice(2), { stdio: "inherit" });
// A signal to this process goes to the binary too, so stopping the command never leaves the binary running.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => child.kill(signal));
}
child.on("error", (error) => {
  console.error(`artifacts: ${error.message}`);
  process.exit(1);
});
child.on("exit", (code, signal) => {
  if (!signal) process.exit(code ?? 1);
  process.removeAllListeners(signal);
  process.kill(process.pid, signal);
  // Node ignores some signals sent to itself, SIGPIPE among them; the shell's status for one stands in.
  process.exit(128 + (constants.signals[signal] ?? 0));
});
