#!/usr/bin/env node
'use strict';
// Stdio MCP JSON-RPC 2.0 server for agent-standup (wire-compatible with agent-board MCP).
const readline = require('readline');
const { BoardBridge } = require('../board-bridge.js');

const bridge = new BoardBridge(process.env.AGENT_STANDUP_BOARD_STATE || undefined);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch (e) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: e.message } }) + '\n');
    return;
  }
  if (!('id' in req) && String(req.method || '').startsWith('notifications/')) return;
  process.stdout.write(JSON.stringify(bridge.handleRpc(req)) + '\n');
});

