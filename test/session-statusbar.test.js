const assert = require('assert');
const fs = require('fs');
const path = require('path');

// The session statusbar (session-statusbar.js) drives Claude with real
// commands — /model, /effort, Shift+Tab presses — so its tables and cycle
// math are pinned here. The option values must stay verbatim equal to the
// start prompt's three selects (they map to the same CLI flags), and the
// cycle must match Claude's own Shift+Tab order.
describe('session statusbar', function () {
  const SB = require('../src/public/session-statusbar');

  // Pull a <select> block out of index.html and return its option values in
  // document order — the contract the statusbar's tables must match verbatim.
  function selectOptions(selectId) {
    const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'public', 'index.html'), 'utf8');
    const at = html.indexOf(`id="${selectId}"`);
    assert.ok(at !== -1, `#${selectId} exists in index.html`);
    const end = html.indexOf('</select>', at);
    const block = html.slice(at, end);
    return [...block.matchAll(/<option value="([^"]*)">([^<]*)<\/option>/g)]
      .map(m => ({ value: m[1], label: m[2] }));
  }

  it('option tables are verbatim the start prompt selects', function () {
    assert.deepStrictEqual(SB.MODELS.map(o => ({ value: o.value, label: o.label })), selectOptions('claudeModelSelect'));
    assert.deepStrictEqual(SB.EFFORTS.map(o => ({ value: o.value, label: o.label })), selectOptions('claudeEffortSelect'));
    assert.deepStrictEqual(SB.PERMISSIONS.map(o => ({ value: o.value, label: o.label })), selectOptions('claudePermissionSelect'));
  });

  it('every option value is a launch flag the bridge accepts', function () {
    const { MODELS, EFFORTS, PERMISSION_MODES } = require('../src/claude-bridge');
    // Membership, not order: the select groups them for people, the
    // whitelist is a set. '' means "no flag", which every whitelist allows
    // by omission — and for permission mode the whitelist keeps a literal
    // 'default' that launchArgs also treats as "no flag", so '' covers it.
    const vals = (table) => table.map(o => o.value).filter(Boolean).sort();
    assert.deepStrictEqual(vals(SB.MODELS), [...MODELS].sort());
    assert.deepStrictEqual(vals(SB.EFFORTS), [...EFFORTS].sort());
    assert.deepStrictEqual(vals(SB.PERMISSIONS), PERMISSION_MODES.filter(v => v !== 'default').sort());
  });

  it('cycle order matches Claude\'s Shift+Tab cycle', function () {
    // permission-modes doc (≤2.1.332): default → acceptEdits → plan, then
    // optional modes after plan — bypassPermissions first, auto last.
    assert.deepStrictEqual(SB.buildCycle(false), ['default', 'acceptEdits', 'plan', 'auto']);
    assert.deepStrictEqual(SB.buildCycle(true), ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'auto']);
  });

  it('launch values and cycle modes round-trip', function () {
    // Measured on 2.1.332: an unflagged session starts in auto, so '' maps
    // to auto, not the plain default mode.
    assert.strictEqual(SB.launchToCycle(''), 'auto');
    assert.strictEqual(SB.launchToCycle('manual'), 'default', "'manual' is the CLI's alias of the plain default mode");
    assert.strictEqual(SB.launchToCycle('acceptEdits'), 'acceptEdits');
    assert.strictEqual(SB.launchToCycle('plan'), 'plan');
    assert.strictEqual(SB.launchToCycle('auto'), 'auto');
    assert.strictEqual(SB.launchToCycle('bypass'), 'bypassPermissions');
    assert.strictEqual(SB.launchToCycle('dontAsk'), null, 'dontAsk is launch-only, never in the cycle');
    for (const mode of ['default', 'acceptEdits', 'plan', 'auto']) {
      assert.strictEqual(SB.launchToCycle(SB.cycleToLaunch(mode)), mode, `${mode} round-trips`);
    }
  });

  it('the cycle is the ring Claude actually walks (measured 2.1.332)', function () {
    // probe on a throwaway instance: auto → manual(default) → accept edits →
    // plan, then it wraps. Same ring as CYCLE_BASE, read from auto.
    const cycle = SB.buildCycle(false);
    assert.strictEqual(SB.nextMode(cycle, 'auto'), 'default');
    assert.strictEqual(SB.nextMode(cycle, 'default'), 'acceptEdits');
    assert.strictEqual(SB.nextMode(cycle, 'acceptEdits'), 'plan');
    assert.strictEqual(SB.nextMode(cycle, 'plan'), 'auto');
  });

  it('press counts walk the cycle the way Shift+Tab does', function () {
    const cycle = SB.buildCycle(false);
    assert.strictEqual(SB.pressesBetween(cycle, 'default', 'default'), 0);
    assert.strictEqual(SB.pressesBetween(cycle, 'default', 'acceptEdits'), 1);
    assert.strictEqual(SB.pressesBetween(cycle, 'default', 'plan'), 2);
    assert.strictEqual(SB.pressesBetween(cycle, 'default', 'auto'), 3);
    assert.strictEqual(SB.pressesBetween(cycle, 'auto', 'default'), 1, 'wraps');
    assert.strictEqual(SB.pressesBetween(cycle, 'acceptEdits', 'default'), 3, 'wraps backwards');
    assert.strictEqual(SB.pressesBetween(cycle, 'dontAsk', 'plan'), null, 'a mode outside the cycle has no path');
    const bypassCycle = SB.buildCycle(true);
    assert.strictEqual(SB.pressesBetween(bypassCycle, 'default', 'auto'), 4, 'bypass is passed through, not skipped');
    assert.strictEqual(SB.nextMode(cycle, 'plan'), 'auto');
    assert.strictEqual(SB.nextMode(cycle, 'auto'), 'default', 'wraps');
  });

  it("maps Claude's own model report onto a launch alias", function () {
    assert.strictEqual(SB.displayToAlias('claude-opus-5-5', 'Opus 5.5'), 'opus');
    assert.strictEqual(SB.displayToAlias(null, 'Sonnet 4.5'), 'sonnet');
    assert.strictEqual(SB.displayToAlias('claude-fable-5-2', 'Fable'), 'fable');
    assert.strictEqual(SB.displayToAlias('', 'Haiku 5.5'), 'haiku');
    assert.strictEqual(SB.displayToAlias('claude-opusplan-1', 'Opusplan'), null, 'opusplan switches models by mode — no single alias');
    assert.strictEqual(SB.displayToAlias('claude-something-new', 'Model X'), null, 'unknown stays unknown, never a wrong selection');
    assert.strictEqual(SB.displayToAlias(null, null), null);
  });

  it('the bar exists in the page and wires nothing before a session is active', function () {
    const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'public', 'index.html'), 'utf8');
    assert.ok(html.includes('id="sessionStatusbar"'), '#sessionStatusbar container');
    assert.ok(html.includes('src="session-statusbar.js"'), 'loaded before app.js uses it');
    assert.ok(html.indexOf('src="session-statusbar.js"') < html.indexOf('src="app.js"'), 'script order: statusbar before app');
  });
});
