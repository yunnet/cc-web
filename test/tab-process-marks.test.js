const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// Process-state marks on session tabs (TAB-26): the first-layer states
// (never-started / hibernated / stopped) get icons of their own, driven by
// data-hibernated / data-stopped / data-fresh attributes — attributes, because
// updateTabStatus rewrites the dot's className wholesale. This file pins the
// engine (setTabProcessState / processStateFrom) and its wiring into the
// message handlers, source-level like test/split-views.test.js.
const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
const APP = read('src', 'public', 'app.js');
const SPLITS = read('src', 'public', 'splits.js');
const MANAGER = read('src', 'public', 'session-manager.js');

function methodSrc(src, name) {
  const m = new RegExp(`\\n\\s+(async\\s+)?${name}\\s*\\([^)]*\\)\\s*\\{`).exec(src);
  assert.ok(m, `${name} is gone — this guard is measuring nothing`);
  let i = m.index + m[0].length;
  let depth = 1;
  while (depth && i < src.length) {
    const c = src[i++];
    if (c === '{') depth++;
    else if (c === '}') depth--;
  }
  return src.slice(m.index, i).trim();
}

const code = (src) => src.replace(/^\s*\/\/.*$/gm, '');

// One switch-case body of a handleMessage, from its label to the next.
function caseBody(src, label) {
  const at = src.indexOf(`case '${label}'`);
  assert.ok(at > 0, `case '${label}' is gone — this guard is measuring nothing`);
  const rest = src.slice(at);
  const next = rest.indexOf("case '", 10);
  return next === -1 ? rest : rest.slice(0, next);
}

describe('process-state marks (TAB-26)', function () {
  describe('the engine', function () {
    it('setTabProcessState sets its mark and removes the other two', function () {
      const obj = vm.runInNewContext(`({ ${methodSrc(MANAGER, 'setTabProcessState')} })`);
      const attrs = new Map();
      const tab = { setAttribute: (n) => attrs.set(n, ''), removeAttribute: (n) => attrs.delete(n) };
      obj.tabs = new Map([['s1', tab]]);

      obj.setTabProcessState('s1', 'hibernated');
      assert.deepStrictEqual([...attrs.keys()], ['data-hibernated']);
      obj.setTabProcessState('s1', 'stopped');
      assert.deepStrictEqual([...attrs.keys()], ['data-stopped'], 'marks must be mutually exclusive');
      obj.setTabProcessState('s1', 'fresh');
      assert.deepStrictEqual([...attrs.keys()], ['data-fresh']);
      obj.setTabProcessState('s1', null);
      assert.deepStrictEqual([...attrs.keys()], [], 'null clears every mark');
    });

    it('setTabProcessState tolerates a closed tab', function () {
      const obj = vm.runInNewContext(`({ ${methodSrc(MANAGER, 'setTabProcessState')} })`);
      obj.tabs = new Map();
      obj.setTabProcessState('gone', 'stopped'); // must not throw
    });

    it('processStateFrom derives fresh/hibernated/stopped from a session record', function () {
      const obj = vm.runInNewContext(`({ ${methodSrc(MANAGER, 'processStateFrom')} })`);
      assert.strictEqual(obj.processStateFrom({ claudeStarted: false, active: false }), 'fresh');
      assert.strictEqual(obj.processStateFrom({ claudeStarted: true, hibernatedAt: 123, active: false }), 'hibernated');
      assert.strictEqual(obj.processStateFrom({ claudeStarted: true, active: false }), 'stopped');
      assert.strictEqual(obj.processStateFrom({ claudeStarted: true, active: true }), null);
      assert.strictEqual(obj.processStateFrom(null), null);
    });
  });

  describe('the wiring', function () {
    it('claude_started clears every process mark', function () {
      const body = code(caseBody(APP, 'claude_started'));
      assert.ok(/setTabProcessState\([^,]+,\s*null\)/.test(body), 'claude_started must clear the marks');
    });

    it('claude_hibernated marks hibernated and keeps the non-active tab status', function () {
      const body = code(caseBody(APP, 'claude_hibernated'));
      assert.ok(/setTabProcessState\([^,]+,\s*'hibernated'\)/.test(body));
      assert.ok(/updateTabStatus\([^,]+,\s*'idle'\)/.test(body),
        'session.status must stay non-active: resumeHibernated relies on it');
      const pane = code(caseBody(SPLITS, 'claude_hibernated'));
      assert.ok(/setTabProcessState\([^,]+,\s*'hibernated'\)/.test(pane));
    });

    it('exit and claude_stopped mark stopped', function () {
      assert.ok(/setTabProcessState\([^,]+,\s*'stopped'\)/.test(code(caseBody(APP, 'exit'))));
      assert.ok(/setTabProcessState\([^,]+,\s*'stopped'\)/.test(code(caseBody(APP, 'claude_stopped'))));
    });

    it('session_created marks fresh; session_joined records hibernated on the view', function () {
      assert.ok(/setTabProcessState\([^,]+,\s*'fresh'\)/.test(code(caseBody(APP, 'session_created'))));
      const joined = code(caseBody(APP, 'session_joined'));
      assert.ok(/view\.hibernated = !!message\.hibernatedAt/.test(joined),
        'a refreshed page must know the task is asleep');
    });

    it('loadSessions restores marks from the list payload', function () {
      const body = code(methodSrc(MANAGER, 'loadSessions'));
      assert.ok(/processStateFrom/.test(body));
      assert.ok(/setTabProcessState/.test(body));
    });
  });
});

describe('process-state marks (review pass, 2026-11-20)', function () {
  it('a split pane resuming clears the marks too (not only the main view)', function () {
    const body = code(caseBody(SPLITS, 'claude_started'));
    assert.ok(/setTabProcessState\([^,]+,\s*null\)/.test(body),
      'splits.js claude_started must clear the process marks — a pane resume is a resume');
  });

  it('the dead marks beat unread (!important on background AND the ring)', function () {
    // User 2026-11-24: 「点Hibernate以后，会话字段还是蓝色」— a task that was
    // RUNNING when hibernated gains unread's ring, and unread's box-shadow is
    // !important: a plain `box-shadow: none` loses, and the moon wore a blue
    // halo. Both properties must carry !important.
    const css = read('src', 'public', 'style.css');
    for (const attr of ['data-hibernated', 'data-stopped', 'data-fresh']) {
      const m = new RegExp(`^\\.session-tab\\[${attr}\\] \\.tab-status::before \\{([\\s\\S]*?)^\\}`, 'm').exec(css);
      assert.ok(m, `${attr} ::before rule is gone — this guard is measuring nothing`);
      assert.match(m[1], /background-color:[^;]*!important/, `${attr} must out-rank unread's !important accent`);
      assert.match(m[1], /box-shadow:[^;]*!important/, `${attr} must out-rank unread's !important ring`);
    }
  });
});
