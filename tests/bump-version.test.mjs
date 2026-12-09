// Modified from openai/codex-plugin-cc for Google Antigravity.
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "bump-version.mjs");

function writeJson(filePath, json) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(json, null, 2)}\n`);
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function makeVersionFixture() {
  const root = makeTempDir();

  writeJson(path.join(root, "package.json"), {
    name: "codex-plugin-antigravity",
    version: "1.0.2"
  });
  writeJson(path.join(root, "package-lock.json"), {
    name: "codex-plugin-antigravity",
    version: "1.0.2",
    lockfileVersion: 3,
    packages: {
      "": {
        name: "codex-plugin-antigravity",
        version: "1.0.2"
      }
    }
  });
  writeJson(path.join(root, "plugins", "codex", "plugin.json"), {
    name: "codex",
    version: "1.0.2"
  });

  return root;
}

test("bump-version updates every release manifest", () => {
  const root = makeVersionFixture();

  const result = run("node", [SCRIPT, "--root", root, "1.2.3"], {
    cwd: ROOT
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(readJson(path.join(root, "package.json")).version, "1.2.3");
  assert.equal(readJson(path.join(root, "package-lock.json")).version, "1.2.3");
  assert.equal(readJson(path.join(root, "package-lock.json")).packages[""].version, "1.2.3");
  assert.equal(readJson(path.join(root, "plugins", "codex", "plugin.json")).version, "1.2.3");
});

test("bump-version check mode reports stale metadata", () => {
  const root = makeVersionFixture();
  writeJson(path.join(root, "package.json"), {
    name: "codex-plugin-antigravity",
    version: "1.0.3"
  });

  const result = run("node", [SCRIPT, "--root", root, "--check"], {
    cwd: ROOT
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /plugins\/codex\/plugin\.json version/);
  assert.match(result.stderr, /package-lock\.json version/);
});

test("bump-version leaves earlier manifests untouched when a later manifest fails to read", () => {
  const root = makeVersionFixture();
  fs.unlinkSync(path.join(root, "plugins", "codex", "plugin.json"));

  const result = run("node", [SCRIPT, "--root", root, "9.9.9"], {
    cwd: ROOT
  });

  assert.notEqual(result.status, 0);
  assert.equal(readJson(path.join(root, "package.json")).version, "1.0.2");
  assert.equal(readJson(path.join(root, "package-lock.json")).version, "1.0.2");
});
