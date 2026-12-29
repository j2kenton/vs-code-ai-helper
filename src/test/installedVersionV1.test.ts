import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";

import { formatInstalledVersionV1, readInstalledVersionV1 } from "../utils/installedVersionV1";
import { safeRemoveDir } from "./testFsUtils";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) safeRemoveDir(dir);
});

/** An extensions folder holding the running 1.2.0 and the named siblings. */
function install(siblings: readonly string[], obsolete?: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-versions-"));
  dirs.push(root);
  const running = path.join(root, "pub.name-1.2.0");
  fs.mkdirSync(running);
  fs.writeFileSync(path.join(running, "package.json"), JSON.stringify({ publisher: "pub", name: "name", version: "1.2.0" }));
  for (const sibling of siblings) fs.mkdirSync(path.join(root, sibling));
  if (obsolete !== undefined) fs.writeFileSync(path.join(root, ".obsolete"), obsolete);
  return running;
}

void describe("installed version", () => {
  void it("reports a newer version that isn't loaded", () => {
    const facts = readInstalledVersionV1(install(["pub.name-1.10.0", "pub.name-1.3.0", "other.name-9.0.0"]));
    assert.deepStrictEqual(facts, { running: "1.2.0", newer: "1.10.0" });
    assert.match(formatInstalledVersionV1(facts), /1\.2\.0 is running; 1\.10\.0 is installed[\s\S]*Developer: Reload Window[\s\S]*stops a running round/);
  });

  void it("ignores the same and older versions", () => {
    assert.deepStrictEqual(readInstalledVersionV1(install(["pub.name-1.2.0-linux-x64", "pub.name-1.1.9"])), { running: "1.2.0" });
  });

  void it("skips a higher version listed in .obsolete", () => {
    const running = install(["pub.name-1.3.0"], JSON.stringify({ "pub.name-1.3.0": true }));
    assert.deepStrictEqual(readInstalledVersionV1(running), { running: "1.2.0" });
  });

  void it("still looks when .obsolete is unreadable", () => {
    assert.strictEqual(readInstalledVersionV1(install(["pub.name-1.3.0"], "not json"))?.newer, "1.3.0");
  });

  void it("reports only the running version from a development folder or an unreadable parent", () => {
    const running = install(["pub.name-1.3.0"]);
    assert.deepStrictEqual(readInstalledVersionV1(running, true), { running: "1.2.0" });
    const original = fs.readdirSync;
    // eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
    const mutable = require("fs") as { readdirSync: unknown };
    mutable.readdirSync = () => { throw new Error("denied"); };
    try {
      assert.deepStrictEqual(readInstalledVersionV1(running), { running: "1.2.0" });
    } finally {
      mutable.readdirSync = original;
    }
  });
});
