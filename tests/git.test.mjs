// Modified from openai/codex-plugin-cc for Google Antigravity.
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import {
  collectReviewContext,
  detectDefaultBranch,
  ensureGitRepository,
  getWorkingTreeState,
  resolveReviewTarget
} from "../plugins/codex/scripts/lib/git.mjs";
import { initGitRepo, makeTempDir, run, writeExecutable } from "./helpers.mjs";

test("resolveReviewTarget prefers working tree when repo is dirty", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");

  const target = resolveReviewTarget(cwd, {});

  assert.equal(target.mode, "working-tree");
});

test("resolveReviewTarget falls back to branch diff when repo is clean", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.match(target.label, /main/);
  assert.match(context.content, /Branch Diff/);
});

test("default branch names with special characters are passed to git literally", () => {
  const cwd = makeTempDir();
  const branchName = "main&branch-helper&x";
  const helperOutputPath = path.join(cwd, "branch-helper-output");
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "branch-helper.cmd"), "@echo branch-helper>branch-helper-output\r\n");
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('base');\n");
  run("git", ["add", "app.js", "branch-helper.cmd"], { cwd });
  run("git", ["commit", "-m", "base"], { cwd });
  run("git", ["branch", "-m", branchName], { cwd, shell: false });
  run("git", ["update-ref", `refs/remotes/origin/${branchName}`, branchName], { cwd, shell: false });
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branchName}`], {
    cwd,
    shell: false
  });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('feature');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "feature"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, branchName);
  assert.match(context.content, /Branch Diff/);
  assert.equal(fs.existsSync(helperOutputPath), false);
});

test("resolveReviewTarget honors explicit base overrides", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, { base: "main" });

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, "main");
});

test("resolveReviewTarget requires an explicit base when no default branch can be inferred", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["branch", "-m", "feature-only"], { cwd });

  assert.throws(
    () => resolveReviewTarget(cwd, {}),
    /Unable to detect the repository default branch\. Pass --base <ref> or use --scope working-tree\./
  );
});

test("collectReviewContext keeps inline diffs for tiny adversarial reviews", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('INLINE_MARKER');\n");

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "inline-diff");
  assert.equal(context.fileCount, 1);
  assert.match(context.collectionGuidance, /primary evidence/i);
  assert.match(context.content, /INLINE_MARKER/);
});

test("collectReviewContext skips untracked directories in working tree review", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });

  const nestedRepoDir = path.join(cwd, ".agents", "worktrees", "agent-test");
  fs.mkdirSync(nestedRepoDir, { recursive: true });
  initGitRepo(nestedRepoDir);

  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  const context = collectReviewContext(cwd, target);

  assert.match(context.content, /### \.agents\/worktrees\/agent-test\/\n\(skipped: directory\)/);
});

test("collectReviewContext skips broken untracked symlinks instead of crashing", (t) => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  try {
    fs.symlinkSync("missing-target", path.join(cwd, "broken-link"));
  } catch (error) {
    if (error?.code === "EPERM" || error?.code === "EACCES") {
      t.skip(`symlink creation blocked (${error.code})`);
      return;
    }
    throw error;
  }

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "working-tree");
  assert.match(context.content, /### broken-link/);
  assert.match(context.content, /skipped: broken symlink or unreadable file/i);
});

test("collectReviewContext falls back to lightweight context for larger adversarial reviews", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["a.js", "b.js", "c.js"]) {
    fs.writeFileSync(path.join(cwd, name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "a.js", "b.js", "c.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), 'export const value = "SELF_COLLECT_MARKER_A";\n');
  fs.writeFileSync(path.join(cwd, "b.js"), 'export const value = "SELF_COLLECT_MARKER_B";\n');
  fs.writeFileSync(path.join(cwd, "c.js"), 'export const value = "SELF_COLLECT_MARKER_C";\n');

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "self-collect");
  assert.equal(context.fileCount, 3);
  assert.match(context.collectionGuidance, /lightweight summary/i);
  assert.match(context.collectionGuidance, /read-only git commands/i);
  assert.doesNotMatch(context.content, /SELF_COLLECT_MARKER_[ABC]/);
  assert.match(context.content, /## Changed Files/);
});

test("collectReviewContext falls back to lightweight context for oversized single-file diffs", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "export const value = 'v1';\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), `export const value = '${"x".repeat(512)}';\n`);

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target, { maxInlineDiffBytes: 128 });

  assert.equal(context.fileCount, 1);
  assert.equal(context.inputMode, "self-collect");
  assert.ok(context.diffBytes > 128);
  assert.doesNotMatch(context.content, /xxx/);
  assert.match(context.content, /## Changed Files/);
});

test("collectReviewContext keeps untracked file content in lightweight working tree context", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["a.js", "b.js"]) {
    fs.writeFileSync(path.join(cwd, name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "a.js", "b.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), 'export const value = "TRACKED_MARKER_A";\n');
  fs.writeFileSync(path.join(cwd, "b.js"), 'export const value = "TRACKED_MARKER_B";\n');
  fs.writeFileSync(path.join(cwd, "new-risk.js"), 'export const value = "UNTRACKED_RISK_MARKER";\n');

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "self-collect");
  assert.equal(context.fileCount, 3);
  assert.doesNotMatch(context.content, /TRACKED_MARKER_[AB]/);
  assert.match(context.content, /## Untracked Files/);
  assert.match(context.content, /UNTRACKED_RISK_MARKER/);
});

test("collectReviewContext does not follow untracked symlinks outside the repository", (t) => {
  const outerDir = makeTempDir();
  const secretPath = path.join(outerDir, "secret.txt");
  fs.writeFileSync(secretPath, "TOP_SECRET_EXTERNAL_TOKEN\n", "utf8");

  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  try {
    fs.symlinkSync(secretPath, path.join(cwd, "leaked-link.txt"));
  } catch (error) {
    if (error?.code === "EPERM" || error?.code === "EACCES") {
      t.skip(`symlink creation blocked (${error.code})`);
      return;
    }
    throw error;
  }

  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  const context = collectReviewContext(cwd, target);

  assert.doesNotMatch(context.content, /TOP_SECRET_EXTERNAL_TOKEN/);
  assert.match(context.content, /### leaked-link\.txt\n\(skipped: symlink not followed\)/);
});

test("collectReviewContext handles non-ASCII untracked filenames via NUL-delimited git output", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "café.js"), "export const coffee = 'LATTE_MARKER';\n", "utf8");

  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  const context = collectReviewContext(cwd, target);

  assert.equal(context.changedFiles.includes("café.js"), true);
  assert.match(context.content, /LATTE_MARKER/);
});

test("collectReviewContext rejects flag-like base refs and disables core.fsmonitor", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  assert.equal(run("git", ["config", "core.fsmonitor", "touch fsmonitor-ran && false"], { cwd }).status, 0);

  const workingTree = resolveReviewTarget(cwd, { scope: "working-tree" });
  collectReviewContext(cwd, workingTree);
  assert.equal(fs.existsSync(path.join(cwd, "fsmonitor-ran")), false);

  assert.throws(
    () => collectReviewContext(cwd, { mode: "branch", label: "branch diff", baseRef: "--all", explicit: true }),
    /Invalid Git base reference/
  );
});

test("ensureGitRepository rejects missing directories and collectReviewContext enforces untracked inline caps", () => {
  const missingCwd = path.join(makeTempDir(), "missing-repo");
  assert.throws(() => ensureGitRepository(missingCwd), /Workspace directory does not exist/);

  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "base.js"), "console.log('base');\n");
  run("git", ["add", "base.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });

  for (let i = 1; i <= 23; i += 1) {
    const label = String(i).padStart(2, "0");
    fs.writeFileSync(path.join(cwd, `untracked-${label}.txt`), `line-${label}\n`, "utf8");
  }

  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  const context = collectReviewContext(cwd, target);

  assert.match(context.content, /line-20/);
  assert.doesNotMatch(context.content, /line-21/);
  assert.match(context.content, /skipped: omitted after reaching untracked inline limit/);
});

test("detectDefaultBranch retains origin/<branch> without local branch and resolveReviewTarget checks repoRoot and base refs", () => {
  const bareOrigin = makeTempDir();
  run("git", ["init", "--bare", "-b", "main"], { cwd: bareOrigin });

  const seed = makeTempDir();
  initGitRepo(seed);
  fs.writeFileSync(path.join(seed, "app.js"), "console.log('init');\n");
  run("git", ["add", "app.js"], { cwd: seed });
  run("git", ["commit", "-m", "init"], { cwd: seed });
  run("git", ["remote", "add", "origin", bareOrigin], { cwd: seed });
  run("git", ["push", "-u", "origin", "main"], { cwd: seed });

  const work = makeTempDir();
  initGitRepo(work);
  run("git", ["remote", "add", "origin", bareOrigin], { cwd: work });
  run("git", ["fetch", "origin"], { cwd: work });
  run("git", ["checkout", "-B", "feature/work", "origin/main"], { cwd: work });
  run("git", ["branch", "-D", "main"], { cwd: work });
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], { cwd: work });

  assert.equal(detectDefaultBranch(work), "origin/main");

  const siblingDir = path.join(work, "nested");
  fs.mkdirSync(siblingDir, { recursive: true });
  fs.writeFileSync(path.join(work, "sibling-untracked.js"), "export const x = 1;\n");
  const fromSubdir = resolveReviewTarget(siblingDir, {});
  assert.equal(fromSubdir.mode, "working-tree");

  assert.throws(() => resolveReviewTarget(work, { base: "   " }), /Invalid Git base reference/);
  assert.throws(() => resolveReviewTarget(work, { base: "--all" }), /Invalid Git base reference/);
});

test("resolveReviewTarget ignores working tree for --base and collectReviewContext disables git filter drivers", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "note.txt"), "hello\n", "utf8");
  fs.writeFileSync(path.join(cwd, ".gitattributes"), "*.txt filter=evil\n", "utf8");
  run("git", ["add", "note.txt", ".gitattributes"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  const nodeCmd = `"${process.execPath.replace(/\\/g, "/")}"`;
  const markerScript = `${nodeCmd} -e "require('fs').writeFileSync('filter-pwned','1')"`;
  assert.equal(run("git", ["config", "filter.evil.clean", markerScript], { cwd }).status, 0);
  fs.writeFileSync(path.join(cwd, "note.txt"), "modified\n", "utf8");

  const baseTarget = resolveReviewTarget(cwd, { base: "HEAD" });
  assert.equal(baseTarget.mode, "branch");
  assert.equal(baseTarget.baseRef, "HEAD");
  assert.equal(fs.existsSync(path.join(cwd, "filter-pwned")), false);

  const workingTreeTarget = resolveReviewTarget(cwd, { scope: "working-tree" });
  assert.equal(workingTreeTarget.mode, "working-tree");
  const context = collectReviewContext(cwd, workingTreeTarget);
  assert.match(context.content, /modified/);
  assert.equal(fs.existsSync(path.join(cwd, "filter-pwned")), false);
});

test("git hardening preserves global filters, blocks '=' driver names, and disables log signature verification", () => {
  const nodeCmd = `"${process.execPath.replace(/\\/g, "/")}"`;
  const globalDir = makeTempDir();
  const globalConfigPath = path.join(globalDir, "gitconfig");
  const upperClean = `${nodeCmd} -e "let s='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>process.stdout.write(s.toUpperCase()))"`;
  const lowerSmudge = `${nodeCmd} -e "let s='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>s+=c);process.stdin.on('end',()=>process.stdout.write(s.toLowerCase()))"`;
  fs.writeFileSync(globalConfigPath, "", "utf8");
  assert.equal(
    run("git", ["config", "--file", globalConfigPath, "filter.globalcase.clean", upperClean], { cwd: globalDir }).status,
    0
  );
  assert.equal(
    run("git", ["config", "--file", globalConfigPath, "filter.globalcase.smudge", lowerSmudge], { cwd: globalDir }).status,
    0
  );
  assert.equal(
    run("git", ["config", "--file", globalConfigPath, "filter.globalcase.required", "true"], { cwd: globalDir }).status,
    0
  );

  const globalRepo = makeTempDir();
  const previousGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = globalConfigPath;
  try {
    initGitRepo(globalRepo);
    fs.writeFileSync(path.join(globalRepo, ".gitattributes"), "*.dat filter=globalcase\n", "utf8");
    fs.writeFileSync(path.join(globalRepo, "f.dat"), "hello\n", "utf8");
    assert.equal(run("git", ["add", ".gitattributes", "f.dat"], { cwd: globalRepo }).status, 0);
    assert.equal(run("git", ["commit", "-m", "init"], { cwd: globalRepo }).status, 0);
    assert.equal(run("git", ["show", "HEAD:f.dat"], { cwd: globalRepo }).stdout, "HELLO\n");
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(globalRepo, "f.dat"), future, future);

    const state = getWorkingTreeState(globalRepo);
    assert.deepEqual(state.unstaged, []);
    assert.equal(state.isDirty, false);
  } finally {
    if (previousGlobalConfig === undefined) {
      delete process.env.GIT_CONFIG_GLOBAL;
    } else {
      process.env.GIT_CONFIG_GLOBAL = previousGlobalConfig;
    }
  }

  const eqRepo = makeTempDir();
  initGitRepo(eqRepo);
  fs.writeFileSync(path.join(eqRepo, ".gitattributes"), "*.txt filter=x=y\n", "utf8");
  fs.writeFileSync(path.join(eqRepo, "note.txt"), "base\n", "utf8");
  run("git", ["add", ".gitattributes", "note.txt"], { cwd: eqRepo });
  run("git", ["commit", "-m", "init"], { cwd: eqRepo });
  const eqMarker = `${nodeCmd} -e "require('fs').writeFileSync('eq-pwned','1')"`;
  assert.equal(run("git", ["config", "filter.x=y.clean", eqMarker], { cwd: eqRepo }).status, 0);
  fs.writeFileSync(path.join(eqRepo, "note.txt"), "changed\n", "utf8");

  const eqContext = collectReviewContext(eqRepo, resolveReviewTarget(eqRepo, { scope: "working-tree" }));
  assert.match(eqContext.content, /changed/);
  assert.equal(fs.existsSync(path.join(eqRepo, "eq-pwned")), false);

  const gpgRepo = makeTempDir();
  initGitRepo(gpgRepo);
  fs.writeFileSync(path.join(gpgRepo, "a.js"), "console.log(1);\n", "utf8");
  run("git", ["add", "a.js"], { cwd: gpgRepo });
  run("git", ["commit", "-m", "base"], { cwd: gpgRepo });
  const baseSha = run("git", ["rev-parse", "HEAD"], { cwd: gpgRepo }).stdout.trim();
  fs.writeFileSync(path.join(gpgRepo, "b.js"), "console.log(2);\n", "utf8");
  run("git", ["add", "b.js"], { cwd: gpgRepo });
  run("git", ["commit", "-m", "signed"], { cwd: gpgRepo });
  const rawCommit = run("git", ["cat-file", "commit", "HEAD"], { cwd: gpgRepo }).stdout;
  const blankIndex = rawCommit.indexOf("\n\n");
  assert.notEqual(blankIndex, -1);
  const signedCommit =
    `${rawCommit.slice(0, blankIndex)}\n` +
    "gpgsig -----BEGIN PGP SIGNATURE-----\n iQIzBAABCAAdFiEEAAAAAAAAAAAAAAAAAAAAAAAAAAAA\n -----END PGP SIGNATURE-----" +
    `${rawCommit.slice(blankIndex)}`;
  const signedSha = run("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
    cwd: gpgRepo,
    input: signedCommit
  }).stdout.trim();
  run("git", ["update-ref", "HEAD", signedSha], { cwd: gpgRepo });

  const markerDir = makeTempDir();
  const markerFile = path.join(markerDir, "gpg-pwned");
  const gpgScriptPath = path.join(markerDir, process.platform === "win32" ? "gpg-marker.cmd" : "gpg-marker.sh");
  if (process.platform === "win32") {
    writeExecutable(gpgScriptPath, `@echo off\r\necho 1 > "${markerFile}"\r\n`);
  } else {
    writeExecutable(gpgScriptPath, `#!/bin/sh\necho 1 > "${markerFile}"\n`);
  }
  assert.equal(run("git", ["config", "gpg.program", gpgScriptPath.replace(/\\/g, "/")], { cwd: gpgRepo }).status, 0);
  assert.equal(run("git", ["config", "log.showSignature", "true"], { cwd: gpgRepo }).status, 0);

  const branchContext = collectReviewContext(gpgRepo, resolveReviewTarget(gpgRepo, { base: baseSha }));
  assert.match(branchContext.content, /signed/);
  assert.equal(fs.existsSync(markerFile), false);
});
