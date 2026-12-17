'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { BoardBridge, deriveEdgeId, fromJsonl, toJsonl } = require('../board-bridge.js');

describe('BoardBridge (synced from agent-board)', () => {
  it('toggles features live via MCP and hides disabled tools', () => {
    const b = BoardBridge.inMemory();
    const res = b.handleRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'board.features.set', arguments: { name: 'beads', enabled: false } },
    });
    assert.equal(res.result.structuredContent.feature.enabled, false);

    const list = b.handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.ok(!list.result.tools.some((t) => t.name.startsWith('beads.')));

    const err = b.handleRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'beads.list', arguments: {} },
    });
    assert.equal(err.result.isError, true);
  });

  it('tracks beads dependencies, ready queue, and atomic handoffs', () => {
    const b = BoardBridge.inMemory();
    const b1 = b.createBead({ id: 'bd-1', title: 'Setup KGIF', project: 'agent-standup' });
    const b2 = b.createBead({ id: 'bd-2', title: 'Wire MCP', project: 'agent-standup' });
    b.addBeadDep(b1.id, b2.id);

    assert.deepEqual(b.readyBeads('agent-standup').map((x) => x.id), ['bd-1']);
    b.claimBead('bd-1', 'claude');
    b.closeBead('bd-1');
    assert.deepEqual(b.readyBeads('agent-standup').map((x) => x.id), ['bd-2']);

    const { bead, exchange } = b.handoffBead('bd-2', 'claude', 'codex', 'ready for review');
    assert.equal(bead.assignee, 'codex');
    assert.equal(exchange.kind, 'handoff');
    assert.equal(exchange.to_agent, 'codex');
  });

  it('round-trips KGIF v1.0 JSONL compatible with DeDuckit and agent-board', () => {
    const b = BoardBridge.inMemory();
    b.registerAgent({ agent_id: 'antigravity-1', agent_type: 'antigravity', app_name: 'agent-standup' });
    const ext = [
      JSON.stringify({ id: 'code:fn1', labels: ['CodeElement'], props: { lang: 'js' } }),
      JSON.stringify({ src: 'agent:antigravity-1', dst: 'code:fn1', rel_type: 'INSPECTED', props: {} }),
    ].join('\n');
    const imp = b.importKgifJsonl(ext);
    assert.deepEqual(imp, { imported_nodes: 1, imported_edges: 1 });

    const jsonl = b.exportKgifJsonl();
    const parsed = fromJsonl(jsonl);
    assert.ok(parsed.nodes.some((n) => n.id === 'agent:antigravity-1'));
    assert.ok(parsed.nodes.some((n) => n.id === 'code:fn1'));
    const edge = parsed.edges.find((e) => e.rel_type === 'INSPECTED');
    assert.ok(edge);
    assert.equal(edge.id, deriveEdgeId('agent:antigravity-1', 'code:fn1', 'INSPECTED'));

    const round = fromJsonl(toJsonl(parsed.nodes, parsed.edges));
    assert.equal(round.nodes.length, parsed.nodes.length);
    assert.equal(round.edges.length, parsed.edges.length);
  });

  it('tracks installed plugins on agents, beads.prime, and close_reason', () => {
    const b = BoardBridge.inMemory();
    const ag = b.registerAgent({
      agent_id: 'agy-1',
      agent_type: 'antigravity',
      app_name: 'aalm-studio',
      plugins: ['aalm-autopilot', 'beads-bridge'],
    });
    assert.deepEqual(ag.plugins, ['aalm-autopilot', 'beads-bridge']);

    const bd = b.createBead({ id: 'bd-p1', title: 'Sync plugin registry', project: 'aalm-studio' });
    b.closeBead(bd.id, 'synced across repos');
    assert.equal(b.listBeads({ project: 'aalm-studio' })[0].close_reason, 'synced across repos');

    const prime = b.primeSummary({ project: 'aalm-studio', agent_id: 'agy-1' });
    assert.equal(prime.counts.connected_agents, 1);

    const parsed = fromJsonl(b.exportKgifJsonl());
    assert.ok(parsed.nodes.some((n) => n.id === 'plugin:aalm-autopilot'));
    assert.ok(parsed.edges.some((e) => e.rel_type === 'USES_PLUGIN'));
  });
});

