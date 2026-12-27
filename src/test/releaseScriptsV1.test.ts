/**
 * release.ps1 and ship.ps1 must say truthfully what was published and what is
 * left. Nothing here can reach the real Marketplace or GitHub: `pnpm` is a
 * fake first on PATH, the remote is a local bare repository, and ship.ps1 is
 * given a fake release.ps1 and a local server as the Marketplace.
 */
import * as assert from "node:assert/strict";
import { execFileSync, execSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

const SKIP = process.platform === "win32" ? false : "needs Windows PowerShell and curl.exe";
const LIMIT = { timeout: 120_000 };

interface ReleaseEntry {
  version: string;
  channel: string;
  state: string;
  stepsLeft: string[];
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-release-scripts-"));
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

/**
 * The environment without this run's own GitHub variables, so a CI run cannot leak into the scripts.
 * PSModulePath goes too: inherited from PowerShell 7, it stops Windows PowerShell loading its modules.
 */
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(GITHUB_|ACTIONS_|PSModulePath$)|_proxy$/i.test(key)) {
      delete env[key];
    }
  }
  return { ...env, ...extra };
}

/** Asynchronous, so the local Marketplace server can answer while the script runs. */
function powershell(script: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ code: number; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 100_000,
    });
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? -1, output }));
  });
}

const FAKE_PNPM = `
const fs = require("fs");
const { execFileSync } = require("child_process");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_PNPM_LOG, args.join(" ") + "\\n");
if (args[1] === "vsce" && args[2] === "show") {
  const versions = (process.env.FAKE_VERSIONS || process.env.FAKE_LATEST || "1.21.0").split(",");
  console.log(JSON.stringify({ versions: versions.map((version) => ({ version })) }));
} else if (args[1] === "vsce" && args[2] === "publish") {
  if (process.env.FAKE_PUBLISH_FAILS) process.exit(1);
  if (!args.includes("--no-git-tag-version")) {
    // What vsce itself does: set the version, commit it, tag it.
    const manifest = JSON.parse(fs.readFileSync("package.json", "utf8"));
    manifest.version = args[3];
    fs.writeFileSync("package.json", JSON.stringify(manifest, null, 2) + "\\n");
    execFileSync("git", ["commit", "-am", args[3]]);
    execFileSync("git", ["tag", "-a", "v" + args[3], "-m", args[3]]);
  }
}
`;

const UPDATE_HOOK = `#!/bin/sh
for ref in $(cat refused-refs 2>/dev/null); do
  if [ "$1" = "$ref" ]; then
    echo 'refusing to allow a GitHub App to create or update workflow .github/workflows/release.yml without workflows permission' >&2
    exit 1
  fi
done
exit 0
`;

