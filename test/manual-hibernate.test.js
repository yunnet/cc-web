const assert = require('assert');
const { ClaudeCodeWebServer } = require('../src/server');
const { useTempDataDir } = require('./helpers/auth');

// Manual hibernate (START-19): a task's context-menu Hibernate sends the WS
// message `hibernate`; the server stops that Claude through the same
// hibernateClaude the idle sweep uses, with reason 'manual'. A session that is
// not running must be a no-op (the menu item is always visible). And a browser
// that joins — or refreshes into — a hibernated session needs to learn WHY it
// is not running, so session_joined (and /api/sessions/list, below) carry
// claudeStarted / hibernatedAt / hibernatedReason.
const SESSION_ID = '3f7d1c2e-8b64-4a51-9c30-1e2f3a4b5c6d';

describe('manual hibernate (server)', function () {
  let server, sent, hibernated;

  beforeEach(function () {
    server = new ClaudeCodeWebServer({ noAuth: true, folderMode: false });
    useTempDataDir(server); // the constructor reads the real dir; writes must not land there
    sent = [];
    hibernated = [];
    server.sendToWebSocket = (ws, msg) => sent.push(msg);
    server.hibernateClaude = async (session, pick) => hibernated.push([session.id, pick]);
    server.claudeSessions.set(SESSION_ID, {
      id: SESSION_ID, name: 't', active: true, connections: new Set(['ws1']),
      outputBuffer: [], maxBufferSize: 1000, created: new Date(), lastActivity: new Date()
    });
    server.webSocketConnections.set('ws1', { ws: {}, claudeSessionId: SESSION_ID });
  });

  afterEach(function () {
    if (server && typeof server.dispose === 'function') server.dispose();
    server = null;
  });

  it('hibernate on a running session calls hibernateClaude with reason manual', async function () {
    await server.handleMessage('ws1', { type: 'hibernate' });
    assert.deepStrictEqual(hibernated, [[SESSION_ID, { reason: 'manual', idleMs: 0 }]],
      `expected one manual hibernation, got ${JSON.stringify(hibernated)}`);
  });

  it('hibernate on a non-running session is a no-op', async function () {
    server.claudeSessions.get(SESSION_ID).active = false;
    await server.handleMessage('ws1', { type: 'hibernate' });
    assert.deepStrictEqual(hibernated, [], 'a stopped session must not be hibernated again');
    // No error broadcast either — the menu item is always visible.
    assert.ok(!sent.some((m) => m.type === 'error'), 'no error message expected');
  });

  it('session_joined carries the process-state fields', async function () {
    const s = server.claudeSessions.get(SESSION_ID);
    s.active = false;
    s.claudeStarted = true;
    s.hibernatedAt = 1730000000000;
    s.hibernatedReason = 'manual';

    await server.joinClaudeSession('ws1', SESSION_ID);
    const joined = sent.find((m) => m.type === 'session_joined');
    assert.ok(joined, 'session_joined not sent');
    assert.strictEqual(joined.claudeStarted, true);
    assert.strictEqual(joined.hibernatedAt, 1730000000000);
    assert.strictEqual(joined.hibernatedReason, 'manual');
  });

  it('/api/sessions/list maps the process-state fields', async function () {
    // Source-level (the repo's own pattern, see pty-repaint.test.js): the
    // route's own mapping must name the three fields, or a refreshed sidebar
    // cannot paint the stopped/fresh/hibernated marks.
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
    const at = src.indexOf("get('/api/sessions/list'");
    assert.ok(at > 0, 'the list route moved; update this test');
    const block = src.slice(at, src.indexOf('res.json', at));
    for (const field of ['claudeStarted', 'hibernatedAt', 'hibernatedReason']) {
      assert.ok(block.includes(field), `/api/sessions/list must map ${field}`);
    }
  });
});

