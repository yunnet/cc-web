// The session statusbar: one slim row under the terminal with Claude Code's
// three launch choices as live controls — model, effort, permission mode —
// plus a passive ctx%/cost readout on the right (the same numbers the tab
// ring tooltip shows). Bound to the ACTIVE session, exactly like the header
// breadcrumb; in split view that is the focused tab's pane.
//
// Alignment with Claude Code (docs verified 2026-11-30, CLI ≤ 2.1.332):
//   model  — running: types `/model <value>` + Enter (immediate, from the
//            next request). Claude's own statusLine snapshot reports
//            model.id back, so a switch typed ANYWHERE (terminal included)
//            re-syncs the select. Side effect, accepted by the user
//            2026-11-30: `/model <value>` also saves that model as the
//            global default, exactly like Enter in Claude's own picker.
//   effort — running: types `/effort <level>` (next message; saves the
//            per-model default). The snapshot's effort.level re-syncs.
//   mode   — running: there is NO slash command (changelog searched through
//            2.1.332). Shift+Tab cycles default → acceptEdits → plan →
//            [bypassPermissions] → [auto]; the bar computes the step
//            distance from the tracked mode and sends that many ESC[Z. The
//            mode is not in the statusline payload (it is only a refresh
//            trigger), so it is tracked here: seeded from the stored launch
//            option and advanced every time app.js forwards a keyboard
//            Shift+Tab. dontAsk is NEVER in the cycle (launch-only);
//            bypassPermissions joins only when the session launched with
//            skip-permissions — the server stores that as permissionMode
//            'bypass'.
// Guards: while a permission prompt is pending (tab data-awaiting) or the
// plan modal is open, Claude's TUI is showing a menu — ANY keystroke the bar
// sends would feed that menu instead, so all three controls are disabled,
// not just the mode.
//
// Pure parts (tables, cycle math, display-name mapping) are exported for the
// tests, like context-ring.js; DOM wiring follows peer-threads.js.

