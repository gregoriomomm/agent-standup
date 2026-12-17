---
name: exchange
description: Coordinate Beads tasks, inter-agent exchange messages, KGIF v1.0 knowledge graphs (DeDuckit/agent-board/Apache AGE compatible), and enable/disable modules via MCP.
---

# Agent Standup Exchange & KGIF Skill

Synced with `agent-board` and `aalm-studio` so all three share the same MCP tool contract:
- `board.features.list` / `board.features.set` — enable or disable `beads`, `exchange`, `knowledge_graph`, `mcp`, `plugins` via MCP to avoid conflicts.
- `beads.list` / `beads.ready` / `beads.prime` / `beads.create` / `beads.claim` / `beads.close` (with optional `reason`) / `beads.depend` / `beads.handoff`
- `agents.register` (with installed `plugins[]`) / `agents.list` / `exchange.publish` / `exchange.list` / `exchange.ack`
- `kg.bundle` / `kg.export_jsonl` / `kg.import_jsonl` (KGIF v1.0 wire-compatible with DeDuckit and Apache AGE)

