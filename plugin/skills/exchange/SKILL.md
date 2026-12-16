---
name: exchange
description: Coordinate Beads tasks, inter-agent exchange messages, KGIF v1.0 knowledge graphs (DeDuckit/agent-board/Apache AGE compatible), and enable/disable modules via MCP.
---

# Agent Standup Exchange & KGIF Skill

Synced with `agent-board` so both tools share the exact same MCP tool contract:
- `board.features.list` / `board.features.set` — enable or disable `beads`, `exchange`, `knowledge_graph`, `mcp`, `plugins` via MCP to avoid conflicts.
- `beads.list` / `beads.ready` / `beads.create` / `beads.claim` / `beads.close` / `beads.depend` / `beads.handoff`
- `agents.register` / `agents.list` / `exchange.publish` / `exchange.list` / `exchange.ack`
- `kg.bundle` / `kg.export_jsonl` / `kg.import_jsonl` (KGIF v1.0 wire-compatible with DeDuckit and Apache AGE)

