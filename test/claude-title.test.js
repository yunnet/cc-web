const assert = require('assert');
const { claudeTitleState } = require('../src/public/claude-title');

// Claude Code's terminal title is how a tab can tell it is working. The
// samples are the titles a real 2.1.278 set during one answer.
describe('claude terminal title', function () {
  it('reads the real titles of one answer', function () {
    assert.deepStrictEqual(claudeTitleState('✳ Claude Code'), { working: false, topic: 'Claude Code' });
    assert.deepStrictEqual(claudeTitleState('◐ Claude Code'), { working: true, topic: 'Claude Code' });
    assert.deepStrictEqual(claudeTitleState('◐ Count 1 to 30'), { working: true, topic: 'Count 1 to 30' });
    assert.deepStrictEqual(claudeTitleState('◑ Count 1 to 30'), { working: true, topic: 'Count 1 to 30' });
    assert.deepStrictEqual(claudeTitleState('✳ Count 1 to 30'), { working: false, topic: 'Count 1 to 30' });
  });

  it('knows the other two quarter-turns too', function () {
    assert.strictEqual(claudeTitleState('◒ x').working, true);
    assert.strictEqual(claudeTitleState('◓ x').working, true);
  });

  it('keeps a Chinese topic and treats a plain or missing title as idle', function () {
    assert.deepStrictEqual(claudeTitleState('◐ 修复标签页状态'), { working: true, topic: '修复标签页状态' });
    assert.deepStrictEqual(claudeTitleState('bash'), { working: false, topic: 'bash' });
    assert.deepStrictEqual(claudeTitleState(''), { working: false, topic: '' });
    assert.deepStrictEqual(claudeTitleState(undefined), { working: false, topic: '' });
    // A ball later in the title is text, not a status.
    assert.strictEqual(claudeTitleState('Fix ◐ glyph').working, false);
  });
});

