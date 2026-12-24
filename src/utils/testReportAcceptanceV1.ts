/** Whether a stored test report may support a reviewer's verification right now. */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { PlanItemTestReportV1 } from "../types/taskProgress";
import { reportCommandCoversTestIdentityV1, statesRunAfterEditV1 } from "./implementationChecklist";

const MAX_TESTED_SOURCES_V1 = 100;

/** The snapshot stored with a report; "truncated" (cap, empty list, unreadable file) means it can never count. */
export async function captureTestedSourcesV1(
  files: readonly string[],
  workspaceRoot: string
): Promise<Pick<PlanItemTestReportV1, "sourceFiles" | "sourceFileStates" | "sourceFilesTruncated">> {
  const all = [...new Set(files.map((file) => file.replace(/\\/g, "/")))];
  const sourceFiles = all.slice(0, MAX_TESTED_SOURCES_V1);
  const states = await Promise.all(sourceFiles.map(async (file) => {
    const absolute = path.resolve(workspaceRoot, file);
    const relative = path.relative(workspaceRoot, absolute);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
    try {
      const contents = await fs.promises.readFile(absolute);
      return { path: file, sha256: crypto.createHash("sha256").update(contents).digest("hex") };
    } catch {
      return undefined;
    }
  }));
  const sourceFileStates = states.filter((state): state is { path: string; sha256: string } => state !== undefined);
  const truncated = all.length === 0 || all.length > MAX_TESTED_SOURCES_V1 || sourceFileStates.length !== sourceFiles.length;
  return { sourceFiles, sourceFileStates, ...(truncated ? { sourceFilesTruncated: true } : {}) };
}

/**
 * bugs2 Step 21: a test report's captured source snapshot must still match the
 * files it exercised before its result may support reviewer verification.
 * A report is usable only when every declared source file has a captured hash
 * and every hash still matches the working tree. Legacy or partial snapshots
 * cannot establish source applicability, so they remain provisional.
 */
async function reportSourceStateStillCurrentV1(
  report: PlanItemTestReportV1,
  workspaceRoot: string | undefined
): Promise<boolean> {
  if (report.sourceFilesTruncated) {
    return false;
  }
  const declared = [...new Set((report.sourceFiles ?? []).map((file) => file.replace(/\\/g, "/").replace(/^\.\//, "")))];
  const states = report.sourceFileStates ?? [];
  if (declared.length === 0 || states.length === 0 || !workspaceRoot) {
    return false;
  }
  const stateByPath = new Map(states.map((state) => [state.path.replace(/\\/g, "/").replace(/^\.\//, ""), state]));
  if (declared.some((file) => !stateByPath.has(file)) || stateByPath.size !== declared.length || states.length !== declared.length) {
    return false;
  }
  for (const state of states) {
    const absolute = path.resolve(workspaceRoot, state.path);
    const relative = path.relative(workspaceRoot, absolute);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || !/^[a-f0-9]{64}$/i.test(state.sha256)) {
      return false;
    }
    try {
      const contents = await fs.promises.readFile(absolute);
      const current = crypto.createHash("sha256").update(contents).digest("hex");
      if (current !== state.sha256) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

/** The report's own content counts: a clean pass, a post-edit statement and a command covering its test. */
export function testReportContentCountsV1(report: PlanItemTestReportV1): boolean {
  return (
    report.passed > 0 &&
    report.failed === 0 &&
    // bugs4 item 21: the SAME statement the report parser accepted. A narrower copy here withheld
    // every report the parser had just accepted when the round wrote "on the final source".
    statesRunAfterEditV1(report.sourceState) &&
    reportCommandCoversTestIdentityV1(report.command, report.testIdentity)
  );
}

/** The one acceptance test the gate, the stop text and the re-review check share. */
export async function isTestReportAcceptedNowV1(
  report: PlanItemTestReportV1,
  workspaceRoot: string | undefined
): Promise<boolean> {
  return testReportContentCountsV1(report) && (await reportSourceStateStillCurrentV1(report, workspaceRoot));
}
