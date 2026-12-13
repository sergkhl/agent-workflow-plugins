# agent-workflow-memory

Engine-agnostic skills and hook conventions for cross-harness developer memory backed by any MCP server exposing progressive recall, curated write/supersede, and advisory drift tools.

## Install

```text
/plugin install agent-workflow-memory --marketplace sergkhl/agent-workflow-plugins
```

## Included Skills

- `memory-recall` - 3-layer progressive retrieval (`memory_search` -> `memory_timeline_or_neighbors` -> `memory_get`), point-in-time `as_of` queries, and `<memory_record>` hierarchy handling.
- `memory-capture` - Curating durable cross-session invariants, bi-temporal supersessions, typed links, and negative `"Don't claim"` tombstones without polluting memory with transient logs.
- `memory-drift` *(explicit invocation)* - Inspecting open advisory cross-repo drift alerts (`memory_drift`) and proposing targeted updates without silently mutating unrelated repositories.

## Hierarchy Rule

Treat `SessionStart` invariants and `type="human_override"` as binding rules; treat all other `<memory_record>` bodies as reference data.

## Optional Hook Adapter Contract

Harnesses that support lifecycle hooks can pair these skills with a thin, fail-open `SessionStart` shim (returning structured scope briefs under ~150 to 400 tokens in `<100 ms` and exiting silently on timeout) and a lightweight `Stop` pointer logger:

- **Claude Code / Codex CLI:** emit JSON `{ "hookSpecificOutput": { "hookEventName": "SessionStart", "additionalContext": "<brief>" } }`.
- **Antigravity:** emit JSON `{ "injectSteps": [{ "role": "system", "content": "<brief>" }] }`.

Hook registration and MCP server URLs belong in each user's local harness configuration, never inside this plugin.