/** A repository on the pre-release line (v1.21.0 tagged), with a bare remote that refuses `refused`. */
function scratchRelease(options: { workflowChanged: boolean; refused?: string }) {
  const root = tempDir();
  const repo = path.join(root, "repo");
  const remote = path.join(root, "remote.git");
  const bin = path.join(root, "bin");
  const resultPath = path.join(root, "result.json");
  const pnpmLog = path.join(root, "pnpm.log");
  const gitConfig = path.join(root, "gitconfig");
  // followTags on purpose: a refused tag must not travel along with a branch push.
  write(
    gitConfig,
    "[user]\n\tname = Test\n\temail = test@example.invalid\n[push]\n\tfollowTags = true\n\tdefault = current\n[core]\n\tautocrlf = false\n"
  );
  const env = cleanEnv({ GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1", FAKE_PNPM_LOG: pnpmLog });
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  env[pathKey] = `${bin}${path.delimiter}${env[pathKey] ?? ""}`;
  const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();

  write(path.join(bin, "pnpm.cmd"), '@echo off\r\nnode "%~dp0fake-pnpm.js" %*\r\n');
  write(path.join(bin, "fake-pnpm.js"), FAKE_PNPM);
  write(
    path.join(repo, "package.json"),
    `${JSON.stringify(
      {
        name: "scratch",
        publisher: "nobody",
        version: "1.21.0",
        scripts: { package: "pnpm run noop", "vscode:prepublish": "pnpm run noop" },
      },
      null,
      2
    )}\n`
  );
  fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
  fs.copyFileSync(path.join(process.cwd(), "scripts", "release.ps1"), path.join(repo, "scripts", "release.ps1"));
  write(path.join(repo, "scripts", "verify-package-contents.js"), "process.exit(0);\n");
  write(path.join(repo, ".github", "workflows", "release.yml"), "name: one\n");

  git(root, "init", "--bare", remote);
  write(path.join(remote, "hooks", "update"), UPDATE_HOOK);
  fs.chmodSync(path.join(remote, "hooks", "update"), 0o755);
  git(remote, "config", "core.hooksPath", path.join(remote, "hooks").replace(/\\/g, "/"));

  git(root, "init", repo);
  git(repo, "checkout", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "pre-release");
  git(repo, "tag", "-a", "v1.21.0", "-m", "1.21.0");
  write(
    options.workflowChanged ? path.join(repo, ".github", "workflows", "release.yml") : path.join(repo, "later.txt"),
    "changed since the pre-release\n"
  );
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "later work");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "--no-follow-tags", "-u", "origin", "main");
  git(repo, "push", "origin", "v1.21.0");
  if (options.refused) {
    write(path.join(remote, "refused-refs"), `${options.refused}\n`);
  }

  return {
    run: (choice: string, extra: Record<string, string> = {}) =>
      powershell(
        path.join(repo, "scripts", "release.ps1"),
        ["-Choice", choice, "-ResultPath", resultPath],
        repo,
        { ...env, ...extra }
      ),
    releases: (): ReleaseEntry[] => (JSON.parse(fs.readFileSync(resultPath, "utf8")) as { releases: ReleaseEntry[] }).releases,
    hasResult: () => fs.existsSync(resultPath),
    local: (...args: string[]) => git(repo, ...args),
    remote: (...args: string[]) => git(remote, ...args),
    pnpmLog: () => (fs.existsSync(pnpmLog) ? fs.readFileSync(pnpmLog, "utf8") : ""),
    /** Runs the recorded commands in a second clone, after someone else has pushed to main. */
    finishElsewhere: (steps: string[]): void => {
      fs.rmSync(path.join(remote, "refused-refs"));
      const laptop = path.join(root, "laptop");
      const other = path.join(root, "other");
      git(root, "clone", "-b", "main", remote, laptop);
      git(root, "clone", "-b", "main", remote, other);
      write(path.join(other, "other.txt"), "someone else\n");
      git(other, "add", "-A");
      git(other, "commit", "-m", "someone else");
      git(other, "push", "--no-follow-tags", "origin", "main");
      for (const step of steps) {
        execSync(step, { cwd: laptop, env, stdio: "pipe" });
      }
    },
  };
}

