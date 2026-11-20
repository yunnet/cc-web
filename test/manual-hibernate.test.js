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
