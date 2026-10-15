// Google Antigravity sessions (the Antigravity IDE's agent, Gemini and the other models it offers) shown as the same call as Claude Code sessions. Nothing is ever written in Antigravity's folder.
// Antigravity keeps one SQLite file per conversation in <home>/conversations/<id>.db (checked against real files of Antigravity IDE, July–September 2026; earlier conversations,
// kept as <id>.pb, are not readable and are left out). Its format is not documented: what follows was read off real files, field by field. The rows of `steps` are the
// conversation in order; each one is a protobuf message: field 1 its type, 4 its status (3 done, 7 failed), 5 its metadata (5.1 when it started, 5.8 when it ended, 5.4 the
// tool call it carries: id, name and its arguments as JSON, 5.9 the tokens of a model turn), and one field that depends on the type (a user prompt is 19, a model turn 20,
// a command 28…). trajectory_metadata_blob says whether the conversation is a sub-agent: 5 is the conversation that started it, 8 its role and the task it was given.
// A sub-agent is a conversation of its own, in its own file. The titles and the folder a conversation was started in come from agyhub_summaries_proto.pb, beside it.
// The files are read from a copy in the temporary folder, so that the reader never takes a lock on Antigravity's own, nor leaves anything next to them.
// All Antigravity sessions are listed under one made-up project, PROJ, like Codex ones.
const fs = require('fs'), os = require('os'), path = require('path'), { execFileSync } = require('child_process');
const PROJ = '_antigravity', SOURCE = 'antigravity';
// Where Antigravity keeps its files: AGENT_STANDUP_ANTIGRAVITY (a folder; "0" or "off" turns Antigravity sessions off), else ~/.gemini/antigravity.
// When AGENT_STANDUP_PROJECTS points the app at one folder of Claude Code sessions (--projects, the tests), Antigravity is only read if it is asked for too.
function home() {
  const v = process.env.AGENT_STANDUP_ANTIGRAVITY;
  if (v != null) return /^(0|off|no|false)?$/i.test(v.trim()) ? null : v;
  if (process.env.AGENT_STANDUP_PROJECTS) return null;
  return path.join(os.homedir(), '.gemini', 'antigravity');
}
const dirKey = (cwd) => String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-');   // the name Claude Code gives the same folder: how "this project" is asked for everywhere else
const ID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.db$/i;
const stat = (f) => { try { return fs.statSync(f); } catch { return null; } };

// ---- protobuf, read without its schema: a message is a list of [field, value], the value a number (varint) or the bytes (a string or a message: the reader knows which)
function fieldsOf(b) {
  const out = [], n = b.length; let p = 0;
  const vi = () => { let x = 0, m = 1, c; do { if (p >= n) throw new Error('cut'); c = b[p++]; x += (c & 127) * m; m *= 128; } while (c >= 128); return x; };
  while (p < n) {
    const k = vi(), f = Math.floor(k / 8), w = k % 8;
    if (w === 0) out.push([f, vi()]); else if (w === 2) { const l = vi(); if (p + l > n) throw new Error('cut'); out.push([f, b.subarray(p, p + l)]); p += l; }
    else if (w === 1) p += 8; else if (w === 5) p += 4; else throw new Error('wire type ' + w);
  }
  return out;
}
const all = (b, f) => { if (!Buffer.isBuffer(b)) return []; try { return fieldsOf(b).filter((x) => x[0] === f).map((x) => x[1]); } catch { return []; } };
const at = (b, ...fs) => { let v = b; for (const f of fs) { v = all(v, f)[0]; if (v === undefined) return undefined; } return v; };
const s = (v) => (Buffer.isBuffer(v) ? v.toString('utf8') : '');
const num = (v) => (typeof v === 'number' ? v : 0);
const time = (v) => (Buffer.isBuffer(v) ? num(at(v, 1)) * 1000 + Math.floor(num(at(v, 2)) / 1e6) : 0);   // a google.protobuf.Timestamp, in milliseconds

