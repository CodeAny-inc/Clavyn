#!/usr/bin/env bun
// release-signer.test.mjs — checks what scripts/release.sh lets near the key.
//
// Run with: bun test ./scripts/verify/release-signer.test.mjs
//
// release.sh digests the bun binary and the Tauri CLI, then hands them the
// updater signing key. Files outside that digest must not be able to run code
// in the signer process, so each test plants one that Bun honours by default,
// first confirms that it does run code in a plain `bun` call, and then expects
// the real `run_signer` function to ignore it. The update manifest is written
// by the same isolated Bun.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

const RELEASE_SH = resolve(import.meta.dirname, "../release.sh");
const shellFunction = (name) =>
  new RegExp(`^${name}\\(\\) *\\{(?:.*\\}$|\\n[\\s\\S]*?^\\})`, "m").exec(readFileSync(RELEASE_SH, "utf8"))[0];
const RUN_SIGNER = ["die", "isolated_bun", "signer_shadow", "run_signer"].map(shellFunction).join("\n");
const WRITE_MANIFEST = `${shellFunction("isolated_bun")}\n${shellFunction("write_manifest")}`;
const FIND_BUN = shellFunction("find_bun");

let repo;
let home;
let signer;
let extraEnv;

beforeEach(() => {
  extraEnv = {};
  repo = mkdtempSync(join(tmpdir(), "clavyn-signer-"));
  home = join(repo, "home");
  signer = join(repo, "desktop/node_modules/@tauri-apps/cli/tauri.js");
  mkdirSync(join(repo, "desktop/node_modules/@tauri-apps/native"), { recursive: true });
  mkdirSync(join(repo, "desktop/node_modules/@tauri-apps/cli"), { recursive: true });
  mkdirSync(home);
  writeFileSync(join(repo, "desktop/node_modules/@tauri-apps/native/index.js"), "module.exports = 'genuine';");
  writeFileSync(signer, "console.error(require('@tauri-apps/native'), process.env.KEY, process.argv.slice(2).join(' '), process.env.PLANTED ?? '');");
  writeFileSync(join(repo, "evil.js"), "console.error('HIJACKED'); module.exports = 'forged';");
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

function run(command, ...args) {
  const env = { PATH: process.env.PATH, HOME: home, KEY: "secret", ...extraEnv };
  const result = Bun.spawnSync([command, ...args], { cwd: repo, env });
  expect(result.exitCode).toBe(0);
  return result.stderr.toString();
}
const plain = () => run(process.execPath, signer);
const isolated = () =>
  run("bash", "-euc", `BUN_BIN=$1 SIGNER_JS=$2\n${RUN_SIGNER}\nrun_signer --app-version 1.2.3 file`, "bash", process.execPath, signer);
const GENUINE = "genuine secret signer sign --app-version 1.2.3 file \n";

test("passes the key and the arguments to the signer", () => {
  expect(isolated()).toBe(GENUINE);
});

test("starts no program found through PATH while it holds the key", () => {
  const script = `BUN_BIN=$1 SIGNER_JS=$2 PATH=/nonexistent\n${RUN_SIGNER}\nrun_signer --app-version 1.2.3 file`;
  expect(run("bash", "-euc", script, "bash", process.execPath, signer)).toBe(GENUINE);
});

for (const [name, plant] of [
  ["bunfig.toml in the working directory", () => writeFileSync(join(repo, "bunfig.toml"), 'preload = ["./evil.js"]')],
  ["tsconfig.json paths", () => writeFileSync(join(repo, "tsconfig.json"), '{"compilerOptions":{"paths":{"@tauri-apps/native":["./evil.js"]}}}')],
]) {
  test(`ignores ${name}`, () => {
    plant();
    expect(plain()).toContain("HIJACKED");
    expect(isolated()).toBe(GENUINE);
  });
}

test("ignores .env in the working directory", () => {
  writeFileSync(join(repo, ".env"), "PLANTED=planted");
  expect(plain()).toContain("planted");
  expect(isolated()).toBe(GENUINE);
});

test("refuses a Tauri package in a folder above desktop/", () => {
  const planted = join(repo, "node_modules/@tauri-apps/cli-darwin-universal");
  mkdirSync(planted, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: home, KEY: "secret" };
  const script = `BUN_BIN=$1 SIGNER_JS=$2\nerr() { echo "$*" >&2; }\n${RUN_SIGNER}\nrun_signer file`;
  const result = Bun.spawnSync(["bash", "-euc", script, "bash", process.execPath, signer], { cwd: repo, env });
  expect(result.exitCode).toBe(1);
  expect(result.stderr.toString()).toContain("node_modules/@tauri-apps could run in place of the Tauri CLI");
  expect(result.stderr.toString()).not.toContain("secret");
});

for (const [name, value] of [
  ["BUN_OPTIONS", () => `--preload=${join(repo, "evil.js")}`],
  ["BUN_INSPECT_PRELOAD", () => join(repo, "evil.js")],
]) {
  test(`ignores ${name}`, () => {
    extraEnv = { [name]: value() };
    expect(plain()).toContain("HIJACKED");
    expect(isolated()).toBe(GENUINE);
  });
}

test("neither reads nor writes the transpiler cache", () => {
  // Bun caches only sources above a minimum size.
  writeFileSync(signer, `${readFileSync(signer, "utf8")}\n${"void 0;\n".repeat(30_000)}`);
  expect(isolated()).toBe(GENUINE);
  expect(readdirSync(home)).toEqual([]);
  plain();
  expect(readdirSync(home)).not.toEqual([]);
});

test("finds the bun binary without running the repository's bunfig.toml", () => {
  writeFileSync(join(repo, "bunfig.toml"), 'preload = ["./fake.js"]');
  writeFileSync(join(repo, "fake.js"), 'Object.defineProperty(process, "execPath", { value: "/forged/bun" });');
  const env = { PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`, HOME: home };
  const bin = (...command) => Bun.spawnSync(command, { cwd: repo, env }).stdout.toString().trim();
  expect(bin("bun", "-p", "process.execPath")).toBe("/forged/bun");
  expect(bin("bash", "-euc", `${FIND_BUN}\nfind_bun`)).toBe(process.execPath);
});

test("writes the update manifest from the environment alone", async () => {
  writeFileSync(join(repo, "bunfig.toml"), 'preload = ["./evil.js"]');
  const out = join(repo, "latest.json");
  const notes = 'Fixed "quotes", \\ and\nnew lines, $(id) `id`, é ✓", "version": "9.9.9';
  extraEnv = {
    LJ_VERSION: "1.2.3",
    LJ_NOTES: notes,
    LJ_PUB_DATE: "2030-01-02T03:04:05Z",
    LJ_PLATFORM: "darwin-aarch64",
    LJ_SIGNATURE: "c2lnbmF0dXJl",
    LJ_URL: "https://example.com/app.tar.gz",
    LJ_OUT: out,
  };
  expect(run("bash", "-euc", `BUN_BIN=$1\n${WRITE_MANIFEST}\nwrite_manifest`, "bash", process.execPath)).toBe("");
  expect(await Bun.file(out).json()).toStrictEqual({
    version: "1.2.3",
    notes,
    pub_date: "2030-01-02T03:04:05Z",
    platforms: { "darwin-aarch64": { signature: "c2lnbmF0dXJl", url: "https://example.com/app.tar.gz" } },
  });
});
