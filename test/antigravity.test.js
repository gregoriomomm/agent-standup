// test/antigravity.test.js: Google Antigravity sessions (antigravity.js) read as a call. Made-up conversations in the shape Antigravity IDE writes them (one SQLite file per
// conversation, each step a protobuf message), each field placed where it was found in real files: a lead with a command, a file read, a failing MCP call and a sub-agent
// that reports back, beside a file that is not a database. A real server on a free port.
const test = require('node:test'), assert = require('node:assert'), fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
let sqlite = null; { const w = process.emitWarning; process.emitWarning = () => {}; try { sqlite = require('node:sqlite'); } catch {} process.emitWarning = w; }
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'as-antigravity-')), AG = path.join(tmp, 'antigravity'), CONV = path.join(AG, 'conversations'), PROJECTS = path.join(tmp, 'projects');
process.env.AGENT_STANDUP_PREFS = path.join(tmp, 'prefs.json'); process.env.AGENT_STANDUP_KOKORO_DIR = path.join(tmp, 'kokoro'); process.env.AGENT_STANDUP_PROJECTS = PROJECTS; process.env.AGENT_STANDUP_ANTIGRAVITY = AG;
fs.mkdirSync(CONV, { recursive: true }); fs.mkdirSync(PROJECTS, { recursive: true });
const get = (port, p) => new Promise((res, rej) => http.get({ port, path: p }, (x) => { let b = ''; x.on('data', (d) => { b += d; }); x.on('end', () => res({ status: x.statusCode, json: () => JSON.parse(b) })); }).on('error', rej));
const serve = async () => { const srv = require('../server.js').start(0); await new Promise((r) => srv.once('listening', r)); return { port: srv.address().port, stop: () => { srv.close(); require('../server.js').shutdown(); } }; };

// ---- protobuf, written: a message is a list of [field, value]; a value that is a list is a message of its own
const vint = (n) => { const b = []; do { let c = n % 128; n = Math.floor(n / 128); if (n) c |= 128; b.push(c); } while (n); return Buffer.from(b); };
const msg = (pairs) => Buffer.concat(pairs.map(([f, v]) => (typeof v === 'number' ? Buffer.concat([vint(f * 8), vint(v)]) : ((b) => Buffer.concat([vint(f * 8 + 2), vint(b.length), b]))(Array.isArray(v) ? msg(v) : Buffer.from(String(v))))));
const T = (ms) => [[1, Math.floor(ms / 1000)], [2, (ms % 1000) * 1e6]];
const call = (id, name, a) => [[1, id], [2, name], [3, JSON.stringify({ ...a, toolAction: 'Working', toolSummary: 'What it does' })]];
const user = (ts, text) => ({ t: 14, status: 3, p: [[1, 14], [4, 3], [5, [[1, T(ts)]]], [19, [[2, text]]]] });
const turn = (ts, text, { thought, calls = [], usage } = {}) => ({ t: 15, status: 3, p: [[1, 15], [4, 3], [5, [[1, T(ts)], ...(usage ? [[9, [[2, usage[0]], [3, usage[1]], [5, usage[2]]]]] : [])]], [20, [...(text ? [[1, text]] : []), ...(thought ? [[3, thought]] : []), ...calls.map((c) => [7, c])]]] });
const tool = (t, ts, end, status, c, extra = []) => ({ t, status, p: [[1, t], [4, status], [5, [[1, T(ts)], [4, c], [8, T(end)]]], ...extra] });
function put(id, steps, { meta = [], mtime }) {
  const f = path.join(CONV, id + '.db'), db = new sqlite.DatabaseSync(f);
  db.exec("CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, has_subtrajectory numeric NOT NULL DEFAULT false, metadata blob, error_details blob, permissions blob, task_details blob, render_info blob, step_payload blob, step_format integer NOT NULL DEFAULT 0, PRIMARY KEY (idx)); CREATE TABLE trajectory_metadata_blob (id text DEFAULT 'main', data blob, PRIMARY KEY (id));");
  const ins = db.prepare('insert into steps (idx, step_type, status, step_payload) values (?, ?, ?, ?)'); steps.forEach((x, i) => ins.run(i, x.t, x.status, msg(x.p)));
  db.prepare("insert into trajectory_metadata_blob (id, data) values ('main', ?)").run(msg([[3, 'traj-' + id], ...meta, [18, 'outside-of-project']])); db.close();
  for (const x of ['-wal', '-shm']) fs.rmSync(f + x, { force: true });
  fs.utimesSync(f, mtime / 1000, mtime / 1000); return f;
}

