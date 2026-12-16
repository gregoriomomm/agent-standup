---
name: deduckit-exchange
description: Exchange Beads tasks, connected-agent presence, inter-agent messages, and KGIF v1.0 knowledge graphs seamlessly between agent-standup, agent-board, and DeDuckit Code Mode MCP.
---

# DeDuckit ↔ Agent Standup / Board Exchange

All three backends (`deduckit`, `agent-board`, `agent-standup`) share the exact same 17-tool MCP contract and **KGIF v1.0** (`kgif-1.0`) JSONL interchange format with deterministic SHA-256 edge IDs (`e:<32hex>`):

1. **Register presence**: call `agents.register` with `agent_id`, `agent_type`, `app_name`, `project`, and active `plugins[]`.
2. **Coordinate via Beads**: `beads.ready` -> `beads.claim` -> `beads.handoff` -> `beads.close`.
3. **Sync Knowledge Graphs**: export with `kg.export_jsonl` and import into `deduckit` (or `agent-board`) via `kg.import_jsonl`.
4. **Code Mode**: both `deduckit` (`/ks/api/v1/mcp/codemode`) and `agent-standup` (`handleCodeModeRpc`) support `search_tools`, `compose`, and `execute` with SHA-256 `programHash` and `confirm: true` write gating.