// The wiring. Static, like session-views.test.js: it was measured against a
// live Claude on a throwaway instance; these keep it from quietly regressing.
describe('tabs show Claude working', function () {
  const fs = require('fs');
  const path = require('path');
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'public', f), 'utf8');
  const APP = read('app.js');
  const SPLITS = read('splits.js');
  const MANAGER = read('session-manager.js');
  const CSS = read('style.css');
  const HTML = read('index.html');

  it('updates the tab from every view, not only the visible one', function () {
    const fn = /term\.onTitleChange\(\(title\) => \{([\s\S]*?)\n        \}\);/.exec(APP);
    assert.ok(fn, 'the main terminal no longer listens to its title');
    const setAt = fn[1].indexOf('setTabWorking(view.sessionId');
    const guardAt = fn[1].indexOf('if (this.activeView !== view) return;');
    assert.ok(setAt > -1, 'the title must reach the tab');
    assert.ok(guardAt === -1 || setAt < guardAt, 'a background tab must be updated before the visible-only guard');
  });

  it('listens in split panes too', function () {
    assert.ok(/this\.terminal\.onTitleChange\([\s\S]*?setTabWorking\(this\.sessionId/.test(SPLITS));
  });

  it('stops the ball when Claude exits or is stopped', function () {
    assert.ok(/case 'claude_stopped': \{[\s\S]*?setTabWorking\(stoppedId, false\)/.test(APP), 'claude_stopped');
    assert.ok(/case 'exit': \{[\s\S]*?setTabWorking\(exitId, false\)/.test(APP), 'exit, main terminal');
    assert.ok(/case 'exit':[\s\S]{0,200}setTabWorking\(this\.sessionId, false\)/.test(SPLITS), 'exit, split pane');
  });

  it('marks working with an attribute updateTabStatus cannot wipe', function () {
    // updateTabStatus rewrites the dot's className on every status change.
    assert.ok(/tab\.dataset\.working = ''/.test(MANAGER), 'data-working on the tab');
    assert.ok(/\.session-tab\[data-working\] \.tab-status \{/.test(CSS), 'styled off the attribute');
    assert.ok(/prefers-reduced-motion: reduce\)[\s\S]{0,120}data-working\][\s\S]{0,60}animation: none/.test(CSS), 'still ball, no spin, for reduced motion');
    // A sphere turning about the line between its halves (the user's call,
    // 2026-09-23): moon phases — solid left, all solid, solid right, all
    // light. ONE visible edge still (user 2026-11-24, after three rounds of
    // sub-pixel leaks at 175% zoom: 「转到实体时漏光」), now as the true-3D
    // terminator of the Desktop 3D旋转球.html demo (user 2026-11-30): two
    // gradient layers paint one region — the half-disk union the terminator
    // ellipse (rx = R·|sinθ|, no tilt) — and the base paints the rest, so the
    // only edge that can show is the ellipse arc; Q3/Q4 the base/layer
    // colours swap, which paints the same shape as its complement — the
    // hollow eating inward.
    assert.ok(!/tab-ball-half|tab-ball-edge/.test(CSS), 'the layer choreography is gone');
    // No pseudo layer paints the ball. A [data-working] ::before rule may
    // only SUPPRESS the state dot underneath (the running session's green
    // `active pulse` dot paints on top of the ball's background otherwise,
    // user 2026-11-30 「白色时里面还有其它的东西」) — content: none and no
    // painting properties.
    for (const rule of CSS.match(/data-working\] \.tab-status::before\s*\{[^}]*\}/g) || []) {
      assert.match(rule, /content:\s*none/, 'the working ::before rule only suppresses');
      assert.ok(!/background|box-shadow/i.test(rule), 'no solid-half pseudo layer');
    }
    assert.ok(/@property --term-rx[\s\S]{0,120}?syntax: '<percentage>'/.test(CSS), '--term-rx registered for animation');
    const ball = /\.session-tab\[data-working\] \.tab-status \{([\s\S]*?)^\}/m.exec(CSS);
    assert.ok(ball, 'the ball rule');
    assert.match(ball[1], /linear-gradient\(/);
    assert.match(ball[1], /radial-gradient\(/);
    assert.match(ball[1], /var\(--ball-hollow\)/);
    const pace = /animation: ball-3d-rx ([\d.]+)s linear infinite(?: reverse)?,\s*ball-3d-flip ([\d.]+)s linear infinite(?: reverse)?,\s*ball-3d-paint ([\d.]+)s/.exec(ball[1]);
    assert.ok(pace, 'the three drivers animate');
    assert.strictEqual(pace[1], pace[2], 'rx and the flip share the pace');
    assert.strictEqual(pace[2], pace[3], 'flip and the colour swap share the pace');
    // All three run `reverse`: east-to-west (user 2026-11-30 「自东向西」) —
    // time-reversal, not a mirror, so rest stays the solid LEFT half.
    const directions = ball[1].match(/infinite(?: reverse)?/g) || [];
    assert.strictEqual(directions.filter(d => d === 'infinite reverse').length, 3, 'every driver is reversed');
    // The light side is a real white ball (user 2026-11-23 「实球和白球」;
    // pure #fff since 2026-11-30); the currentColor ring carries the shape on
    // a light row.
    assert.ok(/--ball-hollow: #fff/.test(CSS));
  });

  it('loads the parser before the scripts that use it', function () {
    const at = (f) => HTML.indexOf(`<script src="${f}"></script>`);
    assert.ok(at('claude-title.js') > -1 && at('claude-title.js') < at('splits.js') && at('claude-title.js') < at('app.js'));
  });
});

// "Finished" is held back: waiting for a permission answer turns the title to
// ✳ as well, and the permission_prompt hook follows ~6s later (measured on
// 2.1.278). Runs the real SessionTabManager methods against stub tabs, with
// fake timers.
describe('tab finished (✓)', function () {
  const fs = require('fs');
  const path = require('path');
  const vm = require('vm');
  const SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'public', 'session-manager.js'), 'utf8');

  function setup({ hidden = false } = {}) {
    const timers = [];
    const notes = [];
    const doc = { hidden };
    const ctx = vm.createContext({
      window: {}, document: doc, console, navigator: {},
      ClaudeTitle: { DONE_GRACE_MS: 8000 },
      setTimeout: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
      clearTimeout: (t) => { if (t) t.live = false; }
    });
    vm.runInContext(`${SRC}\nthis.M = SessionTabManager;`, ctx);
    const m = Object.create(ctx.M.prototype);
    Object.assign(m, { tabs: new Map(), activeSessions: new Map(), activeTabId: 'a', claudeInterface: null });
    m.sendNotification = (title, body, id) => notes.push({ title, body, id });
    const tab = () => ({ dataset: {}, hasAttribute(n) { return n.slice(5) in this.dataset; }, querySelector: () => null });
    for (const id of ['a', 'b']) {
      m.tabs.set(id, tab());
      m.activeSessions.set(id, { name: id.toUpperCase() });
    }
    const fire = () => timers.filter(t => t.live).forEach(t => { t.live = false; t.fn(); });
    return { m, doc, timers, notes, fire, done: (id) => m.tabs.get(id).hasAttribute('data-done') };
  }

  it('marks a background tab and notifies with the topic, after the grace period', function () {
    const { m, notes, fire, done, timers } = setup();
    m.setTabWorking('b', true, 'Fix bug');
    m.setTabWorking('b', false, 'Fix bug');
    assert.strictEqual(done('b'), false, 'not before the grace period');
    assert.strictEqual(timers.find(t => t.live).ms, 8000);
    fire();
    assert.strictEqual(done('b'), true);
    assert.deepStrictEqual(notes, [{ title: 'B is done', body: 'Fix bug', id: 'b' }]);
  });

  it('leaves the tab being looked at alone, but not when the page is hidden', function () {
    let s = setup();
    s.m.setTabWorking('a', true, 'x'); s.m.setTabWorking('a', false, 'x'); s.fire();
    assert.strictEqual(s.done('a'), false);
    s = setup({ hidden: true });
    s.m.setTabWorking('a', true, 'x'); s.m.setTabWorking('a', false, 'x'); s.fire();
    assert.strictEqual(s.done('a'), true);
  });

  it('is called off by new work, a permission request or opening the tab', function () {
    for (const interrupt of [
      (m) => m.setTabWorking('b', true, 'x'),
      (m) => { m.tabs.get('b').dataset.awaiting = ''; },
      (m) => m.setTabDone('b', false)
    ]) {
      const { m, notes, fire, done } = setup();
      m.setTabWorking('b', true, 'x'); m.setTabWorking('b', false, 'x');
      interrupt(m);
      fire();
      assert.strictEqual(done('b'), false);
      assert.deepStrictEqual(notes, []);
    }
  });

  it('does not call a stopped or exited process an answer', function () {
    const { m, fire, done } = setup();
    m.setTabWorking('b', true, 'x');
    m.setTabWorking('b', false);
    fire();
    assert.strictEqual(done('b'), false);
  });

  it('clears when the tab is opened and when Claude works again', function () {
    const MANAGER = SRC;
    assert.ok(/async switchToTab\(sessionId[\s\S]*?this\.setTabDone\(sessionId, false\)/.test(MANAGER), 'switchToTab');
    const { m, fire, done } = setup();
    m.setTabWorking('b', true, 'x'); m.setTabWorking('b', false, 'x'); fire();
    m.setTabWorking('b', true, 'y');
    assert.strictEqual(done('b'), false);
  });

  it('never puts the topic into markup', function () {
    // The mobile fallback shows the notification body; the topic is terminal text.
    const fn = /showMobileNotification\(title, body, sessionId\) \{([\s\S]*?)\n    \}\n/.exec(SRC);
    assert.ok(fn, 'showMobileNotification is gone');
    assert.ok(!/innerHTML/.test(fn[1]), 'title/body must go in as textContent');
  });
});

describe('page title and bell, next to the ✓', function () {
  const fs = require('fs');
  const path = require('path');
  const APP = fs.readFileSync(path.join(__dirname, '..', 'src', 'public', 'app.js'), 'utf8');
  const body = (name) => {
    const m = new RegExp(`\\n    ${name}\\([^)]*\\) \\{([\\s\\S]*?)\\n    \\}`).exec(APP);
    assert.ok(m, `${name} is gone`);
    return m[1];
  };

  it('puts ✓ in front of the browser tab title only while the page is hidden', function () {
    assert.ok(/document\.hidden && document\.querySelector\('\.session-tab\[data-done\]'\)/.test(body('updatePageTitle')));
    // Other work may follow in the same handler (syncSizeVotes, 4.12.4).
    assert.ok(/addEventListener\('visibilitychange', \(\) => \{[^}]*?this\.updatePageTitle\(\);[^}]*\}\)/.test(APP), 'coming back takes it off');
    // One writer: the title handler goes through it rather than setting document.title itself.
    assert.ok(!/document\.title = topic/.test(APP));
  });

  it('rings but does not notify twice for a tab awaiting approval', function () {
    assert.ok(/term\.onBell\(\(\) => this\.handleBell\(view\.sessionId\)\)/.test(APP));
    const src = body('handleBell');
    assert.ok(/const told = tab && tab\.hasAttribute\('data-awaiting'\);/.test(src));
    assert.ok(/document\.hidden && !told/.test(src));
    assert.ok(/\{ tag: sessionId \}/.test(src), 'same tag as sendNotification, so one replaces the other');
  });

  it('still reminds a finished tab when Claude rings a minute later', function () {
    // The user asked for this back (2026-09-22): v4.11.9 had dropped the
    // idle_prompt bell's notification for a tab already showing ✓.
    const src = body('handleBell');
    assert.ok(!/data-done/.test(src), 'a ✓ must not silence the reminder');
  });
});

