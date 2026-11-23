const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// StateIcons (SET-19): per-state glyph + color overrides for the task-row
// status icons. Custom values live in localStorage `cc-web-state-icons` and
// are applied by REPLACING one injected <style id="state-icons-custom"> — the
// stock CSS-drawn icons in style.css stay untouched, so an empty map (or
// Restore defaults) is simply the element gone. Source of truth for the CSS
// contract: .session-tab[data-x] .tab-status (TAB-26) and .tab-status.<cls>.
function loadModule(localStorageStub) {
    const ctx = {
        window: {},
        localStorage: localStorageStub,
        document: { head: { appendChild() {} }, createElement: () => ({ styleSheet: null }), getElementById: () => null },
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'public', 'state-icons.js'), 'utf8'), ctx);
    return ctx.window.StateIcons;
}

describe('state-icons core (SET-19)', function () {
    it('DEFAULTS lists the ten states, six glyphable, in dialog order', function () {
        const S = loadModule();
        const keys = JSON.parse(JSON.stringify(S.DEFAULTS.map((s) => s.key)));
        assert.deepStrictEqual(keys, ['working', 'done', 'awaiting', 'hibernated', 'stopped', 'fresh', 'active', 'idle', 'error', 'unread']);
        assert.deepStrictEqual(JSON.parse(JSON.stringify(S.DEFAULTS.filter((s) => s.glyphable).map((s) => s.key))), ['working', 'done', 'awaiting', 'hibernated', 'stopped', 'fresh']);
        // Every glyphable state ships a preset palette (the dialog's quick picks).
        for (const s of S.DEFAULTS) {
            if (s.glyphable) assert.ok(s.presets.length >= 3, `${s.key} needs preset glyphs`);
        }
    });

    it('load/save round-trips and survives corrupt JSON or no storage', function () {
        let stored = null;
        const S = loadModule({ getItem: (k) => stored, setItem: (k, v) => { stored = v; } });
        const map = { hibernated: { glyph: '💤', color: '#7788aa' } };
        S.save(map);
        // Cross-realm compare via JSON (split-views.test.js's `same()` trick).
        assert.deepStrictEqual(JSON.parse(JSON.stringify(S.load())), map);
        stored = '{corrupt';
        assert.deepStrictEqual(JSON.parse(JSON.stringify(S.load())), {});
        const bare = loadModule({ getItem: () => null, setItem: () => {} });
        assert.deepStrictEqual(JSON.parse(JSON.stringify(bare.load())), {});
    });

    it('firstCodePoint keeps one emoji, trims, and empties cleanly', function () {
        const S = loadModule();
        assert.strictEqual(S.firstCodePoint('  🌙x'), '🌙');
        assert.strictEqual(S.firstCodePoint("'"), "'");
        assert.strictEqual(S.firstCodePoint('   '), '');
    });

    describe('apply(map) builds the override stylesheet', function () {
        function applied(map, preInstalled) {
            const made = [];
            let removed = false;
            let installed = null;
            if (preInstalled) preInstalled.remove = () => { removed = true; };
            const doc = {
                head: { appendChild: (n) => { installed = n; made.push(n); } },
                createElement: () => ({ id: '', textContent: '', remove() {} }),
                getElementById: (id) => (id === 'state-icons-custom' ? (removed ? null : (installed || preInstalled)) : null),
            };
            const S = loadModule({ getItem: () => null, setItem: () => {} });
            S.apply(map, doc);
            const css = (made[0] && made[0].textContent) || (installed && installed.textContent) || '';
            return { made, css, removed };
        }

        it('a glyph replaces the drawn icon: content on ::after, ::before hidden, box cleared', function () {
            const { css } = applied({ hibernated: { glyph: '🌙' } });
            assert.match(css, /\.session-tab\[data-hibernated\] \.tab-status::after\s*\{[^}]*content: '🌙'/);
            assert.match(css, /\.session-tab\[data-hibernated\] \.tab-status::before\s*\{[^}]*display: none !important/);
            assert.match(css, /\.session-tab\[data-hibernated\] \.tab-status\s*\{[^}]*border: none !important/);
            assert.match(css, /font-size: calc\(12px \* var\(--ui-scale, 1\)\)/);
        });

        it('a quote glyph is escaped in the CSS string', function () {
            const { css } = applied({ done: { glyph: "'" } });
            assert.match(css, /content: '\\''/);
        });

        it('color-only paints the drawing without hiding it', function () {
            const { css } = applied({ stopped: { color: '#aabbcc' } });
            assert.match(css, /\.session-tab\[data-stopped\] \.tab-status\s*\{[^}]*color: #aabbcc !important/);
            assert.ok(!/data-stopped\] \.tab-status::before\s*\{[^}]*display: none/.test(css), 'no glyph → the drawing stays');
        });

        it('dots recolour via their state classes; unread keeps its ring in the new colour', function () {
            const { css } = applied({ idle: { color: '#00aa00' }, error: { color: '#ff0000' }, unread: { color: '#00aaff' } });
            assert.match(css, /\.tab-status\.idle::before\s*\{[^}]*background-color: #00aaff|#00aa00/);
            assert.match(css, /\.tab-status\.idle::before\s*\{[^}]*background-color: #00aa00 !important/);
            assert.match(css, /\.tab-status\.error::before\s*\{[^}]*background-color: #ff0000/);
            assert.match(css, /\.tab-status\.disconnected::before/);
            assert.match(css, /\.tab-status\.unread::before\s*\{[^}]*box-shadow[^}]*#00aaff/);
        });

        it('awaiting colour-only paints its drawn dot', function () {
            const { css } = applied({ awaiting: { color: '#cc8800' } });
            assert.match(css, /data-awaiting\] \.tab-status::before\s*\{[^}]*background-color: #cc8800 !important/);
        });

        it('an empty map removes the injected element and injects nothing', function () {
            const { made, css, removed } = applied({}, { textContent: '.old{}' });
            assert.ok(removed, 'the existing override element must be removed');
            assert.deepStrictEqual(made, [], 'nothing new may be injected');
            assert.strictEqual(css, '');
        });

        it('garbage colours are ignored, not emitted', function () {
            const { css } = applied({ idle: { color: 'red(' }, hibernated: { glyph: 'x', color: 'javascript:' } });
            assert.ok(!/red\(/.test(css) && !/javascript:/.test(css), css);
        });
    });
});
