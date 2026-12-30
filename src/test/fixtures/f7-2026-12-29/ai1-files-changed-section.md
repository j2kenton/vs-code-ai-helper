## Files Changed

New source, in `src/utils/`:
- `globalAssistantQuestionV1.ts`: which tasks a message is about, and question versus request.
- `diagnosisRoundHistoryV1.ts`: rounds in start order, without leftover records, plus rounds known only from a dispatch file.
- `taskDiagnosisGatherV1.ts`: the read-only gatherer.
- `taskLivenessVerdictV1.ts`: the running, dead or waiting verdict.
- `taskStopReasonV1.ts`: stop reason, model chains and the likely layer.
- `taskDiagnosisFactsV1.ts`: counts, count changes, review coverage, stuck score and card warnings.
- `taskLoopPatternsV1.ts`: loop patterns and the click that breaks each.
- `globalAssistantGuideV1.ts`: the built-in guide.
- `installedVersionV1.ts`: a newer version that is installed but not loaded.
- `taskDiagnosisFormatV1.ts`: size limits, path and action-text cleaning.

Modified:
- `src/commands/openGeneralAssistant.ts`: builds the prompt with facts and rules; a relayed send explains an early return in the chat.
- `src/actions/rows/globalAssistantSendRowV1.ts`: `answerOnly`.
- `src/state/workAdmissionV1.ts`: one read-only claim export.
- `src/services/viewerForwardingV1.ts`: relays the assistant send with only the message.
- `src/extension.ts`: relays it without a task.
- `src/views/chatView.ts`: a viewer forwards the send before the gate that refused it.
- `README.md`: what is sent, and one Troubleshooting line on what the assistant can answer.

Tests:
- Ten new test files in `src/test/`, including `globalAssistantDiagnosisReplayV1.test.ts` for the seven questions.
- New cases in `globalAssistantSendRowV1.test.ts`, `viewerForwardingV1.test.ts` and `generalAssistantBoundary.test.ts`.
- Fixtures in `src/test/fixtures/ai1-2026-11-05/`.