var SessionStatusbar = (function () {
    // ---- pure, test-pinned -------------------------------------------------

    // Values and labels are verbatim #claudeModelSelect / #claudeEffortSelect /
    // #claudePermissionSelect (index.html), which map to `claude --model`,
    // `--effort` and `--permission-mode`. '' = no flag = Claude's own default.
    var MODELS = [
        { value: '', label: 'Default' },
        { value: 'opus', label: 'Opus' },
        { value: 'sonnet', label: 'Sonnet' },
        { value: 'haiku', label: 'Haiku' },
        { value: 'fable', label: 'Fable' }
    ];
    var EFFORTS = [
        { value: '', label: 'Default' },
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
        { value: 'xhigh', label: 'Extra high' },
        { value: 'max', label: 'Max' }
    ];
    var PERMISSIONS = [
        { value: '', label: 'Default' },
        { value: 'auto', label: 'Auto' },
        { value: 'manual', label: 'Ask each time' },
        { value: 'plan', label: 'Plan mode', glyph: '⏸' },
        { value: 'acceptEdits', label: 'Accept edits', glyph: '⏵⏵' },
        { value: 'dontAsk', label: "Don't ask (deny unapproved)" }
    ];

    // Claude's INTERNAL mode names, in Shift+Tab cycle order. Measured on
    // 2.1.332 (2026-11-30, throwaway instance, real PTY): an unflagged
    // session STARTS in auto ("⏵⏵ auto mode on"), and the ring runs
    // auto → default("manual") → acceptEdits → plan → back to auto — the
    // same ring the permission-modes doc draws from default, with bypass
    // slotted after plan (docs; not reachable without the launch flag, which
    // buildCycle appends). Stored as default-first so a plain default seed
    // takes 1 press to reach acceptEdits.
    var CYCLE_BASE = ['default', 'acceptEdits', 'plan', 'auto'];

    // A session's cycle: bypassPermissions only when it launched with
    // skip-permissions (the flag also makes bypass the start mode).
    function buildCycle(bypassEnabled) {
        var cycle = CYCLE_BASE.slice();
        if (bypassEnabled) cycle.splice(3, 0, 'bypassPermissions');
        return cycle;
    }

    // Stored launch value → Claude's internal mode. 'default' and 'manual'
    // land on the plain default mode ("manual mode on" in Claude's own line).
    // '' (no flag) STARTS IN AUTO — measured on 2.1.332: an unflagged session
    // opens with "⏵⏵ auto mode on" — so that is what we track.
    // 'dontAsk' is launch-only and never in the cycle → null.
    function launchToCycle(value) {
        switch (value) {
            case '': return 'auto';
            case 'default': case 'manual': return 'default';
            case 'acceptEdits': return 'acceptEdits';
            case 'plan': return 'plan';
            case 'auto': return 'auto';
            case 'bypass': return 'bypassPermissions';
            default: return null;
        }
    }

    // Inverse, for storing what a cycle move means as a launch value. Claude's
    // plain default mode launches as `--permission-mode manual` (the CLI's own
    // alias — "Manual" is what it displays). bypassPermissions cannot be
    // granted by a PATCH (off the server whitelist), so leaving it stores
    // nothing; the session's skip-permissions launch flag still makes the
    // next start a bypass one.
    function cycleToLaunch(mode) {
        switch (mode) {
            case 'default': return 'manual';
            case 'acceptEdits': return 'acceptEdits';
            case 'plan': return 'plan';
            case 'auto': return 'auto';
            default: return null;
        }
    }

    // How many Shift+Tab presses walk `cycle` from `from` to `to`. 0 when
    // they are the same mode; null when either is not in the cycle.
    function pressesBetween(cycle, from, to) {
        var a = cycle.indexOf(from);
        var b = cycle.indexOf(to);
        if (a === -1 || b === -1) return null;
        return (b - a + cycle.length) % cycle.length;
    }

    // The next mode after `mode` in `cycle`, wrapping.
    function nextMode(cycle, mode) {
        var i = cycle.indexOf(mode);
        if (i === -1) return null;
        return cycle[(i + 1) % cycle.length];
    }

    // Claude's own report (liveUsage modelId / display_name) → a launch alias
    // the select can show. The id ("claude-opus-5-5") is checked first; an
    // unknown id (a brand-new model, opusplan, sonnet[1m]) returns null and
    // the bar shows the display name as plain text rather than a wrong
    // selection.
    function displayToAlias(modelId, displayName) {
        var aliases = ['opus', 'sonnet', 'haiku', 'fable'];
        var id = String(modelId || '').toLowerCase();
        // opusplan (plan-mode opus, execution sonnet) contains 'opus' but is
        // no single alias; the same for any composite the tables do not know.
        if (id.indexOf('opusplan') !== -1) return null;
        for (var i = 0; i < aliases.length; i++) {
            if (id.indexOf(aliases[i]) !== -1) return aliases[i];
        }
        var name = String(displayName || '').toLowerCase();
        if (name.indexOf('opusplan') !== -1) return null;
        for (var j = 0; j < aliases.length; j++) {
            if (name.indexOf(aliases[j]) !== -1) return aliases[j];
        }
        return null;
    }

    // ---- DOM wiring ---------------------------------------------------------

    class SessionStatusbar {
        constructor(app) {
            this.app = app;
            this.sessionId = null;
            // Claude's internal mode per session, as far as this device has
            // tracked it. Seeded from the stored launch option on first sight.
            this.tracked = new Map();
            // The last snapshot's warm-cache flag per session — predicts
            // whether a `/model` switch will meet a confirmation dialog.
            this.cacheWarm = new Map();
        }

        el(id) { return document.getElementById(id); }

        // Build the row once, then paint it. Called from setActive; app.js
        // also calls it once at startup.
        bind() {
            this.render();
            this.refresh();
        }

        // Populate the row. Listeners close over the make() parameter, not a
        // loop variable — each select reports its own kind.
        render() {
            var host = this.el('sessionStatusbar');
            if (!host || host.dataset.ready) return;
            host.dataset.ready = 'true';
            var me = this;
            function make(parent, kind, options, cls) {
                var label = document.createElement('span');
                label.className = 'statusbar-label';
                label.textContent = { model: 'Model', effort: 'Effort', mode: '' }[kind];
                var select = document.createElement('select');
                select.id = 'statusbar' + kind[0].toUpperCase() + kind.slice(1);
                select.className = cls;
                select.setAttribute('aria-label', { model: 'Model', effort: 'Effort', mode: 'Permission mode' }[kind]);
                for (var opt of options) {
                    var o = document.createElement('option');
                    o.value = opt.value;
                    o.textContent = (opt.glyph ? opt.glyph + ' ' : '') + opt.label;
                    select.appendChild(o);
                }
                select.addEventListener('change', function () { me.onChange(kind, this.value); });
                var wrap = document.createElement('label');
                wrap.className = 'statusbar-item';
                wrap.appendChild(label);
                wrap.appendChild(select);
                parent.appendChild(wrap);
                return select;
            }
            var left = document.createElement('div');
            left.className = 'statusbar-left';
            host.appendChild(left);
            make(left, 'model', MODELS, 'statusbar-select statusbar-model');
            make(left, 'effort', EFFORTS, 'statusbar-select statusbar-effort');
            make(left, 'mode', PERMISSIONS, 'statusbar-select statusbar-mode');
            // An unknown model (a brand-new id) shows Claude's display name
            // here instead of the select pretending to know it.
            var unknown = document.createElement('span');
            unknown.className = 'statusbar-unknown-model';
            unknown.id = 'statusbarUnknownModel';
            unknown.hidden = true;
            left.appendChild(unknown);
            var right = document.createElement('div');
            right.className = 'statusbar-right';
            right.id = 'statusbarUsage';
            host.appendChild(right);
        }

        // Tab switch (session-manager.switchToTab) and every other reason the
        // three values may have moved land here.
        setActive(sessionId) {
            this.render();
            this.sessionId = sessionId;
            this.refresh();
        }

        // Stored launch options per session, from app.js (session_joined,
        // session_updated and PATCH answers all write through).
        optionsFor(sessionId) {
            return (this.app.sessionOptions && this.app.sessionOptions.get(sessionId)) || {};
        }

        refresh() {
            var host = this.el('sessionStatusbar');
            if (!host) return;
            var tabs = this.app.sessionTabManager;
            var sessionId = this.sessionId != null ? this.sessionId : (tabs && tabs.activeTabId);
            var session = sessionId && tabs ? tabs.activeSessions.get(sessionId) : null;
            var tab = sessionId && tabs ? tabs.tabs.get(sessionId) : null;
            if (!sessionId || !session) {
                host.hidden = true;
                return;
            }
            host.hidden = false;

            var opts = this.optionsFor(sessionId);
            var running = session.status === 'active';
            // Guard: with the plan approval or a permission prompt on screen,
            // Claude's TUI is showing a menu. Any keystroke we send — slash
            // command or Shift+Tab — feeds THAT menu, so everything stops.
            var planOpen = this.el('planModal') && this.el('planModal').classList.contains('active');
            var awaiting = !!(tab && tab.hasAttribute('data-awaiting'));
            var blocked = !running || !!planOpen || !!awaiting;
            // bypass only ever comes from the launch flag (the server stores
            // permissionMode 'bypass' for those sessions).
            var bypass = opts.permissionMode === 'bypass';
            var cycle = buildCycle(bypass);

            var tracked = this.tracked.get(sessionId);
            if (tracked == null) {
                tracked = launchToCycle(opts.permissionMode != null ? opts.permissionMode : '') || 'default';
            }
            this.tracked.set(sessionId, tracked);

            var modelSel = this.el('statusbarModel');
            var effortSel = this.el('statusbarEffort');
            var modeSel = this.el('statusbarMode');
            if (!modelSel) return;

            modelSel.value = opts.model || '';
            effortSel.value = opts.effort || '';

            // The mode select speaks launch values; a bypass session needs an
            // option to show its mode, present only while bypass applies.
            var bypassOpt = modeSel.querySelector('option[value="bypass"]');
            if (bypass && !bypassOpt) {
                bypassOpt = document.createElement('option');
                bypassOpt.value = 'bypass';
                bypassOpt.textContent = '⏵⏵ Bypass permissions';
                modeSel.appendChild(bypassOpt);
            } else if (!bypass && bypassOpt) {
                bypassOpt.remove();
            }
            modeSel.value = (tracked === 'bypassPermissions') ? 'bypass' : (cycleToLaunch(tracked) || '');
            // dontAsk is not in the cycle: reachable only before start.
            var dontAskOpt = modeSel.querySelector('option[value="dontAsk"]');
            if (dontAskOpt) dontAskOpt.disabled = running;
            var autoOpt = modeSel.querySelector('option[value="auto"]');
            if (autoOpt) autoOpt.disabled = running && cycle.indexOf('auto') === -1;

            modelSel.disabled = blocked;
            modelSel.title = !running ? 'Applied when Claude starts'
                : blocked ? 'Answer the prompt on screen first — keystrokes would feed it'
                : 'Switches now (/model) — also saved as the default model';
            effortSel.disabled = blocked;
            effortSel.title = !running ? 'Applied when Claude starts'
                : blocked ? 'Answer the prompt on screen first — keystrokes would feed it'
                : 'Next message (/effort) — saved as this model’s default';
            modeSel.disabled = blocked;
            modeSel.title = !running ? 'Applied when Claude starts'
                : blocked ? 'Answer the prompt on screen first — Shift+Tab would answer it'
                : 'Permission mode (Shift+Tab in the terminal cycles too)';

            // Claude's own snapshot wins for model and effort. An unknown id
            // (a brand-new model) shows its display name instead of a wrong
            // selection.
            var usage = sessionId && tabs && tabs._usage ? tabs._usage.get(sessionId) : null;
            var alias = displayToAlias(usage && usage.modelId, usage && usage.model);
            if (alias) modelSel.value = alias;
            var unknownModel = this.el('statusbarUnknownModel');
            if (unknownModel) {
                var showUnknown = running && !!(usage && usage.model) && !alias;
                unknownModel.hidden = !showUnknown;
                if (showUnknown) unknownModel.textContent = usage.model;
            }

            this.refreshUsage(sessionId, usage);
        }

        // The right-hand readout. Same numbers as the ring tooltip
        // (ContextRing), lighter: pct and cost only.
        refreshUsage(sessionId, usage) {
            var box = this.el('statusbarUsage');
            if (!box) return;
            if (!usage) {
                var tabs = this.app.sessionTabManager;
                usage = sessionId && tabs && tabs._usage ? tabs._usage.get(sessionId) : null;
            }
            if (!usage) { box.textContent = ''; return; }
            var parts = [];
            if (typeof usage.ctxPct === 'number') parts.push('ctx ' + usage.ctxPct + '%');
            if (typeof usage.costUsd === 'number') {
                parts.push('$' + (usage.costUsd < 10 ? usage.costUsd.toFixed(2) : usage.costUsd.toFixed(1)));
            }
            box.textContent = parts.join(' · ');
        }

        // A statusline snapshot arrived (session_joined's liveUsage or the
        // ccweb_statusline broadcast — the tab manager already stores it):
        // model and effort follow Claude's own report, so a switch typed in
        // the terminal re-syncs the selects.
        updateFromUsage(sessionId, usage) {
            if (!usage) return;
            this.cacheWarm.set(sessionId, usage.promptCacheWarm === true);
            if (sessionId === this.sessionId) this.refresh();
        }

        // A keyboard Shift+Tab was forwarded to the PTY (app.js counts them):
        // the mode moved one step, whatever the select thought.
        advanceMode() {
            if (!this.sessionId) return;
            var bypass = this.optionsFor(this.sessionId).permissionMode === 'bypass';
            var cycle = buildCycle(bypass);
            var tracked = this.tracked.get(this.sessionId) || 'default';
            var next = nextMode(cycle, tracked);
            if (!next) return;
            this.tracked.set(this.sessionId, next);
            var launch = cycleToLaunch(next);
            if (launch != null) this.patchOptions({ permissionMode: launch });
            this.refresh();
        }

        // One of the three selects changed. Running session: act in the PTY
        // (slash command or Shift+Tab presses) and record the outcome;
        // stopped: record only — the next start turns it into launch flags.
        onChange(kind, value) {
            var sessionId = this.sessionId;
            if (!sessionId) return;
            var tabs = this.app.sessionTabManager;
            var session = tabs && tabs.activeSessions.get(sessionId);
            var running = !!(session && session.status === 'active');
            var me = this;

            if (kind === 'mode') {
                if (!running) { this.patchOptions({ permissionMode: value || null }); return; }
                var target = launchToCycle(value);
                if (target == null) { this.refresh(); return; } // dontAsk while running
                var bypass = this.optionsFor(sessionId).permissionMode === 'bypass';
                var presses = pressesBetween(buildCycle(bypass), this.tracked.get(sessionId) || 'default', target);
                if (presses == null) { this.refresh(); return; }
                for (var i = 0; i < presses; i++) {
                    (function (n) {
                        setTimeout(function () { me.sendInput('\x1b[Z'); }, n * 180);
                    })(i);
                }
                this.tracked.set(sessionId, target);
                var store = cycleToLaunch(target);
                if (store != null) this.patchOptions({ permissionMode: store });
                this.refresh();
                return;
            }

            if (!running) {
                this.patchOptions(kind === 'model' ? { model: value || null } : { effort: value || null });
                return;
            }
            if (kind === 'effort' && !value) {
                // '' is "Claude's default" — effort has no empty slash value,
                // so it only records the cleared choice for the next start.
                this.patchOptions({ effort: null });
                return;
            }
            var slash = kind === 'model' ? '/model ' + (value || 'default') : '/effort ' + value;
            if (this.sendSlash(slash, kind === 'model' && this.cacheWarm.get(sessionId) === true)) {
                if (kind === 'model') {
                    this.app.showToast('已切换模型；同时保存为默认模型（与 Claude Code 行为一致）');
                    this.patchOptions({ model: value || null });
                } else {
                    this.app.showToast('Effort 已切换：下一条消息生效；将保存为该模型的默认');
                    this.patchOptions({ effort: value });
                }
            } else {
                this.refresh(); // not connected — put the select back
            }
        }

        // Types one line into the session's PTY and submits it — the
        // bracketed-paste + delayed Enter pattern proven by the hand-off
        // (peer-threads.js). confirmExtra: Claude may show a confirm dialog on
        // a warm-cache /model switch; one more Enter accepts it, and lands on
        // an empty prompt harmlessly when no dialog appeared.
        sendSlash(text, confirmExtra) {
            var me = this;
            if (!this.sendInput('\x1b[200~' + text + '\x1b[201~')) {
                this.app.showToast('That task is not connected; switch it in its terminal', true);
                return false;
            }
            setTimeout(function () { me.sendInput('\r'); }, 300);
            if (confirmExtra) setTimeout(function () { me.sendInput('\r'); }, 700);
            return true;
        }

        // app.sendInput with the statusbar's session bound in.
        sendInput(data) {
            return this.app.sendInput(data, this.sessionId);
        }

        // Persist the choice so a restart repeats it; the answer (and the
        // session_updated broadcast) is the truth other devices follow.
        patchOptions(fields) {
            var sessionId = this.sessionId;
            var app = this.app;
            if (!sessionId) return;
            fetch('/api/sessions/' + encodeURIComponent(sessionId), {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json', ...window.authManager.getAuthHeaders() },
                body: JSON.stringify(fields)
            }).then(function (res) {
                if (!res.ok) throw new Error('HTTP ' + res.status);
                return res.json();
            }).then(function (body) {
                if (!app.sessionOptions) return;
                app.sessionOptions.set(sessionId, Object.assign({}, app.sessionOptions.get(sessionId) || {}, {
                    model: body.model || null,
                    effort: body.effort || null,
                    permissionMode: body.permissionMode === 'default' ? null : (body.permissionMode || null)
                }));
            }).catch(function (err) {
                console.warn('[statusbar] could not persist the launch options:', err);
            });
        }

        // Another device (or another flow of this page) changed the values.
        onSessionUpdated(payload) {
            if (!payload || !payload.sessionId || !this.app.sessionOptions) return;
            this.app.sessionOptions.set(payload.sessionId, Object.assign({}, this.app.sessionOptions.get(payload.sessionId) || {}, {
                model: payload.model || null,
                effort: payload.effort || null,
                permissionMode: payload.permissionMode === 'default' ? null : (payload.permissionMode || null)
            }));
            if (payload.sessionId === this.sessionId) this.refresh();
        }
    }

    // Pure parts, for the tests.
    SessionStatusbar.MODELS = MODELS;
    SessionStatusbar.EFFORTS = EFFORTS;
    SessionStatusbar.PERMISSIONS = PERMISSIONS;
    SessionStatusbar.buildCycle = buildCycle;
    SessionStatusbar.launchToCycle = launchToCycle;
    SessionStatusbar.cycleToLaunch = cycleToLaunch;
    SessionStatusbar.pressesBetween = pressesBetween;
    SessionStatusbar.nextMode = nextMode;
    SessionStatusbar.displayToAlias = displayToAlias;

    return SessionStatusbar;
})();

if (typeof window !== 'undefined') window.SessionStatusbar = SessionStatusbar;
if (typeof module !== 'undefined' && module.exports) module.exports = SessionStatusbar;