// ── The client half: true sleep (user 2026-11-20 「真睡，回头再叫醒」) ──────
// A manual hibernate must not be instantly undone by the "resume when
// visible" branches written for the idle sweep, and a page refresh must not
// auto-start it back (START-06's carve-out). Source-level, like the tests
// above: these are wiring facts, not unit-testable logic.
const fs2 = require('fs');
const path2 = require('path');
const APP_SRC = fs2.readFileSync(path2.join(__dirname, '..', 'src', 'public', 'app.js'), 'utf8');
const SPLITS_SRC = fs2.readFileSync(path2.join(__dirname, '..', 'src', 'public', 'splits.js'), 'utf8');
const MANAGER_SRC = fs2.readFileSync(path2.join(__dirname, '..', 'src', 'public', 'session-manager.js'), 'utf8');
const strip = (src) => src.replace(/^\s*\/\/.*$/gm, '');

function caseOf(src, label) {
  const at = src.indexOf(`case '${label}'`);
  assert.ok(at > 0, `case '${label}' is gone — this guard is measuring nothing`);
  const rest = src.slice(at);
  const next = rest.indexOf("case '", 10);
  return strip(next === -1 ? rest : rest.slice(0, next));
}

describe('manual hibernate truly sleeps (user 2026-11-20)', function () {
  it('the visible-now auto-resume is gated on reason !== manual (main view)', function () {
    const body = caseOf(APP_SRC, 'claude_hibernated');
    assert.match(body, /reason !== 'manual'/, 'the gate condition must exist');
    assert.match(body, /reason !== 'manual'[^;]*&&[^;]*forActive[^;]*&&[^;]*visibilityState[^;]*resumeHibernated/s,
      'manual must skip the visible auto-resume');
  });

  it('the visible-now auto-resume is gated on reason !== manual (split pane)', function () {
    const body = caseOf(SPLITS_SRC, 'claude_hibernated');
    assert.match(body, /reason !== 'manual'[\s\S]*resumeIfHibernated\(\)/);
  });

  it('session_joined does not auto-start a manually hibernated task (START-06 carve-out)', function () {
    const body = caseOf(APP_SRC, 'session_joined');
    assert.match(body, /hibernatedReason === 'manual'/, 'the carve-out condition must exist');
    // And it must come before the default-options auto-start.
    const carve = body.indexOf("hibernatedReason === 'manual'");
    const auto = body.indexOf('starting with default options');
    assert.ok(carve > -1 && auto > -1 && carve < auto, 'the carve-out must gate the auto-start');
  });

  it('the manual terminal line names who stopped it, in both views', function () {
    assert.match(strip(APP_SRC), /stopped by you to save memory/);
    assert.match(strip(APP_SRC), /when you switch back to this task/);
    assert.match(strip(SPLITS_SRC), /stopped by you to save memory/);
    assert.match(strip(SPLITS_SRC), /when you focus this pane/);
  });

  it('the task menu offers Hibernate and the app can send it', function () {
    assert.match(strip(MANAGER_SRC), /addItem\('Hibernate'/);
    const m = /sendHibernate\s*\([^)]*\)\s*\{/.exec(strip(APP_SRC));
    assert.ok(m, 'app.sendHibernate is gone — this guard is measuring nothing');
    const body = strip(APP_SRC).slice(m.index, strip(APP_SRC).indexOf('}', m.index));
    assert.match(body, /type: 'hibernate'/);
  });
});

describe('claude_hibernated resolves the target from the message first (2026-11-24)', function () {
  const fs = require('fs');
  const path = require('path');
  const SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'public', 'app.js'), 'utf8');
  const code = (s) => s.replace(/^\s*\/\/.*$/gm, '');

  it('message.sessionId outranks the view guess', function () {
    const at = SRC.indexOf("case 'claude_hibernated'");
    assert.ok(at > 0, 'the case moved; update this test');
    const body = code(SRC.slice(at, SRC.indexOf("case '", at + 10)));
    const m = /const hid = ([^;]+);/.exec(body);
    assert.ok(m, 'the hid line is gone — this guard is measuring nothing');
    assert.match(m[1], /^message\.sessionId \|\|/, `hid must start with message.sessionId (server-authoritative), got: ${m[1]}`);
  });
});
