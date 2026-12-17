'use strict';
// Zero-dependency Node.js bridge for Agent Standup synced from agent-board:
// - Live & MCP-toggleable feature flags (beads, exchange, knowledge_graph, mcp, plugins)
// - Durable Beads task tracking (dependencies, ready queue, claim, close, handoff)
// - Connected agents & inter-agent exchange bus
// - KGIF v1.0 Knowledge Graph interchange (wire-compatible with DeDuckit, agent-board, Apache AGE, Neo4j)
// - MCP JSON-RPC 2.0 handler (HTTP /api/mcp and stdio bin/mcp.js)

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const CURRENT_KGIF_VERSION = 'kgif-1.0';
const DEFAULT_SPACE_ID = 'agent-standup';
const DEFAULT_TENANT_ID = 'local';
const KNOWN_FEATURES = ['beads', 'exchange', 'knowledge_graph', 'mcp', 'plugins'];

let idSeq = 1;
const nowSecs = () => Math.floor(Date.now() / 1000);
const nextId = (prefix) => `${prefix}-${Date.now().toString(16)}-${(idSeq++).toString(16)}`;

/** Deterministic edge ID matching DeDuckit & agent-board SHA-256 convention. */
function deriveEdgeId(src, dst, relType) {
  const h = crypto.createHash('sha256');
  h.update(String(src));
  h.update('\x00');
  h.update(String(relType));
  h.update('\x00');
  h.update(String(dst));
  return 'e:' + h.digest('hex').slice(0, 32);
}

function toJsonl(nodes, edges) {
  return [...nodes, ...edges].map((x) => JSON.stringify(x)).join('\n') + (nodes.length + edges.length ? '\n' : '');
}

function fromJsonl(text) {
  const nodes = [];
  const edges = [];
  const lines = String(text || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (e) {
      throw new Error(`line ${i + 1}: invalid JSON: ${e.message}`);
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      throw new Error(`line ${i + 1}: expected JSON object`);
    }
    if ('src' in obj && 'dst' in obj && 'rel_type' in obj) {
      if (!obj.src || !obj.dst || !obj.rel_type) {
        throw new Error(`line ${i + 1}: edge missing src, dst, or rel_type`);
      }
      edges.push({
        id: obj.id && String(obj.id).length ? String(obj.id) : deriveEdgeId(obj.src, obj.dst, obj.rel_type),
        src: String(obj.src),
        dst: String(obj.dst),
        rel_type: String(obj.rel_type),
        props: obj.props && typeof obj.props === 'object' ? obj.props : {},
      });
    } else if ('id' in obj && obj.id) {
      nodes.push({
        id: String(obj.id),
        labels: Array.isArray(obj.labels) ? obj.labels.map(String) : [],
        props: obj.props && typeof obj.props === 'object' ? obj.props : {},
        ...(obj.space_id ? { space_id: String(obj.space_id) } : {}),
        ...(obj.tenant_id ? { tenant_id: String(obj.tenant_id) } : {}),
      });
    } else {
      throw new Error(`line ${i + 1}: unrecognized KGIF record`);
    }
  }
  return { nodes, edges };
}

function computeSchema(nodes, edges) {
  const node_labels = {};
  for (const n of nodes) {
    for (const lbl of new Set(n.labels || [])) {
      node_labels[lbl] = (node_labels[lbl] || 0) + 1;
    }
  }
  const rel_types = {};
  for (const e of edges) {
    rel_types[e.rel_type] = (rel_types[e.rel_type] || 0) + 1;
  }
  return { node_labels, rel_types };
}

class BoardBridge {
  constructor(stateFile) {
    this.stateFile = stateFile || path.join(os.homedir(), '.agent-standup', 'board-state.json');
    this.state = this._load();
  }

  static inMemory() {
    return new BoardBridge(':memory:');
  }

  _emptyState() {
    const ts = nowSecs();
    const features = {};
    for (const f of KNOWN_FEATURES) {
      features[f] = { name: f, enabled: true, updated_at: ts, updated_by: 'system' };
    }
    return {
      features,
      beads: {},
      bead_deps: [],
      connected_agents: {},
      exchanges: [],
      kg_nodes: {},
      kg_edges: {},
    };
  }

