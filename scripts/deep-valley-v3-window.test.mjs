import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("./deep-valley-v3-window.ts", import.meta.url), "utf8");

test("v3 window monitor is read-only and does not touch pre-registration or verdict", () => {
  assert.doesNotMatch(source, /\bwriteFile\b/);
  assert.doesNotMatch(source, /\bwriteFileSync\b/);
  assert.doesNotMatch(source, /\bappendFile\b/);
  assert.doesNotMatch(source, /\bjudgeChallenger\b/);
  assert.doesNotMatch(source, /challengers\.json/);
  assert.match(source, /WINDOWS\s*=\s*\[/);
  assert.match(source, /深谷 v3 H4/);
  assert.match(source, /120/);
  assert.match(source, /60/);
});

test("v3 window monitor parses under node --check", () => {
  execFileSync(process.execPath, ["--experimental-strip-types", "--check", "scripts/deep-valley-v3-window.ts"], { stdio: "pipe" });
});
