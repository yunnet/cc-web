const assert = require('assert');
const { ClaudeCodeWebServer } = require('../src/server');

// Renaming a tab used to write only into one browser's in-memory session map.
// The tab state localStorage keeps holds ids and nothing else, so a reload
// dropped the rename, and it never reached sessions.json — which has had a
// `name` field all along — or any other device.
describe('session rename', function () {
  function mockRes() {
    return {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(obj) { this.body = obj; return this; }
    };
  }

  let server;
  let handler;
  let saved;

  beforeEach(function () {
    server = new ClaudeCodeWebServer({ noAuth: true, folderMode: false });
    saved = 0;
    server.saveSessionsToDisk = () => { saved++; };
    // Pull the PATCH handler straight off the router rather than standing up a
    // socket: the contract under test is the handler's, not Express's.
    const layer = server.app._router.stack.find(
      l => l.route && l.route.path === '/api/sessions/:sessionId' && l.route.methods.patch
    );
    assert.ok(layer, 'PATCH /api/sessions/:sessionId is registered');
    handler = layer.route.stack[0].handle;
    server.claudeSessions.set('s1', { id: 's1', name: 'old name' });
  });

  afterEach(function () { if (server && typeof server.dispose === 'function') server.dispose(); });

  const call = (id, body) => { const res = mockRes(); handler({ params: { sessionId: id }, body }, res); return res; };

  it('renames the session and writes it through to disk', function () {
    const res = call('s1', { name: '  cgs-master-fix  ' });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(server.claudeSessions.get('s1').name, 'cgs-master-fix', 'trimmed');
    assert.strictEqual(saved, 1, 'persisted, not just held in memory');
  });

  it('marks the name as typed only when it actually changed', function () {
    // The rename box PATCHes on every blur and on Escape. An untouched folder
    // name marked as typed would reach `claude --name` and freeze the title.
    call('s1', { name: 'old name' });
    assert.ok(!server.claudeSessions.get('s1').nameIsCustom, 'an unchanged name is not a name someone gave');
    call('s1', { name: '发布前检查' });
    assert.strictEqual(server.claudeSessions.get('s1').nameIsCustom, true);
  });

  it('404s for a session that is not there', function () {
    assert.strictEqual(call('nope', { name: 'x' }).statusCode, 404);
    assert.strictEqual(saved, 0);
  });

  it('refuses a name that is missing, blank, or not a string', function () {
    for (const body of [{}, { name: '' }, { name: '   ' }, { name: 42 }, { name: null }, null]) {
      const res = call('s1', body);
      assert.strictEqual(res.statusCode, 400, `must refuse ${JSON.stringify(body)}`);
    }
    assert.strictEqual(server.claudeSessions.get('s1').name, 'old name', 'the old name survives a bad request');
    assert.strictEqual(saved, 0, 'and nothing was written');
  });

  it('bounds the length, so a tab name cannot become a payload', function () {
    assert.strictEqual(call('s1', { name: 'x'.repeat(201) }).statusCode, 400);
    assert.strictEqual(call('s1', { name: 'x'.repeat(200) }).statusCode, 200);
  });
});

// The session statusbar's three dropdowns PATCH their choice onto the session
// so a restart repeats it as launch flags. Same handler, same harness — the
// contract under test is still the PATCH route's.
describe('session launch options (PATCH)', function () {
  function mockRes() {
    return {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(obj) { this.body = obj; return this; }
    };
  }

  let server;
  let handler;
  let saved;
  let broadcasts;

  beforeEach(function () {
    server = new ClaudeCodeWebServer({ noAuth: true, folderMode: false });
    saved = 0;
    broadcasts = [];
    server.saveSessionsToDisk = () => { saved++; };
    server.broadcastToSession = (id, msg) => broadcasts.push(msg);
    const layer = server.app._router.stack.find(
      l => l.route && l.route.path === '/api/sessions/:sessionId' && l.route.methods.patch
    );
    assert.ok(layer, 'PATCH /api/sessions/:sessionId is registered');
    handler = layer.route.stack[0].handle;
    server.claudeSessions.set('s1', { id: 's1', name: 'task', permissionMode: 'default' });
  });

  afterEach(function () { if (server && typeof server.dispose === 'function') server.dispose(); });

  const call = (id, body) => { const res = mockRes(); handler({ params: { sessionId: id }, body }, res); return res; };

  it('stores whitelisted choices, persists them, and answers with all three values', function () {
    const res = call('s1', { model: 'opus', effort: 'high', permissionMode: 'acceptEdits' });
    assert.strictEqual(res.statusCode, 200);
    const session = server.claudeSessions.get('s1');
    assert.strictEqual(session.model, 'opus');
    assert.strictEqual(session.effort, 'high');
    assert.strictEqual(session.permissionMode, 'acceptEdits');
    assert.strictEqual(saved, 1, 'persisted, not just held in memory');
    assert.deepStrictEqual(
      { model: res.body.model, effort: res.body.effort, permissionMode: res.body.permissionMode },
      { model: 'opus', effort: 'high', permissionMode: 'acceptEdits' }
    );
  });

  it('accepts every value the launch whitelists accept', function () {
    const { MODELS, EFFORTS, PERMISSION_MODES } = require('../src/claude-bridge');
    for (const m of MODELS) assert.strictEqual(call('s1', { model: m }).statusCode, 200, `model ${m}`);
    for (const e of EFFORTS) assert.strictEqual(call('s1', { effort: e }).statusCode, 200, `effort ${e}`);
    for (const p of PERMISSION_MODES) assert.strictEqual(call('s1', { permissionMode: p }).statusCode, 200, `permissionMode ${p}`);
  });

  it("'' means back to Claude's default and is stored as null", function () {
    call('s1', { model: 'opus' });
    const res = call('s1', { model: '' });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(server.claudeSessions.get('s1').model, null);
    assert.strictEqual(res.body.model, null);
  });

  it('refuses values off the whitelist — including bypass, which only a launch flag may grant', function () {
    for (const body of [{ model: 'gpt' }, { model: 42 }, { effort: 'ultra' }, { permissionMode: 'bypass' }]) {
      const res = call('s1', body);
      assert.strictEqual(res.statusCode, 400, `must refuse ${JSON.stringify(body)}`);
    }
    assert.strictEqual(server.claudeSessions.get('s1').model, undefined, 'old values survive a bad request');
    assert.strictEqual(saved, 0, 'and nothing was written');
  });

  it('a model-only PATCH updates, where only-name-and-space PATCHes existed before', function () {
    // The old "nothing to update" guard 400'd any PATCH without name or
    // spaceId; the statusbar sends exactly one key at a time.
    const res = call('s1', { model: 'sonnet' });
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(server.claudeSessions.get('s1').model, 'sonnet');
  });

  it('broadcasts session_updated only when something changed', function () {
    call('s1', { model: 'opus' });
    assert.strictEqual(broadcasts.length, 1);
    assert.strictEqual(broadcasts[0].type, 'session_updated');
    assert.strictEqual(broadcasts[0].model, 'opus');
    assert.strictEqual(broadcasts[0].permissionMode, 'default', 'untouched key reads back with its default');
    call('s1', { model: 'opus' });
    assert.strictEqual(broadcasts.length, 1, 'an unchanged PATCH stays quiet');
  });
});