// ---- the files. The lead started ten minutes ago and was last written five minutes ago; its sub-agent ran in between.
const NOW = Date.now(), START = NOW - 10 * 60e3, END = NOW - 5 * 60e3, WORK = path.join(os.homedir(), 'work', 'shop');
const LEAD = '11111111-aaaa-4bbb-8ccc-000000000001', KID = '22222222-aaaa-4bbb-8ccc-000000000002', ODD = '33333333-aaaa-4bbb-8ccc-000000000003';
const at = (s) => START + s * 1000;
const bash = call('c1', 'run_command', { CommandLine: 'npm test', Cwd: WORK }), read = call('c2', 'view_file', { AbsolutePath: '/w/cart.js' }), mcp = call('c3', 'call_mcp_tool', { ServerName: 'shop', ToolName: 'prices', Arguments: { sku: 'A1' } }), inv = call('c4', 'invoke_subagent', { Subagents: [{ Role: 'Cart Checker', Prompt: 'Check every total.' }] });
const leadSteps = [
  user(at(0), 'Why is the cart total wrong?'),
  turn(at(2), 'I will run the tests.', { thought: 'The total is computed in cart.js.', calls: [bash], usage: [1200, 40, 0] }),
  tool(21, at(3), at(5), 3, bash, [[28, [[2, WORK], [23, 'npm test'], [6, 1], [21, [[1, '1 failing']]]]]]),
  turn(at(6), '', { calls: [read, mcp], usage: [300, 20, 1200] }),
  tool(8, at(7), at(7), 3, read, [[14, [[1, 'file:///w/cart.js'], [4, 'const total = 0;']]]]),
  tool(38, at(8), at(9), 7, mcp, [[31, [[1, 'Error in MCP tool execution: boom'], [2, 'boom']]], [47, [[1, 'shop']]]]),
  { t: 23, status: 3, p: [[1, 23], [4, 3], [5, [[1, T(at(9))]]], [30, [[4, 'Cart Total Fix']]]] },
  turn(at(10), 'A sub-agent will check the totals.', { calls: [inv] }),
  tool(127, at(11), at(11), 3, inv, [[143, [[9, [[1, 'self'], [2, 'Cart Checker'], [3, 'Check every total.']]], [10, [[1, KID], [2, 'file:///brain/' + KID]]]]]]),
  turn(at(200), 'The total is fixed: it now sums the items.', { usage: [100, 30, 1500] }),
];
const send = call('k2', 'send_message', { Recipient: LEAD, Message: 'Two places: cart.js and checkout.js.' }), kgrep = call('k1', 'run_command', { CommandLine: 'grep -rn total /w' });
const kidSteps = [
  user(at(12), 'Check every total.'),
  turn(at(13), '', { calls: [kgrep] }),
  tool(21, at(14), at(15), 3, kgrep, [[28, [[23, 'grep -rn total /w'], [6, 0], [21, [[1, 'cart.js:1\ncheckout.js:9']]]]]]),
  turn(at(16), '', { calls: [send] }),
  tool(132, at(17), at(17), 3, send, [[140, [[2, [[1, 'Message sent.']]]]]]),
];
const summaries = msg([[1, [[1, LEAD], [2, [[1, 'Fix the cart total'], [9, [[1, 'file://' + WORK]]]]]]], [1, [[1, KID], [2, [[1, 'Check every total.'], [17, [[5, LEAD], [8, [[2, 'Cart Checker']]]]]]]]]]);
const STALE = path.join(os.tmpdir(), 'agent-standup-antigravity-9999999');   // the copies of a reader that is gone (no process has that number)

