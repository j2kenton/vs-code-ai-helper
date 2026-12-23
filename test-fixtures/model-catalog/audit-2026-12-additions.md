# Model additions checked December 23, 2026

- Claude Code: `claude-sonnet-5-6` (Sonnet 5.6) and `claude-opus-5-6` (Opus 5.6),
  each with low, medium, high, xhigh and max effort, sent with `--effort`.
  Evidence: Anthropic's models overview lists both API IDs
  (https://platform.claude.com/docs/en/about-claude/models), and Claude Code's
  model configuration page lists low to max `--effort` for Sonnet 5 and later
  and Opus 4.7 and later (https://code.claude.com/docs/en/model-config). The
  `opus` and `sonnet` aliases now resolve to these models on the Anthropic API;
  their labels are left as they were. Not yet probed live on the dev box.
- Codex: `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.2-astra` and `gpt-6.1-terra`.
  Evidence: the Codex models page (https://learn.chatgpt.com/docs/models,
  reached from https://developers.openai.com/codex/models) lists all four as
  available. It names the CLI efforts Low to Extra High plus Max and Ultra and
  a Fast mode for Astra, but gives no per-model effort table, so each follows
  its family's existing entries: six efforts, Fast for the Astra models only.
  GPT-6.1 Terra needs Codex CLI 0.159.0 or later. Live `codex debug models`
  discovery, when it works, still replaces this seeded list.
- Antigravity CLI: Gemini 4 Neon was already seeded (agy 1.5.12 capture,
  2026-11-19). Gemini Helium is not seeded: Google's model page
  (https://antigravity.google/docs/models/) lists it with Low, Medium, High and
  Extra effort and the id `gemini-helium-xhigh`, but `agy --model` takes the
  display string `agy models` prints, and that string was not captured. Live
  `agy models` discovery offers it in the picker.
