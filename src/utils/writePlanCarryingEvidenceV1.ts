import * as vscode from "vscode";
import { withTaskLock } from "../state/taskStateStore";
import { patchTaskProgressStrictV1 } from "../services/taskProgressWriterV1";
import { writeTextFileIfUnchangedV1 } from "./fileUtils";
import { getPlanRevisionV1 } from "./implementationChecklist";
import { carryPlanItemEvidenceAcrossPlanEditV1 } from "./taskProgressTransforms";
import { NotificationRouter } from "./notificationRouter";
import { formatNotificationTaskLabelV1 } from "./notificationTaskContextV1";

/**
 * Writes a card's answer into the plan of record and, under the same task lock,
 * moves the verified records of every item the edit left alone to the new plan
 * revision. Returns false when the plan changed underneath and nothing was
 * written. No caller may already hold the task lock.
 */
export async function writePlanCarryingEvidenceV1(
  taskFolderPath: string,
  planUri: vscode.Uri,
  priorPlanText: string,
  nextPlanText: string
): Promise<boolean> {
  return withTaskLock(taskFolderPath, async () => {
    if (!(await writeTextFileIfUnchangedV1(planUri, priorPlanText, nextPlanText))) {
      return false;
    }
    if (getPlanRevisionV1(priorPlanText) === getPlanRevisionV1(nextPlanText)) {
      return true;
    }
    let carried = false;
    try {
      carried =
        (await patchTaskProgressStrictV1(
          vscode.Uri.file(taskFolderPath),
          (progress) => carryPlanItemEvidenceAcrossPlanEditV1(progress, priorPlanText, nextPlanText),
          { skipLock: true }
        )) !== undefined;
    } catch {
      carried = false;
    }
    if (!carried) {
      const taskLabel = formatNotificationTaskLabelV1(undefined, taskFolderPath);
      NotificationRouter.showWarning(
        `${taskLabel}: your answer is in plan-final.md, but the verified records could not be carried over to the ` +
          "edited plan. A new review has to verify those items again."
      );
    }
    return true;
  });
}
