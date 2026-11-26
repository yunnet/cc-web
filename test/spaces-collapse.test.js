const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// The group head's collapse/expand (user 2026-11-24: 「空间有时候把会话收缩或
// 展开，有时候会失效，点击没反应」). fillGroupHead refills head.innerHTML on
// every render (refreshGroupHead) — innerHTML replaces the CHILDREN, never the
// head's own listeners, and nothing removed them. Each render added ANOTHER
// click/dblclick/contextmenu listener; an even count flips the group twice and
// reads as "the click did nothing". The head must be wired exactly once, and
// the wired handlers must resolve the space LIVE (a once-wired closure over
// the first fill's space object would rename from a stale name).
const SPACES = fs.readFileSync(path.join(__dirname, '..', 'src', 'public', 'spaces.js'), 'utf8');

const code = (src) => src.replace(/^\s*\/\/.*$/gm, '');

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

function makeHead() {
  const listeners = [];
  const head = {
    innerHTML: '',
    dataset: {},
    addEventListener: (type, fn) => listeners.push([type, fn]),
    querySelector: (sel) => (sel === '.space-menu'
      ? { addEventListener() {}, getBoundingClientRect: () => ({ left: 0, bottom: 0 }) }
      : null),
  };
  return { head, listeners };
}

describe('space group head is wired once (user 2026-11-24)', function () {
  const SPACE = { id: 's1', name: 'n', dir: '/d' };
  const calls = { toggled: [], menus: [] };

  function sidebar() {
    return {
      spaceById: () => SPACE,
      toggleCollapsed: (id) => calls.toggled.push(id),
      renameSpace() {},
      openSpaceMenu: (s, x, y) => calls.menus.push([s && s.id, x, y]),
    };
  }

  // Method shorthand is only valid as an object-literal member.
  const fn = vm.runInNewContext(`({ ${methodSrc(SPACES, 'fillGroupHead')} }).fillGroupHead`, { escapeHtml: (s) => s });

  it('a re-filled head gains no second click/dblclick/contextmenu listener', function () {
    const { head, listeners } = makeHead();
    fn.call(sidebar(), head, SPACE);
    const first = listeners.filter(([t]) => t === 'click').length;
    fn.call(sidebar(), head, SPACE); // what refreshGroupHead does on every render
    const second = listeners.filter(([t]) => t === 'click').length;
    assert.strictEqual(second, first, 'listeners must not accumulate across refills');
    assert.strictEqual(first, 1, 'one click listener, attached once');
    for (const t of ['dblclick', 'contextmenu']) {
      assert.strictEqual(listeners.filter(([k]) => k === t).length, 1, `${t} attached once`);
    }
  });

  it('the wired click toggles the group by id', function () {
    const { head, listeners } = makeHead();
    fn.call(sidebar(), head, SPACE);
    const click = listeners.find(([t]) => t === 'click')[1];
    click({ target: { closest: () => null } });
    assert.deepStrictEqual(calls.toggled, ['s1']);
  });

  it('the wired handlers resolve the space live, not from the first fill', function () {
    const { head, listeners } = makeHead();
    const sb = sidebar();
    sb.spaceById = () => ({ id: 's1', name: 'renamed', dir: '/d' });
    fn.call(sb, head, SPACE);
    const ctx = listeners.find(([t]) => t === 'contextmenu')[1];
    ctx({ preventDefault() {}, clientX: 5, clientY: 6 });
    assert.deepStrictEqual(calls.menus, [['s1', 5, 6]], 'menu must open on the live space object');
  });
});

describe('folding resets the watermark NOW (2026-11-25)', function () {
  it('setCollapsed re-applies watermarks — the reset must materialize', function () {
    // The old body deleted the map entry but never re-ran applyWatermarks,
    // so unfolding showed the stale expanded rows until some other refresh.
    const body = methodSrc(SPACES, 'setCollapsed');
    assert.match(body, /applyWatermarks\(\)/, 'fold/unfold must recompute the rows immediately');
  });
});

