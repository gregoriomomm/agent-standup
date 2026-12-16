---
name: deduckit-codemode-sync
description: Exchange Beads tasks, connected agent presence, inter-agent handoffs, KGIF v1.0 graphs, and Platform Catalog packs between agent-standup and DeDuckit Code Mode MCP.
---

# DeDuckit Code Mode & Agent Standup Sync

Connect any `agent-standup` (`board-bridge.js`) session to DeDuckit's Code Mode MCP (`POST http://127.0.0.1:8000/ks/api/v1/mcp/codemode`):

1. **Shared Wire Contract (KGIF v1.0 + Beads + Exchange)**:
   - Both `agent-standup/board-bridge.js` and `deduckit` use identical `:Bead`, `:ConnectedAgent`, `:AgentExchange` shapes and `e:<sha256[..32]>` edge IDs.
2. **Sync KGIF JSONL**:
   - Export from DeDuckit via `beads.export_kgif` -> import into `agent-standup` via `kg.import_jsonl` (and vice versa).
3. **Toggleable Platform Catalog & Modernization Skills**:
   - Query `catalog.list_packs` / `catalog.query` and `harness.get_config` via DeDuckit Code Mode MCP.
