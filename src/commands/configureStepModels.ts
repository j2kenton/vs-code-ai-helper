import * as vscode from "vscode";
import { TaskStage } from "../types/taskProgress";
import { IncompleteTask } from "../types/incompleteTask";
import { SettingsViewProvider } from "../views/settingsView";
import { NotificationRouter } from "../utils/notificationRouter";
import type { WorkflowDecisionCommandResultV1 } from "../types/workflowDecisionV1";

export type StageSave =
  | { type: "workspace"; modelId: string | undefined }
  | { type: "taskOnly"; modelId: string | undefined }
  | { type: "taskAndWorkspace"; modelId: string };

interface ConfigureModelArg {
  taskFolderUri?: vscode.Uri;
  task?: IncompleteTask;
}

interface StageNodeArg {
  stage?: TaskStage;
  task?: IncompleteTask;
}

export function configureStepModels(
  _arg?: ConfigureModelArg,
  settingsViewProvider?: SettingsViewProvider
): void {
  // Opening Settings must not wait on provider/model discovery.  The view
  // itself posts its cached rows immediately and refreshes in the background.
  void revealSettingsView(settingsViewProvider);
}

export function setStageModel(
  node?: StageNodeArg,
  settingsViewProvider?: SettingsViewProvider
): void {
  void revealSettingsView(settingsViewProvider);
  if (node?.stage && settingsViewProvider) {
    settingsViewProvider.focusStage(node.stage);
  }
}

/** Open the workspace settings table focused on a stage's backup controls. */
export function setStageBackupModel(
  node?: StageNodeArg,
  settingsViewProvider?: SettingsViewProvider
): void {
  void revealSettingsView(settingsViewProvider);
  if (node?.stage && settingsViewProvider) {
    settingsViewProvider.focusStage(node.stage, "backup");
  }
}

export const AI_MODELS_NOT_OPENED_MESSAGE_V1 =
  "AI Models couldn't be opened. Open the Ensemble sidebar and expand AI Models.";

async function waitForVisibleViewV1(provider: SettingsViewProvider | undefined, timeoutMs: number): Promise<boolean> {
  for (const deadline = Date.now() + timeoutMs; provider !== undefined; ) {
    if (provider.isVisible()) return true;
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

/** Opens AI Models; succeeds only when the view itself exists and is visible. */
export async function revealSettingsView(
  settingsViewProvider?: SettingsViewProvider,
  timeoutMs = 2_000
): Promise<WorkflowDecisionCommandResultV1> {
  if (!settingsViewProvider?.reveal()) {
    try {
      // VS Code's own focus command for the view.
      await vscode.commands.executeCommand(`${SettingsViewProvider.viewType}.focus`);
    } catch {
      // Judged below by whether the view is there.
    }
  }
  if (await waitForVisibleViewV1(settingsViewProvider, timeoutMs)) {
    return { outcome: "done" };
  }

  // Last resort: the sidebar holds the view, but opening it alone is not success.
  try {
    await vscode.commands.executeCommand("workbench.view.extension.ai-helper");
  } catch {
    // The message below already says how to get there by hand.
  }
  NotificationRouter.showError(AI_MODELS_NOT_OPENED_MESSAGE_V1);
  return { outcome: "refused", message: AI_MODELS_NOT_OPENED_MESSAGE_V1 };
}

export function registerConfigureStepModelsCommand(
  context: vscode.ExtensionContext,
  settingsViewProvider?: SettingsViewProvider
): void {
  const disposable = vscode.commands.registerCommand(
    "vs-code-ai-helper.configureStepModels",
    (arg?: ConfigureModelArg) => configureStepModels(arg, settingsViewProvider)
  );
  context.subscriptions.push(disposable);

  const taskDisposable = vscode.commands.registerCommand(
    "vs-code-ai-helper.configureTaskStepModels",
    (arg?: ConfigureModelArg) => configureStepModels(arg, settingsViewProvider)
  );
  context.subscriptions.push(taskDisposable);

  const stageDisposable = vscode.commands.registerCommand(
    "vs-code-ai-helper.setStageModel",
    (arg?: StageNodeArg) => setStageModel(arg, settingsViewProvider)
  );
  context.subscriptions.push(stageDisposable);

  const backupDisposable = vscode.commands.registerCommand(
    "vs-code-ai-helper.setStageBackupModel",
    (arg?: StageNodeArg) => setStageBackupModel(arg, settingsViewProvider)
  );
  context.subscriptions.push(backupDisposable);
}