describe('search hits carry the process marks (2026-11-25)', function () {
  it('renderSearchResults copies the marks onto the hit row dot', function () {
    // The hit row built its dot from the tab's className only — the
    // data-hibernated/stopped/fresh attributes never crossed, so a folded
    // hibernated task searched up as a plain blue dot.
    const body = methodSrc(SPACES, 'renderSearchResults');
    assert.match(body, /copyTabMarks\(/, 'marks cross via the shared copyTabMarks');
    const helper = methodSrc(SPACES, 'copyTabMarks');
    assert.match(helper, /data-hibernated/, 'and the list includes the process marks');
  });

  it('the hit dot rides the stock icon CSS through a neutral host', function () {
    const body = methodSrc(SPACES, 'renderSearchResults');
    assert.match(body, /state-icon-host/, 'marks CSS is scoped to .session-tab — reuse the neutral host');
  });
});

describe('Show more expands everything in one click (user 2026-11-25)', function () {
  it('the .space-more click covers the whole list, not +5', function () {
    // The old handler stepped +5 per click (remaining <= 5 ? remaining : 5),
    // so 12 hidden tasks took three clicks to see. The user wants one click
    // to reveal every hidden task; Show less then resets.
    const body = methodSrc(SPACES, 'moreRowFor');
    assert.match(body, /_watermarks\.set\(id, count\)/, 'one click sets the watermark to the full count');
    assert.doesNotMatch(body, /remaining <= 5/, 'the +5 stepper is gone');
  });
});

describe('the watermark spans the dim rows too (user 2026-11-25)', function () {
  it('applyWatermarks counts the remote rows with the opened ones', function () {
    const body = methodSrc(SPACES, 'applyWatermarks');
    // cgs-master: 3 tabs opened here, 15 sessions only on the server — the
    // old code watermarked the 3 and parked Show more between them and the
    // dim rows. The user wants five visible of ALL of them, Show more last.
    assert.match(body, /spaceRows\(group\)/, 'rows come from the combined helper');
    assert.match(body, /group\.appendChild\(moreRow\)/, 'Show more anchored to the group end, below the dim rows');
  });

  it('spaceRows gathers session tabs and remote rows in display order', function () {
    const body = methodSrc(SPACES, 'spaceRows');
    assert.match(body, /\.space-tasks \.session-tab/, 'opened tasks first');
    assert.match(body, /\.space-remote \.remote-task/, 'then the dim rows');
  });

  it('the Show more click counts the remote rows too', function () {
    const body = methodSrc(SPACES, 'moreRowFor');
    assert.match(body, /spaceRows\(group\)/, 'expand-all spans opened + dim rows');
    assert.doesNotMatch(body, /\.space-tasks \.session-tab'\)\.length/, 'no tasks-only count left');
  });

  it('refresh applies watermarks after the remote rows are rebuilt', function () {
    const body = methodSrc(SPACES, 'refresh');
    assert.ok(body.indexOf('renderRemote()') < body.indexOf('applyWatermarks()'),
      'a freshly rebuilt remote list is watermarked in the same pass');
  });

  it('hidden dim rows leave the DOM like hidden tasks', function () {
    const css = fs.readFileSync(path.join(__dirname, '..', 'src', 'public', 'style.css'), 'utf8');
    assert.match(css, /\.session-tab\.wm-hidden,\s*\.remote-task\.wm-hidden\s*\{[^}]*display:\s*none !important/, 'both row kinds hide');
  });
});

describe('every space has the row, disabled when nothing is hidden (user 2026-11-25)', function () {
  it('applyWatermarks keeps the row for a short list instead of removing it', function () {
    const body = methodSrc(SPACES, 'applyWatermarks');
    // Nothing hidden AND nothing to collapse -> disabled, not removed; only an
    // EMPTY group drops it. A fully expanded list must stay CLICKABLE as Show
    // less — the first idle rule disabled it there and collapse died (e2e).
    assert.match(body, /moreRow\.disabled = wanted >= rows\.length && wanted <= SpacesSidebar\.WATERMARK_DEFAULT/, 'inert exactly when idle: nothing hidden, nothing to collapse');
    const removes = [...body.matchAll(/moreRow\.remove\(\)/g)].length;
    assert.strictEqual(removes, 1, 'exactly one remove path — the empty group');
    assert.match(body, /rows\.length === 0\) \{ moreRow\.remove\(\); continue; \}/, 'and it is the empty group');
  });

  it('the expanded list labels the row Show less, clickable', function () {
    const body = methodSrc(SPACES, 'applyWatermarks');
    // 'Show less' is only ever written when wanted > default, and the disabled
    // condition above only fires when wanted <= default — the two states can
    // never overlap, which is the whole fix.
    assert.match(body, /moreRow\.textContent = wanted > SpacesSidebar\.WATERMARK_DEFAULT \? 'Show less' : 'Show more'/, 'Show less on the expanded branch');
  });
});

describe('Open folder in the space menu (SPACE-2x, user 2026-11-26)', function () {
  it('reloadSpaces stores the capability; nothing cached means off', function () {
    const body = code(methodSrc(SPACES, 'reloadSpaces'));
    assert.match(body, /this\.folderOpen = !!\(?data\.folderOpen[^\n]*available/, 'availability cached from the list');
  });

  it('the menu item renders only with a space AND capability, before Delete', function () {
    const body = code(methodSrc(SPACES, 'openSpaceMenu'));
    assert.match(body, /addItem\('Open folder'/);
    const at = body.indexOf("addItem('Open folder'");
    const del = body.indexOf("addItem('Delete space'");
    assert.ok(at > -1 && del > -1 && at < del, 'sits before Delete space');
  });

  it('a click POSTs to the open route; failure toasts the server message', function () {
    const body = code(methodSrc(SPACES, 'openSpaceMenu'));
    assert.match(body, /\/api\/spaces\/\$\{space\.id\}\/open/, 'POSTs the space id');
    assert.match(body, /method: 'POST'/);
    assert.match(body, /showToast\(/, 'failure path toasts');
  });
});
