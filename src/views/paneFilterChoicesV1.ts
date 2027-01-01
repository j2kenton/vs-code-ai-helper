/** The choices in each pane's filter menu, and the names package.json uses for them. No VS Code imports. */
import { TASK_STATUSES } from "../types/taskProgress";
import { CHAT_ROW_KINDS_V1 } from "./chatPaneFilterV1";

export type PaneFilterIdV1 = "tasks" | "notifications" | "audit" | "chat";

export const PANE_FILTER_CHOICES_V1: Readonly<Record<PaneFilterIdV1, readonly string[]>> = {
  tasks: TASK_STATUSES,
  notifications: ["info", "warning", "error"],
  audit: TASK_STATUSES,
  chat: CHAT_ROW_KINDS_V1.map((row) => row.kind),
};

export const paneFilterCommandV1 = (pane: PaneFilterIdV1, choice: string, action: "hide" | "show"): string =>
  `vs-code-ai-helper.paneFilter.${pane}.${choice}.${action}`;

/** True while the choice is shown. "narrowed" is true while the pane's filter icon should look on. */
export const paneFilterContextKeyV1 = (pane: PaneFilterIdV1, choice: string): string =>
  `vs-code-ai-helper.paneFilter.${pane}.${choice}`;