describe('mobile notification title flash', function () {
  it('ends on the current title, not the one it started from', function () {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'src', 'public', 'session-manager.js'), 'utf8');
    const fn = /showMobileNotification\(title, body, sessionId\) \{([\s\S]*?)\n    \}\n/.exec(src)[1];
    assert.ok(!/originalTitle/.test(fn), 'a title saved before the flash goes stale');
    assert.ok(/clearInterval\(flashInterval\);\s*restore\(\);/.test(fn));
  });
});

describe('tab awaiting approval', function () {
  const fs = require('fs');
  const path = require('path');
  const vm = require('vm');
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'src', 'public', f), 'utf8');
  const SRC = read('session-manager.js');

  function setup({ hidden = false } = {}) {
    const timers = [];
    const notes = [];
    const ctx = vm.createContext({
      window: {}, document: { hidden }, console, navigator: {},
      ClaudeTitle: { DONE_GRACE_MS: 8000 },
      setTimeout: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
      clearTimeout: (t) => { if (t) t.live = false; }
    });
    vm.runInContext(`${SRC}\nthis.M = SessionTabManager;`, ctx);
    const m = Object.create(ctx.M.prototype);
    Object.assign(m, { tabs: new Map(), activeSessions: new Map(), activeTabId: 'a', claudeInterface: null });
    m.sendNotification = (title, body, id) => notes.push({ title, body, id });
    for (const id of ['a', 'b']) {
      m.tabs.set(id, { dataset: {}, hasAttribute(n) { return n.slice(5) in this.dataset; }, querySelector: () => null });
      m.activeSessions.set(id, { name: id.toUpperCase() });
    }
    const fire = () => timers.filter(t => t.live).forEach(t => { t.live = false; t.fn(); });
    const has = (id, a) => m.tabs.get(id).hasAttribute(`data-${a}`);
    return { m, notes, fire, has, ctx };
  }

  it('marks a background tab and notifies, instead of calling it finished', function () {
    // The real order: the title turns ✳, the request follows ~6s later.
    const { m, notes, fire, has } = setup();
    m.setTabWorking('b', true, 'Touch x'); m.setTabWorking('b', false, 'Touch x');
    m.permissionRequested('b', 'Claude needs your permission');
    fire();
    assert.strictEqual(has('b', 'awaiting'), true);
    assert.strictEqual(has('b', 'done'), false);
    assert.deepStrictEqual(notes, [{ title: 'B is awaiting approval', body: 'Claude needs your permission', id: 'b' }]);
  });

  it('does not mark the tab being looked at, nor let it turn into ✓ once the page is left', function () {
    const s = setup();
    s.m.setTabWorking('a', true, 'x'); s.m.setTabWorking('a', false, 'x');
    s.m.permissionRequested('a', 'm');
    s.ctx.document.hidden = true;   // the user walks away without answering
    s.fire();
    assert.strictEqual(s.has('a', 'awaiting'), false);
    assert.strictEqual(s.has('a', 'done'), false);
    assert.deepStrictEqual(s.notes, []);
  });

  it('comes off when the tab is opened, when Claude works again, or when the page is back', function () {
    let s = setup();
    s.m.permissionRequested('b', 'm');
    s.m.setTabWorking('b', true, 'x');
    assert.strictEqual(s.has('b', 'awaiting'), false, 'working again');

    s = setup({ hidden: true });
    s.m.permissionRequested('a', 'm');
    assert.strictEqual(s.has('a', 'awaiting'), true, 'hidden page: even the active tab');
    s.ctx.document.hidden = false;
    s.m.clearSeenMarks();
    assert.strictEqual(s.has('a', 'awaiting'), false, 'back on the page');

    assert.ok(/async switchToTab\(sessionId[\s\S]*?this\.setTabAwaiting\(sessionId, false\)/.test(SRC), 'switchToTab');
    assert.ok(/visibilitychange', \(\) => \{[\s\S]*?clearSeenMarks\(\)/.test(read('app.js')), 'visibilitychange');
  });

  it('hears the request from the main view and from a split pane', function () {
    // Both go through app.handleHookEvent, which hands it to the tab manager
    // (a pane only when its session has no connected view of its own).
    assert.ok(/sessionTabManager\.hookEvent\(sessionId, message\)/.test(read('app.js')), 'main view');
    assert.ok(/app\.handleHookEvent\(msg, this\.sessionId\)/.test(read('splits.js')), 'split pane');
    const { m, has, notes } = setup();
    m.hookEvent('b', { event: 'Notification', notification_type: 'idle_prompt', message: 'x' });
    assert.strictEqual(has('b', 'awaiting'), false, 'idle_prompt is not a request');
    m.hookEvent('b', { event: 'Notification', notification_type: 'permission_prompt', message: 'Claude needs your permission' });
    assert.strictEqual(has('b', 'awaiting'), true);
    assert.deepStrictEqual(notes, [{ title: 'B is awaiting approval', body: 'Claude needs your permission', id: 'b' }]);
  });

  it('keeps the plan modal on hook_event in the main view (UI-04)', function () {
    // The case hands off to handleHookEvent, shared with split panes.
    const src = read('app.js');
    const at = src.indexOf("case 'hook_event':");
    assert.ok(/this\.handleHookEvent\(message/.test(src.slice(at, src.indexOf('break;', at))));
    const h = src.indexOf('    handleHookEvent(');
    const body = src.slice(h, src.indexOf('\n    }\n', h));
    assert.ok(/tool_name === 'ExitPlanMode'[\s\S]*?this\.showPlanModal\(\{ content: message\.tool_input\.plan[ ,]/.test(body),
      'ExitPlanMode must still open the plan modal');
  });

  it('is styled off an attribute, with the label after the name', function () {
    const CSS = read('style.css');
    assert.ok(/\.session-tab\[data-awaiting\] \.tab-status \{/.test(CSS));
    assert.ok(/\.session-tab\[data-awaiting\] \.tab-content::after \{[\s\S]*?content: 'Pending';[\s\S]*?flex-shrink: 0;/.test(CSS));
  });
});

// The 90-second fallback: a background tab whose output went quiet after
// working says so. v4.11.9 removed it as a duplicate of ✓; the user asked for
// it back (2026-09-22). Runs the real markSessionActivity with fake timers.
describe('90-second "appears finished" notification', function () {
  const fs = require('fs');
  const path = require('path');
  const vm = require('vm');
  const SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'public', 'session-manager.js'), 'utf8');

  it('notifies a background tab that worked and then went quiet for 90s', function () {
    const timers = [];
    const notes = [];
    const ctx = vm.createContext({
      window: {}, document: { hidden: false }, console, navigator: {}, ClaudeTitle: { DONE_GRACE_MS: 8000 },
      setTimeout: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
      clearTimeout: (t) => { if (t) t.live = false; }
    });
    vm.runInContext(`${SRC}\nthis.M = SessionTabManager;`, ctx);
    const m = Object.create(ctx.M.prototype);
    Object.assign(m, { tabs: new Map(), activeSessions: new Map([['b', { name: 'B' }]]), activeTabId: 'a', claudeInterface: null });
    m.updateTabStatus = (id, status) => { m.activeSessions.get(id).status = status; };
    m.updateUnreadIndicator = () => {};
    m.sendNotification = (title, body, id) => notes.push({ title, body, id });
    m.markSessionActivity('b', true);   // becomes active
    m.markSessionActivity('b', true);   // still active: this is the one whose quiet counts
    const t = timers.filter(x => x.live && x.ms === 90000).pop();
    assert.ok(t, 'the 90s timer is gone');
    t.fn();
    assert.strictEqual(notes.length, 1);
    assert.strictEqual(notes[0].title, 'B — Claude appears finished');
    assert.ok(/^No output for 90 seconds \(worked for \d+s\)$/.test(notes[0].body), notes[0].body);
    assert.strictEqual(notes[0].id, 'b');
  });
});

// ✓ from the Stop hook: sooner than the title's grace period, and never twice.
// Measured on 2.1.278: Stop arrives with the ✳ title on a real answer and not
// at all while Claude waits on you.
describe('tab finished by the Stop hook', function () {
  const fs = require('fs');
  const path = require('path');
  const vm = require('vm');
  const SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'public', 'session-manager.js'), 'utf8');

  function setup({ hidden = false } = {}) {
    const timers = [];
    const notes = [];
    const ctx = vm.createContext({
      window: {}, document: { hidden }, console, navigator: {},
      ClaudeTitle: { DONE_GRACE_MS: 8000 },
      setTimeout: (fn, ms) => { const t = { fn, ms, live: true }; timers.push(t); return t; },
      clearTimeout: (t) => { if (t) t.live = false; }
    });
    vm.runInContext(`${SRC}\nthis.M = SessionTabManager;`, ctx);
    const m = Object.create(ctx.M.prototype);
    Object.assign(m, { tabs: new Map(), activeSessions: new Map(), activeTabId: 'a', claudeInterface: null });
    m.sendNotification = (title, body, id) => notes.push({ title, body, id });
    for (const id of ['a', 'b']) {
      m.tabs.set(id, { dataset: {}, hasAttribute(n) { return n.slice(5) in this.dataset; }, querySelector: () => null });
      m.activeSessions.set(id, { name: id.toUpperCase() });
    }
    const fire = () => timers.filter(t => t.live).forEach(t => { t.live = false; t.fn(); });
    const done = (id) => m.tabs.get(id).hasAttribute('data-done');
    return { m, ctx, notes, fire, done, timers };
  }
  const stop = (m, id, reply) => m.hookEvent(id, { event: 'Stop', last_assistant_message: reply });

  it('marks a background tab at once, with the opening of the reply', function () {
    const { m, notes, done, timers } = setup();
    m.setTabWorking('b', true, 'Fix bug');
    stop(m, 'b', '\n\n  Done:   the bug was in\nthe parser.');
    assert.strictEqual(done('b'), true, 'no grace period');
    assert.deepStrictEqual(notes, [{ title: 'B is done', body: 'Done: the bug was in', id: 'b' }]);
    assert.strictEqual(timers.filter(t => t.live).length, 0);
  });

  it('does not mark or notify twice when the ✳ title comes before or after Stop', function () {
    for (const order of ['title-first', 'stop-first']) {
      const { m, notes, fire, done } = setup();
      m.setTabWorking('b', true, 'x');
      if (order === 'title-first') { m.setTabWorking('b', false, 'x'); stop(m, 'b', 'r'); }
      else { stop(m, 'b', 'r'); m.setTabWorking('b', false, 'x'); }
      fire();
      assert.strictEqual(done('b'), true, order);
      assert.strictEqual(notes.length, 1, order);
      assert.strictEqual(notes[0].body, 'r', order);
    }
  });

  it('leaves the grace timer alone for a watched tab, which still earns ✓ if left, now with the reply', function () {
    const { m, ctx, notes, fire, done } = setup();
    m.setTabWorking('a', true, 'x');
    m.setTabWorking('a', false, 'Topic');
    stop(m, 'a', 'The reply');
    assert.strictEqual(done('a'), false, 'being watched');
    ctx.document.hidden = true;          // walks away inside the grace period
    fire();
    assert.strictEqual(done('a'), true);
    assert.deepStrictEqual(notes, [{ title: 'A is done', body: 'The reply', id: 'a' }]);
  });

  it('still falls back to the title after the grace period when no Stop comes', function () {
    const { m, notes, fire, done } = setup();
    m.setTabWorking('b', true, 'x');
    m.setTabWorking('b', false, 'Topic');
    fire();
    assert.strictEqual(done('b'), true);
    assert.deepStrictEqual(notes, [{ title: 'B is done', body: 'Topic', id: 'b' }]);
  });

  it('forgets the last reply when a new turn starts', function () {
    const { m, notes, fire } = setup();
    m.setTabWorking('b', true, 'x'); stop(m, 'b', 'old'); m.setTabWorking('b', false, 'x');
    m.setTabWorking('b', true, 'y'); m.setTabWorking('b', false, 'New topic'); fire();
    assert.strictEqual(notes[notes.length - 1].body, 'New topic');
  });

  it('leaves a tab waiting for approval as it is', function () {
    const { m, notes, done } = setup();
    m.hookEvent('b', { event: 'Notification', notification_type: 'permission_prompt', message: 'm' });
    stop(m, 'b', 'r');
    assert.strictEqual(done('b'), false);
    assert.strictEqual(notes.length, 1, 'only the approval notification');
  });
});