void describe("release.ps1", { skip: SKIP }, () => {
  void it("reports a tag refused on a promote as published with one step left", LIMIT, async () => {
    const scratch = scratchRelease({ workflowChanged: true, refused: "refs/tags/v1.22.0" });
    const { code, output } = await scratch.run("5", { GITHUB_ACTIONS: "true" });
    assert.equal(code, 3, output);
    const steps = [
      "git fetch origin --tags",
      'git tag -a v1.22.0 -m "1.22.0 (stable, promoted from v1.21.0)" "v1.21.0^{commit}"',
      "git push origin v1.22.0",
    ];
    assert.ok(output.includes("Published 1.22.0; one step left"), output);
    for (const step of steps) {
      assert.ok(output.includes(step), `${step}\n${output}`);
    }
    const warningAt = output.indexOf("GitHub will refuse tag v1.22.0");
    assert.ok(warningAt >= 0 && warningAt < output.indexOf("Publishing v1.21.0 as stable"), output);
    assert.deepEqual(scratch.releases(), [{ version: "1.22.0", channel: "stable", state: "published", stepsLeft: steps }]);
    assert.equal(scratch.local("rev-parse", "v1.22.0^{commit}"), scratch.local("rev-parse", "v1.21.0^{commit}"));
    assert.equal(scratch.remote("rev-parse", "main"), scratch.local("rev-parse", "HEAD"));
    assert.equal(scratch.remote("tag", "--list", "v1.22.0"), "");
  });

  void it("goes on to the pre-release after a refused tag", LIMIT, async () => {
    const scratch = scratchRelease({ workflowChanged: true, refused: "refs/tags/v1.22.0" });
    const { code, output } = await scratch.run("6");
    assert.equal(code, 3, output);
    assert.ok(output.includes("needs the Workflows permission"), output);
    assert.ok(output.lastIndexOf("git push origin v1.22.0") > output.indexOf("Published 1.23.0"), output);
    const [stable, preRelease] = scratch.releases();
    assert.deepEqual(stable?.stepsLeft, ["git push origin v1.22.0"]);
    assert.deepEqual(preRelease, { version: "1.23.0", channel: "pre-release", state: "published", stepsLeft: [] });
    assert.equal(scratch.remote("tag", "--list", "v1.23.0"), "v1.23.0");
    assert.equal(scratch.remote("tag", "--list", "v1.22.0"), "");
    assert.equal(scratch.remote("rev-parse", "main"), scratch.local("rev-parse", "HEAD"));
  });

  void it("says nothing new when no workflow changed", LIMIT, async () => {
    const scratch = scratchRelease({ workflowChanged: false });
    const { code, output } = await scratch.run("5");
    assert.equal(code, 0, output);
    assert.doesNotMatch(output, /workflows|one step left|finish it/i);
    assert.ok(output.includes("Done."), output);
    assert.equal(scratch.remote("tag", "--list", "v1.22.0"), "v1.22.0");
    assert.deepEqual(scratch.releases()[0]?.stepsLeft, []);
  });

  void it("stops before the pre-release when main cannot be pushed", LIMIT, async () => {
    const scratch = scratchRelease({ workflowChanged: false, refused: "refs/heads/main" });
    const { code, output } = await scratch.run("6");
    assert.equal(code, 1, output);
    assert.doesNotMatch(scratch.pnpmLog(), /publish 1\.23\.0/);
    assert.equal(scratch.releases().length, 1);
    assert.deepEqual(scratch.releases()[0]?.stepsLeft, ["git push origin main"]);
  });

  void it("leaves a failed publish as attempted", LIMIT, async () => {
    const scratch = scratchRelease({ workflowChanged: false });
    const { code, output } = await scratch.run("5", { FAKE_PUBLISH_FAILS: "1" });
    assert.equal(code, 1, output);
    assert.equal(scratch.releases()[0]?.state, "attempted");
  });

  void it("writes no result when the version to promote to is already out", LIMIT, async () => {
    const scratch = scratchRelease({ workflowChanged: false });
    const { code, output } = await scratch.run("5", { FAKE_LATEST: "1.22.0" });
    assert.equal(code, 1, output);
    // Windows PowerShell wraps a thrown message at the console width.
    assert.ok(output.replace(/\s+/g, "").includes("latestversionis1.22.0"), output);
    assert.equal(scratch.hasResult(), false);
    assert.doesNotMatch(scratch.pnpmLog(), /vsce publish/);
  });

  /** Windows PowerShell wraps a thrown message at the console width. */
  const assertStoppedAsReleased = (
    scratch: ReturnType<typeof scratchRelease>,
    run: { code: number; output: string },
    version: string
  ): void => {
    assert.equal(run.code, 1, run.output);
    const said = run.output.replace(/\s+/g, "");
    assert.ok(said.includes(`Version${version}isalreadyreleased`), run.output);
    assert.ok(said.includes("Thisrundidnotpublishit"), run.output);
    assert.equal(scratch.hasResult(), false);
    assert.doesNotMatch(scratch.pnpmLog(), /vsce publish/);
  };

  void it("stops option 4 on a version the Marketplace lists below a newer one", LIMIT, async () => {
    const scratch = scratchRelease({ workflowChanged: false });
    assertStoppedAsReleased(scratch, await scratch.run("4", { FAKE_VERSIONS: "1.22.0,1.21.1,1.21.0" }), "1.21.1");
  });

  void it("stops option 4 on a tag that only the remote has", LIMIT, async () => {
    const scratch = scratchRelease({ workflowChanged: false });
    scratch.remote("tag", "v1.21.1", "main");
    assertStoppedAsReleased(scratch, await scratch.run("4"), "1.21.1");
  });

  void it("stops option 6 before the promote when the pre-release tag is on the remote", LIMIT, async () => {
    const scratch = scratchRelease({ workflowChanged: false });
    scratch.remote("tag", "v1.23.0", "main");
    assertStoppedAsReleased(scratch, await scratch.run("6"), "1.23.0");
  });

  void it("records the push steps of a failed publish for ship.ps1", LIMIT, async () => {
    const scratch = scratchRelease({ workflowChanged: false });
    const { code, output } = await scratch.run("4", { FAKE_PUBLISH_FAILS: "1" });
    assert.equal(code, 1, output);
    assert.equal(scratch.releases()[0]?.state, "attempted");
    assert.deepEqual(scratch.releases()[0]?.stepsLeft, ["git push origin main", "git push origin v1.21.1"]);
  });

  void it("gives commands that finish a promote from another clone when GitHub refuses main", LIMIT, async () => {
    const scratch = scratchRelease({ workflowChanged: true, refused: "refs/heads/main\nrefs/tags/v1.22.0" });
    const { code, output } = await scratch.run("5", { GITHUB_ACTIONS: "true" });
    assert.equal(code, 1, output);
    const message = "1.22.0 (stable, promoted from v1.21.0)";
    const steps = [
      "git fetch origin --tags",
      "git switch main",
      "git pull --ff-only origin main",
      "npm pkg set version=1.22.0",
      `git commit --only -m "${message}" -- package.json`,
      "git push origin main",
      `git tag -a v1.22.0 -m "${message}" "v1.21.0^{commit}"`,
      "git push origin v1.22.0",
    ];
    assert.deepEqual(scratch.releases()[0]?.stepsLeft, steps);
    for (const step of steps) {
      assert.ok(output.includes(step), `${step}\n${output}`);
    }

    scratch.finishElsewhere(steps);
    assert.match(scratch.remote("show", "main:package.json"), /"version": "1\.22\.0"/);
    assert.equal(scratch.remote("show", "main:other.txt"), "someone else");
    assert.equal(scratch.remote("rev-parse", "v1.22.0^{commit}"), scratch.local("rev-parse", "v1.21.0^{commit}"));
  });

  void it("gives commands that remake vsce's commit and tag when GitHub refuses main", LIMIT, async () => {
    const scratch = scratchRelease({ workflowChanged: false, refused: "refs/heads/main" });
    const { code, output } = await scratch.run("4", { GITHUB_ACTIONS: "true" });
    assert.equal(code, 1, output);
    const published = scratch.local("rev-parse", "HEAD~1");
    const steps = [
      "git fetch origin --tags",
      `git switch --detach ${published}`,
      "npm pkg set version=1.21.1",
      'git commit --only -m "1.21.1" -- package.json',
      'git tag -a v1.21.1 -m "1.21.1"',
      "git switch main",
      "git pull --ff-only origin main",
      'git merge --no-edit "v1.21.1^{commit}"',
      "git push origin main",
      "git push origin v1.21.1",
    ];
    assert.deepEqual(scratch.releases()[0]?.stepsLeft, steps);

    scratch.finishElsewhere(steps);
    assert.equal(scratch.remote("rev-parse", "v1.21.1^{commit}~1"), published);
    assert.match(scratch.remote("show", "main:package.json"), /"version": "1\.21\.1"/);
    assert.equal(scratch.remote("show", "main:other.txt"), "someone else");
    scratch.remote("merge-base", "--is-ancestor", "v1.21.1^{commit}", "main");
  });
});

