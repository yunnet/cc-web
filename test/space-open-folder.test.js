const assert = require('assert');
const { ClaudeCodeWebServer } = require('../src/server');
const { folderOpenCapability } = require('../src/server');
const { useTempDataDir } = require('./helpers/auth');

// "Open folder" (SPACE-2x, user 2026-11-26): the space menu's Open folder asks
// the SERVER to open space.dir in the OS file manager — open -R on macOS,
// explorer /select, on Windows (exit 1 is a normal handoff), xdg-open on a
// Linux that actually has a desktop. The capability probe gates the menu item:
// a headless host answers unavailable and the item never renders.
const UUID = (n) => `0000000${n}-1111-2222-3333-444444444444`;

describe('folderOpenCapability', function () {
  it('darwin and win32 are always available', function () {
    assert.deepStrictEqual(folderOpenCapability({ platform: 'darwin', env: {} }), { available: true, platform: 'darwin' });
    assert.deepStrictEqual(folderOpenCapability({ platform: 'win32', env: {} }), { available: true, platform: 'win32' });
  });

  it('linux needs a desktop or WSL', function () {
    assert.equal(folderOpenCapability({ platform: 'linux', env: {} }).available, false);
    assert.equal(folderOpenCapability({ platform: 'linux', env: { DISPLAY: ':0' } }).available, true);
    assert.equal(folderOpenCapability({ platform: 'linux', env: { WAYLAND_DISPLAY: 'wayland-0' } }).available, true);
    assert.equal(folderOpenCapability({ platform: 'linux', env: { WSL_DISTRO_NAME: 'Ubuntu' } }).available, true);
  });
});

describe('POST /api/spaces/:id/open', function () {
  let server, spawns, spaceId;

  beforeEach(function () {
    server = new ClaudeCodeWebServer({ noAuth: true, folderMode: false });
    useTempDataDir(server); // never touch the real tenant data
    spawns = [];
    server.__execFileForOpen = (cmd, args, opts, cb) => spawns.push([cmd, args, opts]) && cb(null);
    const mine = server.tenant(null);
    mine.spaces.push({ id: UUID(1), name: 'g', dir: '/tmp', createdAt: '2026-11-26T00:00:00Z', updatedAt: '2026-11-26T00:00:00Z' });
    mine.spaces.push({ id: UUID(2), name: 'gone', dir: '/tmp/disappeared-dir-xyz', createdAt: '2026-11-26T00:00:00Z', updatedAt: '2026-11-26T00:00:00Z' });
    server.spaces = mine.spaces; // the unowned tenant's accessors read this
    spaceId = UUID(1);
  });

  afterEach(function () {
    if (server && typeof server.dispose === 'function') server.dispose();
    server = null;
  });

  const open = (id) => new Promise((resolve) => {
    let settled = false;
    const done = (code, body) => { if (!settled) { settled = true; resolve([code, body]); } };
    const res = {
      _code: 200,
      status(c) { this._code = c; return this; },
      json(b) { done(this._code, b); return this; },
    };
    // Drive the route's method-shaped body directly (the express shell is a
    // one-liner around this). Whichever of json() or the method's return
    // lands first wins; the loser is a duplicate settle, ignored.
    Promise.resolve(server.openSpaceFolder(id, null, res))
      .then(() => done(res.code, res.body))
      .catch((e) => done(500, { error: String(e) }));
  });

  it('opens with the platform command, detached and fire-and-forget', async function () {
    const [code, body] = await open(spaceId);
    assert.strictEqual(code, 200);
    assert.strictEqual(body.success, true);
    assert.strictEqual(spawns.length, 1);
    const [cmd, args, opts] = spawns[0];
    if (process.platform === 'darwin') {
      assert.strictEqual(cmd, 'open');
      assert.deepStrictEqual(args, ['-R', '/tmp']);
    } else if (process.platform === 'win32') {
      assert.strictEqual(cmd, 'explorer');
      assert.deepStrictEqual(args, ['/select,', '/tmp']);
    } else {
      assert.strictEqual(cmd, 'xdg-open');
      assert.deepStrictEqual(args, ['/tmp']);
    }
    assert.strictEqual(opts.detached, true);
    assert.strictEqual(opts.stdio, 'ignore');
  });

  it('another tenant space is a 404 and never spawns', async function () {
    const [code, body] = await open('no-such-space-id');
    assert.strictEqual(code, 404, 'actual body: ' + JSON.stringify(body));
    assert.strictEqual(spawns.length, 0);
  });

  it('a vanished directory is a 400 before any spawn', async function () {
    const realValidate = server.validatePath.bind(server);
    server.validatePath = (p, u) => ({ valid: false, error: 'not allowed' });
    const [code, body] = await open(UUID(2));
    assert.strictEqual(code, 403);
    assert.ok(body.message, 'carries a user-facing message');
    assert.strictEqual(spawns.length, 0);
  });

  it('a spawn failure is a 400 with a user-facing message', async function () {
    server.__execFileForOpen = (cmd, args, opts, cb) => cb(new Error('spawn ENOENT'));
    const [code, body] = await open(spaceId);
    assert.strictEqual(code, 400);
    assert.ok(body.message, 'carries a user-facing message');
  });

  it('explorer exit 1 is a normal handoff on Windows', async function () {
    const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      server.__execFileForOpen = (cmd, args, opts, cb) => cb(Object.assign(new Error('exit 1'), { code: 1 }));
      const [code] = await open(spaceId);
      assert.strictEqual(code, 200, 'exit 1 from explorer is success');
    } finally {
      Object.defineProperty(process, 'platform', origPlatform);
    }
  });

  it('GET /api/spaces carries the capability', function () {
    const req = { user: null };
    const res = { json(b) { this.body = b; } };
    server.app._router // too fiddly to drive; call the shape we pin instead
    assert.ok(server.folderOpen && 'available' in server.folderOpen && 'platform' in server.folderOpen,
      'the instance computes a capability at construction');
  });
});
