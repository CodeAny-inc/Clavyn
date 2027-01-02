#!/usr/bin/env bun
// check-comments.test.mjs — regression tests for check-comments.mjs.
//
// Run with: bun test ./scripts/verify/check-comments.test.mjs
//
// The scanner is line-oriented, and its comment regex ends in `(.*)$`, which
// `\r` does not satisfy. A working tree checked out with CRLF therefore has to
// produce the same verdict as one checked out with LF, or the check reports
// success on files it never actually read. These tests run the real CLI as a
// subprocess so they cover the contract the verification workflow depends on:
// the exit code and the JSON on stdout.

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "../..");
const SCANNER = join(import.meta.dirname, "check-comments.mjs");

// Two fixtures with byte-identical logical content, differing only in line
// terminator. The violating line is held in a string literal rather than a
// real comment so this file stays clean under its own scanner.
const VIOLATION_LINE = "  // This implements the SSH transport handshake.";
const CLEAN_LINE = "  // Establishes an SSH session over the configured transport.";

function fixtureBody(commentLine, eol) {
  return ["export function connect() {", commentLine, "  return 1;", "}", ""].join(eol);
}

// Runs the scanner over one fixture and returns { code, result }.
function scan(commentLine, eol, name) {
  const dir = mkdtempSync(join(ROOT, ".check-comments-test-"));
  try {
    const file = join(dir, name);
    writeFileSync(file, fixtureBody(commentLine, eol), "utf8");
    const { exitCode, stdout } = Bun.spawnSync([process.execPath, SCANNER, file]);
    return { code: exitCode, result: JSON.parse(stdout.toString()) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ENCODINGS = [
  ["LF", "\n"],
  ["CRLF", "\r\n"],
];

for (const [label, eol] of ENCODINGS) {
  test(`flags a history comment in a ${label} file`, () => {
    const { code, result } = scan(VIOLATION_LINE, eol, "fixture.ts");
    expect(result.files, `${label}: the fixture should be discovered`).toBe(1);
    expect(result.ok, `${label}: the violation should be reported`).toBe(false);
    expect(result.count).toBe(1);
    expect(result.findings[0].pattern).toBe("this-implements");
    expect(code, `${label}: a violation must exit non-zero`).toBe(1);
  });

  test(`accepts a documentation comment in a ${label} file`, () => {
    const { code, result } = scan(CLEAN_LINE, eol, "fixture.ts");
    expect(result.files, `${label}: the fixture should be discovered`).toBe(1);
    expect(result.ok, `${label}: no violation should be reported`).toBe(true);
    expect(result.count).toBe(0);
    expect(code).toBe(0);
  });
}

test("CRLF and LF reach the same verdict", () => {
  const lf = scan(VIOLATION_LINE, "\n", "fixture.ts");
  const crlf = scan(VIOLATION_LINE, "\r\n", "fixture.ts");
  expect(crlf.code).toBe(lf.code);
  expect(crlf.result.count).toBe(lf.result.count);
  expect(crlf.result.findings[0].pattern).toBe(lf.result.findings[0].pattern);
  expect(crlf.result.findings[0].line).toBe(lf.result.findings[0].line);
  // The reported comment text must not carry a stray carriage return.
  expect(crlf.result.findings[0].comment).toBe(lf.result.findings[0].comment);
});