test('Antigravity sessions: listed, read as a call with their sub-agents, and the folder is left as it was', { skip: !sqlite && 'needs node:sqlite (Node 22.5 or later)' }, async () => {
  put(LEAD, leadSteps, { mtime: END }); put(KID, kidSteps, { meta: [[5, LEAD], [6, LEAD], [8, [[1, 'self'], [2, 'Cart Checker'], [3, 'Check every total.']]]], mtime: at(17) });
  fs.writeFileSync(path.join(CONV, ODD + '.db'), 'not a database'); fs.utimesSync(path.join(CONV, ODD + '.db'), (START - 3600e3) / 1000, (START - 3600e3) / 1000);   // what cannot be read costs that one session, never the list
  fs.writeFileSync(path.join(CONV, '44444444-aaaa-4bbb-8ccc-000000000004.pb'), 'an earlier conversation');   // the earlier format is not read
  fs.writeFileSync(path.join(AG, 'agyhub_summaries_proto.pb'), summaries);
  fs.mkdirSync(STALE, { recursive: true }); fs.writeFileSync(path.join(STALE, LEAD + '.db'), 'half a copy');
  const before = fs.readdirSync(CONV).sort(), { port, stop } = await serve();
  try {
    const list = (await get(port, '/api/sessions')).json(), mine = list.filter((r) => r.proj === '_antigravity');
    assert.deepEqual(mine.map((r) => r.id).sort(), [LEAD, ODD].sort(), 'the sub-agent is not a session of its own, the .pb file is not read');
    const lead = mine.find((r) => r.id === LEAD);
    assert.equal(lead.title, 'Fix the cart total'); assert.equal(lead.project, 'Antigravity · work/shop'); assert.equal(lead.agents, 1); assert.equal(lead.source, 'antigravity');

    const tl = (await get(port, '/api/session?proj=_antigravity&id=' + LEAD)).json(), ev = tl.events, kid = tl.agents.find((a) => a.id !== 'main');
    assert.equal(kid.role, 'Cart Checker');
    assert.ok(ev.some((e) => e.kind === 'user' && e.text === 'Why is the cart total wrong?'));
    const said = ev.find((e) => e.kind === 'say' && e.text === 'I will run the tests.'); assert.equal(said.th, 'The total is computed in cart.js.', 'what the model thought rides on what it says');
    const tools = ev.filter((e) => e.kind === 'tools').flatMap((e) => e.tools), byId = Object.fromEntries(tools.map((t) => [t.id, t]));
    assert.equal(byId.c1.name, 'Bash'); assert.equal(byId.c1.d.text, 'npm test'); assert.equal(byId.c2.name, 'Read'); assert.equal(byId.c2.d.file, '/w/cart.js'); assert.equal(byId.c3.name, 'mcp__shop__prices');
    const res = Object.fromEntries(ev.filter((e) => e.kind === 'results').flatMap((e) => e.items).map((x) => [x.id, x]));
    assert.deepEqual([res.c1.err, res.c1.out], [true, '1 failing'], 'a command that exits with 1 failed');
    assert.deepEqual([res.c2.err, res.c2.out], [false, 'const total = 0;']);
    assert.deepEqual([res.c3.err, res.c3.out], [true, 'boom']);
    assert.equal(res.k1.out, 'cart.js:1\ncheckout.js:9', "the sub-agent's own commands are shown");
    const order = ev.find((e) => e.kind === 'order'); assert.deepEqual([order.agent, order.to, order.text], ['main', kid.id, 'Check every total.']);
    const report = ev.find((e) => e.kind === 'report'); assert.deepEqual([report.agent, report.to, report.text], [kid.id, 'main', 'Two places: cart.js and checkout.js.'], 'what the sub-agent sends its lead is its report');
    assert.ok(ev.some((e) => e.kind === 'finish' && e.agent === kid.id));
    const last = ev.filter((e) => e.agent === 'main' && e.kind === 'say').pop(); assert.equal(last.text, 'The total is fixed: it now sums the items.'); assert.equal(last.end, 1, 'an answer without a tool call ends the turn');
    const usage = ev.filter((e) => e.kind === 'usage' && e.agent === 'main'); assert.equal(usage.length, 3); assert.deepEqual(usage[1].u, { i: 300, o: 20, r: 1200, w: 0 });

    assert.ok(!fs.existsSync(STALE), 'what a stopped reader left in the temporary folder is taken away');
    const b = (await get(port, '/api/board')).json().find((r) => r.id === LEAD);
    assert.deepEqual([b.state, b.subTotal, b.asked, b.source], ['turn', 1, at(0), 'antigravity']);
    assert.equal((await get(port, '/api/session?proj=_antigravity&id=' + ODD)).status, 200, 'a file that is not a database is an empty call, not an error');

    process.env.AGENT_STANDUP_ANTIGRAVITY = 'off'; await new Promise((r) => setTimeout(r, 2100));   // the list of files is kept two seconds
    assert.equal((await get(port, '/api/sessions')).json().filter((r) => r.proj === '_antigravity').length, 0, '"off" leaves them out');
    process.env.AGENT_STANDUP_ANTIGRAVITY = AG;
  } finally { stop(); }
  assert.deepEqual(fs.readdirSync(CONV).sort(), before, 'nothing is written next to the conversations: no journal, no lock file');
});

test('protobuf reader: nested messages, numbers past 32 bits, and a message cut short', () => {
  const { fieldsOf } = require('../antigravity.js'), b = msg([[1, 15], [5, [[1, T(1789699375123)]]], [20, [[1, 'hello']]]]), f = fieldsOf(b);
  assert.deepEqual(f.map((x) => x[0]), [1, 5, 20]); assert.equal(f[0][1], 15);
  assert.equal(fieldsOf(fieldsOf(f[1][1])[0][1])[0][1], 1789699375);
  assert.equal(fieldsOf(f[2][1])[0][1].toString(), 'hello');
  assert.throws(() => fieldsOf(b.subarray(0, b.length - 2)));
});
