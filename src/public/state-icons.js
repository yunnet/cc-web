// state-icons.js — user-customizable task-row status icons (SET-19).
//
// The stock icons are CSS-drawn in style.css (TAB-13/TAB-26) and stay exactly
// as they are; a customization is applied by REPLACING one injected
// <style id="state-icons-custom"> that overrides the affected rules with
// !important. An empty map (Restore defaults, or nothing ever customized)
// simply removes the element — no rule of the stock set is edited, so the
// feature-guards over those rules keep holding.
//
// A custom GLYPH (one code point; emoji welcome) replaces the drawing: the
// mark's ::before painter is hidden and its ::after becomes a centred glyph
// in the font-sized box. A custom COLOUR alone paints the existing drawing.
// The map is global, not per session (same rule as the theme, 2026-11-15):
// switching tasks must not change what the icons look like.
(function () {
    const KEY = 'cc-web-state-icons';
    const STYLE_ID = 'state-icons-custom';
    const BOX = 'calc(12px * var(--ui-scale, 1))';

    // The ten states, in the dialog's order. `glyphable` marks the six whose
    // stock icon is a drawing a glyph may replace; the four dots take colour
    // only. `presets` are the dialog's quick picks.
    const DEFAULTS = [
        { key: 'working',    label: 'Working',           glyphable: true,  presets: ['◐', '◑', '⚙', '⏳'] },
        { key: 'done',       label: 'Done',              glyphable: true,  presets: ['✓', '✔', '☑', '✅'] },
        { key: 'awaiting',   label: 'Awaiting approval', glyphable: true,  presets: ['❗', '❓', '🔔', '◐'] },
        { key: 'hibernated', label: 'Hibernated',        glyphable: true,  presets: ['🌙', '☾', '💤', '☁'] },
        { key: 'stopped',    label: 'Stopped',           glyphable: true,  presets: ['⏻', '⏹', '⏼', '∅'] },
        { key: 'fresh',      label: 'Never started',     glyphable: true,  presets: ['○', '◌', '✦', '·'] },
        { key: 'active',     label: 'Running',           glyphable: false, presets: [] },
        { key: 'idle',       label: 'Idle',              glyphable: false, presets: [] },
        { key: 'error',      label: 'Error / offline',   glyphable: false, presets: [] },
        { key: 'unread',     label: 'Unread',            glyphable: false, presets: [] }
    ];

    // Which stock selector each state paints through (TAB-26 / TAB-13).
    const DOT_CLASSES = {
        active: ['active'],
        idle: ['idle'],
        error: ['disconnected', 'error'],
        unread: ['unread']
    };

    const mark = (k) => `.session-tab[data-${k}] .tab-status`;

    function firstCodePoint(str) {
        const arr = Array.from(String(str || '').trim());
        return arr.length ? arr[0] : '';
    }

    // A CSS string literal for a single code point; backslash and quote are
    // the only escapes a one-point value can need.
    function cssString(glyph) {
        return `'${glyph.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
    }

    function safeColor(c) {
        return /^#[0-9a-fA-F]{3,8}$/.test(c || '') ? c : '';
    }

    function load() {
        try {
            const raw = localStorage.getItem(KEY);
            const v = raw ? JSON.parse(raw) : {};
            return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
        } catch (_) { return {}; } // TAB-25: broken storage never crashes
    }

    function save(map) {
        try { localStorage.setItem(KEY, JSON.stringify(map || {})); } catch (_) { /* no storage */ }
    }

    // The override stylesheet for `map`. Pure: returns text, touches no DOM.
    function buildCss(map) {
        const rules = [];
        for (const st of DEFAULTS) {
            const cfg = (map && map[st.key]) || {};
            const glyph = st.glyphable ? firstCodePoint(cfg.glyph) : '';
            const color = safeColor(cfg.color);

            if (glyph) {
                // A glyph replaces the drawing outright.
                rules.push(`${mark(st.key)} { border: none !important; background: none !important; box-shadow: none !important; animation: none !important;${color ? ` color: ${color} !important;` : ''} }`);
                rules.push(`${mark(st.key)}::before { display: none !important; }`);
                rules.push(`${mark(st.key)}::after { content: ${cssString(glyph)} !important; position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; font-size: ${BOX}; line-height: 1; font-weight: 600; width: auto; background: none !important; border: none !important; box-shadow: none !important; }`);
            } else if (color) {
                if (st.key === 'awaiting') {
                    // Its stock icon is the amber ::before dot — paint that.
                    rules.push(`${mark(st.key)}::before { background-color: ${color} !important; }`);
                } else if (st.glyphable) {
                    // The drawings take currentColor (the ball's rim, the
                    // crescent's disc, the ✓): colour the box.
                    rules.push(`${mark(st.key)} { color: ${color} !important; }`);
                } else {
                    for (const cls of DOT_CLASSES[st.key]) {
                        if (st.key === 'unread') {
                            // The ring around the unread dot follows the colour.
                            rules.push(`.tab-status.unread::before { background-color: ${color} !important; box-shadow: 0 0 0 2px var(--bg-secondary), 0 0 0 3px ${color} !important; }`);
                        } else {
                            rules.push(`.tab-status.${cls}::before { background-color: ${color} !important; }`);
                        }
                    }
                }
            }
        }
        return rules.join('\n');
    }

    // Put the overrides into the document (or take them out). `doc` is
    // injectable so the tests can run without a DOM.
    function apply(map, doc) {
        const d = doc || document;
        const existing = d.getElementById(STYLE_ID);
        const css = buildCss(map);
        if (!css) {
            if (existing) existing.remove();
            return;
        }
        let el = existing;
        if (!el) {
            el = d.createElement('style');
            el.id = STYLE_ID;
            d.head.appendChild(el);
        }
        el.textContent = css;
    }

    window.StateIcons = { KEY, STYLE_ID, DEFAULTS, firstCodePoint, load, save, apply, buildCss };
})();
