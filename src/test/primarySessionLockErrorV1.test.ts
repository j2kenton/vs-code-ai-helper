import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, mock } from "node:test";
import { PrimarySessionLock, PrimarySessionLockHeldError } from "../state/primarySessionLock";

const OLD_SENTENCE = "Unable to acquire Ensemble state lock.";

function tempLock(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ensemble-lock-error-")), "state", "x.lock");
}

async function failure(lockPath: string): Promise<Error & { cause?: NodeJS.ErrnoException }> {
  try {
    await new PrimarySessionLock(lockPath).acquire();
  } catch (error) {
    return error as Error & { cause?: NodeJS.ErrnoException };
  }
  throw new Error("the lock was acquired");
}

void describe("the state lock's error names the path and the system error", () => {
  for (const code of ["EACCES", "EROFS"]) {
    for (const call of ["mkdir", "writeFile"] as const) {
      void it(`${code} from ${call}`, async () => {
        const lockPath = tempLock();
        const injected = Object.assign(new Error(code), { code });
        const stub = mock.method(fs.promises, call, () => Promise.reject(injected));
        try {
          const error = await failure(lockPath);
          assert.ok(error.message.startsWith(OLD_SENTENCE), error.message);
          assert.ok(error.message.includes(lockPath), error.message);
          assert.ok(error.message.includes(code), error.message);
          assert.match(error.message, /folder can't be written to/);
          assert.equal(error.cause, injected);
        } finally {
          stub.mock.restore();
        }
      });
    }
  }

  const readOnlyUnavailable = process.platform === "win32" || process.getuid?.() === 0;
  void it("a real read-only folder", { skip: readOnlyUnavailable }, async () => {
    const lockPath = tempLock();
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.chmodSync(path.dirname(lockPath), 0o500);
    try {
      const error = await failure(lockPath);
      assert.match(error.message, /EACCES/);
      assert.ok(error.message.includes(lockPath));
    } finally {
      fs.chmodSync(path.dirname(lockPath), 0o700);
    }
  });

  void it("an unreadable lock file says so instead of giving a code", async () => {
    const lockPath = tempLock();
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, "not json");
    const error = await failure(lockPath);
    assert.ok(error.message.startsWith(OLD_SENTENCE));
    assert.match(error.message, /can't be read as a lock/);
    assert.doesNotMatch(error.message, /Error code/);
  });

  void it("a held lock still gives PrimarySessionLockHeldError", async () => {
    const lockPath = tempLock();
    const release = await new PrimarySessionLock(lockPath).acquire();
    try {
      await assert.rejects(new PrimarySessionLock(lockPath).acquire(), PrimarySessionLockHeldError);
    } finally {
      await release();
    }
  });

  void it("an expired lock is still taken over", async () => {
    const lockPath = tempLock();
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ sessionId: "old", pid: 1, host: os.hostname(), root: path.resolve(path.dirname(lockPath)), acquiredAt: "", expiresAt: 0 })
    );
    const release = await new PrimarySessionLock(lockPath).acquire();
    await release();
    assert.equal(fs.existsSync(lockPath), false);
  });
});