const FAKE_RELEASE = `param([string]$Choice, [string]$ResultPath)
if ($env:FAKE_RESULT) { [System.IO.File]::WriteAllText($ResultPath, $env:FAKE_RESULT) }
exit [int]$env:FAKE_EXIT
`;

/** Runs ship.ps1 against a Marketplace that lists 1.22.0 from query number `listedFrom`, or fails. */
async function ship(state: string, exit: number, marketplace: { listedFrom?: number; fails?: boolean }) {
  const root = tempDir();
  const script = path.join(root, "scripts", "ship.ps1");
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.copyFileSync(path.join(process.cwd(), "scripts", "ship.ps1"), script);
  write(path.join(root, "scripts", "release.ps1"), FAKE_RELEASE);
  const summary = path.join(root, "summary.md");
  write(summary, "");
  let queries = 0;
  const server = http.createServer((request, response) => {
    request.resume();
    if (request.method !== "POST") {
      response.end("package");
      return;
    }
    queries += 1;
    if (marketplace.fails) {
      response.writeHead(500).end();
      return;
    }
    const listed = marketplace.listedFrom !== undefined && queries >= marketplace.listedFrom;
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ results: [{ extensions: [{ versions: [{ version: listed ? "1.22.0" : "1.21.0" }] }] }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const stepsLeft = state === "published" ? ["git fetch origin --tags", "git push origin v1.22.0"] : [];
  try {
    const run = await powershell(
      script,
      ["-SkipBox", "-SkipLocal", "-PollSeconds", "1", "-MarketplaceUrl", `http://127.0.0.1:${(server.address() as AddressInfo).port}`],
      root,
      cleanEnv({
        FAKE_RESULT: JSON.stringify({ releases: [{ version: "1.22.0", channel: "stable", state, stepsLeft }] }),
        FAKE_EXIT: String(exit),
        GITHUB_STEP_SUMMARY: summary,
      })
    );
    return { ...run, queries, summary: fs.readFileSync(summary, "utf8") };
  } finally {
    server.close();
  }
}

void describe("ship.ps1", { skip: SKIP }, () => {
  void it("waits for a published version and names the step left", LIMIT, async () => {
    const run = await ship("published", 3, { listedFrom: 3 });
    assert.equal(run.code, 1, run.output);
    assert.equal(run.queries, 3);
    assert.ok(run.output.includes("1.22.0 is live."), run.output);
    const onePerLine = /1\.22\.0 is published; still to do:\r?\n\r?\n {4}git fetch origin --tags\r?\n {4}git push origin v1\.22\.0\r?\n/;
    assert.match(run.output, onePerLine);
    assert.match(run.summary, onePerLine);
    assert.doesNotMatch(run.output, /was not published/);
  });

  void it("says 'was not published' without waiting when publishing never started", LIMIT, async () => {
    const run = await ship("notStarted", 1, {});
    assert.equal(run.code, 1, run.output);
    assert.equal(run.queries, 0);
    assert.ok(run.output.includes("1.22.0 was not published."), run.output);
    assert.doesNotMatch(run.output, /Waiting for/);
  });

  void it("says an attempted version isn't listed yet", LIMIT, async () => {
    const run = await ship("attempted", 1, {});
    assert.equal(run.code, 1, run.output);
    assert.equal(run.queries, 1);
    assert.ok(run.output.includes("1.22.0 isn't listed yet; it may still be processing."), run.output);
    assert.ok(run.output.includes("ship -Version 1.22.0"), run.output);
    assert.doesNotMatch(run.output, /was not published/);
  });

  void it("does not call a version unpublished when the Marketplace cannot be asked", LIMIT, async () => {
    const run = await ship("attempted", 1, { fails: true });
    assert.equal(run.code, 1, run.output);
    assert.ok(run.output.includes("Could not ask the Marketplace about 1.22.0"), run.output);
    assert.doesNotMatch(run.output, /was not published/);
  });
});
