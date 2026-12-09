// Rebuilds dist/ from crates/registry: the core module from cargo, wrapped as
// a WebAssembly component, then transpiled to JavaScript bindings and core
// modules the browser loads.
//
// dist/ is committed: the site builds with npm alone, without Rust. CI runs
// this script and fails if dist/ changes, so what is committed is what the
// source builds. The build is reproducible because the toolchain is pinned
// (rust-toolchain.toml), the lockfiles are committed, and local paths are
// remapped out of the binary.
//
// The host is part of the build: cargo mixes `rustc -vV`, host triple
// included, into each crate's metadata hash, which changes the wasm. dist/ is
// built and checked on aarch64-apple-darwin. On another host, run this only
// to test, and take the bytes to commit from the CI job's registry-dist
// artifact.

import { execFileSync } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { transpileBytes, writeFiles } from "@bytecodealliance/jco-transpile";
import { componentNew } from "@bytecodealliance/jco-transpile/wasm-tools";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const dist = resolve(here, "../dist");
const cargoHome = process.env.CARGO_HOME ?? join(homedir(), ".cargo");
const target = "wasm32-unknown-unknown";
// The workspace's `contract` profile on purpose, though this is not a Soroban
// contract: it is the workspace's size-tuned release profile (opt-level z,
// LTO, one codegen unit, panic abort, stripped), which is what a wasm the
// browser downloads wants. A change to it changes these bytes, and CI's
// drift check then says so.
const profile = "contract";

// rustc names the standard library's sources /rustc/<commit>/... unless the
// rust-src component is installed, in which case it names the local copy.
// Map the local copy back so both builds embed the same strings.
const rustc = (args) => execFileSync("rustc", args, { cwd: root, encoding: "utf8" }).trim();
const sysroot = rustc(["--print", "sysroot"]);
const commit = /^commit-hash: (\w+)$/m.exec(rustc(["-vV"]))[1];
const remaps = {
  [root]: "/nido",
  [cargoHome]: "/cargo",
  [join(sysroot, "lib/rustlib/src/rust")]: `/rustc/${commit}`,
};

execFileSync(
  "cargo",
  [
    "rustc",
    "--locked",
    "-p",
    "nido-registry-component",
    "--crate-type",
    "cdylib",
    "--target",
    target,
    "--profile",
    profile,
  ],
  {
    cwd: root,
    stdio: "inherit",
    env: {
      ...process.env,
      CARGO_ENCODED_RUSTFLAGS: Object.entries(remaps)
        .map(([from, to]) => `--remap-path-prefix=${from}=${to}`)
        .join("\x1f"),
    },
  },
);

const core = await readFile(join(root, "target", target, profile, "nido_registry_component.wasm"));
const component = await componentNew(core);
const { files } = await transpileBytes(component, {
  name: "registry",
  instantiation: "async",
  nodejsCompat: false,
  validLiftingOptimization: true,
  minify: true,
  outDir: dist,
});

await rm(dist, { recursive: true, force: true });
await writeFiles(files);
console.log(`wrote ${Object.keys(files).length} files to ${dist}`);