// ---- SQLite: node:sqlite where the runtime has it (Node 22.5 and later), else the sqlite3 command (macOS has it; Linux often does)
let sqliteMod;
function sqlite() {
  if (sqliteMod !== undefined) return sqliteMod;
  const warn = process.emitWarning; process.emitWarning = () => {};   // "SQLite is an experimental feature": said once on the terminal of a person who did not ask for it
  try { sqliteMod = require('node:sqlite'); } catch { sqliteMod = null; } finally { process.emitWarning = warn; }
  return sqliteMod;
}
const TMP = path.join(os.tmpdir(), 'agent-standup-antigravity-' + process.pid);
let cleanup = false;
const rm = (f) => { try { fs.rmSync(f, { force: true }); } catch {} };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function sweep() {   // the copies of a reader that was stopped in the middle of one (a status line runs a new process each time, and may stop it): taken away by the next one
  let names = []; try { names = fs.readdirSync(os.tmpdir()); } catch {}
  for (const n of names) { const m = /^agent-standup-antigravity-(\d+)$/.exec(n); if (m && +m[1] !== process.pid && !alive(+m[1])) { try { fs.rmSync(path.join(os.tmpdir(), n), { recursive: true, force: true }); } catch {} } }
}
const STEPS = 'select idx, step_type t, status, step_payload p from steps order by idx', META = "select data from trajectory_metadata_blob where id = 'main'";
function readDb(file) {   // → { steps: [{ idx, t, status, p }], meta } read from a copy; throws when the file cannot be read (caught in the middle of a write: read again next time)
  if (!cleanup) { sweep(); } fs.mkdirSync(TMP, { recursive: true }); if (!cleanup) { cleanup = true; process.once('exit', () => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} }); }
  const copy = path.join(TMP, path.basename(file)), sides = ['', '-wal', '-shm'];
  sides.forEach((x) => rm(copy + x));
  try {
    fs.copyFileSync(file, copy); if (stat(file + '-wal')) fs.copyFileSync(file + '-wal', copy + '-wal');   // what Antigravity has written and not yet put in the file itself
    const lib = sqlite();
    if (lib && lib.DatabaseSync) {
      const db = new lib.DatabaseSync(copy);
      try { const m = db.prepare(META).all()[0]; return { steps: db.prepare(STEPS).all().map((r) => ({ idx: r.idx, t: r.t, status: r.status, p: r.p ? Buffer.from(r.p) : Buffer.alloc(0) })), meta: m && m.data ? Buffer.from(m.data) : null }; }
      finally { db.close(); }
    }
    const q = (sql) => { const o = execFileSync('sqlite3', ['-json', copy, sql], { maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).toString('utf8').trim(); return o ? JSON.parse(o) : []; };
    const m = q("select hex(data) h from trajectory_metadata_blob where id = 'main'")[0];
    return { steps: q('select idx, step_type t, status, hex(step_payload) h from steps order by idx').map((r) => ({ idx: r.idx, t: r.t, status: r.status, p: Buffer.from(r.h || '', 'hex') })), meta: m && m.h ? Buffer.from(m.h, 'hex') : null };
  } finally { sides.forEach((x) => rm(copy + x)); }
}

// ---- finding the files
let memo = { at: 0, home: undefined, rows: [], byId: new Map() };
function scan() {   // every conversation file with its date and size (its journal's too), newest first; shared by all the polls of two seconds
  const h = home(), now = Date.now(); if (memo.home === h && now - memo.at < 2000) return memo;
  const rows = [], byId = new Map(), dir = h ? path.join(h, 'conversations') : '';
  let names = []; try { names = dir ? fs.readdirSync(dir) : []; } catch {}
  for (const name of names) {
    const m = ID.exec(name); if (!m) continue;
    const file = path.join(dir, name), st = stat(file); if (!st || !st.isFile()) continue;
    const wal = stat(file + '-wal'), mtime = Math.max(st.mtimeMs, wal ? wal.mtimeMs : 0);
    const row = { id: m[1].toLowerCase(), file, mtime, size: st.size + (wal ? wal.size : 0) }; rows.push(row); byId.set(row.id, row);
  }
  rows.sort((a, b) => b.mtime - a.mtime);
  memo = { at: now, home: h, rows, byId }; return memo;
}
const row = (id) => scan().byId.get(String(id).toLowerCase()) || null;
const fileOf = (id) => { const r = row(id); return r ? r.file : null; };

