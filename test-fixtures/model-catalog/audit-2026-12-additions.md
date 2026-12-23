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
  2026-11-19) and is unchanged. Gemini Helium is now seeded as
  `gemini-helium-low`, `gemini-helium-medium`, `gemini-helium-high` and
  `gemini-helium-xhigh`. Evidence: Google's Antigravity model page
  (https://antigravity.google/docs/models/) lists Gemini Helium with Low,
  Medium, High (default) and Extra effort and says the CLI labels are low,
  medium, high and xhigh, "for example, `--model gemini-helium-xhigh`". The
  business models page (https://antigravity.google/docs/business/models/)
  says Helium needs CLI v1.5.32+ plus administrator enablement and is offered
  in the `global` and `us` locations. Ensemble once saw older agy builds
  refuse slugs like `gemini-3.5-flash-medium`, so this relies on Google's
  current documentation rather than a live run. Live `agy models` discovery,
  when it works, still replaces the seeded list.
- Gemini CLI: Neon and Helium are not added. Its model page says it "has not
  been optimized for Gemini 4 Neon" and sends users to Antigravity
  (https://geminicli.com/docs/cli/model/), and it does not list Helium. The
  Gemini platform page gives the API id `gemini-helium` for verified
  enterprise customers in select regions
  (https://docs.cloud.google.com/gemini/platform/models/gemini/helium).