  _load() {
    if (this.stateFile === ':memory:') return this._emptyState();
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      const base = this._emptyState();
      return {
        features: { ...base.features, ...(raw.features || {}) },
        beads: raw.beads || {},
        bead_deps: Array.isArray(raw.bead_deps) ? raw.bead_deps : [],
        connected_agents: raw.connected_agents || {},
        exchanges: Array.isArray(raw.exchanges) ? raw.exchanges : [],
        kg_nodes: raw.kg_nodes || {},
        kg_edges: raw.kg_edges || {},
      };
    } catch {
      return this._emptyState();
    }
  }

  _save() {
    if (this.stateFile === ':memory:') return;
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const tmp = this.stateFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.stateFile);
  }

  // --- Features ---
  listFeatures() {
    return Object.values(this.state.features).sort((a, b) => a.name.localeCompare(b.name));
  }

  isFeatureEnabled(name) {
    const f = this.state.features[String(name || '').toLowerCase()];
    return f ? !!f.enabled : true;
  }

  setFeature(name, enabled, actor = 'ui') {
    const norm = String(name || '').trim().toLowerCase();
    if (!norm) throw new Error('feature name cannot be empty');
    const flag = { name: norm, enabled: !!enabled, updated_at: nowSecs(), updated_by: String(actor) };
    this.state.features[norm] = flag;
    this._save();
    return flag;
  }

  // --- Beads ---
  _hydrateBead(b) {
    const blocked_by = this.state.bead_deps
      .filter((d) => d.blocks_id === b.id)
      .map((d) => d.bead_id)
      .sort();
    const blocks = this.state.bead_deps
      .filter((d) => d.bead_id === b.id)
      .map((d) => d.blocks_id)
      .sort();
    return { ...b, blocked_by, blocks };
  }

  createBead(input) {
    const title = String(input.title || '').trim();
    if (!title) throw new Error('bead title cannot be empty');
    const id = input.id && String(input.id).trim() ? String(input.id).trim() : nextId('bd');
    const ts = nowSecs();
    const bead = {
      id,
      title,
      description: String(input.description || ''),
      status: 'open',
      priority: Math.max(0, Math.min(4, Number.isFinite(input.priority) ? Number(input.priority) : 2)),
      kind: String(input.kind || 'task'),
      project: String(input.project || 'default'),
      assignee: input.assignee ? String(input.assignee) : null,
      labels: Array.isArray(input.labels) ? input.labels.map(String) : [],
      created_by: String(input.created_by || 'user'),
      created_at: ts,
      updated_at: ts,
    };
    this.state.beads[id] = bead;
    this._save();
    return this._hydrateBead(bead);
  }

  listBeads({ status, project, assignee } = {}) {
    return Object.values(this.state.beads)
      .filter((b) => (!status || b.status === status) && (!project || b.project === project) && (!assignee || b.assignee === assignee))
      .sort((a, b) => a.priority - b.priority || b.updated_at - a.updated_at)
      .map((b) => this._hydrateBead(b));
  }

  readyBeads(project) {
    const all = this.listBeads({ project });
    const closed = new Set(all.filter((b) => b.status === 'closed').map((b) => b.id));
    return all.filter((b) => b.status === 'open' && b.blocked_by.every((dep) => closed.has(dep)));
  }

  updateBead(id, patch = {}) {
    const cur = this.state.beads[id];
    if (!cur) throw new Error(`bead not found: ${id}`);
    if (patch.title != null && String(patch.title).trim()) cur.title = String(patch.title).trim();
    if (patch.description != null) cur.description = String(patch.description);
    if (patch.status != null) {
      if (!['open', 'in_progress', 'blocked', 'closed'].includes(patch.status)) {
        throw new Error(`invalid status: ${patch.status}`);
      }
      cur.status = patch.status;
    }
    if (patch.priority != null) cur.priority = Math.max(0, Math.min(4, Number(patch.priority)));
    if (patch.kind != null) cur.kind = String(patch.kind);
    if (patch.project != null) cur.project = String(patch.project);
    if ('assignee' in patch) cur.assignee = patch.assignee ? String(patch.assignee) : null;
    if (Array.isArray(patch.labels)) cur.labels = patch.labels.map(String);
    if ('close_reason' in patch) cur.close_reason = patch.close_reason ? String(patch.close_reason) : null;
    cur.updated_at = nowSecs();
    this._save();
    return this._hydrateBead(cur);
  }

  claimBead(id, agentId) {
    return this.updateBead(id, { status: 'in_progress', assignee: agentId });
  }

  closeBead(id, reason = null) {
    const cleanReason = reason && String(reason).trim() ? String(reason).trim() : null;
    return this.updateBead(id, { status: 'closed', ...(cleanReason ? { close_reason: cleanReason } : {}) });
  }

  primeSummary({ project, agent_id } = {}) {
    const features = this.listFeatures();
    const beadsOn = this.isFeatureEnabled('beads');
    const exchangeOn = this.isFeatureEnabled('exchange');
    const ready_beads = beadsOn ? this.readyBeads(project) : [];
    const allBeads = beadsOn ? this.listBeads({ project }) : [];
    const connected_agents = exchangeOn ? this.listConnectedAgents() : [];
    const pending_exchanges = exchangeOn ? this.listExchanges({ to_agent: agent_id, project, status: 'pending', limit: 25 }) : [];
    return {
      project: project || 'all',
      agent_id: agent_id || null,
      features,
      counts: {
        ready_beads: ready_beads.length,
        in_progress_beads: allBeads.filter((b) => b.status === 'in_progress').length,
        blocked_beads: allBeads.filter((b) => b.status === 'blocked').length,
        total_beads: allBeads.length,
        connected_agents: connected_agents.length,
        pending_exchanges: pending_exchanges.length,
      },
      ready_beads,
      connected_agents,
      pending_exchanges,
    };
  }

  addBeadDep(blockerId, blockedId, depType = 'blocks') {
    if (blockerId === blockedId) throw new Error('a bead cannot depend on itself');
    if (!this.state.beads[blockerId]) throw new Error(`blocker bead not found: ${blockerId}`);
    if (!this.state.beads[blockedId]) throw new Error(`blocked bead not found: ${blockedId}`);
    const exists = this.state.bead_deps.some(
      (d) => d.bead_id === blockerId && d.blocks_id === blockedId && d.dep_type === depType,
    );
    if (!exists) {
      this.state.bead_deps.push({ bead_id: blockerId, blocks_id: blockedId, dep_type: depType, created_at: nowSecs() });
      this._save();
    }
  }

  handoffBead(id, fromAgent, toAgent, note = '') {
    const bead = this.updateBead(id, { status: 'open', assignee: toAgent });
    const exchange = this.publishExchange({
      from_agent: fromAgent,
      to_agent: toAgent,
      topic: `handoff:${bead.id}`,
      project: bead.project,
      kind: 'handoff',
      payload: { bead_id: bead.id, title: bead.title, note },
      bead_id: bead.id,
    });
    return { bead, exchange };
  }

  // --- Connected agents & Exchange ---
  registerAgent(input) {
    const agentId = String(input.agent_id || '').trim();
    if (!agentId) throw new Error('agent_id cannot be empty');
    const ag = {
      agent_id: agentId,
      agent_type: String(input.agent_type || 'custom'),
      app_name: String(input.app_name || 'default'),
      workspace: String(input.workspace || ''),
      branch: input.branch ? String(input.branch) : null,
      capabilities: Array.isArray(input.capabilities) ? input.capabilities.map(String) : [],
      plugins: Array.isArray(input.plugins) ? input.plugins.map(String) : [],
      status: String(input.status || 'online'),
      last_seen: nowSecs(),
      metadata: input.metadata && typeof input.metadata === 'object' ? input.metadata : {},
    };
    this.state.connected_agents[agentId] = ag;
    this._save();
    return ag;
  }

  listConnectedAgents() {
    return Object.values(this.state.connected_agents).sort((a, b) => b.last_seen - a.last_seen);
  }

  publishExchange(input) {
    const fromAgent = String(input.from_agent || '').trim();
    const topic = String(input.topic || '').trim();
    if (!fromAgent || !topic) throw new Error('from_agent and topic are required');
    const msg = {
      id: nextId('ex'),
      from_agent: fromAgent,
      to_agent: input.to_agent ? String(input.to_agent) : null,
      topic,
      project: String(input.project || 'default'),
      kind: String(input.kind || 'note'),
      payload: input.payload && typeof input.payload === 'object' ? input.payload : {},
      bead_id: input.bead_id ? String(input.bead_id) : null,
      status: 'pending',
      created_at: nowSecs(),
      acked_at: null,
    };
    this.state.exchanges.unshift(msg);
    if (this.state.exchanges.length > 500) this.state.exchanges.length = 500;
    this._save();
    return msg;
  }

  listExchanges({ to_agent, project, status, limit = 100 } = {}) {
    const cap = Math.max(1, Math.min(500, Number(limit) || 100));
    return this.state.exchanges
      .filter((m) => (!to_agent || !m.to_agent || m.to_agent === to_agent) && (!project || m.project === project) && (!status || m.status === status))
      .slice(0, cap);
  }

  ackExchange(id) {
    const msg = this.state.exchanges.find((m) => m.id === id);
    if (!msg) return false;
    msg.status = 'acked';
    msg.acked_at = nowSecs();
    this._save();
    return true;
  }

  // --- KGIF Knowledge Graph ---
  importKgifJsonl(jsonl, spaceId = DEFAULT_SPACE_ID) {
    const { nodes, edges } = fromJsonl(jsonl);
    for (const n of nodes) {
      this.state.kg_nodes[n.id] = {
        ...n,
        space_id: n.space_id || spaceId,
        tenant_id: n.tenant_id || DEFAULT_TENANT_ID,
      };
    }
    for (const e of edges) {
      this.state.kg_edges[e.id] = { ...e, _space_id: spaceId };
    }
    this._save();
    return { imported_nodes: nodes.length, imported_edges: edges.length };
  }

  kgBundle(spaceFilter, liveSessions = []) {
    const nodeMap = new Map();
    const edgeMap = new Map();

    for (const n of Object.values(this.state.kg_nodes)) {
      if (spaceFilter && n.space_id !== spaceFilter) continue;
      nodeMap.set(n.id, n);
    }
    for (const e of Object.values(this.state.kg_edges)) {
      if (spaceFilter && e._space_id !== spaceFilter) continue;
      const { _space_id, ...clean } = e;
      edgeMap.set(clean.id, clean);
    }

    if (!spaceFilter || spaceFilter === DEFAULT_SPACE_ID) {
      const hubId = 'board:central';
      if (!nodeMap.has(hubId)) {
        nodeMap.set(hubId, {
          id: hubId,
          labels: ['AgentBoard', 'Hub'],
          props: { name: 'agent-standup', kgif_version: CURRENT_KGIF_VERSION },
          space_id: DEFAULT_SPACE_ID,
          tenant_id: DEFAULT_TENANT_ID,
        });
      }

      for (const ag of this.listConnectedAgents()) {
        const agId = `agent:${ag.agent_id}`;
        const appId = `app:${ag.app_name}`;
        nodeMap.set(agId, {
          id: agId,
          labels: ['Agent', 'ConnectedAgent'],
          props: { agent_id: ag.agent_id, agent_type: ag.agent_type, status: ag.status, workspace: ag.workspace, branch: ag.branch, plugins: ag.plugins || [] },
          space_id: DEFAULT_SPACE_ID,
          tenant_id: DEFAULT_TENANT_ID,
        });
        if (!nodeMap.has(appId)) {
          nodeMap.set(appId, { id: appId, labels: ['Application'], props: { name: ag.app_name }, space_id: DEFAULT_SPACE_ID, tenant_id: DEFAULT_TENANT_ID });
        }
        const e1 = { id: deriveEdgeId(agId, hubId, 'CONNECTED_TO'), src: agId, dst: hubId, rel_type: 'CONNECTED_TO', props: { status: ag.status } };
        const e2 = { id: deriveEdgeId(agId, appId, 'WORKS_ON'), src: agId, dst: appId, rel_type: 'WORKS_ON', props: { branch: ag.branch } };
        edgeMap.set(e1.id, e1);
        edgeMap.set(e2.id, e2);
        if (this.isFeatureEnabled('plugins')) {
          for (const rawPl of ag.plugins || []) {
            const pl = String(rawPl || '').trim();
            if (!pl) continue;
            const plId = `plugin:${pl}`;
            if (!nodeMap.has(plId)) {
              nodeMap.set(plId, { id: plId, labels: ['Plugin'], props: { name: pl }, space_id: DEFAULT_SPACE_ID, tenant_id: DEFAULT_TENANT_ID });
            }
            const ePl = { id: deriveEdgeId(agId, plId, 'USES_PLUGIN'), src: agId, dst: plId, rel_type: 'USES_PLUGIN', props: {} };
            edgeMap.set(ePl.id, ePl);
          }
        }
      }

      for (const s of liveSessions || []) {
        if (!s || !s.id) continue;
        const sid = `session:${s.id}`;
        const proj = s.proj || s.project || 'default';
        const appId = `app:${proj}`;
        if (!nodeMap.has(sid)) {
          nodeMap.set(sid, { id: sid, labels: ['Agent', 'LiveSession'], props: { session_id: s.id, project: proj, status: s.state || 'idle' }, space_id: DEFAULT_SPACE_ID, tenant_id: DEFAULT_TENANT_ID });
        }
        if (!nodeMap.has(appId)) {
          nodeMap.set(appId, { id: appId, labels: ['Application'], props: { name: proj }, space_id: DEFAULT_SPACE_ID, tenant_id: DEFAULT_TENANT_ID });
        }
        const e1 = { id: deriveEdgeId(sid, hubId, 'OBSERVED_BY'), src: sid, dst: hubId, rel_type: 'OBSERVED_BY', props: {} };
        const e2 = { id: deriveEdgeId(sid, appId, 'WORKS_ON'), src: sid, dst: appId, rel_type: 'WORKS_ON', props: {} };
        edgeMap.set(e1.id, e1);
        edgeMap.set(e2.id, e2);
      }

      if (this.isFeatureEnabled('beads')) {
        for (const b of this.listBeads()) {
          const bid = `bead:${b.id}`;
          const appId = `app:${b.project}`;
          nodeMap.set(bid, { id: bid, labels: ['Bead', b.kind], props: { bead_id: b.id, title: b.title, status: b.status, priority: b.priority, assignee: b.assignee }, space_id: DEFAULT_SPACE_ID, tenant_id: DEFAULT_TENANT_ID });
          if (!nodeMap.has(appId)) {
            nodeMap.set(appId, { id: appId, labels: ['Application'], props: { name: b.project }, space_id: DEFAULT_SPACE_ID, tenant_id: DEFAULT_TENANT_ID });
          }
          const eApp = { id: deriveEdgeId(bid, appId, 'BELONGS_TO'), src: bid, dst: appId, rel_type: 'BELONGS_TO', props: {} };
          edgeMap.set(eApp.id, eApp);
          for (const blk of b.blocks) {
            const dst = `bead:${blk}`;
            const eBlk = { id: deriveEdgeId(bid, dst, 'BLOCKS'), src: bid, dst, rel_type: 'BLOCKS', props: {} };
            edgeMap.set(eBlk.id, eBlk);
          }
        }
      }

      if (this.isFeatureEnabled('exchange')) {
        for (const ex of this.listExchanges({ limit: 100 })) {
          const exId = `exchange:${ex.id}`;
          const fromId = `agent:${ex.from_agent}`;
          nodeMap.set(exId, { id: exId, labels: ['Exchange', ex.kind], props: { topic: ex.topic, status: ex.status, project: ex.project }, space_id: DEFAULT_SPACE_ID, tenant_id: DEFAULT_TENANT_ID });
          if (!nodeMap.has(fromId)) {
            nodeMap.set(fromId, { id: fromId, labels: ['Agent'], props: { agent_id: ex.from_agent }, space_id: DEFAULT_SPACE_ID, tenant_id: DEFAULT_TENANT_ID });
          }
          const ePub = { id: deriveEdgeId(fromId, exId, 'PUBLISHED'), src: fromId, dst: exId, rel_type: 'PUBLISHED', props: {} };
          edgeMap.set(ePub.id, ePub);
          if (ex.to_agent) {
            const toId = `agent:${ex.to_agent}`;
            if (!nodeMap.has(toId)) {
              nodeMap.set(toId, { id: toId, labels: ['Agent'], props: { agent_id: ex.to_agent }, space_id: DEFAULT_SPACE_ID, tenant_id: DEFAULT_TENANT_ID });
            }
            const eTo = { id: deriveEdgeId(exId, toId, 'ADDRESSED_TO'), src: exId, dst: toId, rel_type: 'ADDRESSED_TO', props: {} };
            edgeMap.set(eTo.id, eTo);
          }
        }
      }
    }

    const nodes = [...nodeMap.values()];
    const edges = [...edgeMap.values()];
    return {
      manifest: {
        kgif_version: CURRENT_KGIF_VERSION,
        source_system: 'agent-standup',
        space_id: spaceFilter || DEFAULT_SPACE_ID,
        node_count: nodes.length,
        edge_count: edges.length,
        created_at: nowSecs(),
      },
      schema: computeSchema(nodes, edges),
      nodes,
      edges,
    };
  }

  exportKgifJsonl(spaceFilter, liveSessions = []) {
    const b = this.kgBundle(spaceFilter, liveSessions);
    return toJsonl(b.nodes, b.edges);
  }

  // --- MCP JSON-RPC 2.0 (identical contract to agent-board) ---
  toolDefs() {
    const tools = [
      { name: 'board.features.list', description: 'List feature flags (beads, exchange, knowledge_graph, mcp, plugins).', inputSchema: { type: 'object', properties: {} } },
      { name: 'board.features.set', description: 'Enable or disable a feature module via MCP to avoid conflicts.', inputSchema: { type: 'object', required: ['name', 'enabled'], properties: { name: { type: 'string' }, enabled: { type: 'boolean' } } } },
    ];
    if (this.isFeatureEnabled('beads')) {
      tools.push(
        { name: 'beads.list', description: 'List durable Beads tasks.', inputSchema: { type: 'object', properties: { status: { type: 'string' }, project: { type: 'string' }, assignee: { type: 'string' } } } },
        { name: 'beads.ready', description: 'List open Beads tasks with zero unclosed blockers.', inputSchema: { type: 'object', properties: { project: { type: 'string' } } } },
        { name: 'beads.prime', description: 'Return compact session-start context summary (connected agents, plugins, ready beads, pending exchanges).', inputSchema: { type: 'object', properties: { project: { type: 'string' }, agent_id: { type: 'string' } } } },
        { name: 'beads.create', description: 'Create a Bead task.', inputSchema: { type: 'object', required: ['title'], properties: { title: { type: 'string' }, project: { type: 'string' }, priority: { type: 'integer' } } } },
        { name: 'beads.claim', description: 'Claim a Bead task for an agent.', inputSchema: { type: 'object', required: ['id', 'agent_id'], properties: { id: { type: 'string' }, agent_id: { type: 'string' } } } },
        { name: 'beads.close', description: 'Close a Bead task with optional reason.', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, reason: { type: 'string' } } } },
        { name: 'beads.depend', description: 'Add blocker_id -> blocked_id dependency.', inputSchema: { type: 'object', required: ['blocker_id', 'blocked_id'], properties: { blocker_id: { type: 'string' }, blocked_id: { type: 'string' } } } },
        { name: 'beads.handoff', description: 'Hand off a Bead and emit an exchange message.', inputSchema: { type: 'object', required: ['id', 'from_agent', 'to_agent'], properties: { id: { type: 'string' }, from_agent: { type: 'string' }, to_agent: { type: 'string' }, note: { type: 'string' } } } },
      );
    }
    if (this.isFeatureEnabled('exchange')) {
      tools.push(
        { name: 'agents.register', description: 'Register or heartbeat a connected agent (with installed plugins and capabilities).', inputSchema: { type: 'object', required: ['agent_id'], properties: { agent_id: { type: 'string' }, agent_type: { type: 'string' }, app_name: { type: 'string' }, plugins: { type: 'array', items: { type: 'string' } } } } },
        { name: 'agents.list', description: 'List connected agents.', inputSchema: { type: 'object', properties: {} } },
        { name: 'exchange.publish', description: 'Publish an exchange message.', inputSchema: { type: 'object', required: ['from_agent', 'topic'], properties: { from_agent: { type: 'string' }, to_agent: { type: 'string' }, topic: { type: 'string' }, payload: { type: 'object' } } } },
        { name: 'exchange.list', description: 'List exchange messages.', inputSchema: { type: 'object', properties: { to_agent: { type: 'string' }, project: { type: 'string' }, status: { type: 'string' } } } },
        { name: 'exchange.ack', description: 'Acknowledge an exchange message.', inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } } },
      );
    }
    if (this.isFeatureEnabled('knowledge_graph')) {
      tools.push(
        { name: 'kg.bundle', description: 'Return the KGIF v1.0 Knowledge Graph bundle.', inputSchema: { type: 'object', properties: { space_id: { type: 'string' } } } },
        { name: 'kg.export_jsonl', description: 'Export KGIF v1.0 JSONL (DeDuckit/AGE/Neo4j compatible).', inputSchema: { type: 'object', properties: { space_id: { type: 'string' } } } },
        { name: 'kg.import_jsonl', description: 'Import KGIF v1.0 JSONL nodes and edges.', inputSchema: { type: 'object', required: ['jsonl'], properties: { jsonl: { type: 'string' }, space_id: { type: 'string' } } } },
      );
    }
    return tools;
  }

  _require(feat) {
    if (!this.isFeatureEnabled(feat)) {
      throw new Error(`feature '${feat}' is disabled; enable it via board.features.set`);
    }
  }

  callTool(name, args = {}, liveSessions = []) {
    switch (name) {
      case 'board.features.list':
        return { features: this.listFeatures() };
      case 'board.features.set':
        return { feature: this.setFeature(args.name, args.enabled, 'mcp') };
      case 'beads.list':
        this._require('beads');
        return { beads: this.listBeads(args) };
      case 'beads.ready':
        this._require('beads');
        return { beads: this.readyBeads(args.project) };
      case 'beads.prime':
        this._require('beads');
        return this.primeSummary(args);
      case 'beads.create':
        this._require('beads');
        return { bead: this.createBead(args) };
      case 'beads.claim':
        this._require('beads');
        return { bead: this.claimBead(args.id, args.agent_id) };
      case 'beads.close':
        this._require('beads');
        return { bead: this.closeBead(args.id, args.reason) };
      case 'beads.depend':
        this._require('beads');
        this.addBeadDep(args.blocker_id, args.blocked_id, args.dep_type || 'blocks');
        return { ok: true };
      case 'beads.handoff':
        this._require('beads');
        return this.handoffBead(args.id, args.from_agent, args.to_agent, args.note || '');
      case 'agents.register':
        this._require('exchange');
        return { agent: this.registerAgent(args) };
      case 'agents.list':
        this._require('exchange');
        return { agents: this.listConnectedAgents() };
      case 'exchange.publish':
        this._require('exchange');
        return { exchange: this.publishExchange(args) };
      case 'exchange.list':
        this._require('exchange');
        return { exchanges: this.listExchanges(args) };
      case 'exchange.ack':
        this._require('exchange');
        return { acked: this.ackExchange(args.id), id: args.id };
      case 'kg.bundle':
        this._require('knowledge_graph');
        return this.kgBundle(args.space_id, liveSessions);
      case 'kg.export_jsonl':
        this._require('knowledge_graph');
        return { kgif_version: CURRENT_KGIF_VERSION, jsonl: this.exportKgifJsonl(args.space_id, liveSessions) };
      case 'kg.import_jsonl':
        this._require('knowledge_graph');
        return this.importKgifJsonl(args.jsonl, args.space_id);
      default:
        throw new Error(`unknown tool: ${name}`);
    }
  }

  handleRpc(req, liveSessions = []) {
    const id = req && 'id' in req ? req.id : null;
    const method = (req && req.method) || '';
    const params = (req && req.params) || {};
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: 'agent-standup', version: '1.36.0' },
        },
      };
    }
    if (method === 'notifications/initialized' || method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: this.toolDefs() } };
    }
    if (method === 'tools/call') {
      const name = String(params.name || '');
      if (!this.isFeatureEnabled('mcp') && !name.startsWith('board.features.')) {
        return {
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: "MCP disabled via feature flag 'mcp'." }] },
        };
      }
      try {
        const val = this.callTool(name, params.arguments || {}, liveSessions);
        return {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify(val, null, 2) }], structuredContent: val },
        };
      } catch (e) {
        return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: String(e.message || e) }] } };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }

  // --- Code Mode MCP JSON-RPC 2.0 (synced from DeDuckit /ks/api/v1/mcp/codemode) ---
  handleCodeModeRpc(req, liveSessions = []) {
    const id = req && 'id' in req ? req.id : null;
    const method = (req && req.method) || '';
    const params = (req && req.params) || {};
    const WRITE_TOOLS = new Set([
      'board.features.set', 'beads.create', 'beads.claim', 'beads.close',
      'beads.depend', 'beads.handoff', 'agents.register',
      'exchange.publish', 'exchange.ack', 'kg.import_jsonl',
    ]);

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'agent-standup-codemode', version: '1.36.0' },
        },
      };
    }
    if (method === 'notifications/initialized' || method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: [
            { name: 'search_tools', description: 'Discover available BoardBridge tools (query, effect, kind=operations|summary).', inputSchema: { type: 'object', properties: { query: { type: 'string' }, effect: { type: 'string' }, kind: { type: 'string' } } } },
            { name: 'compose', description: 'Validate a multi-step program without executing it; returns SHA-256 programHash and effectSummary.', inputSchema: { type: 'object', required: ['program'], properties: { program: { type: 'object' } } } },
            { name: 'execute', description: 'Execute a composed multi-step program (write ops require confirm=true).', inputSchema: { type: 'object', required: ['program'], properties: { program: { type: 'object' }, programHash: { type: 'string' }, confirm: { type: 'boolean' } } } },
          ],
        },
      };
    }
    if (method !== 'tools/call') {
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    }

    const ok = (val) => ({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(val) }], isError: false, structuredContent: val } });
    const fail = (msg) => ({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ error: msg }) }], isError: true } });

    const name = String(params.name || '');
    const args = params.arguments || {};
    const defs = this.toolDefs();

    if (name === 'search_tools') {
      const q = String(args.query || '').toLowerCase().trim();
      const eff = args.effect ? String(args.effect) : null;
      const items = defs
        .map((d) => ({ name: d.name, effect: WRITE_TOOLS.has(d.name) ? 'write' : 'read', description: d.description }))
        .filter((d) => (!eff || d.effect === eff) && (!q || d.name.toLowerCase().includes(q) || d.description.toLowerCase().includes(q)));
      if (args.kind === 'summary') return ok({ total: items.length, operations: items.map((i) => i.name) });
      return ok({ total: items.length, operations: items });
    }

    if (name === 'compose' || name === 'execute') {
      const prog = args.program;
      if (!prog || !Array.isArray(prog.operations) || !Array.isArray(prog.steps)) {
        return fail(`${name} requires program.{operations[], steps[]}`);
      }
      const allowed = new Set(prog.operations);
      const known = new Set(defs.map((d) => d.name));
      for (const op of allowed) {
        if (!known.has(op)) return fail(`unknown or disabled operation: ${op}`);
      }
      for (const st of prog.steps) {
        if (!st || !allowed.has(st.op)) return fail(`step op '${st && st.op}' not in program.operations`);
      }
      const hash = crypto.createHash('sha256').update(JSON.stringify(prog)).digest('hex');
      const effectful = [...allowed].filter((op) => WRITE_TOOLS.has(op));
      if (name === 'compose') {
        return ok({ programHash: hash, capabilities: [...allowed], stepCount: prog.steps.length, effectSummary: { readOnly: effectful.length === 0, requiresConfirm: effectful.length > 0, effectfulOperations: effectful } });
      }
      if (args.programHash && args.programHash !== hash) return fail('programHash mismatch');
      if (effectful.length > 0 && !args.confirm) return fail(`effectful operations ${JSON.stringify(effectful)} require confirm=true`);
      const vars = {};
      const trace = [];
      try {
        for (let i = 0; i < prog.steps.length; i++) {
          const st = prog.steps[i];
          const sid = st.id || `step_${i}`;
          const res = this.callTool(st.op, st.args || {}, liveSessions);
          vars[sid] = res;
          trace.push({ id: sid, op: st.op, ok: true });
        }
        return ok({ programHash: hash, callsUsed: prog.steps.length, trace, result: vars });
      } catch (e) {
        return fail(String(e.message || e));
      }
    }
    return fail(`unknown codemode tool: ${name}`);
  }
}

module.exports = {
  BoardBridge,
  CURRENT_KGIF_VERSION,
  KNOWN_FEATURES,
  deriveEdgeId,
  toJsonl,
  fromJsonl,
  computeSchema,
};