// ---- one conversation, read once each time it changes
const loaded = new Map();   // file → { sig, steps, parent, role, kind, task }
function load(r) {
  const sig = r.mtime + ':' + r.size, hit = loaded.get(r.file); if (hit && hit.sig === sig) return hit;
  let d; try { d = readDb(r.file); } catch { return hit || { sig: '', steps: [], parent: '', role: '', kind: '', task: '' }; }   // caught in the middle of a write: what was read last time
  const m = d.meta, v = { sig, steps: d.steps, parent: s(at(m, 5)).toLowerCase(), kind: s(at(m, 8, 1)), role: s(at(m, 8, 2)), task: s(at(m, 8, 3)) };
  if (loaded.size > 60) loaded.delete(loaded.keys().next().value); loaded.set(r.file, v); return v;
}
const parentOf = (r) => { const x = summaries().get(r.id); return x ? x.parent : load(r).parent; };   // the summaries say it without opening the file: a list of sessions copies nothing

// ---- titles, folders, sub-agents: the summaries Antigravity keeps of its conversations (1: one per conversation, 1.1 its id, 1.2.1 its title, 1.2.9.1 the folder, as a
// file:// address, 1.2.17 the same metadata as the conversation's own file, 1.2.17.5 the conversation that started it)
let sums = { sig: '', map: new Map() };
function summaries() {
  const h = home(); if (!h) return sums.map;
  const f = path.join(h, 'agyhub_summaries_proto.pb'), st = stat(f); if (!st) return sums.map;
  const sig = st.mtimeMs + ':' + st.size; if (sig === sums.sig) return sums.map;
  const map = new Map();
  try {
    if (st.size < 64 * 1024 * 1024) for (const e of all(fs.readFileSync(f), 1)) {
      const id = s(at(e, 1)).toLowerCase(), v = at(e, 2); if (!id || !v) continue;
      let cwd = ''; const uri = s(at(v, 9, 1)); if (/^file:\/\//.test(uri)) { try { cwd = decodeURIComponent(new URL(uri).pathname); } catch {} }
      map.set(id, { title: s(at(v, 1)).replace(/\s+/g, ' ').trim(), cwd, parent: s(at(v, 17, 5)).toLowerCase() });
    }
  } catch {}
  sums = { sig, map }; return map;
}
const cwd = (id) => { const x = summaries().get(String(id).toLowerCase()); return x ? x.cwd : ''; };   // the folder the session was started in, when it was started in one
// The conversations a person started, newest first. One that another conversation started (a sub-agent) is not a session of its own.
function sessions(limit = 80) {
  const out = []; for (const r of scan().rows) { if (parentOf(r)) continue; const c = cwd(r.id); out.push({ ...r, cwd: c, dir: dirKey(c) }); if (out.length >= limit) break; }
  return out;
}
const inProject = (id, key) => { const r = row(id); if (!r || !key) return false; if (key === PROJ) return true; const d = dirKey(cwd(r.id)); return !!d && (d === key || d.startsWith(key + '-')); };
const projectLabel = (c) => { const h = os.homedir(), rel = c && c.startsWith(h + path.sep) ? c.slice(h.length + 1) : c; return 'Antigravity' + (rel ? ' · ' + rel.split(path.sep).join('/') : ''); };
const firstPrompt = (r) => { const st = load(r).steps.find((x) => x.t === 14); return st ? s(at(st.p, 19, 2)).replace(/\s+/g, ' ').trim().slice(0, 90) : ''; };
const lastTask = (r) => { const steps = load(r).steps; for (let i = steps.length - 1; i >= 0; i--) if (steps[i].t === 23) { const t = s(at(steps[i].p, 30, 4)).trim(); if (t) return t; } return ''; };   // the name the agent gave the task it is on
const title = (r) => { const x = summaries().get(r.id); return (x && x.title) || lastTask(r) || firstPrompt(r) || r.id; };

// ---- the steps of a conversation → the events of the call
let helpers = { toolLabel: (b, ts) => ({ id: b.id, ts, name: b.name, arg: '' }), clip: (t, n) => String(t || '').slice(0, n), resultMax: {} };
const json = (t) => { try { const v = JSON.parse(t); return v && typeof v === 'object' ? v : {}; } catch { return {}; } };
const NOTE = new Set(['toolAction', 'toolSummary']);   // the few words the model writes on each call to say what it is doing
function args(name, a) {   // Antigravity's tools → the names and inputs the page knows how to draw; the others are drawn as they are
  const rest = Object.fromEntries(Object.entries(a).filter(([k]) => !NOTE.has(k)));
  if (name === 'run_command') return ['Bash', { command: String(a.CommandLine || ''), description: a.toolSummary || '' }];
  if (name === 'view_file') return ['Read', { file_path: a.AbsolutePath, ...(a.StartLine ? { offset: a.StartLine } : {}), ...(a.StartLine && a.EndLine ? { limit: a.EndLine - a.StartLine + 1 } : {}) }];
  if (name === 'write_to_file') return ['Write', { file_path: a.TargetFile, content: String(a.CodeContent || '') }];
  if (name === 'list_dir') return ['Glob', { pattern: '*', path: a.DirectoryPath }];
  if (name === 'read_url_content') return ['WebFetch', { url: a.Url }];
  if (name === 'call_mcp_tool') { const x = a.Arguments; return ['mcp__' + (a.ServerName || 'mcp') + '__' + (a.ToolName || 'tool'), typeof x === 'string' ? json(x) : x && typeof x === 'object' ? x : {}]; }
  if (name === 'ask_permission') return ['AskUserQuestion', { questions: [{ question: [a.Reason, a.Action && a.Target ? a.Action + ' ' + a.Target : ''].filter(Boolean).join('\n'), options: [] }] }];
  return [name || 'tool', rest];
}
function output(x) {   // what a finished tool step gave back, where its type keeps it
  const p = x.p;
  if (x.t === 21) return s(at(p, 28, 21, 1)) || s(at(p, 28, 26, 1));   // a command: what it printed
  if (x.t === 8) return s(at(p, 14, 4));   // a file read
  if (x.t === 9) return all(at(p, 15), 3).map((e) => s(at(e, 1))).filter(Boolean).join('\n');   // a folder listed
  if (x.t === 31) return s(at(p, 40, 2, 6, 3, 2));   // a page fetched
  if (x.t === 38) return s(at(p, 47, 3));   // an MCP tool
  if (x.t === 132) return s(at(p, 140, 2, 1));   // a message sent, a timer, the sub-agents listed or stopped
  return '';
}
// Builds the states of a conversation and of every sub-agent under it. A sub-agent is known to its lead by the invoke_subagent step that started it (143.10.1 is the
// conversation it opened), which gives the order its id; what the sub-agent sends to its lead (send_message) is what it says back.
function build(rootId) {
  const { toolLabel, clip, resultMax } = helpers, rows = scan().rows, root = row(rootId); if (!root) return null;
  const kidsOf = new Map(); for (const r of rows) { const p = parentOf(r); if (p) (kidsOf.get(p) || kidsOf.set(p, []).get(p)).push(r); }
  const mk = (agent) => ({ agent, raw: [], toolName: {}, msgUsage: new Map(), lastTs: 0 });
  const aidOf = (convId) => 'ag-' + convId.slice(0, 8), byConv = new Map(), kids = [];
  const one = (r, agent) => {
    const st = mk(agent), c = load(r), link = new Map(); let th = '', lastSay = null, userAt = -1;
    const push = (e, key) => { e.k = agent + ':' + key; st.raw.push(e); if (e.ts > st.lastTs) st.lastTs = e.ts; return e; }, take = () => { const t = th; th = ''; return t ? { th: t } : {}; };
    for (const x of c.steps) {
      try {
        const meta = at(x.p, 5), ts = time(at(meta, 1)), end = Math.max(ts, time(at(meta, 8)) || time(at(meta, 7))), done = x.status === 3 || x.status === 7, failed = x.status === 7;
        if (x.t === 14) { const t = s(at(x.p, 19, 2)).trim(); if (t && agent === 'main') { push({ ts, agent: 'user', kind: 'user', text: t }, 's' + x.idx); userAt = st.raw.length - 1; } continue; }   // a sub-agent's first prompt is the order its lead gave
        if (x.t === 15) {   // a model turn: what it thought, what it said, and the tokens it used
          const v = at(x.p, 20), thought = s(at(v, 3)).trim(), text = s(at(v, 1)).trim(), calls = all(v, 7);
          if (thought) th = clip(thought.replace(/[^\S\n]+/g, ' ').replace(/ ?\n[\n ]*/g, '\n'), 900);
          if (text) { lastSay = push({ ts, agent, kind: 'say', text, ...take() }, 's' + x.idx); if (!calls.length && agent === 'main' && done) lastSay.end = 1; }   // said without calling anything: the turn is over, the person's turn
          const u = at(meta, 9); if (u) { const i = num(at(u, 2)), o = num(at(u, 3)), rd = num(at(u, 5)); if (i || o || rd) st.msgUsage.set('s' + x.idx, { ts: end || ts, u: { i, o, r: rd, w: 0 }, model: 'antigravity' }); }
          continue;
        }
        const call = at(meta, 4); if (!call) continue;   // a step that is not a tool call: the task's name, a checkpoint, a notification…
        const id = s(at(call, 1)) || 's' + x.idx, raw = s(at(call, 2)), a = json(s(at(call, 3))), errText = failed ? s(at(x.p, 31, 2)) || s(at(x.p, 31, 1)) || s(at(x.p, 24, 3, 1)) : '';
        if (raw === 'invoke_subagent' && !failed) {   // the lead starts sub-agents: one order each
          const specs = all(at(x.p, 143), 9), opened = all(at(x.p, 143), 10);
          opened.forEach((o, i) => { const conv = s(at(o, 1)).toLowerCase(), sp = specs[i], name = s(at(sp, 2)), toolId = id + ':' + i; if (!conv) return; link.set(conv, { toolId, name, task: s(at(sp, 3)) });
            st.toolName[toolId] = 'Task'; push({ ts, agent, kind: 'agentcall', toolId, bg: true, text: s(at(sp, 3)), title: name, ...(name ? { nm: name } : {}), ...take() }, 's' + x.idx + ':' + i); });
          continue;
        }
        if (raw === 'send_message') {
          const to = String(a.Recipient || '').toLowerCase(), kid = byConv.get(to) || [...link.keys()].includes(to);
          if (agent !== 'main' && to === c.parent) { if (String(a.Message || '').trim()) st.reported = lastSay = push({ ts, agent, kind: 'say', text: String(a.Message).trim(), ...take() }, 's' + x.idx); continue; }   // a sub-agent reporting to its lead
          if (kid && String(a.Message || '').trim()) { push({ ts, agent, to: aidOf(to), kind: 'order', toolId: id, bg: true, text: String(a.Message).trim(), title: (link.get(to) || {}).name || '' }, 's' + x.idx); continue; }   // one more order to a sub-agent
        }
        if (raw === 'manage_subagents' && /^kill/.test(String(a.Action || '')) && done && !failed) {   // the lead stops its sub-agents
          let ids = []; for (const kv of all(at(x.p, 140, 2), 2)) if (s(at(kv, 1)) === 'killed_conversation_ids') { const v = json('{"v":' + s(at(kv, 2)) + '}').v; if (Array.isArray(v)) ids = v.map((y) => String(y).toLowerCase()); }
          for (const conv of ids) { const l = link.get(conv); if (l) push({ ts: end, agent, kind: 'agentdone', toolId: l.toolId }, 's' + x.idx + '/' + conv); }
          continue;
        }
        const [name, input] = args(raw, a); st.toolName[id] = name;
        push({ ts, agent, kind: 'tool', tool: toolLabel({ id, name, input }, ts), ...take() }, 's' + x.idx);
        if (done) push({ ts: end, agent, kind: 'results', items: [{ id, err: failed || (x.t === 21 && num(at(x.p, 28, 6)) !== 0), out: clip(String(errText || output(x)).trimEnd(), resultMax[name] || (/^mcp__/.test(name) ? 900 : 600)) }] }, 's' + x.idx + '/r');   // still running: a spinner, no answer yet
      } catch {}   // a step in a shape this reader does not expect is left out: it must never stop the rest, nor the sessions of the other tools
    }
    if (agent === 'main' && lastSay && st.raw.indexOf(lastSay) > userAt) lastSay.end = 1;
    for (const k of kidsOf.get(r.id) || []) {   // its sub-agents, and theirs
      const l = link.get(k.id) || {}, kc = load(k), aid = aidOf(k.id); byConv.set(k.id, aid);
      const kst = one(k, aid), kl = kst.raw[kst.raw.length - 1];
      if (l.toolId && kl && kl.kind === 'say' && kst.reported === kl) push({ ts: kl.ts, agent, kind: 'agentdone', toolId: l.toolId }, 'done/' + k.id);   // its last act was to report to its lead: it is done (the call has no other sign of it)
      kids.push({ aid, file: k.file, mtime: k.mtime, meta: { description: l.name || kc.role || 'Agent', agentType: kc.kind || 'agent', ...(l.toolId ? { toolUseId: l.toolId } : {}) }, st: kst });
    }
    return st;
  };
  return { main: one(root, 'main'), kids };
}
const built = new Map();   // root id → { sig, v }: the states, kept while none of the files changed
function tree(id) {
  const r = row(id); if (!r) return null;
  const sig = scan().rows.map((x) => x.id + ':' + x.mtime + ':' + x.size).join('|'), hit = built.get(r.id); if (hit && hit.sig === sig) return hit.v;
  const v = build(r.id); if (built.size > 20) built.delete(built.keys().next().value); built.set(r.id, { sig, v }); return v;
}
const state = (id) => { const t = tree(id); return t ? t.main : null; };
const subFiles = (id) => Object.assign((tree(id) || { kids: [] }).kids.slice(), { dirs: [], journals: [] });
const subCount = (id) => { const r = row(id); return r ? scan().rows.filter((x) => parentOf(x) === r.id).length : 0; };
const watch = (id) => { const r = row(id); return r ? [r.file + '-wal', ...scan().rows.filter((x) => parentOf(x) === r.id).map((x) => x.file)] : []; };   // the journal and the sub-agents' files change while the conversation's own file does not

// ---- the board: is the agent in the middle of a turn, or is it the person's turn?
function boardRow(r, now) {
  const steps = load(r).steps, last = steps[steps.length - 1], kids = scan().rows.filter((x) => parentOf(x) === r.id), newest = Math.max(r.mtime, ...kids.map((k) => k.mtime));
  let asked = 0; for (let i = steps.length - 1; i >= 0; i--) if (steps[i].t === 14) { asked = time(at(steps[i].p, 5, 1)); break; }   // when the person last typed something there, which is what moves the live call (see currentSession in server.js)
  const ended = last && last.t === 15 && (last.status === 3 || last.status === 7) && !all(at(last.p, 20), 7).length;   // the model answered without calling anything
  const age = now - newest, state = age >= 30 * 60e3 ? 'idle' : ended ? 'turn' : age < 10 * 60e3 ? 'working' : 'idle';
  return { proj: PROJ, id: r.id, title: title(r), mtime: newest, state, tool: '', ageMs: age, subActive: state === 'working' ? kids.filter((k) => now - k.mtime < 240000).length : 0, subTotal: kids.length, asked, dir: dirKey(cwd(r.id)), source: SOURCE };
}

// The whole conversation is handed over by state(); parser() only takes the helpers server.js shares with every reader. A file that state() could not read is then read
// by server.js line by line, finds no line, and shows an empty call rather than an error.
function parser(h) { helpers = { ...helpers, ...h }; return function record() {}; }
module.exports = { PROJ, SOURCE, home, dirKey, sessions, row, fileOf, cwd, inProject, projectLabel, title, boardRow, subFiles, subCount, watch, state, parser, fieldsOf };
