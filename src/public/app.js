class ClaudeCodeWebInterface {
    constructor() {
        this.terminal = null;
        this.fitAddon = null;
        this.webLinksAddon = null;
        this.socket = null;
        this.connectionId = null;
        this.currentClaudeSessionId = null;
        this.currentClaudeSessionName = null;
        this.reconnectAttempts = 0;
        this.maxReconnectAttempts = 5;
        this.reconnectDelay = 1000;
        this.folderMode = true; // Always use folder mode
        this.currentFolderPath = null;
        this.claudeSessions = [];
        this.isMobile = this.detectMobile();
        this.planDetector = null;
        this.planModal = null;
        // Aliases for assistants (populated from /api/config)
        this.aliases = { claude: 'Claude' };
        
        
        // Initialize the session tab manager
        this.sessionTabManager = null;
        // The statusbar's launch options per session (session_statusbar.js):
        // session_joined, session_updated and PATCH answers all write through.
        this.sessionOptions = new Map();
        // What the browser tab says, before any ✓ (updatePageTitle).
        this.pageTopic = document.title;
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden && this.sessionTabManager) this.sessionTabManager.clearSeenMarks();
            this.updatePageTitle();
            this.syncSizeVotes();
        });
        
        // Usage stats
        this.sessionStats = null;
        this.sessionTimer = null;
        this.sessionTimerInterval = null;
        
        this.splitContainer = null;
        this.init();
    }

    // Helper method for authenticated fetch calls
    async authFetch(url, options = {}) {
        const authHeaders = window.authManager.getAuthHeaders();
        const mergedOptions = {
            ...options,
            headers: {
                ...authHeaders,
                ...(options.headers || {})
            }
        };
        const response = await fetch(url, mergedOptions);
        
        // If we get a 401, the token might be invalid or missing
        if (response.status === 401 && window.authManager.authRequired) {
            // Clear any invalid token
            window.authManager.token = null;
            sessionStorage.removeItem('cc-web-token');
            // Show login prompt
            window.authManager.showLoginPrompt();
        }
        
        return response;
    }

    async init() {
        // Check authentication first
        const authenticated = await window.authManager.initialize();
        if (!authenticated) {
            // Auth prompt is shown, stop initialization
            console.log('[Init] Authentication required, waiting for login...');
            return;
        }
        
        await this.loadConfig();
        this.setupTerminal();
        this.setupUI();
        this.setupPlanDetector();
        this.loadSettings();
        this.applyAliasesToUI();
        
        // Show loading while we initialize
        this.showOverlay('loadingSpinner');
        
        // Initialize the session tab manager and wait for sessions to load
        this.sessionTabManager = new SessionTabManager(this);
        // The spaces sidebar owns the groups the tabs sit in; it must exist and
        // be loaded (GET /api/spaces) before the tab manager's init — addTab
        // resolves its container through it.
        this.spacesSidebar = new window.SpacesSidebar(this);
        this.sessionTabManager.sidebar = this.spacesSidebar;
        await this.spacesSidebar.load();
        const reconcile = await this.sessionTabManager.init();
        // Hand-offs between tasks: loaded after the tabs exist, so the marks
        // on senders' tabs have somewhere to go.
        if (window.PeerThreads) {
            window.peerThreads = new window.PeerThreads(this);
            window.peerThreads.load();
        }
        // Session statusbar: model / effort / permission mode as live controls
        // under the terminal, bound to the active tab (session-statusbar.js).
        if (window.SessionStatusbar) {
            this.sessionStatusbar = new SessionStatusbar(this);
            this.sessionStatusbar.bind();
        }
        // Turn rails: each view's rail rescans its buffer on a slow cadence
        // and repositions ticks between scans.
        this._railTimer = setInterval(() => this.refreshTurnRails(null, true), 5000);

        // Initialize split container
        if (window.SplitContainer) {
            this.splitContainer = new window.SplitContainer(this);
            this.splitContainer.setupDropZones();
        }
        
        // The floating keys. On a phone all three show; on a desktop only ESC
        // does (style.css) — MODE and the Right arrow have Shift+Tab and a
        // real arrow key there, but "clear the draft" is Esc twice, and two clicks
        // on a button is easier to find than a chord.
        this.showModeSwitcher();
        
        // Session restore. reconcileSessions decided one of:
        //  - conflict: the persisted tab set doesn't match the server → let the
        //    user pick which sessions to open (no silent adopt / no auto-create).
        //  - adopted/restored: tabs are already built; join the chosen active one.
        //  - unavailable: the session list couldn't be fetched. The stored tab set
        //    is left alone (see reconcileSessions) so a blip doesn't erase it.
        //  - nothing at all: first run → folder picker to create the first session.
        if (reconcile && reconcile.mode === 'unavailable') {
            this.hideOverlay();
            this.showError('Could not load the session list — check the connection and reload.');
            this.openNewTabDialog();
        } else if (reconcile && reconcile.mode === 'conflict') {
            this.hideOverlay();
            this.showSessionReconcileModal(reconcile);
        } else if (this.sessionTabManager.tabs.size > 0) {
            const activeId = (reconcile && reconcile.activeId) || this.sessionTabManager.tabs.keys().next().value;
            await this.sessionTabManager.switchToTab(activeId);
            // Hide the loading overlay now that we've joined a session — but keep
            // the "Start Claude" restart prompt visible when the joined session's
            // Claude process has stopped.
            if (!this.startPromptVisible()) this.hideOverlay();
            this.warmBackgroundViews();
        } else {
            // No sessions anywhere - show the folder picker to create the first one.
            this.hideOverlay();
            this.openNewTabDialog();
        }
        
        this.setupViewportSizing();

        window.addEventListener('beforeunload', () => {
            this.disconnect();
        });
    }

    async loadConfig() {
        try {
            const res = await this.authFetch('/api/config');
            if (res.ok) {
                const cfg = await res.json();
                if (cfg?.aliases) {
                    this.aliases = { claude: cfg.aliases.claude || 'Claude' };
                }
                if (typeof cfg.folderMode === 'boolean') {
                    this.folderMode = cfg.folderMode;
                }
                // The directory ccw was launched from. We treat it as "no project
                // chosen" so Start Claude prompts for a real project folder instead
                // of silently running in the launch/home directory.
                if (cfg.baseFolder) {
                    this.baseFolder = cfg.baseFolder;
                }
                if (cfg.homeDir) {
                    this.homeDir = cfg.homeDir;
                }
                // Build/version marker in the left drawer footer, so dev (32353)
                // and stable (32352) can be told apart and compared at a glance.
                const vEl = document.getElementById('menuVersion');
                if (vEl) {
                    const parts = [];
                    if (cfg.version) parts.push('v' + cfg.version);
                    if (cfg.port) parts.push(':' + cfg.port);
                    if (cfg.buildId) parts.push(cfg.buildId);
                    vEl.textContent = parts.length ? parts.join(' · ') : '—';
                }
            }
        } catch (_) { /* best-effort */ }
    }

    getAlias() {
        return (this.aliases && this.aliases.claude) || 'Claude';
    }

    applyAliasesToUI() {
        // Start prompt buttons
        const startBtn = document.getElementById('startBtn');
        const dangerousSkipBtn = document.getElementById('dangerousSkipBtn');
        if (startBtn) startBtn.textContent = `Start ${this.getAlias()}`;
        if (dangerousSkipBtn) dangerousSkipBtn.textContent = `Dangerous ${this.getAlias()}`;

        // Plan modal title
        const planTitle = document.querySelector('#planModal .modal-header h2');
        if (planTitle) planTitle.innerHTML = `<span class=\"icon\" aria-hidden=\"true\">${window.icons?.clipboard?.(18) || ''}</span> ${this.getAlias()}'s Plan`;
    }
    
    detectMobile() {
        // Check for touch capability and common mobile user agents
        const hasTouchScreen = 'ontouchstart' in window || 
                              navigator.maxTouchPoints > 0 || 
                              navigator.msMaxTouchPoints > 0;
        
        const mobileUserAgent = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
        
        // Also check viewport width for tablets
        const smallViewport = window.innerWidth <= 1024;
        
        return hasTouchScreen && (mobileUserAgent || smallViewport);
    }
    
    showModeSwitcher() {
        // Create mode switcher button if it doesn't exist
        if (!document.getElementById('modeSwitcher')) {
            const modeSwitcher = document.createElement('div');
            modeSwitcher.id = 'modeSwitcher';
            modeSwitcher.className = 'mode-switcher';
            // Label these, don't decorate them: on a phone there is no hover, so a
            // `title` is invisible and a glyph would have to carry the whole
            // meaning. The old pair (an info "i" and a close "X") said nothing
            // about sending Esc or cycling modes. Both are keystroke buttons, and
            // Esc in particular has no honest icon — an X reads as "close", an
            // arrow as "back" — so the set is worded, not drawn, and the two share
            // one treatment so they read as a pair. Colour carries the identity.
            modeSwitcher.innerHTML = `
                <button id="escapeBtn" class="escape-btn" type="button"
                        title="Send the Esc key" aria-label="Send the Esc key">
                    <span class="fab-key">ESC</span>
                </button>
                <button id="modeSwitcherBtn" class="mode-switcher-btn" type="button"
                        title="Cycle permission mode (Shift+Tab)" aria-label="Cycle permission mode (Shift+Tab)">
                    <span class="fab-key">MODE</span>
                </button>
                <button id="rightBtn" class="right-btn" type="button"
                        title="Send the Right arrow key"
                        aria-label="Send the Right arrow key">
                    <span class="fab-key fab-key-glyph">\u2192</span>
                </button>
                <button id="reloadBtn" class="reload-btn" type="button"
                        title="Reload the page" aria-label="Reload the page">
                    <span class="fab-key fab-key-glyph">\u21bb</span>
                </button>
            `;
            document.body.appendChild(modeSwitcher);
            this._fabPos = this.loadFabPosition();
            this._fabManual = !!this._fabPos;
            this.enableFabDrag(modeSwitcher);
            this.positionModeSwitcher();
            
            // Add event listener for mode switcher
            document.getElementById('modeSwitcherBtn').addEventListener('click', () => {
                this.switchMode();
            });
            
            // Add event listener for escape button
            document.getElementById('escapeBtn').addEventListener('click', () => {
                this.sendEscape();
            });

            // Add event listener for the newline button
            document.getElementById('rightBtn').addEventListener('click', () => {
                this.sendRightArrow();
            });

            // Add event listener for the reload button
            document.getElementById('reloadBtn').addEventListener('click', () => {
                this.reloadPage();
            });
        }
    }
    
    // Park the button stack directly above Claude's input box rather than on top
    // of it, leaving the same gap between the two buttons and between the lower
    // button and the box's top rule. The box is terminal CONTENT, not DOM, so its
    // position can't be hard-coded — it moves with the font size, the row count
    // and the soft keyboard — and has to be measured from the buffer each time
    // the terminal reflows.
    positionModeSwitcher() {
        const sw = document.getElementById('modeSwitcher');
        if (!sw) return;
        // A dragged position wins. This runs on every viewport change and after
        // output, so without bailing out first it would pull the buttons back
        // from wherever the user just put them. Re-apply rather than plain
        // return, so a rotation still lands them somewhere on screen.
        if (this._fabManual) { this.applyFabPosition(); return; }
        const term = this.terminal;
        if (!term || !term.element || !term.rows) return;
        const rect = term.element.getBoundingClientRect();
        if (!rect.height) return;
        const rowH = rect.height / term.rows;
        const buf = term.buffer.active;

        // Claude fences its input box with two horizontal rules and puts the
        // status line under it. The topmost rule in the last dozen rows marks the
        // top of everything we must stay clear of.
        let boxTop = null;
        for (let y = term.rows - 1, scanned = 0; y >= 0 && scanned < 12; y--, scanned++) {
            const line = buf.getLine(buf.viewportY + y);
            if (line && line.translateToString(true).trim().startsWith('─')) boxTop = y;
        }
        // No box on screen (Claude not started, or a plain shell): still keep off
        // the last two rows so the prompt is never covered.
        const rowsToClear = term.rows - (boxTop === null ? term.rows - 2 : boxTop);
        const cs = getComputedStyle(sw);
        const gap = parseFloat(cs.rowGap) || parseFloat(cs.gap) || 10;
        const belowTerminal = Math.max(0, window.innerHeight - rect.bottom);
        sw.style.bottom = Math.round(belowTerminal + rowsToClear * rowH + gap) + 'px';
        // The stack follows the input box; a split pane's jump button avoids it.
        this.reclearPaneJumps();
    }

    // Where the buttons are allowed to sit. Measured, not assumed: the tab bar
    // can grow with many sessions, and the bottom inset is the home-indicator
    // strip, published as --safe-bottom by the stylesheet.
    fabViewport(sw) {
        const bar = document.querySelector('.session-tabs-bar');
        const barBottom = bar ? bar.getBoundingClientRect().bottom : 0;
        const safe = parseFloat(getComputedStyle(document.documentElement)
            .getPropertyValue('--safe-bottom')) || 0;
        return {
            viewportHeight: window.innerHeight,
            fabHeight: sw.offsetHeight || 122,
            topInset: Math.max(0, barBottom) + 8,
            bottomInset: safe + 8
        };
    }

    // Global, not per session: this is which hand you hold the phone in, not a
    // property of the project you happen to be looking at.
    loadFabPosition() {
        try { return FAB.normalize(JSON.parse(localStorage.getItem('cc-web-fab-position'))); }
        catch (_) { return null; }
    }

    saveFabPosition() {
        try { localStorage.setItem('cc-web-fab-position', JSON.stringify(this._fabPos)); }
        catch (_) { /* private mode / quota; the position just will not persist */ }
    }

    // Back to following Claude's input box. Dragging costs you that silently,
    // so there has to be a way to ask for it back.
    resetFabPosition() {
        this._fabPos = null;
        this._fabManual = false;
        try { localStorage.removeItem('cc-web-fab-position'); } catch (_) {}
        const sw = document.getElementById('modeSwitcher');
        if (sw) { sw.style.top = ''; sw.style.left = ''; sw.style.right = ''; sw.style.bottom = ''; }
        this.positionModeSwitcher();
    }

    applyFabPosition() {
        const sw = document.getElementById('modeSwitcher');
        if (!sw || !this._fabPos) return;
        const v = this.fabViewport(sw);
        sw.style.top = FAB.topFromRatio(this._fabPos.yRatio, v) + 'px';
        sw.style.bottom = 'auto';
        // One side is always `auto`; leaving both set would pin the width.
        if (this._fabPos.side === 'left') { sw.style.left = '20px'; sw.style.right = 'auto'; }
        else { sw.style.right = '20px'; sw.style.left = 'auto'; }
        this.reclearPaneJumps();
    }

    // Drag the pair as a unit. Pointer Events cover touch and mouse with one
    // set of handlers, and pointer capture means a fast finger that leaves the
    // button still delivers its moves here instead of dropping the drag.
    enableFabDrag(sw) {
        let startX = 0, startY = 0, startTop = 0, id = null, dragging = false;

        sw.addEventListener('pointerdown', (e) => {
            if (e.button != null && e.button > 0) return;
            const r = sw.getBoundingClientRect();
            id = e.pointerId; startX = e.clientX; startY = e.clientY; startTop = r.top;
            dragging = false;
            // No pointer capture yet. Capturing here sent the pointerup — and so
            // the click — to this container instead of the button under the
            // pointer, so a plain press of ESC / MODE / the arrow never reached
            // its handler (measured with a mouse: pointerdown on #escapeBtn, then
            // nothing). Capture starts with the drag, below.
        });

        sw.addEventListener('pointermove', (e) => {
            if (id === null || e.pointerId !== id) return;
            const dx = e.clientX - startX, dy = e.clientY - startY;
            // Fingers wobble on a plain tap; below the threshold this is still a
            // press of ESC or MODE, not a move.
            if (!dragging && Math.hypot(dx, dy) < FAB.DRAG_THRESHOLD_PX) return;
            if (!dragging) {
                dragging = true;
                sw.classList.add('fab-dragging');
                // Now it is a drag: keep the moves coming even off the stack.
                try { sw.setPointerCapture(id); } catch (_) {}
            }
            e.preventDefault();
            const v = this.fabViewport(sw);
            const r = sw.getBoundingClientRect();
            sw.style.top = FAB.clampTop(startTop + dy, v) + 'px';
            sw.style.bottom = 'auto';
            // Horizontal follows the finger while dragging and snaps on release,
            // so the stack never comes to rest floating mid-screen.
            const left = Math.min(window.innerWidth - r.width - 4,
                                  Math.max(4, e.clientX - r.width / 2));
            sw.style.left = Math.round(left) + 'px';
            sw.style.right = 'auto';
        });

        const end = (e) => {
            if (id === null || (e && e.pointerId !== id)) return;
            try { sw.releasePointerCapture(id); } catch (_) {}
            id = null;
            if (!dragging) return;
            dragging = false;
            sw.classList.remove('fab-dragging');
            const r = sw.getBoundingClientRect();
            const v = this.fabViewport(sw);
            this._fabPos = {
                side: FAB.snapSide(r.left + r.width / 2, window.innerWidth,
                                   this._fabPos ? this._fabPos.side : 'right'),
                yRatio: FAB.ratioFromTop(FAB.clampTop(r.top, v), v)
            };
            this._fabManual = true;
            this.saveFabPosition();
            this.applyFabPosition();
            // The pointerup that ends a drag is followed by a click. Swallow
            // exactly one, or letting go over ESC would also send Esc.
            const swallow = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
            sw.addEventListener('click', swallow, { capture: true, once: true });
            setTimeout(() => sw.removeEventListener('click', swallow, { capture: true }), 300);
        };
        sw.addEventListener('pointerup', end);
        sw.addEventListener('pointercancel', end);
    }

    // The Right arrow key, for phones whose soft keyboard's own arrow is broken
    // (it took the place of the line-break key). Claude uses it to move the
    // cursor and to take an autocomplete suggestion. Sent the way xterm itself
    // sends it: ESC O C when the program has switched the terminal to
    // application cursor keys (DECCKM), ESC [ C otherwise — a program in the
    // other mode would not read it as an arrow.
    sendRightArrow() {
        const term = this.currentTerminal();
        const appKeys = !!(term && term.modes && term.modes.applicationCursorKeysMode);
        this.sendInput(appKeys ? '\x1bOC' : '\x1b[C');

        const btn = document.getElementById('rightBtn');
        if (btn) {
            btn.classList.add('pressed');
            setTimeout(() => {
                btn.classList.remove('pressed');
            }, 200);
        }
    }

    // A page reload, like the browser's own refresh button — which a phone
    // (and a PWA added to the home screen) does not have. The symptom it
    // exists for: after a dropped network the active tab's own socket is
    // dead and only rejoins on a tab switch (see joinSession), so typing
    // goes nowhere. A reload reconnects every socket and replays the
    // server's buffer; the PTY keeps running server-side, so nothing is
    // lost. The glyph is U+21BB — what a browser's reload key cap shows,
    // the same reasoning that put U+2192 on the arrow key.
    reloadPage() {
        const btn = document.getElementById('reloadBtn');
        if (btn) {
            btn.classList.add('pressed');
            setTimeout(() => {
                btn.classList.remove('pressed');
            }, 200);
        }
        location.reload();
    }

    sendEscape() {
        // Send ESC (ASCII 27) to the terminal on screen - the focused pane
        // when split.
        this.sendInput('\x1b');
        // A click moves focus to the button, so the next keystroke would go
        // nowhere. Hand it back to the terminal on a desktop; not on a phone,
        // where focusing the terminal raises the soft keyboard.
        const term = this.currentTerminal();
        if (!this.isMobile && term) term.focus();
        
        // Add visual feedback
        const btn = document.getElementById('escapeBtn');
        if (btn) {
            btn.classList.add('pressed');
            setTimeout(() => {
                btn.classList.remove('pressed');
            }, 200);
        }
    }
    
    // Send Shift+Tab, which is what cycles Claude's permission mode. The old
    // private chat/code/plan counter went stale because nothing kept it in
    // step with Claude (whose cycle isn't those three anyway); the session
    // statusbar owns that tracking now, seeded from the session's launch
    // option and advanced by every ESC[Z this page sends (this button and the
    // keyboard both land there).
    switchMode() {
        const btn = document.getElementById('modeSwitcherBtn');

        // The tracked, guarded path (session-statusbar.js): sends exactly the
        // ESC[Z presses the cycle needs, keeps the tracked mode in step, and
        // refuses when a prompt is on screen — a blind Shift+Tab there would
        // approve the plan. Without the statusbar (older page, missing file)
        // the bare keystroke still goes out, unchanged.
        if (this.sessionStatusbar) {
            this.sessionStatusbar.advanceMode();
        } else {
            this.sendInput('\x1b[Z');
        }
        
        // Add visual feedback
        if (btn) {
            btn.classList.add('switching');
            setTimeout(() => {
                btn.classList.remove('switching');
            }, 300);
        }
    }

    // One terminal per open tab, kept alive in the background.
    //
    // Switching tabs used to run joinSession(), which reset the terminal and
    // replayed the server's buffer — throwing away the thousands of lines of
    // scrollback the browser had already built. That is why history vanished the
    // moment you came back to a tab, and why it could not be replayed back: the
    // server keeps a rolling window of raw chunks, and most of those chunks are
    // Claude's in-place repaint frames (measured: 500 chunks, only 136 of them
    // distinct, reconstructing to 39 lines).
    //
    // So the browser keeps what it has. Each session owns a terminal and its own
    // socket — the shape splits.js has used per pane since it was written, so the
    // server already handles several clients on different sessions — and
    // switching tabs is only a question of which one is visible. A background
    // view stays connected, so its scrollback keeps growing while you are away.
    //
    // `this.terminal`, `this.fitAddon` and `this.socket` keep meaning "the one on
    // screen"; every other use of them in this file is unchanged.
    setupTerminal() {
        // Backpressure watermarks. Shared thresholds, per-view counters: when a
        // view's unrendered backlog passes HIGH we ask ITS pty to pause, and
        // resume below LOW. (These lived inside the old single-terminal setup.)
        this._flowHigh = 128 * 1024;
        this._flowLow = 16 * 1024;

        this.views = new Map();          // sessionId -> view
        this.idleView = this.buildView(null);   // before any session is open
        this.adoptView(this.idleView);
        // Paste / drop images into the terminal. Bound to the host element, which
        // outlives individual views, so it is wired once.
        this.setupImagePaste();
    }

    // Point the app at a view. Everything downstream reads these three.
    adoptView(view) {
        this.activeView = view;
        this.terminal = view.terminal;
        this.fitAddon = view.fitAddon;
        this.socket = view.socket;
    }

    // Entering a split (splits.js createSplit). The view on screen becomes an
    // ordinary background view: it keeps its socket and keeps filling, so
    // closing the split shows it again with its scrollback (switchToTab ->
    // showSession); it withdraws its size vote so the pane's size wins; and it
    // stops being "active", so its stop / exit / join no longer take over a
    // screen it is not on. The idle view stands in until the split closes.
    // This replaced leaveSession(), whose session_left nulled
    // currentClaudeSessionId and cleared the terminal, and whose counterpart on
    // close, joinSession(), re-joined on whatever socket was current - which put
    // tab A's terminal on session B when B's pane had focus.
    parkActiveView() {
        const view = this.activeView;
        if (!view || view === this.idleView) return;
        this.sendOn(view, { type: 'detach_size' });
        view.el.classList.remove('active');
        this.adoptView(this.idleView);
    }

    // Where a keystroke the page sends on its own (toolbar Esc / Shift+Tab / ->,
    // an uploaded image's path, the plan dialog's answer) goes. For a given
    // session: the split pane showing it, else its view. With none: the focused
    // pane while split, else the view on screen. These used this.socket, which
    // during a split belongs to no session - so they did nothing.
    inputSocket(sessionId = null) {
        const split = this.splitContainer;
        const panes = (split && split.enabled) ? split.splits : [];
        if (sessionId) {
            const pane = panes.find(s => s.sessionId === sessionId && s.socket);
            if (pane) return pane.socket;
            const view = this.views.get(sessionId);
            if (view) return view.socket;
            // No view of its own (the legacy no-tabs path): the socket on
            // screen, but only when that is the same session.
            return (!panes.length && sessionId === this.currentClaudeSessionId) ? this.socket : null;
        }
        if (panes.length) {
            const pane = panes[split.activeSplitIndex];
            return pane ? pane.socket : null;
        }
        return this.socket;
    }

    // false when there was nowhere to send it — callers say so.
    sendInput(data, sessionId = null) {
        return this.sendOnSocket(this.inputSocket(sessionId), { type: 'input', data });
    }

    // The one place a message goes out on a given socket.
    sendOnSocket(sock, data) {
        if (!sock || sock.readyState !== WebSocket.OPEN) return false;
        sock.send(JSON.stringify(data));
        return true;
    }

    // Tear down a closed tab's view: its socket, its xterm, its element. A view
    // lives as long as its tab (openViewSocket), and nothing ended it: every
    // closed tab left an xterm and a joined socket behind until reload. That
    // socket was still in the session when the close deleted it, so the server's
    // session_deleted landed here and raised "Connection Error — Session has
    // been deleted" in the very browser that had just closed the tab.
    // The turn rails: full buffer scans on a turn's end, a join, and the
    // interval; cheap repositioning between.
    refreshTurnRails(sessionId = null, force = false) {
        for (const [sid, view] of this.views) {
            if (sessionId && sid !== sessionId) continue;
            const rail = view.turnRail;
            if (!rail) continue;
            if (force) rail.refresh();
            else rail.reposition();
        }
    }

    disposeView(sessionId) {
        const view = this.views.get(sessionId);
        if (!view) return;
        this.views.delete(sessionId);
        if (view.turnRail) view.turnRail.dispose();
        if (view.socket) {
            view.socket.onmessage = view.socket.onclose = view.socket.onerror = null;
            try { view.socket.close(); } catch (_) {}
        }
        if (this.activeView === view) {
            // The tab manager switches to the next tab right after; until then
            // (and for good, if this was the last tab) the idle view stands in.
            this.idleView.el.classList.add('active');
            this.adoptView(this.idleView);
            this.currentClaudeSessionId = null;
        }
        try { view.terminal.dispose(); } catch (_) {}
        view.el.remove();
    }

    // The host that all view elements live inside. `#terminal` used to BE the
    // terminal; it is now the container holding one div per view.
    terminalHost() {
        return document.getElementById('terminal');
    }

    buildView(sessionId) {
        const host = this.terminalHost();
        const el = document.createElement('div');
        el.className = 'terminal-view';
        el.dataset.sessionId = sessionId || '';
        host.appendChild(el);

        const view = {
            sessionId,
            el,
            socket: null,
            // Per-view write batching and backpressure. These used to be app-level
            // singletons; a background view rendering its own stream needs its own,
            // or two sessions would share one queue and interleave.
            writeQueue: [],
            writeScheduled: false,
            pendingBytes: 0,
            flowPaused: false,
            joined: false
        };

        // Adjust font size for mobile devices
        const isMobile = this.detectMobile();
        const fontSize = isMobile ? 12 : 14;

        const term = new Terminal({
            fontSize: fontSize,
            fontFamily: 'JetBrains Mono, Fira Code, Monaco, Consolas, monospace',
            // Theme-aware palette (light/dark) from splits.js:getTerminalTheme(),
            // which loads before app.js. Selects by the `data-theme` attribute set
            // synchronously in <head>, so the terminal matches the UI theme. The
            // dark palette is identical to the original hardcoded one.
            theme: getTerminalTheme(),
            // Paired with the palette on purpose — see applyTerminalPalette in
            // splits.js. Light mode needs it because Claude uses ANSI 7 as both a
            // hairline colour and a band background.
            minimumContrastRatio: getTerminalContrast(),
            allowProposedApi: true,
            scrollback: 50000,
            rightClickSelectsWord: false,
            allowTransparency: true,
            // Treat Option/Alt as Meta so Claude Code's Option shortcuts (e.g.
            // Option+P to switch models) reach the CLI instead of being eaten.
            macOptionIsMeta: true,
            // Blink the cursor like a native terminal.
            cursorBlink: true,
            // Native-terminal scroll feel: animate wheel scrolls on desktop.
            // On mobile keep it instant (0) — the touch handler drives scrolling
            // itself with its own inertia, and animating each step there makes the
            // viewport lag behind the finger. Desktop value is user-configurable
            // via Settings (0 = instant / no damping).
            smoothScrollDuration: isMobile ? 0 : this.loadSettings(sessionId).smoothScrollDuration,
            fastScrollModifier: 'shift',
            fastScrollSensitivity: 5,
            // Disable focus tracking to prevent ^[[I and ^[[O sequences
            windowOptions: {
                reportFocus: false
            },
            // Links Claude prints as OSC 8 hyperlinks (FORCE_HYPERLINK, see
            // claude-bridge.js). Replaces xterm's default, which asks "This link
            // could potentially be dangerous" and will not open file: at all.
            linkHandler: {
                allowNonHttpProtocols: true,
                activate: (e, uri) => this.openTerminalLink(uri, view.sessionId || this.currentClaudeSessionId)
            }
        });
        view.terminal = term;

        // The turn rail rides this view's right edge (turn-rail.js): one tick
        // per question, click to jump. Refresh is driven from
        // refreshTurnRails() — output activity, joins, and a turn's Stop.
        if (window.TurnRail) new window.TurnRail(view, this);

        view.fitAddon = new FitAddon.FitAddon();
        term.loadAddon(view.fitAddon);
        term.loadAddon(new WebLinksAddon.WebLinksAddon());

        // Activate Unicode v11 width tables so emoji and box-drawing characters
        // measure the same width the native terminal gives them — otherwise
        // Claude Code's framed UI drifts out of alignment.
        try {
            if (window.Unicode11Addon) {
                term.loadAddon(new Unicode11Addon.Unicode11Addon());
                term.unicode.activeVersion = '11';
            }
        } catch (e) {
            console.warn('Unicode11 addon unavailable:', e);
        }

        term.open(el);

        // Make plan-file paths in output clickable (open the .md in a new tab).
        registerPlanLinks(term, () => view.sessionId || this.currentClaudeSessionId);

        // Renderer (must load after open()). Prefer WebGL — it's markedly faster
        // than canvas/DOM under Claude Code's heavy full-screen repaints, which is
        // what keeps the terminal responsive when a lot is streaming. Fall back to
        // canvas, then the built-in DOM renderer. If the GPU drops the WebGL
        // context mid-session, dispose it and fall back so the terminal keeps
        // rendering instead of freezing.
        view.renderer = 'dom';
        const loadCanvasRenderer = () => {
            try {
                if (window.CanvasAddon) {
                    term.loadAddon(new CanvasAddon.CanvasAddon());
                    view.renderer = 'canvas';
                }
            } catch (e) {
                console.warn('Canvas renderer unavailable, using DOM renderer:', e);
            }
        };
        try {
            if (window.WebglAddon) {
                const webgl = new WebglAddon.WebglAddon();
                webgl.onContextLoss(() => {
                    console.warn('WebGL context lost — falling back to canvas renderer');
                    try { webgl.dispose(); } catch (_) {}
                    view.renderer = 'dom';
                    loadCanvasRenderer();
                });
                term.loadAddon(webgl);
                view.renderer = 'webgl';
            } else {
                loadCanvasRenderer();
            }
        } catch (e) {
            console.warn('WebGL renderer unavailable, falling back to canvas:', e);
            loadCanvasRenderer();
        }
        this.activeRenderer = view.renderer;
        console.log('[terminal] renderer:', view.renderer, 'for', sessionId || '(idle)');

        // Enable copy-to-clipboard from the terminal. xterm swallows key events,
        // so without this Ctrl+C over a selection is sent as SIGINT and text can
        // never be copied. Convention: copy when there is a selection, otherwise
        // let Ctrl+C fall through as an interrupt.
        term.attachCustomKeyEventHandler((e) => {
            if (e.type !== 'keydown') return true;

            // Shift+Enter / Option(Alt)+Enter → insert a newline instead of
            // submitting. xterm.js can't distinguish these from plain Enter (all
            // send \r) because it lacks the Kitty keyboard protocol. Claude Code
            // maps LF (\n, i.e. Ctrl+J) to "newline" in EVERY terminal with no
            // setup, so we send that directly — no protocol negotiation needed.
            if (e.key === 'Enter' && (e.shiftKey || e.altKey) && !e.ctrlKey && !e.metaKey) {
                e.preventDefault();
                this.sendOn(view, { type: 'input', data: '\n' });
                return false; // handled — do not let xterm send \r (submit)
            }
            // Ctrl+Enter → "send now" (Claude Code 2.1.275+): interrupt the turn
            // and send the queued messages. xterm sends plain \r for it, so it
            // would just submit; Ctrl+X Ctrl+S is the same action in every
            // terminal (measured on 2.1.278 in a real pty).
            if (e.key === 'Enter' && e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey) {
                e.preventDefault();
                this.sendOn(view, { type: 'input', data: '\x18\x13' });
                return false;
            }

            const key = (e.key || '').toLowerCase();
            if (key === 'c' && (e.ctrlKey || e.metaKey)) {
                const selection = term.getSelection();
                if (selection) {
                    this.copyToClipboard(selection);
                    term.clearSelection();
                    return false; // handled — do not forward to the shell
                }
            }
            return true;
        });

        // Handle OSC 52 clipboard writes. Programs running in the terminal (e.g.
        // Claude Code) copy by emitting `ESC ] 52 ; c ; <base64> ST`. xterm does
        // not act on this by default, so the copy silently failed in the browser.
        // Decode it and write to the real clipboard (with our HTTP fallback).
        term.parser.registerOscHandler(52, (payload) => this.handleOsc52(payload));

        // Mobile touch scrolling. Programs like Claude Code enable mouse tracking
        // (the terminal gets the `enable-mouse-events` class), which routes touch
        // drags to the app as mouse events instead of scrolling the viewport — so
        // swiping does nothing on a phone. Translate vertical swipes into terminal
        // scrolls. Mobile-only: on desktop this handler is never attached, so wheel
        // scrolling and selection are completely unaffected.
        if (this.isMobile) {
            this.setupMobileTouchScroll(el, term);
        }

        // Keystrokes go to THIS view's session, not to whatever is on screen —
        // they can only come from the focused terminal anyway, and routing them
        // through the view keeps a split/background terminal honest.
        term.onData((data) => {
            const filteredData = data.replace(/\x1b\[\[?[IO]/g, '');
            // Shift+Tab leaves xterm as ESC[Z: the keyboard just cycled
            // Claude's permission mode, so the statusbar's tracked mode moves
            // too. The statusbar's own sends go through sendInput, not onData,
            // so they never double-count.
            if (filteredData === '\x1b[Z' && this.sessionStatusbar) this.sessionStatusbar.advanceMode();
            if (filteredData) this.sendOn(view, { type: 'input', data: filteredData });
        });

        // Scrolled away from the newest output? The jump button says so and
        // brings you back. onScroll covers scrolling; onRender covers new
        // output arriving while you read further up (the distance to the
        // bottom grows without the viewport moving).
        term.onScroll(() => this.updateScrollBottom(term));
        term.onRender(() => this.updateScrollBottom(term));

        // The input box moves as content reflows, so re-park the mobile buttons
        // on render — coalesced to one measurement per frame. Only the visible
        // view drives it; a background render must not move the buttons.
        if (this.isMobile) {
            term.onRender(() => {
                if (this.activeView !== view) return;
                if (this._fabPlaceScheduled) return;
                this._fabPlaceScheduled = requestAnimationFrame(() => {
                    this._fabPlaceScheduled = null;
                    this.positionModeSwitcher();
                });
            });
        }

        // Only the visible view reports its size. A hidden view's size would still
        // count towards the pty's negotiated minimum (effectivePtySize), so a
        // stale one would pin the pty smaller than the window — see showSession,
        // which withdraws the vote on the way out.
        term.onResize(({ cols, rows }) => {
            if (this.activeView !== view) return;
            this.sendOn(view, { type: 'resize', cols, rows });
        });

        // Terminal bell parity. A native terminal rings on BEL (0x07); Claude
        // Code emits it (e.g. on completion when the terminal bell channel is on).
        // Surface it as a short beep, and a desktop notification if the tab is
        // in the background — so a long task can finish while you work elsewhere.
        // A background session's bell still rings: that is the point of it.
        term.onBell(() => this.handleBell(view.sessionId));

        // Terminal title parity. Claude Code sets the terminal title (OSC 0/2) to
        // reflect its state; a native terminal shows it in the window/tab. Mirror
        // it to the browser tab so the status is visible even when backgrounded.
        // Strip Claude's leading animated spinner glyph (✳ ✶ ✻ ✽ ● …) and any
        // other leading symbol decoration — next to the favicon it looks like a
        // second tab icon. Keep only the actual title text.
        //
        // The same title says whether Claude is working (◐/◑ in front, see
        // claude-title.js) — for EVERY view, a background tab included: seeing
        // that another tab is still busy, or has finished, is the point.
        term.onTitleChange((title) => {
            const { working, topic } = ClaudeTitle.claudeTitleState(title);
            if (view.sessionId && this.sessionTabManager) {
                this.sessionTabManager.setTabWorking(view.sessionId, working, topic);
            }
            if (this.activeView !== view) return;   // a background session must not rename the browser tab
            if (topic) {
                this.pageTopic = topic;
                this.updatePageTitle();
            }
        });

        return view;
    }

    // A hyperlink Claude printed was clicked (terminal-links.js decides where
    // it may go): a web page in a new tab, a plan file where its plain-text
    // path would open it, any other file in the explorer's preview. Anything
    // else is ignored.
    openTerminalLink(uri, sessionId) {
        const target = TerminalLinks.terminalLinkTarget(uri);
        if (!target) return;
        if (target.kind === 'web') window.open(target.url, '_blank', 'noopener');
        else if (target.kind === 'plan') window.open(planUrl(target.path, sessionId), '_blank', 'noopener');
        else if (window.fileExplorer) window.fileExplorer.openFile(target.path);
    }

    // The terminal the jump button acts on: the focused split pane, else the
    // visible view's terminal.
    currentTerminal() {
        const split = this.splitContainer;
        if (split && split.enabled) {
            const pane = split.splits.find(s => s.isActive) || split.splits[0];
            if (pane && pane.terminal) return pane.terminal;
        }
        return this.activeView && this.activeView.terminal;
    }

    // Show the jump button while `term` (when it is the one on screen) is
    // scrolled up, hide it at the bottom. Called on every scroll and render,
    // so it only touches the DOM when the answer changes.
    updateScrollBottom(term) {
        const btn = document.getElementById('scrollBottomBtn');
        if (!btn) return;
        // Split: every pane has its own button (splits.js updateJump); the
        // page-wide one stays out of it.
        const split = this.splitContainer;
        if (split && split.enabled) {
            if (!btn.hasAttribute('hidden')) btn.toggleAttribute('hidden', true);
            return;
        }
        if (term !== this.currentTerminal()) return;
        const buf = term.buffer && term.buffer.active;
        const away = !!buf && buf.baseY - buf.viewportY > 0;
        const shown = !btn.hasAttribute('hidden');
        if (away === shown) return;            // already right, leave the DOM alone
        if (away) this.keepScrollBottomClear(btn);
        btn.toggleAttribute('hidden', !away);
    }

    // The PWA "Install App" button owns the same corner while the browser
    // offers it (measured: 129x43 at right/bottom 20). Sit above it when it is
    // there, and back in the corner when it is not.
    keepScrollBottomClear(btn) {
        // Not offsetParent: it is null for every fixed-position element, which
        // the install button is — the check has to be its actual size.
        const install = document.getElementById('installBtn');
        const box = install ? install.getBoundingClientRect() : null;
        const up = box && box.height > 0 && box.width > 0;
        btn.style.bottom = up ? `${Math.round(window.innerHeight - box.top + 12)}px` : '';
    }

    // A split pane's jump button (splits.js) sits in its pane's bottom-right
    // corner. The PWA install button and the floating ESC/MODE/-> stack are
    // fixed to the page and can land on it - the right or bottom pane always
    // shares the page's corner, and the stack can be dragged anywhere. Lift
    // the button above whichever it meets, never out of its pane (which clips).
    keepPaneJumpClear(btn, pane) {
        btn.style.bottom = '';
        if (!pane || btn.hasAttribute('hidden')) return;
        const p = pane.getBoundingClientRect();
        const b = btn.getBoundingClientRect();
        if (!b.width || !p.height) return;
        let bottom = p.bottom - b.bottom;           // the CSS offset, in px
        const base = bottom;
        for (const id of ['installBtn', 'modeSwitcher']) {
            const el = document.getElementById(id);
            const o = el && el.getBoundingClientRect();
            if (!o || !o.width || !o.height) continue;
            const boxBottom = p.bottom - bottom;
            const boxTop = boxBottom - b.height;
            if (o.left < b.right && o.right > b.left && o.top < boxBottom && o.bottom > boxTop) {
                bottom = p.bottom - o.top + 8;
            }
        }
        if (bottom === base) return;
        bottom = Math.min(bottom, p.height - b.height - 8);
        btn.style.bottom = `${Math.round(bottom)}px`;
    }

    // Something that a pane's jump button avoids moved or resized (the stack
    // was dragged, the install button came or went, a pane changed size).
    reclearPaneJumps() {
        const split = this.splitContainer;
        if (!split || !split.enabled) return;
        split.splits.forEach((s) => {
            if (s.jumpBtn && !s.jumpBtn.hasAttribute('hidden')) this.keepPaneJumpClear(s.jumpBtn, s.container);
        });
    }

    // The terminal on screen changed (tab switch, split focus, split closed):
    // ask the new one where it is.
    refreshScrollBottom() {
        const btn = document.getElementById('scrollBottomBtn');
        const split = this.splitContainer;
        if (split && split.enabled) {
            if (btn) btn.toggleAttribute('hidden', true);
            split.splits.forEach(s => { if (s.updateJump) s.updateJump(); });
            return;
        }
        const term = this.currentTerminal();
        if (!term) { if (btn) btn.toggleAttribute('hidden', true); return; }
        this.updateScrollBottom(term);
    }

    // Back to the newest screen, and give the terminal the keyboard again.
    scrollToLatest() {
        const term = this.currentTerminal();
        if (!term) return;
        try { term.scrollToBottom(); } catch (_) { /* disposed — ignore */ }
        try { term.focus(); } catch (_) {}
        this.updateScrollBottom(term);
    }

    // Ring the terminal bell: a short WebAudio blip plus, when the tab is hidden,
    // a browser notification. Best-effort — silently ignores unsupported browsers
    // or denied permissions.
    // The browser tab's title: the active session's topic, with ✓ in front
    // while the page is hidden and a tab has finished (see setTabDone), so
    // the finished answer shows in the browser's own tab strip.
    updatePageTitle() {
        const done = document.hidden && document.querySelector('.session-tab[data-done]');
        const next = (done ? '✓ ' : '') + this.pageTopic;
        if (document.title !== next) document.title = next;
    }

    // A short WebAudio blip at `freq` Hz. Shared by the bell and the plan
    // modal. Best-effort: silent where audio is unsupported or not yet
    // allowed (before the first user interaction).
    playBeep(freq) {
        try {
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (Ctx) {
                this._audioCtx = this._audioCtx || new Ctx();
                const ctx = this._audioCtx;
                const osc = ctx.createOscillator();
                const gain = ctx.createGain();
                osc.type = 'sine';
                osc.frequency.value = freq;
                gain.gain.setValueAtTime(0.0001, ctx.currentTime);
                gain.gain.exponentialRampToValueAtTime(0.2, ctx.currentTime + 0.01);
                gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.18);
                osc.connect(gain).connect(ctx.destination);
                osc.start();
                osc.stop(ctx.currentTime + 0.2);
            }
        } catch (e) { /* audio blocked before first interaction — ignore */ }
    }

    handleBell(sessionId) {
        this.playBeep(880);

        try {
            // Claude rings together with its permission_prompt and idle_prompt
            // notifications (measured on 2.1.278). A tab awaiting approval has
            // just said so with its own notification at the same moment: ring,
            // but do not notify twice. A finished (✓) tab still gets this one —
            // the idle_prompt bell a minute after the answer is a reminder, not
            // a duplicate. The tag lets a later notification for the same
            // session replace this one rather than stack.
            const tab = this.sessionTabManager && this.sessionTabManager.tabs.get(sessionId);
            const told = tab && tab.hasAttribute('data-awaiting');
            if (document.hidden && !told && 'Notification' in window) {
                if (Notification.permission === 'granted') {
                    new Notification(`${this.getAlias()} needs your attention`, { tag: sessionId });
                } else if (Notification.permission !== 'denied') {
                    Notification.requestPermission();
                }
            }
        } catch (e) { /* notifications unsupported — ignore */ }
    }

    // Wire paste (Ctrl/Cmd+V) and drag-drop of image files onto the terminal.
    // Works in plain-HTTP contexts because it reads the DOM paste/drop events
    // (clipboardData / dataTransfer), not navigator.clipboard.
    setupImagePaste() {
        const jump = document.getElementById('scrollBottomBtn');
        if (jump) jump.addEventListener('click', () => this.scrollToLatest());

        const termEl = document.getElementById('terminal');
        const containerEl = document.getElementById('terminalContainer');
        if (!termEl) return;
        this.wireImageInput(termEl, containerEl);
    }

    // Paste / drop images on a terminal host. sessionOf(target) names the
    // session the event landed in (a split pane); without it, the current one.
    // Shared by the main terminal and the split container, which had none - a
    // pasted screenshot in a pane went nowhere.
    wireImageInput(termEl, containerEl, sessionOf = null) {
        // sessionOf: undefined = not in a pane (use the current session),
        // null = an empty pane (no session to take it).
        const sidFor = (e) => {
            const sid = sessionOf ? sessionOf(e.target) : undefined;
            return sid === undefined ? this.currentClaudeSessionId : sid;
        };
        termEl.addEventListener('paste', (e) => {
            const items = e.clipboardData && e.clipboardData.items;
            if (!items) return;
            const images = [];
            for (const item of items) {
                if (item.kind === 'file' && item.type.startsWith('image/')) {
                    const file = item.getAsFile();
                    if (file) images.push(file);
                }
            }
            if (images.length === 0) return; // plain text paste — leave to xterm
            e.preventDefault();
            const sid = sidFor(e);
            images.forEach((f) => this.uploadAndInsertImage(f, sid));
        });

        if (containerEl) {
            // Allow dropping files here (default would navigate the page). Only
            // take over the gesture when the drag actually carries files, so the
            // tab→split drag handler in splits.js is left untouched.
            containerEl.addEventListener('dragover', (e) => {
                if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) {
                    e.preventDefault();
                }
            });
            containerEl.addEventListener('drop', (e) => {
                const files = e.dataTransfer && e.dataTransfer.files;
                const images = files ? Array.from(files).filter((f) => f.type.startsWith('image/')) : [];
                if (images.length === 0) return; // not an image drop — let other handlers run
                e.preventDefault();
                const sid = sidFor(e);
                images.forEach((f) => this.uploadAndInsertImage(f, sid));
            });
        }
    }

    // Upload one image file to the server and, on success, inject its saved
    // path into the terminal input so Claude Code picks it up as an image.
    // The session is fixed when the image arrives, not after the upload: focus
    // can move to the other pane while it is in flight.
    async uploadAndInsertImage(file, sessionId = this.currentClaudeSessionId) {
        if (!sessionId) {
            this.showToast('Start Claude before pasting an image', true);
            return;
        }
        try {
            const res = await this.authFetch(
                `/api/upload-image?sessionId=${encodeURIComponent(sessionId)}`,
                { method: 'POST', body: file, headers: { 'Content-Type': file.type } }
            );
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                this.showToast(data.error || 'Image upload failed', true);
                return;
            }
            // Inject the absolute path (+trailing space) as if typed. No newline:
            // the user adds their prompt and sends it themselves.
            if (this.sendInput(data.path + ' ', sessionId)) this.showToast('Image inserted');
            else this.showToast('Image uploaded, but its task is not connected', true);
        } catch (err) {
            this.showToast('Image upload failed', true);
        }
    }

    // Minimal self-removing toast (bottom-center). Avoids hijacking the terminal
    // with the full-screen error overlay for transient paste feedback.
    // A styled yes/no dialog — window.confirm's job, but in the app's own
    // theme and wording (used for deleting a task or a space: the user asked
    // on 2026-10-26 that deletion always confirm). Resolves true only on the
    // confirm button; cancel, ×, Esc and the backdrop all answer false. If the
    // markup is somehow missing, falls back to window.confirm rather than
    // silently confirming.
    confirmDialog({ title = 'Confirm', body = '', confirmText = 'Confirm', cancelText = 'Cancel', danger = false } = {}) {
        const modal = document.getElementById('confirmModal');
        if (!modal) return Promise.resolve(window.confirm(`${title}\n\n${body}`));
        if (this._confirmResolve) this._confirmResolve(false); // one question at a time; withdraw the older one

        document.getElementById('confirmTitle').textContent = title;
        document.getElementById('confirmBody').textContent = body;
        document.getElementById('confirmCancelBtn').textContent = cancelText;
        const okBtn = document.getElementById('confirmOkBtn');
        okBtn.textContent = confirmText;
        okBtn.classList.toggle('btn-danger', !!danger);
        okBtn.classList.toggle('btn-primary', !danger);

        modal.classList.add('active');
        return new Promise((resolve) => {
            this._confirmResolve = resolve;
            const done = (answer) => {
                modal.classList.remove('active');
                cleanup();
                this._confirmResolve = null;
                resolve(answer);
            };
            const onOk = () => done(true);
            const onCancel = () => done(false);
            const onKey = (e) => { if (e.key === 'Escape') done(false); };
            const onBackdrop = (e) => { if (e.target === modal) done(false); };
            const cleanup = () => {
                okBtn.removeEventListener('click', onOk);
                document.getElementById('confirmCancelBtn').removeEventListener('click', onCancel);
                document.getElementById('confirmCancelX').removeEventListener('click', onCancel);
                document.removeEventListener('keydown', onKey);
                modal.removeEventListener('mousedown', onBackdrop);
            };
            okBtn.addEventListener('click', onOk);
            document.getElementById('confirmCancelBtn').addEventListener('click', onCancel);
            document.getElementById('confirmCancelX').addEventListener('click', onCancel);
            document.addEventListener('keydown', onKey);
            modal.addEventListener('mousedown', onBackdrop);
            okBtn.focus();
        });
    }

    showToast(message, isError = false, ms = 2200) {
        const el = document.createElement('div');
        el.textContent = message;
        el.style.cssText = [
            'position:fixed', 'left:50%', 'bottom:60px', 'transform:translateX(-50%)',
            'z-index:6000', 'padding:8px 14px', 'border-radius:6px', 'font-size:13px',
            'color:#fff', 'pointer-events:none', 'opacity:0', 'transition:opacity 0.2s',
            `background:${isError ? 'rgba(248,81,73,0.95)' : 'rgba(40,167,69,0.95)'}`
        ].join(';');
        document.body.appendChild(el);
        requestAnimationFrame(() => { el.style.opacity = '1'; });
        setTimeout(() => {
            el.style.opacity = '0';
            setTimeout(() => el.remove(), 250);
        }, ms);
    }

    // Translate one-finger vertical swipes into terminal scrolling. Needed on
    // mobile because mouse-tracking mode swallows touch drags. Small movements
    // (taps) pass through untouched so tapping/clicking in the TUI still works.
    setupMobileTouchScroll(termEl, terminal) {
        if (!termEl || !terminal) return;
        let startY = null, lastY = null, lastT = 0, scrolling = false;
        // Where the gesture is on screen. The synthetic wheel has to carry this:
        // a full-screen TUI decides whether (and what) to scroll from the cell the
        // pointer is over, so a fixed point meant we always claimed the top-left
        // corner no matter where the user actually swiped.
        let ptX = 0, ptY = 0;
        let velocity = 0;          // finger speed in px/ms (sign: + = moving down)
        let momentumRAF = null;
        let acc = 0;               // leftover fractional pixels → whole lines
        const THRESHOLD = 8;       // px before a drag counts as a scroll (lets taps through)

        const cellPx = () => {
            const vp = termEl.querySelector('.xterm-viewport');
            const rows = terminal.rows || 24;
            return (vp && vp.clientHeight) ? vp.clientHeight / rows : 18;
        };
        const wheelTarget = () =>
            termEl.querySelector('.xterm-viewport') || termEl.querySelector('.xterm') || termEl;
        const stopMomentum = () => {
            if (momentumRAF) { cancelAnimationFrame(momentumRAF); momentumRAF = null; }
        };

        // Scroll by whole lines; +lines reveals OLDER content. Two cases:
        //  • normal buffer (inline Claude / shell): scroll xterm's own scrollback.
        //  • alternate buffer (Claude fullscreen TUI, mouse tracking on): there is
        //    NO xterm scrollback, so forward mouse-wheel events — xterm encodes
        //    them and the app scrolls its own view. One wheel notch per line.
        const applyScroll = (lines) => {
            if (!lines) return;
            if (terminal.buffer.active.type === 'alternate') {
                const el = wheelTarget();
                const deltaY = lines > 0 ? -120 : 120; // older → wheel up
                // Fall back to the middle of the terminal if we somehow have no
                // touch point — never the corner, which may not be scrollable.
                const box = el.getBoundingClientRect();
                const x = ptX || Math.round(box.left + box.width / 2);
                const y = ptY || Math.round(box.top + box.height / 2);
                for (let i = Math.abs(lines); i > 0; i--) {
                    el.dispatchEvent(new WheelEvent('wheel', {
                        deltaY, deltaMode: 0, clientX: x, clientY: y, bubbles: true, cancelable: true
                    }));
                }
            } else {
                terminal.scrollLines(-lines);
            }
        };
        const flush = () => {
            const cell = cellPx();
            const lines = (acc / cell) | 0; // truncate toward 0
            if (lines !== 0) { applyScroll(lines); acc -= lines * cell; }
        };

        termEl.addEventListener('touchstart', (e) => {
            stopMomentum(); // a new touch halts any ongoing glide (native feel)
            if (e.touches.length === 1) {
                ptX = e.touches[0].clientX; ptY = e.touches[0].clientY;
                startY = lastY = e.touches[0].clientY;
                lastT = performance.now();
                scrolling = false; velocity = 0; acc = 0;
            } else { startY = lastY = null; }
        }, { passive: true });

        termEl.addEventListener('touchmove', (e) => {
            if (e.touches.length !== 1 || lastY === null) return;
            const y = e.touches[0].clientY;
            ptX = e.touches[0].clientX; ptY = y;
            if (!scrolling && Math.abs(y - startY) < THRESHOLD) return;
            scrolling = true;
            const now = performance.now();
            const dy = y - lastY; lastY = y;
            velocity = dy / Math.max(1, now - lastT); // px/ms for inertia
            lastT = now;
            acc += dy; flush();
            e.preventDefault(); // own the gesture: no page rubber-band, no stray app clicks
        }, { passive: false });

        const end = () => {
            const wasScrolling = scrolling;
            const v0 = velocity;
            startY = lastY = null; scrolling = false; velocity = 0;
            // Flick → keep scrolling in that direction with decaying inertia, so a
            // quick swipe reviews a long history instead of needing many drags.
            if (!wasScrolling || Math.abs(v0) < 0.25) { acc = 0; return; }
            let v = v0;              // px/ms
            let last = performance.now();
            const step = () => {
                const now = performance.now();
                const dt = now - last; last = now;
                acc += v * dt; flush();
                v *= Math.pow(0.95, dt / 16);   // ~5% decay per 16ms frame
                momentumRAF = (Math.abs(v) > 0.02) ? requestAnimationFrame(step) : null;
            };
            momentumRAF = requestAnimationFrame(step);
        };
        termEl.addEventListener('touchend', end, { passive: true });
        termEl.addEventListener('touchcancel', () => {
            stopMomentum(); startY = lastY = null; scrolling = false; velocity = 0; acc = 0;
        }, { passive: true });
    }

    // OSC 52 payload is "<selection>;<base64>" e.g. "c;SGVsbG8=". A base64 of
    // "?" is a read/query request, which we don't support. Returns true when
    // handled so xterm doesn't pass the sequence through as visible text.
    handleOsc52(payload) {
        try {
            const sep = payload.indexOf(';');
            if (sep === -1) return true;
            const b64 = payload.slice(sep + 1).trim();
            if (!b64 || b64 === '?') return true; // query/clear — nothing to copy
            const binary = atob(b64);
            // atob yields a Latin1 string; reinterpret bytes as UTF-8 so that
            // multibyte text (e.g. Chinese) is decoded correctly.
            const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
            const text = new TextDecoder('utf-8').decode(bytes);
            this.copyToClipboard(text);
        } catch (_) { /* malformed payload — ignore */ }
        return true;
    }

    // Copy text to the clipboard. Uses the async Clipboard API in a secure
    // context (https/localhost) and falls back to a hidden-textarea +
    // execCommand for plain-HTTP LAN access, where navigator.clipboard is
    // unavailable.
    copyToClipboard(text) {
        if (!text) return;
        if (navigator.clipboard && window.isSecureContext) {
            navigator.clipboard.writeText(text).catch(() => this._legacyCopy(text));
        } else {
            this._legacyCopy(text);
        }
    }

    _legacyCopy(text) {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '-9999px';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); } catch (err) { /* ignore */ }
        document.body.removeChild(ta);
    }

    showSessionSelectionModal() {
        // Create a simple modal to show existing sessions
        const modal = document.createElement('div');
        modal.className = 'session-modal active';
        modal.id = 'sessionSelectionModal';
        modal.innerHTML = `
            <div class="modal-content">
                <div class="modal-header">
                    <h2>Select a Session</h2>
                    <button class="close-btn" id="closeSessionSelection">&times;</button>
                </div>
                <div class="modal-body">
                    <div class="session-list">
                        ${this.claudeSessions.map(session => {
                            const statusIcon = `<span class=\"dot ${session.active ? 'dot-on' : 'dot-idle'}\"></span>`;
                            const clientsText = session.connectedClients === 1 ? '1 client' : `${session.connectedClients} clients`;
                            return `
                                <div class="session-item" data-session-id="${session.id}" style="cursor: pointer; padding: 15px; border: 1px solid #333; border-radius: 5px; margin-bottom: 10px;">
                                    <div class="session-info">
                                        <span class="session-status">${statusIcon}</span>
                                        <div class="session-details">
                                            <div class="session-name">${session.name}</div>
                                            <div class="session-meta">${clientsText} • ${new Date(session.created).toLocaleString()}</div>
                                            ${session.workingDir ? `<div class=\"session-folder\" title=\"${session.workingDir}\"><span class=\"icon\" aria-hidden=\"true\">${window.icons?.folder?.(14) || ''}</span> ${session.workingDir}</div>` : ''}
                                        </div>
                                    </div>
                                </div>
                            `;
                        }).join('')}
                    </div>
                    <div style="margin-top: 20px; text-align: center;">
                        <button class="btn btn-secondary" id="selectSessionNewFolder">Load a New Folder Instead</button>
                    </div>
                </div>
            </div>
        `;
        
        document.body.appendChild(modal);
        
        // Add event listeners
        modal.querySelectorAll('.session-item').forEach(item => {
            item.addEventListener('click', async () => {
                const sessionId = item.dataset.sessionId;
                await this.showSession(sessionId);
                modal.remove();
            });
        });
        
        document.getElementById('closeSessionSelection').addEventListener('click', () => {
            modal.remove();
            this.hideOverlay();
            this.openNewTabDialog();
        });
        
        document.getElementById('selectSessionNewFolder').addEventListener('click', () => {
            modal.remove();
            this.hideOverlay();
            this.openNewTabDialog();
        });
        
        // Close on background click
        modal.addEventListener('click', (e) => {
            if (e.target === modal) {
                modal.remove();
                this.hideOverlay();
                this.openNewTabDialog();
            }
        });
    }
    
    setupUI() {
        const startBtn = document.getElementById('startBtn');
        const dangerousSkipBtn = document.getElementById('dangerousSkipBtn');
        const explorerBtn = document.getElementById('explorerBtn');
        const retryBtn = document.getElementById('retryBtn');
        
        // Mobile menu buttons (keeping for mobile support)
        const closeMenuBtn = document.getElementById('closeMenuBtn');
        const settingsBtnMobile = document.getElementById('settingsBtnMobile');
        
        if (startBtn) startBtn.addEventListener('click', () => this.startClaudeSession(this.claudeStartOptions()));
        if (dangerousSkipBtn) dangerousSkipBtn.addEventListener('click', () => this.startClaudeSession({ ...this.claudeStartOptions(), dangerouslySkipPermissions: true }));
        // Desktop file-explorer button (replaced the old Settings gear; Settings
        // stays reachable from the hamburger menu). The explorer lives in
        // file-explorer.js and exposes window.fileExplorer.
        if (explorerBtn) explorerBtn.addEventListener('click', () => window.fileExplorer && window.fileExplorer.open());

        // Claude conversations recorded for this folder (conversations.js).
        // Picking one opens it in a new tab, resumed where it left off.
        const historyBtn = document.getElementById('historyBtn');
        if (historyBtn) historyBtn.addEventListener('click', () => window.conversationList && window.conversationList.open());

        // Header theme toggle: Dark ↔ Light, the same setting as Settings → Theme.
        const themeToggleBtn = document.getElementById('themeToggleBtn');
        if (themeToggleBtn) themeToggleBtn.addEventListener('click', () => this.toggleTheme());

        const layoutBtn = document.getElementById('layoutBtn');
        if (layoutBtn) layoutBtn.addEventListener('click', () => {
            if (this.splitContainer) this.splitContainer.openLayoutMenu(layoutBtn);
        });
        if (retryBtn) retryBtn.addEventListener('click', () => this.reconnect());

        // Tile view toggle
        // Mobile menu event listeners
        const hamburgerBtn = document.getElementById('hamburgerBtn');
        if (hamburgerBtn) hamburgerBtn.addEventListener('click', () => this.toggleMobileMenu());
        // A press anywhere outside the open menu closes it. Capture phase, so a
        // press on the terminal (xterm keeps its events to itself) still counts;
        // the button is left out or its own click would close then reopen it.
        // The press still does its job — a click on a tab also switches to it.
        document.addEventListener('pointerdown', (e) => {
            const menu = document.getElementById('mobileMenu');
            if (!menu || !menu.classList.contains('active')) return;
            if (menu.contains(e.target) || (hamburgerBtn && hamburgerBtn.contains(e.target))) return;
            this.closeMobileMenu();
        }, true);
        if (closeMenuBtn) closeMenuBtn.addEventListener('click', () => this.closeMobileMenu());
        if (settingsBtnMobile) {
            settingsBtnMobile.addEventListener('click', () => {
                this.showSettings();
                this.closeMobileMenu();
            });
        }
        
        // Skills. Same panel from the menu and from Settings, like Sessions:
        // two entry points that render one list can never disagree.
        // Usage: the tab in front's context and token use (usage-panel.js).
        const usageBtnMobile = document.getElementById('usageBtnMobile');
        if (usageBtnMobile) {
            usageBtnMobile.addEventListener('click', () => {
                if (window.usagePanel) window.usagePanel.open(null, 'overview');
                this.closeMobileMenu();
            });
        }

        // Phone header (≤480px): 账号 / 文件 / 分支 live in this menu and press
        // the hidden header buttons (user 2026-11-07: 「同意」). Deferred one
        // tick: the branch panel closes on any click outside it, and this very
        // click is still on its way up to the document.
        [['accountBtnMenu', 'accountHeaderBtn'], ['explorerBtnMenu', 'explorerBtn'], ['branchBtnMenu', 'branchBtn'], ['peerThreadsBtnMenu', 'peerThreadsBtn']]
            .forEach(([menuId, headerId]) => {
                const item = document.getElementById(menuId);
                if (!item) return;
                item.addEventListener('click', () => {
                    this.closeMobileMenu();
                    setTimeout(() => document.getElementById(headerId)?.click(), 0);
                });
            });

        const skillsBtnMobile = document.getElementById('skillsBtnMobile');
        if (skillsBtnMobile) {
            skillsBtnMobile.addEventListener('click', () => {
                this.openSkillsPanel();
                this.closeMobileMenu();
            });
        }

        // Mobile sessions button
        const sessionsBtnMobile = document.getElementById('sessionsBtnMobile');
        if (sessionsBtnMobile) {
            sessionsBtnMobile.addEventListener('click', () => {
                this.showMobileSessionsModal();
                this.closeMobileMenu();
            });
        }
        
        this.setupSettingsModal();
        this.setupNewTabDialog();
        this.setupMobileSessionsModal();

        // Custom prompts dropdown removed
    }

    setupSettingsModal() {
        const modal = document.getElementById('settingsModal');
        const closeBtn = document.getElementById('closeSettingsBtn');
        const fabReset = document.getElementById('fabResetBtn');
        if (fabReset) fabReset.addEventListener('click', () => {
            this.resetFabPosition();
            this.showToast('Button position reset');
        });

        const skillsOpen = document.getElementById('skillsOpenBtn');
        if (skillsOpen) skillsOpen.addEventListener('click', () => {
            this.hideSettings();
            this.openSkillsPanel();
        });

        // State icon customizer (SET-19): same shape as the skills entry —
        // Settings hands over to its own panel.
        const stateIconsOpen = document.getElementById('stateIconsOpenBtn');
        if (stateIconsOpen) stateIconsOpen.addEventListener('click', () => {
            this.hideSettings();
            this.openStateIconsDialog();
        });
        const stateIconsClose = document.getElementById('closeStateIconsBtn');
        if (stateIconsClose) stateIconsClose.addEventListener('click', () => this.hideStateIconsDialog());
        const stateIconsResetAll = document.getElementById('stateIconsResetAllBtn');
        if (stateIconsResetAll) stateIconsResetAll.addEventListener('click', () => {
            StateIcons.save({});
            StateIcons.apply({});
            this.renderStateIconRows();
        });

        const saveBtn = document.getElementById('saveSettingsBtn');
        const fontSizeSlider = document.getElementById('fontSize');
        const fontSizeValue = document.getElementById('fontSizeValue');

        closeBtn.addEventListener('click', () => this.hideSettings());
        saveBtn.addEventListener('click', () => this.saveSettings());
        
        fontSizeSlider.addEventListener('input', (e) => {
            fontSizeValue.textContent = e.target.value + 'px';
        });

        const smoothScroll = document.getElementById('smoothScroll');
        const smoothScrollValue = document.getElementById('smoothScrollValue');
        if (smoothScroll) {
            smoothScroll.addEventListener('input', (e) => {
                smoothScrollValue.textContent = e.target.value + 'ms';
            });
        }

        // Plan directories: add on button click / Enter. Removal is delegated
        // from the list (each row's × has data-dir). Both POST immediately.
        const planDirAddBtn = document.getElementById('planDirAddBtn');
        const planDirInput = document.getElementById('planDirInput');
        if (planDirAddBtn) planDirAddBtn.addEventListener('click', () => this.addPlanDir());
        if (planDirInput) planDirInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') { e.preventDefault(); this.addPlanDir(); }
        });
        const planDirsList = document.getElementById('planDirsList');
        if (planDirsList) planDirsList.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-remove-dir]');
            if (btn) this.removePlanDir(btn.getAttribute('data-remove-dir'));
        });

        modal.addEventListener('click', (e) => {
            if (e.target === modal) {
                this.hideSettings();
            }
        });
    }

    // setupCommandsMenu removed

    // populateCommandsDropdown removed

    // appendCustomCommandItem removed

    // runCommandFromPath removed

    // setupCustomCommandModal removed

    // openCustomCommandModal removed

    // closeCustomCommandModal removed

    // Open a socket that belongs to one view, and join that view's session on it.
    //
    // A view keeps its socket for as long as the tab is open, background
    // included — that is what lets its scrollback keep growing while you are
    // looking at another tab, and why coming back needs no replay. splits.js has
    // done the same per pane since it was written, so the server already handles
    // several clients sitting on different sessions.
    openViewSocket(view) {
        return new Promise((resolve) => {
            const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
            let wsUrl = window.authManager.getWebSocketUrl(`${protocol}//${location.host}`);
            let settled = false;
            const done = () => { if (!settled) { settled = true; resolve(); } };

            let sock;
            try {
                sock = new WebSocket(wsUrl);
            } catch (error) {
                console.error('Failed to create view WebSocket:', error);
                return done();
            }
            view.socket = sock;
            if (this.activeView === view) this.socket = sock;

            sock.onopen = () => {
                sock.send(JSON.stringify({ type: 'join_session', sessionId: view.sessionId }));
            };
            sock.onmessage = (event) => {
                let msg;
                try { msg = JSON.parse(event.data); } catch (_) { return; }
                if (msg.type === 'session_joined') { view.joined = true; done(); }
                this.handleMessage(msg, view);
            };
            sock.onclose = () => {
                view.joined = false;
                done();
            };
            sock.onerror = (error) => {
                console.error('View WebSocket error:', error);
                done();
            };

            // Never leave a tab switch hanging on a server that does not answer.
            setTimeout(done, 8000);
        });
    }

    connect(sessionId = null) {
        return new Promise((resolve, reject) => {
            const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
            let wsUrl = `${protocol}//${location.host}`;
            if (sessionId) {
                wsUrl += `?sessionId=${sessionId}`;
            }
            
            // Add auth token if required
            wsUrl = window.authManager.getWebSocketUrl(wsUrl);
            
            this.updateStatus('Connecting...');
            // Only show loading spinner if overlay is already visible
            // Don't force it to show if we're handling restored sessions
            if (document.getElementById('overlay').style.display !== 'none') {
                this.showOverlay('loadingSpinner');
            }
            
            try {
                this.socket = new WebSocket(wsUrl);
                
                this.socket.onopen = () => {
                    this.reconnectAttempts = 0;
                    this.updateStatus('Connected');
                    console.log('Connected to server');
                    
                    // Load available sessions
                    this.loadSessions();
                    
                    // Only show start prompt if we don't have sessions AND no current session
                    // The init() method will handle showing/hiding overlays for restored sessions
                    if (!this.currentClaudeSessionId && (!this.sessionTabManager || this.sessionTabManager.tabs.size === 0)) {
                        this.showOverlay('startPrompt');
                    }
                    
                    // Show close session button if we have a selected working directory
                    if (this.selectedWorkingDir) {
                        // Close session buttons removed with header
                    }
                    
                    resolve();
                };
            
            this.socket.onmessage = (event) => {
                // The control socket belongs to the idle view — the terminal shown
                // before any tab is open, and the one that still handles
                // session_created for a brand-new session.
                this.handleMessage(JSON.parse(event.data), this.idleView);
            };
            
            this.socket.onclose = (event) => {
                this.updateStatus('Disconnected');
                // Reconnect button removed with header
                
                if (!event.wasClean && this.reconnectAttempts < this.maxReconnectAttempts) {
                    setTimeout(() => this.reconnect(), this.reconnectDelay * Math.pow(2, this.reconnectAttempts));
                    this.reconnectAttempts++;
                } else {
                    this.showError('Connection lost. Please check your network and try again.');
                }
            };
            
            this.socket.onerror = (error) => {
                console.error('WebSocket error:', error);
                this.showError('Failed to connect to the server');
                reject(error);
            };
            
        } catch (error) {
            console.error('Failed to create WebSocket:', error);
            this.showError('Failed to create connection');
            reject(error);
        }
        });
    }

    disconnect() {
        if (this.socket) {
            this.socket.close();
            this.socket = null;
        }
    }

    reconnect() {
        this.disconnect();
        setTimeout(() => {
            this.connect().catch(err => console.error('Reconnection failed:', err));
        }, 1000);
        // Reconnect button removed with header
    }

    send(data) {
        if (this.socket && this.socket.readyState === WebSocket.OPEN) {
            this.socket.send(JSON.stringify(data));
        }
    }

    // Send on a specific view's socket. Input from a terminal belongs to that
    // terminal's session, which is not always the one on screen (a split pane,
    // or a keystroke that lands mid-switch).
    sendOn(view, data) {
        return this.sendOnSocket(view && view.socket, data);
    }

    // The pty runs at the smallest size among the clients on a session, so a
    // page nobody is looking at must not keep a vote: a phone put in a pocket
    // held the desktop at phone width until its socket finally dropped. A
    // hidden page withdraws the size of everything on screen (the active view,
    // or every split pane); coming back re-asserts it.
    syncSizeVotes() {
        const split = this.splitContainer && this.splitContainer.enabled;
        if (document.hidden) {
            if (split) this.splitContainer.splits.forEach(s => this.sendOnSocket(s.socket, { type: 'detach_size' }));
            else this.sendOn(this.activeView, { type: 'detach_size' });
            return;
        }
        if (split) {
            this.splitContainer.splits.forEach(s => s.syncSize());
        } else if (this.activeView && this.activeView !== this.idleView) {
            // A socket that died while the page slept (the server's heartbeat
            // closes ones that stop answering) rejoins here, as on a tab switch.
            const sock = this.activeView.socket;
            if (!sock || sock.readyState > WebSocket.OPEN) {
                this.showSession(this.activeView.sessionId);
                return;
            }
            this.fitTerminal();
            const { cols, rows } = this.termDims();
            if (cols && rows) this.sendOn(this.activeView, { type: 'resize', cols, rows });
        }
    }

    // Show a session's terminal, creating it the first time. This is what tab
    // switching calls instead of joinSession(): an existing view is simply made
    // visible, with no reset and no replay, so everything it had scrolled back
    // through is still there.
    // Build and join the other tabs' views in the background, one at a time
    // while the browser is idle, so the first click on each is a show instead
    // of a join. Measured on 32352 (2026-11-07): an already-built view switches
    // in 2ms; a first open fetched a 2.8 MB replay and took ~250ms to show and
    // ~950ms to settle.
    //
    // Only sessions whose Claude is running. A stopped one is started by the
    // join that a click performs (session_joined, the forActive branch); a view
    // warmed in advance would skip that join and leave it stopped.
    //
    // The view is laid out but invisible while it joins (.warming), so fit()
    // measures the real container and the replay lands at the width it will be
    // shown at. It never reports a size: onResize answers for the active view
    // only, so a warmed view casts no vote on the pty.
    warmBackgroundViews() {
        const mgr = this.sessionTabManager;
        if (!mgr || this._warming) return;
        if (this.splitContainer && this.splitContainer.enabled) return;
        const running = (id) => (mgr.activeSessions.get(id) || {}).status === 'active';
        const queue = mgr.getOrderedTabIds().filter(id => !this.views.has(id) && running(id));
        if (!queue.length) return;
        this._warming = true;
        const idle = window.requestIdleCallback
            ? (fn) => window.requestIdleCallback(fn, { timeout: 2000 })
            : (fn) => setTimeout(fn, 200);
        const next = () => {
            const id = queue.shift();
            if (!id) { this._warming = false; return; }
            if (this.views.has(id) || !mgr.tabs.has(id) || !running(id)) return idle(next);
            const view = this.buildView(id);
            view.el.classList.add('warming');
            try { view.fitAddon.fit(); } catch (_) {}
            this.views.set(id, view);
            this.openViewSocket(view).then(() => {
                view.el.classList.remove('warming');
                idle(next);
            });
        };
        idle(next);
    }

    // Start a hibernated task's Claude again — the same defaults a post-restart
    // click uses (session_joined's not-running branch), so it resumes the
    // conversation with --resume.
    resumeHibernated(view) {
        if (!view || !view.hibernated || view !== this.activeView) return;
        view.hibernated = false;
        // Resumed elsewhere meanwhile (a split pane, another window): starting
        // again would only earn "already running".
        const known = this.sessionTabManager && this.sessionTabManager.activeSessions.get(view.sessionId);
        if (known && known.status === 'active') return;
        view.terminal.writeln(`\x1b[33mResuming ${this.getAlias()} conversation…\x1b[0m`);
        this.startClaudeSession(this.startDefaultsOptions());
    }

    // The task menu's Hibernate (START-19): stop this task's Claude through
    // the server's hibernation path, so it sleeps until the next visit
    // instead of showing a stopped panel. No-op server-side when not running.
    // Needs the view's own socket: the server only honours the message from
    // a connection attached to that session.
    sendHibernate(sessionId) {
        const view = this.views && this.views.get(sessionId);
        if (view) this.sendOn(view, { type: 'hibernate' });
    }

    async showSession(sessionId) {
        if (!sessionId) return;
        const previous = this.activeView;
        let view = this.views.get(sessionId);
        const isNew = !view;

        if (previous && previous !== view) {
            // Withdraw the outgoing view's size vote. The pty runs at the minimum
            // across connected clients, so a hidden view holding a stale size
            // would pin the pty smaller than the window it is no longer in.
            // detachClientSize has existed server-side since v4.5.0 and was never
            // called by anything until now.
            this.sendOn(previous, { type: 'detach_size' });
            previous.el.classList.remove('active');
        }

        if (isNew) {
            view = this.buildView(sessionId);
            this.views.set(sessionId, view);
        }

        view.el.classList.add('active');
        this.adoptView(view);
        this.currentClaudeSessionId = sessionId;
        this.refreshScrollBottom();

        // A view's socket does not reconnect by itself; one that died while the
        // view sat in the background (a server restart, a dropped network,
        // typically during a split) would be shown dead. Join again - this
        // replays, which beats a terminal that ignores you.
        const dead = !isNew && (!view.socket || view.socket.readyState > WebSocket.OPEN);
        if (isNew || dead) {
            // First time on this tab: connect its own socket and join. This is the
            // only path that replays the server buffer.
            await this.openViewSocket(view);
            // Something else took the screen meanwhile (another tab, a split):
            // this view must not cast a size vote it is no longer entitled to.
            if (this.activeView !== view) return;
        }

        this.fitTerminal();
        // Re-assert this view's size now that it is the visible one.
        const { cols, rows } = this.termDims();
        if (cols && rows) this.sendOn(view, { type: 'resize', cols, rows });
        this.positionModeSwitcher();
        // A task whose Claude was hibernated while this view sat in the
        // background: coming back to it is the signal to resume.
        if (!isNew && view.hibernated) this.resumeHibernated(view);
        // Not unconditionally: for a brand-new view the await above is exactly
        // when session_joined arrives and raises the "Start Claude" prompt, and
        // hiding it here left a blank terminal with no way to start — which
        // reads as "the session wasn't created".
        if (!this.startPromptVisible()) this.hideOverlay();
        try { this.terminal.focus(); } catch (_) {}
    }

    // Current terminal grid size, sent with start_* so the PTY spawns at the
    // real width instead of the 80x24 default (which leaves a blank strip on
    // the right of wide screens).
    termDims() {
        return { cols: this.terminal?.cols, rows: this.terminal?.rows };
    }

    // Force the server PTY to match this client's terminal size. Used when
    // joining an already-running session (page reload / restored session): the
    // PTY may have been spawned at a different width and, since our terminal
    // size isn't changing, no onResize event would fire to correct it.
    syncPtySize() {
        this.fitTerminal();
        const { cols, rows } = this.termDims();
        if (cols && rows) this.send({ type: 'resize', cols, rows });
    }

    handleMessage(message, view = this.activeView) {
        // Which terminal this message belongs to. Output must land in the view
        // that owns the session, not in whatever happens to be on screen — that
        // is the whole point of keeping a terminal per tab.
        const forActive = !view || view === this.activeView;
        switch (message.type) {
            case 'connected':
                this.connectionId = message.connectionId;
                break;
                
            case 'session_created':
                this.currentClaudeSessionId = message.sessionId;
                this.currentClaudeSessionName = message.sessionName;
                this.applySessionVisuals(message.sessionId); // per-session visual settings
                this.updateWorkingDir(message.workingDir);
                this.updateSessionButton(message.sessionName);
                this.loadSessions();
                
                // Add tab for the new session if using tab manager
                if (this.sessionTabManager) {
                    this.sessionTabManager.addTab(message.sessionId, message.sessionName, 'idle', message.workingDir, true, message.spaceId || null);
                    // Brand new: Claude has never run in it (the ○ mark).
                    this.sessionTabManager.setTabProcessState(message.sessionId, 'fresh');
                    // The join that follows auto-starts with the defaults
                    // (2026-10-28) — starting here too would race it.
                    this.sessionTabManager.switchToTab(message.sessionId);
                } else {
                    // Legacy no-tabs path: no join follows, so start here.
                    this.startClaudeSession(this.startDefaultsOptions());
                }
                break;
                
            case 'session_joined':
                console.log('[session_joined] Message received, active:', message.active, 'tabs:', this.sessionTabManager?.tabs.size);
                if (view) view.sessionId = message.sessionId;
                // A refreshed page must know a task is asleep (and why) even
                // though the hibernation notice arrived before the reload.
                if (view) view.hibernated = !!message.hibernatedAt;
                // Chrome that describes the session on screen — working dir, visual
                // settings, split panes. A background view joining must not repaint
                // the header with a session you are not looking at.
                if (forActive) {
                    this.currentClaudeSessionId = message.sessionId;
                    this.currentClaudeSessionName = message.sessionName;
                    this.applySessionVisuals(message.sessionId); // per-session visual settings
                    this.updateWorkingDir(message.workingDir);
                    this.updateSessionButton(message.sessionName);
                }

                // Update tab status
                if (this.sessionTabManager) {
                    this.sessionTabManager.updateTabStatus(message.sessionId, message.active ? 'active' : 'idle');
                    if (message.liveUsage) this.sessionTabManager.setTabUsage(message.sessionId, message.liveUsage);
                }

                // The statusbar's starting values: the stored launch options
                // (a choice made while stopped) and Claude's permission mode.
                // model/effort switch to the snapshot's own values on the next
                // ccweb_statusline broadcast.
                this.sessionOptions.set(message.sessionId, {
                    model: message.model || null,
                    effort: message.effort || null,
                    permissionMode: message.permissionMode === 'default' ? null : (message.permissionMode || null)
                });
                if (this.sessionStatusbar) {
                    if (message.liveUsage) this.sessionStatusbar.updateFromUsage(message.sessionId, message.liveUsage);
                    this.sessionStatusbar.refresh();
                }
                
                // No splitContainer.onTabSwitch here: every tab switch already goes
                // through switchToTab, and from a background view's join this put
                // that session into the focused pane.
                
                // Resolve pending join promise if it exists
                if (this.pendingJoinResolve && this.pendingJoinSessionId === message.sessionId) {
                    this.pendingJoinResolve();
                    this.pendingJoinResolve = null;
                    this.pendingJoinSessionId = null;
                }
                
                // Put the terminal back into a KNOWN state before replaying.
                //
                // reset(), not clear(). clear() blanks the screen and leaves
                // every mode exactly as it was — including the ALTERNATE screen
                // buffer. A page that was attached while Claude ran the
                // fullscreen renderer is left in that buffer when its Claude
                // dies without emitting ESC[?1049l, and a killed process never
                // emits it. The alternate buffer has no scrollback by design and
                // hands the wheel to the application, so such a page is stuck
                // with no history and a dead mouse wheel — and reconnecting
                // could not rescue it, because clear() is not a mode reset.
                // Measured against a live session: after ESC[?1049h the wheel
                // was dead and clear()+replay left it dead; ESC[?1049l restored
                // both the wheel and the 495 lines still sitting underneath.
                //
                // Outside the "is there anything to replay" guard on purpose: a
                // session with an empty buffer is exactly the case where the
                // user has nothing to look at AND no way to scroll.
                //
                // It also clears the rest of what a half-dead app leaves behind
                // — scroll regions, application cursor keys, mouse tracking,
                // bracketed paste — so the replayed bytes land on the terminal
                // state they were recorded against.
                this.clearTerminalWriteQueue(view);
                ((view && view.terminal) || this.terminal).reset();

                // Replay output buffer if available
                if (message.outputBuffer && message.outputBuffer.length > 0) {
                    message.outputBuffer.forEach(data => {
                        // Filter out focus tracking sequences (^[[I and ^[[O)
                        const filteredData = data.replace(/\x1b\[\[?[IO]/g, '');
                        this.queueTerminalWrite(filteredData, view);
                    });
                }
                
                // Show appropriate UI based on session state. Everything below
                // takes over the screen (overlay, pty size, start prompt), so a
                // background view joining must stop here — it has its buffer, and
                // that is all it needs until you switch to it.
                if (!forActive) break;
                console.log('[session_joined] Checking if should show overlay. Active:', message.active);
                if (message.active) {
                    console.log('[session_joined] Session is active, hiding overlay');
                    this.hideOverlay();
                    // Re-sync the PTY to our width (the session may have been
                    // spawned at a different size). A tick lets the terminal
                    // finish laying out before we measure it.
                    setTimeout(() => this.syncPtySize(), 50);
                    // Don't auto-focus to avoid focus tracking sequences
                    // User can click to focus when ready
                } else if (this.pendingStart) {
                    // The user hit Start before picking a folder; start now in the
                    // newly-created session instead of prompting a second time.
                    const { options } = this.pendingStart;
                    this.pendingStart = null;
                    this.startClaudeSession(options);
                } else if (message.hibernatedReason === 'manual') {
                    // A manually hibernated task truly sleeps (user 2026-11-20):
                    // no auto-start on refresh — START-06's carve-out. The
                    // replayed buffer above already carries the [Hibernated]
                    // line and the tab its moon; switching away and back, or
                    // typing in the task, wakes it.
                } else {
                    // Session exists but Claude is not running. 2026-10-28, the
                    // user's ask — no Start prompt on every post-restart click:
                    // start straight away with the defaults. (The panel still
                    // appears when a session you are watching stops, TERM-28.)
                    this.flushTerminalWrites(view);
                    ((view && view.terminal) || this.terminal).writeln(`\r\n\x1b[33m${this.getAlias()} is not running, starting with default options…\x1b[0m`);
                    this.startClaudeSession(this.startDefaultsOptions());
                }
                // Joined a session: pull its question list once (the rail then
                // rides the interval and the Stop hook).
                this.refreshTurnRails(message.sessionId, true);
                break;
                
            case 'session_left':
                if (forActive) {
                    this.currentClaudeSessionId = null;
                    this.currentClaudeSessionName = null;
                    this.updateSessionButton('Sessions');
                }
                this.clearTerminalWriteQueue(view);
                ((view && view.terminal) || this.terminal).clear();

                // Update tab status
                if (this.sessionTabManager && message.sessionId) {
                    this.sessionTabManager.updateTabStatus(message.sessionId, 'disconnected');
                }
                
                // Only show start prompt if we don't have any tabs
                // When switching tabs, we leave one and join another, so don't show prompt
                if (!this.sessionTabManager || this.sessionTabManager.tabs.size === 0) {
                    this.showOverlay('startPrompt');
                }
                break;
                
            case 'claude_started': {
                // Every client of the session hears this, background views and
                // split panes included: mark the session that started, and only
                // clear the overlay when it is the session on screen.
                if (view) view.hibernated = false;
                if (forActive) this.hideOverlay();
                // Don't auto-focus to avoid focus tracking sequences
                // User can click to focus when ready
                this.loadSessions(); // Refresh session list

                const startedId = (view && view.sessionId) || this.currentClaudeSessionId;
                if (this.sessionTabManager && startedId) {
                    this.sessionTabManager.updateTabStatus(startedId, 'active');
                    // A running Claude is none of the dead states a row can mark.
                    this.sessionTabManager.setTabProcessState(startedId, null);
                }
                break;
            }
                
            case 'claude_hibernated': {
                // The server stopped an idle Claude to free memory (hibernation.js).
                // Say so in that task's own terminal, quietly: no Start prompt,
                // no error mark. Coming back to the tab resumes it (showSession).
                // message.sessionId is the server-authoritative target — the
                // view guess can name whatever tab is on screen (2026-11-24).
                const hid = message.sessionId || (view && view.sessionId) || this.currentClaudeSessionId;
                if (view) view.hibernated = true;
                if (this.sessionTabManager && hid) {
                    this.sessionTabManager.setTabWorking(hid, false);
                    // Keep the non-active status (resumeHibernated's
                    // "resumed elsewhere" check relies on it) and add the mark.
                    this.sessionTabManager.updateTabStatus(hid, 'idle');
                    this.sessionTabManager.setTabProcessState(hid, 'hibernated');
                }
                this.flushTerminalWrites(view);
                const manual = message.reason === 'manual';
                const why = manual
                    ? 'stopped by you to save memory'
                    : `${message.reason === 'cap'
                        ? `too many ${this.getAlias()} instances running at once`
                        : `idle for ${message.idleMinutes} min`}, so ${this.getAlias()} was stopped to save memory`;
                ((view && view.terminal) || this.terminal).writeln(
                    `\r\n\x1b[2m[Hibernated] ${why}. The conversation resumes when you switch back to this task.\x1b[0m`);
                // Watching it when it happened (the server only picks unseen
                // ones, but a window can come back in between): resume now —
                // unless YOU put it to sleep: a manual hibernate truly sleeps
                // until you come back to the task (user 2026-11-20).
                if (message.reason !== 'manual' && forActive && view && document.visibilityState === 'visible') this.resumeHibernated(view);
                break;
            }

            case 'claude_stopped': {
                // Stopped mid-answer, the last title may still be ◐: stop the ball.
                const stoppedId = (view && view.sessionId) || this.currentClaudeSessionId;
                if (this.sessionTabManager && stoppedId) this.sessionTabManager.setTabWorking(stoppedId, false);
                if (this.sessionTabManager && stoppedId) this.sessionTabManager.setTabProcessState(stoppedId, 'stopped');
                this.flushTerminalWrites(view);
                ((view && view.terminal) || this.terminal).writeln(`\r\n\x1b[33m${this.getAlias()} stopped\x1b[0m`);
                // Start prompt to restart it - only for the session on screen,
                // like exit: a background tab stopping must not interrupt you.
                if (forActive) this.showOverlay('startPrompt');
                this.loadSessions(); // Refresh session list
                break;
            }
                
            case 'output': {
                // Filter out focus tracking sequences (^[[I and ^[[O)
                const filteredData = message.data.replace(/\x1b\[\[?[IO]/g, '');
                this.queueTerminalWrite(filteredData, view);

                // Update session activity indicator with output data. Keyed on the
                // VIEW's session: a background tab producing output is exactly
                // what the unread indicator is for.
                const outId = (view && view.sessionId) || this.currentClaudeSessionId;
                if (this.sessionTabManager && outId) {
                    this.sessionTabManager.markSessionActivity(outId, true, message.data);
                }
                break;
            }
                
            case 'exit': {
                this.flushTerminalWrites(view);
                const term = (view && view.terminal) || this.terminal;
                term.writeln(`\r\n\x1b[33m${this.getAlias()} exited with code ${message.code}\x1b[0m`);

                // Mark session as error if non-zero exit code
                const exitId = (view && view.sessionId) || this.currentClaudeSessionId;
                // Exited mid-answer, the last title may still be ◐: stop the ball.
                if (this.sessionTabManager && exitId) this.sessionTabManager.setTabWorking(exitId, false);
                if (this.sessionTabManager && exitId) this.sessionTabManager.setTabProcessState(exitId, 'stopped');
                if (this.sessionTabManager && exitId && message.code !== 0) {
                    this.sessionTabManager.markSessionError(exitId, true);
                }

                // Only the visible session may take over the screen with the start
                // prompt; a background session exiting must not interrupt you.
                if (forActive) this.showOverlay('startPrompt');
                this.loadSessions(); // Refresh session list
                break;
            }
                
            case 'error':
                this.showError(message.message);
                
                // Mark session as having an error
                if (this.sessionTabManager && this.currentClaudeSessionId) {
                    this.sessionTabManager.markSessionError(this.currentClaudeSessionId, true);
                }
                break;
                
            case 'info':
                // "Claude is not running" (input while stopped): start it with
                // the defaults instead of raising the Start prompt (2026-10-28;
                // was TERM-36's auto-prompt).
                // Only for the view on screen: startClaudeSession starts the
                // ACTIVE session, so a background view's notice (a hibernated
                // task's terminal answering a query) would start the wrong one.
                if (forActive && message.message.includes('not running')) {
                    this.startClaudeSession(this.startDefaultsOptions());
                }
                break;
                
            case 'session_deleted': {
                // Only reaches a tab that is still open: closing a tab here
                // disposes its view before the delete goes out. So this session
                // was deleted somewhere else — another device or window. Close
                // its tab and say so; the old error overlay (with a Retry that
                // could only fail) is not what a deleted session calls for.
                const id = message.sessionId || (view && view.sessionId);
                if (id && this.sessionTabManager && this.sessionTabManager.tabs.has(id)) {
                    this.sessionTabManager.closeSession(id, { skipServerRequest: true });
                } else if (id) {
                    this.disposeView(id);
                }
                this.showToast('This session was deleted in another window; its tab was closed', true, 5000);
                this.loadSessions();
                break;
            }
                
            case 'pong':
                break;

            case 'hook_event':
                this.handleHookEvent(message, view && view.sessionId);
                break;

            case 'session_updated':
                // Another device changed a session's launch options — a
                // statusbar PATCH on a different screen. Follow without a reload.
                if (this.sessionStatusbar) this.sessionStatusbar.onSessionUpdated(message);
                break;

            default:
                console.log('Unknown message type:', message.type);
        }
    }

    // Read the Claude launch options (model / permission mode) chosen in the
    // start prompt. Empty values are omitted so Claude uses its
    // own defaults. Passed through to `claude --model` / `--permission-mode`.
    claudeStartOptions() {
        const opts = {};
        const model = document.getElementById('claudeModelSelect')?.value || '';
        const permissionMode = document.getElementById('claudePermissionSelect')?.value || '';
        const effort = document.getElementById('claudeEffortSelect')?.value || '';
        if (model) opts.model = model;
        if (permissionMode) opts.permissionMode = permissionMode;
        if (effort) opts.effort = effort;
        return opts;
    }

    // The defaults an auto-start uses (2026-10-28, the user's ask: clicking a
    // stopped task starts Claude with these instead of raising the Start
    // prompt). Same store the new-tab dialog seeds from (NEW-04) and Settings
    // edits — one source — and skipping permissions is never part of it.
    startDefaultsOptions() {
        const stored = this.loadStored('cc-web-last-start-options', {});
        const opts = {};
        if (stored.model) opts.model = stored.model;
        if (stored.permissionMode) opts.permissionMode = stored.permissionMode;
        if (stored.effort) opts.effort = stored.effort;
        return opts;
    }

    // When a Start is requested but currentClaudeSessionId is momentarily null
    // (e.g. it fired during a refresh before session_joined landed), adopt the
    // already-selected tab instead of spawning a stray NEW session. Returns the
    // session id to start on, or null when there is genuinely no session/tab (the
    // caller then creates one).
    resolveStartSession() {
        if (this.currentClaudeSessionId) return this.currentClaudeSessionId;
        const stm = this.sessionTabManager;
        const activeTab = stm && stm.activeTabId;
        if (activeTab && stm.tabs.has(activeTab)) {
            this.currentClaudeSessionId = activeTab;
            // The server handles ws messages with an async handler it does not
            // serialize, and joinClaudeSession awaits a leave before it sets
            // wsInfo.claudeSessionId — so a start_* sent in this same tick can
            // overtake the join and come back "No session joined". Park the wait
            // here; the start callers await it before sending.
            this.pendingStartJoin = new Promise((resolve) => {
                this.pendingJoinResolve = resolve;
                this.pendingJoinSessionId = activeTab;
                this.send({ type: 'join_session', sessionId: activeTab });
                setTimeout(() => {
                    if (this.pendingJoinSessionId === activeTab) {
                        this.pendingJoinResolve = null;
                        this.pendingJoinSessionId = null;
                    }
                    resolve(); // don't hang the start if the ack never lands
                }, 2000);
            });
            return activeTab;
        }
        return null;
    }

    // Await a join issued by resolveStartSession, if there is one outstanding.
    async awaitPendingStartJoin() {
        if (!this.pendingStartJoin) return;
        const pending = this.pendingStartJoin;
        this.pendingStartJoin = null;
        await pending;
    }

    async startClaudeSession(options = {}) {
        // Require a project directory before starting — otherwise it would run in
        // the launch/home directory. Prompt for a folder first if none is chosen.
        if (this.ensureProjectFolder(options)) return;

        this.showOverlay('loadingSpinner');
        document.getElementById('loadingSpinner').querySelector('p').textContent =
            options.dangerouslySkipPermissions
                ? `Starting ${this.getAlias()} (skipping permissions)...`
                : `Starting ${this.getAlias()}...`;

        if (!this.resolveStartSession()) {
            const sessionName = `Session ${new Date().toLocaleString()}`;
            this.send({
                type: 'create_session',
                name: sessionName,
                workingDir: this.selectedWorkingDir
            });
            // Wait for session creation, then start
            setTimeout(() => {
                this.send({ type: 'start_claude', options, uiTheme: this.currentUiTheme(), ...this.termDims() });
            }, 500);
            return;
        }
        // Don't race the join we may have just issued (see resolveStartSession).
        await this.awaitPendingStartJoin();
        this.send({ type: 'start_claude', options, uiTheme: this.currentUiTheme(), ...this.termDims() });
    }

    clearTerminal() {
        this.clearTerminalWriteQueue();
        this.terminal.clear();
    }

    toggleMobileMenu() {
        const mobileMenu = document.getElementById('mobileMenu');
        const hamburgerBtn = document.getElementById('hamburgerBtn');
        if (mobileMenu) mobileMenu.classList.toggle('active');
        if (hamburgerBtn) hamburgerBtn.classList.toggle('active');
        // The menu's 账号 follows the header's account button: shown only when
        // someone is signed in, and named like it.
        const account = document.getElementById('accountHeaderBtn');
        const accountItem = document.getElementById('accountBtnMenu');
        if (account && accountItem) {
            accountItem.hidden = account.hidden;
            const name = account.querySelector('.header-account-name')?.textContent.trim();
            accountItem.textContent = name ? `Account (${name})` : 'Account';
        }
    }

    closeMobileMenu() {
        const mobileMenu = document.getElementById('mobileMenu');
        const hamburgerBtn = document.getElementById('hamburgerBtn');
        if (mobileMenu) mobileMenu.classList.remove('active');
        if (hamburgerBtn) hamburgerBtn.classList.remove('active');
    }

    // Bind the app's height to the *visual* viewport, not the layout viewport.
    // On mobile, 100dvh does NOT shrink when the soft keyboard opens — the
    // keyboard overlays the page — so the terminal keeps its full height and
    // Claude's bottom UI (the input box + the "bypass permissions … · ← for
    // agents" hint line) ends up hidden behind the keyboard. Driving the height
    // from visualViewport.height makes the terminal shrink exactly like a native
    // terminal window does, keeping that last line visible above the keyboard.
    // Turn the terminal's frame into a short scrolling window while a soft
    // keyboard is up, instead of resizing the terminal. Returns true when the
    // caller should skip its normal re-fit.
    //
    // Desktop never enters this: there is no keyboard to hide behind, and the
    // frame must stay a plain flex child so FitAddon measures the real height.
    applyKeyboardMode() {
        const container = document.querySelector('.terminal-container');
        const term = this.terminal;
        if (!container || !term || !term.element) return false;

        const vv = window.visualViewport;
        const open = this.isMobile && vv && typeof VIEWPORT !== 'undefined' &&
            VIEWPORT.isKeyboardOpen(
                { width: window.innerWidth, height: window.innerHeight },
                { width: vv.width, height: vv.height });

        if (!open) {
            if (this._keyboardMode) {
                this._keyboardMode = false;
                container.classList.remove('kb-open');
                container.style.removeProperty('height');
                term.element.style.removeProperty('height');
            }
            return false;
        }

        // The grid keeps whatever height its current rows need; the frame is cut
        // down to what the keyboard leaves, and scrolled to the end.
        const screen = term.element.querySelector('.xterm-screen');
        const gridHeight = screen ? screen.getBoundingClientRect().height : 0;
        if (gridHeight > 0) term.element.style.height = `${Math.round(gridHeight)}px`;

        const top = container.getBoundingClientRect().top;
        const visibleBottom = (vv.offsetTop || 0) + vv.height;
        container.style.height = `${Math.max(80, Math.round(visibleBottom - top))}px`;
        container.classList.add('kb-open');
        this._keyboardMode = true;

        // Park at the end so the input box and status line are the part on
        // screen — that is the whole point of keeping the grid tall.
        container.scrollTop = container.scrollHeight;
        return true;
    }

    setupViewportSizing() {
        const vv = window.visualViewport;

        const applyHeight = () => {
            const h = vv ? vv.height : window.innerHeight;
            document.documentElement.style.setProperty('--app-height', `${Math.round(h)}px`);
        };

        // Refitting the terminal (and messaging the PTY) is comparatively heavy,
        // and the keyboard open/close animation fires a burst of resize events —
        // so debounce the fit while updating the CSS height immediately (cheap).
        let refitTimer = null;
        const scheduleRefit = () => {
            if (refitTimer) return;
            refitTimer = requestAnimationFrame(() => {
                refitTimer = null;

                // A soft keyboard must not re-fit. Re-fitting sends the shrunken
                // row count to the pty and Claude re-lays-out its whole UI for
                // it: measured on a phone, 38 rows became 21, leaving a 14-row
                // content area, so replies scrolled away after a dozen lines and
                // every keyboard open/close broke the history in half.
                //
                // Instead the terminal keeps its size and the frame around it
                // becomes a short scrolling window onto it, parked at the bottom
                // so the input box and status line sit just above the keyboard.
                // (xterm itself clips rather than scrolls when its container is
                // too short — verified — so the scroll has to be on the frame.)
                if (this.applyKeyboardMode()) {
                    this.positionModeSwitcher();
                    return;
                }

                this.fitTerminal();
                // Keep pinned to the bottom so Claude's freshly-reflowed bottom UI
                // stays in view after the viewport changes.
                if (this.terminal) {
                    try { this.terminal.scrollToBottom(); } catch (_) {}
                }
                this.positionModeSwitcher();
            });
        };

        const onChange = () => { applyHeight(); scheduleRefit(); };

        if (vv) {
            vv.addEventListener('resize', onChange);
            vv.addEventListener('scroll', onChange);
        }
        window.addEventListener('resize', onChange);
        window.addEventListener('orientationchange', onChange);

        // Container size can change without a window resize — the tab bar
        // appearing/growing, or the terminal webfont finishing loading and
        // changing the cell metrics. Observe the wrapper (whose box is driven by
        // layout, not by terminal content, so this can't self-trigger a loop)
        // and refit so `rows` always matches what's actually visible.
        try {
            const wrapper = document.getElementById('terminal')?.parentElement;
            if (wrapper && 'ResizeObserver' in window) {
                new ResizeObserver(scheduleRefit).observe(wrapper);
            }
        } catch (_) {}

        // Refit once the terminal font has loaded — its cell height can differ
        // from the fallback font used at first paint, which otherwise leaves the
        // initial `rows` off by a line or two.
        if (document.fonts && document.fonts.ready) {
            document.fonts.ready.then(scheduleRefit).catch(() => {});
        }

        // Prime it once on startup.
        applyHeight();
    }

    // Queue terminal output for batched rendering on the next animation frame.
    // Coalescing many small chunks into one write per frame keeps the render
    // loop from falling behind under Claude Code's heavy repaints.
    queueTerminalWrite(data, view = this.activeView) {
        if (!data || !view) return;
        view.writeQueue.push(data);
        view.pendingBytes += data.length;
        this._maybeFlowPause(view);
        if (!view.writeScheduled) {
            view.writeScheduled = true;
            requestAnimationFrame(() => this.flushTerminalWrites(view));
        }
    }

    // Flush queued output to xterm as a single write. Safe to call synchronously
    // (e.g. before writing a status line) to preserve ordering with the stream.
    // The write callback fires once xterm has parsed the chunk, so it's the
    // right place to decrement the backpressure watermark.
    flushTerminalWrites(view = this.activeView) {
        if (!view) return;
        view.writeScheduled = false;
        if (!view.writeQueue || view.writeQueue.length === 0) return;
        const chunk = view.writeQueue.join('');
        view.writeQueue.length = 0;
        if (view.terminal) {
            const len = chunk.length;
            view.terminal.write(chunk, () => {
                view.pendingBytes = Math.max(0, view.pendingBytes - len);
                this._maybeFlowResume(view);
            });
        }
    }

    // Drop any pending output (used when switching/clearing sessions so stale
    // bytes from the previous session can't land after the clear). Resets the
    // backpressure watermark and lifts any pause we were holding.
    clearTerminalWriteQueue(view = this.activeView) {
        if (!view) return;
        if (view.writeQueue) view.writeQueue.length = 0;
        view.writeScheduled = false;
        view.pendingBytes = 0;
        if (view.flowPaused) {
            view.flowPaused = false;
            this.sendOn(view, { type: 'resume' });
        }
    }

    // Ask the server to pause the PTY once the unrendered backlog is too large.
    // Per view: each session has its own producer and its own socket, so a busy
    // background tab throttles itself without stalling the one you are reading.
    _maybeFlowPause(view = this.activeView) {
        if (!view) return;
        if (!view.flowPaused && view.pendingBytes > this._flowHigh) {
            view.flowPaused = true;
            this.sendOn(view, { type: 'pause' });
        }
    }

    // Resume once the backlog has drained back below the low watermark.
    _maybeFlowResume(view = this.activeView) {
        if (!view) return;
        if (view.flowPaused && view.pendingBytes < this._flowLow) {
            view.flowPaused = false;
            this.sendOn(view, { type: 'resume' });
        }
    }

    fitTerminal() {
        if (this.fitAddon) {
            try {
                this.fitAddon.fit();
                
                // On mobile, ensure terminal doesn't exceed viewport width
                if (this.isMobile) {
                    const terminalElement = document.querySelector('.xterm');
                    if (terminalElement) {
                        const viewportWidth = window.innerWidth;
                        const currentWidth = terminalElement.offsetWidth;
                        
                        if (currentWidth > viewportWidth) {
                            // Reduce columns to fit viewport
                            const charWidth = currentWidth / this.terminal.cols;
                            const maxCols = Math.floor((viewportWidth - 20) / charWidth);
                            this.terminal.resize(maxCols, this.terminal.rows);
                        }
                    }
                }
            } catch (error) {
                console.error('Error fitting terminal:', error);
            }
        }
    }

    updateStatus(status) {
        // Status display removed with header - status now shown in tabs
        console.log('Status:', status);
    }

    updateWorkingDir(dir) {
        // Working dir display removed with header - shown in tab titles
        this.currentWorkingDir = dir || null;
        console.log('Working directory:', dir);
    }

    // The working directory belongs to the SESSION, not to the app.
    //
    // It was a plain field, written only when a session was created or joined.
    // But switching tabs goes through showSession() and switching split panes
    // through focusSplit() — both move currentClaudeSessionId without either
    // message ever arriving. The field then still pointed at whichever project
    // was joined last, and everything that asks it (the branch panel above all)
    // answered for the wrong tab: come back to the "ts" tab, open the branch
    // panel, read "PMS".
    //
    // Deriving it from the active session leaves nothing to keep in sync, so a
    // future switch path cannot forget to.
    get currentWorkingDir() {
        const id = this.currentClaudeSessionId;
        const rec = id && this.sessionTabManager && this.sessionTabManager.activeSessions
            ? this.sessionTabManager.activeSessions.get(id)
            : null;
        // A known tab answers for itself even when its directory is unknown:
        // falling back would hand back some other project's path, which is the
        // bug. The written value is only for before a tab exists — session_created
        // writes the dir a beat before addTab() registers it.
        if (rec) return rec.workingDir || null;
        return this._currentWorkingDir || null;
    }

    set currentWorkingDir(dir) {
        this._currentWorkingDir = dir || null;
    }

    // Whether starting an assistant should first prompt for a project folder.
    // True when there is no chosen directory, or the directory would be the
    // launch/home directory (which we don't treat as a real project).
    needsFolderSelection() {
        const dir = this.currentClaudeSessionId ? this.currentWorkingDir : this.selectedWorkingDir;
        return !dir || !!this.nonProjectDirReason(dir);
    }

    // Why `dir` can't be a project, or null if it can: the launch dir, the
    // user's home, or filesystem root. Shown to the user, because otherwise
    // picking one just reopens the folder browser with no explanation.
    nonProjectDirReason(dir) {
        // Windows paths ignore case and may arrive with either slash, so
        // D:\Users\me and d:/users/me/ are the same folder.
        const same = (a, b) => {
            const norm = (p) => /^[A-Za-z]:/.test(p) ? p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() : p;
            return norm(a) === norm(b);
        };
        if (this.baseFolder && same(dir, this.baseFolder)) return `${dir} is the folder this server was started in, not a project folder. Choose a project folder.`;
        if (this.homeDir && same(dir, this.homeDir)) return `${dir} is your home folder, not a project folder. Choose a project folder.`;
        if (dir === '/' || /^[A-Za-z]:[\\/]?$/.test(dir)) return `The root folder ${dir} is not a project folder. Choose a project folder.`;
        return null;
    }

    // Open the new tab dialog when there is no usable project folder, saying
    // why when the folder is one we refuse. Returns true if it opened (caller
    // should stop and let the user choose). The launch options the user already
    // picked come along, so the dialog's 启动 finishes what they started.
    ensureProjectFolder(options) {
        if (!this.needsFolderSelection()) return false;
        const dir = this.currentClaudeSessionId ? this.currentWorkingDir : this.selectedWorkingDir;
        this.hideOverlay(); // hide the start prompt behind the dialog
        this.openNewTabDialog({ reason: dir && this.nonProjectDirReason(dir), options });
        return true;
    }

    // Is the "Start Claude" prompt the overlay's current content? Callers that
    // hide the overlay as cleanup ask this first, so they don't wipe a prompt
    // that session_joined raised while they were awaiting something else.
    startPromptVisible() {
        return document.getElementById('startPrompt')?.style.display === 'block';
    }

    showOverlay(contentId) {
        const overlay = document.getElementById('overlay');
        const contents = ['loadingSpinner', 'startPrompt', 'errorMessage'];

        // Restarting a stopped session shows the Start panel with THAT
        // session's stored launch options, not the global defaults — the
        // statusbar's "change it while stopped" choice has to survive the
        // restart it was made for. A session with nothing stored keeps the
        // selects as the Start flow seeded them.
        if (contentId === 'startPrompt') {
            const opts = this.currentClaudeSessionId && this.sessionOptions.get(this.currentClaudeSessionId);
            if (opts) {
                const set = (id, v) => { const sel = document.getElementById(id); if (sel) sel.value = v || ''; };
                set('claudeModelSelect', opts.model);
                set('claudeEffortSelect', opts.effort);
                set('claudePermissionSelect', opts.permissionMode);
            }
        }

        contents.forEach(id => {
            document.getElementById(id).style.display = id === contentId ? 'block' : 'none';
        });
        
        overlay.style.display = 'flex';
        // The overlay covers the whole viewport at z-index 5000, which would
        // otherwise swallow every click on the tab bar. This flag is what lets
        // the stylesheet lift the chrome above it — see the tab-bar/overlay
        // block in style.css. These two methods are the only places the
        // overlay's display is written, so the flag can't drift out of sync.
        document.body.classList.add('overlay-open');
    }

    hideOverlay() {
        const overlay = document.getElementById('overlay');
        if (overlay) {
            console.log('[hideOverlay] Hiding overlay, current display:', overlay.style.display);
            overlay.style.display = 'none';
            console.log('[hideOverlay] Overlay hidden, new display:', overlay.style.display);
        } else {
            console.error('[hideOverlay] Overlay element not found!');
        }
        document.body.classList.remove('overlay-open');
    }

    showError(message) {
        document.getElementById('errorText').textContent = message;
        this.showOverlay('errorMessage');
    }

    // The skills panel lives in skills.js; both entry points come through here
    // so there is one place that knows how it is opened.
    openSkillsPanel(pane) {
        if (window.skillsPanel) window.skillsPanel.open(pane);
    }

    // ---- State icon customizer (SET-19) ------------------------------------
    // One row per task-row state (StateIcons.DEFAULTS). The PREVIEW is the
    // stock renderer itself — its host is a .session-tab, so every rule being
    // customized (and whatever #state-icons-custom currently overrides)
    // paints it. Edits commit straight away: save + apply, and the previews
    // and every live task row follow in the same tick.

    openStateIconsDialog() {
        if (!window.StateIcons) return;
        this.renderStateIconRows();
        document.getElementById('stateIconsModal')?.classList.add('active');
    }

    hideStateIconsDialog() {
        document.getElementById('stateIconsModal')?.classList.remove('active');
    }

    renderStateIconRows() {
        const host = document.getElementById('stateIconsRows');
        if (!host || !window.StateIcons) return;
        host.textContent = '';
        const map = StateIcons.load();
        // The theme's own accents as one-tap colour chips.
        const cs = getComputedStyle(document.documentElement);
        const chips = [cs.getPropertyValue('--accent'), cs.getPropertyValue('--success'),
            cs.getPropertyValue('--warning'), cs.getPropertyValue('--error')].map((v) => v && v.trim()).filter(Boolean);

        const dotClass = { active: 'active', idle: 'idle', error: 'disconnected', unread: 'unread' };

        for (const st of StateIcons.DEFAULTS) {
            const row = document.createElement('div');
            row.className = 'state-icon-row';

            // Preview — see the comment above for why the host is a tab.
            const previewHost = document.createElement('span');
            previewHost.className = 'session-tab state-icon-host';
            const preview = document.createElement('span');
            preview.className = 'tab-status';
            if (st.glyphable) previewHost.setAttribute('data-' + st.key, '');
            else if (dotClass[st.key]) preview.classList.add(dotClass[st.key]);
            previewHost.appendChild(preview);
            row.appendChild(previewHost);

            const label = document.createElement('span');
            label.className = 'state-icon-label';
            label.textContent = st.label;
            row.appendChild(label);

            const cfg = map[st.key] || {};
            // Merge from the LIVE entry, never a snapshot taken at row build:
            // setting a glyph and then a colour must keep both (a stale cfg
            // closure dropped whatever was committed first — caught in the
            // S62 run, 2026-11-23).
            const setCfg = (patch, inputs) => {
                const next = { ...(map[st.key] || {}), ...patch };
                for (const k of Object.keys(next)) if (!next[k]) delete next[k];
                if (Object.keys(next).length) map[st.key] = next; else delete map[st.key];
                StateIcons.save(map);
                StateIcons.apply(map);
                if (inputs) for (const i of inputs) i();
            };

            if (st.glyphable) {
                const glyphInput = document.createElement('input');
                glyphInput.type = 'text';
                glyphInput.className = 'state-icon-glyph';
                glyphInput.value = cfg.glyph || '';
                const syncGlyph = () => { glyphInput.value = (map[st.key] || {}).glyph || ''; };
                glyphInput.addEventListener('change', () => setCfg({ glyph: StateIcons.firstCodePoint(glyphInput.value) }, [syncGlyph]));
                row.appendChild(glyphInput);

                for (const preset of st.presets) {
                    const chip = document.createElement('button');
                    chip.type = 'button';
                    chip.className = 'btn btn-secondary btn-small state-icon-preset';
                    chip.textContent = preset;
                    chip.title = `Use ${preset}`;
                    chip.addEventListener('click', () => setCfg({ glyph: preset }, [syncGlyph]));
                    row.appendChild(chip);
                }
            }

            const colorInput = document.createElement('input');
            colorInput.type = 'color';
            colorInput.className = 'state-icon-color';
            colorInput.value = /^#[0-9a-fA-F]{3,8}$/.test(cfg.color || '') ? cfg.color : '#888888';
            colorInput.addEventListener('change', () => setCfg({ color: colorInput.value }));
            row.appendChild(colorInput);

            for (const hex of chips) {
                const chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'state-icon-preset';
                chip.title = hex;
                chip.style.background = hex;
                chip.addEventListener('click', () => { colorInput.value = hex; setCfg({ color: hex }); });
                row.appendChild(chip);
            }

            const resetBtn = document.createElement('button');
            resetBtn.type = 'button';
            resetBtn.className = 'btn btn-secondary btn-small';
            resetBtn.textContent = 'Reset';
            resetBtn.addEventListener('click', () => {
                delete map[st.key];
                StateIcons.save(map);
                StateIcons.apply(map);
                this.renderStateIconRows();
            });
            row.appendChild(resetBtn);

            host.appendChild(row);
        }
    }

    showSettings() {
        const modal = document.getElementById('settingsModal');
        modal.classList.add('active');
        
        // Prevent body scroll on mobile when modal is open
        if (this.isMobile) {
            document.body.style.overflow = 'hidden';
        }
        
        // Make it clear these settings apply to the ACTIVE session.
        const title = document.getElementById('settingsTitle');
        if (title) {
            const name = this.activeSessionName();
            title.textContent = name ? `Settings — ${name}` : 'Settings';
        }

        const settings = this.loadSettings(this.currentClaudeSessionId);
        document.getElementById('fontSize').value = settings.fontSize;
        document.getElementById('fontSizeValue').textContent = settings.fontSize + 'px';
        const themeSelect = document.getElementById('themeSelect');
        if (themeSelect) themeSelect.value = settings.theme === 'light' ? 'light' : 'dark';
        const ss = document.getElementById('smoothScroll');
        if (ss) {
            ss.value = settings.smoothScrollDuration;
            document.getElementById('smoothScrollValue').textContent = settings.smoothScrollDuration + 'ms';
        }
        // Task start defaults (2026-10-28): same store the dialog seeds from.
        const defaults = this.loadStored('cc-web-last-start-options', {});
        const dm = document.getElementById('settingsDefaultModel');
        const dp = document.getElementById('settingsDefaultPermission');
        const de = document.getElementById('settingsDefaultEffort');
        if (dm) dm.value = defaults.model || '';
        if (dp) dp.value = defaults.permissionMode || '';
        if (de) de.value = defaults.effort || '';
        this.loadPlanDirsUI();
        this.loadScrollbackUI();
        this.loadVersionUI();
    }

    // Which Claude Code the sessions run, and what npm publishes. Display only.
    // The registry side is slow (~6s cold, cached server-side afterwards), so
    // this fills in asynchronously like the panel's other server-backed rows
    // rather than holding the panel shut.
    async loadVersionUI() {
        const el = document.getElementById('versionText');
        if (!el) return;
        el.textContent = 'Checking\u2026';
        el.className = 'version-line';
        try {
            const res = await this.authFetch('/api/version');
            if (!res.ok) throw new Error('http ' + res.status);
            const d = await res.json();
            const current = d.current ? `Installed ${d.current}` : 'Installed version unavailable';
            if (!d.latest) {
                // Offline, or npm unreachable. Say which half we have rather than
                // implying the version itself is unknown.
                el.textContent = `${current} \u00b7 latest unknown (no network?)`;
                return;
            }
            let tail = ` \u00b7 latest ${d.latest}`;
            if (d.stable && d.stable !== d.latest) tail += ` \u00b7 stable ${d.stable}`;
            el.textContent = current + tail;
            if (d.updateAvailable === true) {
                el.className = 'version-line version-outdated';
                el.textContent += ' \u2014 update available';
            } else if (d.updateAvailable === false) {
                el.className = 'version-line version-current';
                el.textContent += ' \u2014 up to date';
            }
        } catch (_) {
            el.textContent = 'Could not read the version';
        }
    }

    // Scrollback depth is a SERVER setting, unlike the visual ones above: it
    // decides what is written to disk and replayed over the socket, so it cannot
    // live in this browser's localStorage. Read it fresh each time the panel
    // opens — another device may have changed it.
    async loadScrollbackUI() {
        const input = document.getElementById('scrollbackChunks');
        if (!input) return;
        try {
            const res = await this.authFetch('/api/settings/scrollback');
            if (!res.ok) return;
            const data = await res.json();
            // The wire is bytes; the panel shows MB, which is the unit a person
            // can reason about ("keep 2 MB of history", not "keep 2097152").
            const toMb = (n) => Math.round((n / (1024 * 1024)) * 10) / 10;
            input.value = toMb(data.bytes);
            if (Number.isInteger(data.min)) input.min = toMb(data.min);
            if (Number.isInteger(data.max)) input.max = toMb(data.max);
        } catch (_) { /* leave the markup default; saving still works */ }
    }

    hideSettings() {
        document.getElementById('settingsModal').classList.remove('active');

        // Restore body scroll
        if (this.isMobile) {
            document.body.style.overflow = '';
        }
    }

    // Fetch the server's configured plan dirs (+ auto-covered session roots) and
    // render them in Settings. Server-side state, so it's read fresh each open.
    async loadPlanDirsUI() {
        const list = document.getElementById('planDirsList');
        const sid = this.currentClaudeSessionId;
        if (!sid) {
            if (list) { list.innerHTML = ''; list.appendChild(this._planDirNote('Start a session to configure its plan directories.')); }
            return;
        }
        try {
            const res = await this.authFetch('/api/plan-dirs?sessionId=' + encodeURIComponent(sid));
            if (!res.ok) return;
            this.renderPlanDirs(await res.json());
        } catch (_) { /* best-effort */ }
    }

    _planDirNote(text) {
        const el = document.createElement('div');
        el.className = 'plan-dir-row plan-dir-empty';
        el.textContent = text;
        return el;
    }

    renderPlanDirs(data) {
        const list = document.getElementById('planDirsList');
        if (!list) return;
        const dirs = (data && data.dirs) || [];
        const globalDirs = (data && data.globalDirs) || [];
        const sessionRoots = (data && data.sessionRoots) || [];
        list.innerHTML = '';
        if (!dirs.length) {
            list.appendChild(this._planDirNote('No extra directories for this session.'));
        } else {
            for (const dir of dirs) {
                const row = document.createElement('div');
                row.className = 'plan-dir-row';
                const p = document.createElement('span');
                p.className = 'plan-dir-path';
                p.textContent = dir; // textContent — never innerHTML (paths are data)
                p.title = dir;
                const rm = document.createElement('button');
                rm.className = 'plan-dir-remove';
                rm.setAttribute('data-remove-dir', dir);
                rm.title = 'Remove';
                rm.textContent = '×';
                row.appendChild(p);
                row.appendChild(rm);
                list.appendChild(row);
            }
        }
        // Global dirs (shared base, read-only here — set via --plans-dir).
        for (const dir of globalDirs) {
            const row = document.createElement('div');
            row.className = 'plan-dir-row plan-dir-global';
            const p = document.createElement('span');
            p.className = 'plan-dir-path';
            p.textContent = dir;
            p.title = dir;
            const tag = document.createElement('span');
            tag.className = 'plan-dir-tag';
            tag.textContent = 'global';
            row.appendChild(p);
            row.appendChild(tag);
            list.appendChild(row);
        }
        // Only refresh the hint when we have session roots (i.e. from the GET,
        // not from a POST response which omits them).
        const hint = document.getElementById('planDirsHint');
        if (hint && sessionRoots.length) {
            hint.textContent = "This session's .claude/plans is always available. Auto-covered: " + sessionRoots.join(', ');
        }
    }

    async postPlanDirs(dirs) {
        const sid = this.currentClaudeSessionId;
        if (!sid) return null;
        try {
            const res = await this.authFetch('/api/plan-dirs', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionId: sid, dirs })
            });
            if (!res.ok) return null;
            return await res.json();
        } catch (_) { return null; }
    }

    currentPlanDirRows() {
        return Array.from(document.querySelectorAll('#planDirsList [data-remove-dir]'))
            .map((b) => b.getAttribute('data-remove-dir'));
    }

    async addPlanDir() {
        const input = document.getElementById('planDirInput');
        if (!input) return;
        const val = input.value.trim();
        if (!val) return;
        const data = await this.postPlanDirs([...this.currentPlanDirRows(), val]);
        if (!data) return;
        input.value = '';
        this.renderPlanDirs(data);
        if (data.rejected && data.rejected.length) {
            this.showNotification('Not added: ' + data.rejected.map((r) => `${r.dir} (${r.reason})`).join(', '));
        }
    }

    async removePlanDir(dir) {
        const data = await this.postPlanDirs(this.currentPlanDirRows().filter((d) => d !== dir));
        if (data) this.renderPlanDirs(data);
    }

    // Font size and scroll animation are PER-SESSION: keyed by sessionId in
    // localStorage. A new session (no stored entry) inherits the global default
    // (`cc-web-settings`), which tracks the most recently saved settings. The
    // THEME is not per-session (user 2026-11-15: 「切换任意会话，不能改变全局
    // 主题」): it is the page's one theme, always the global value, whatever an
    // older per-session entry still holds.
    loadSettings(sessionId) {
        const defaults = {
            fontSize: 14,
            theme: 'dark',
            // Desktop wheel-scroll animation in ms. 0 = instant (snappiest);
            // higher feels smoother/heavier. Mobile always uses 0 (its own
            // touch-momentum handler drives scrolling).
            smoothScrollDuration: 100
        };
        try {
            const global = JSON.parse(localStorage.getItem('cc-web-settings') || '{}');
            const theme = global && global.theme === 'light' ? 'light' : 'dark';
            if (sessionId) {
                const map = JSON.parse(localStorage.getItem('cc-web-session-settings') || '{}');
                if (map && map[sessionId]) return { ...defaults, ...map[sessionId], theme };
            }
            return { ...defaults, ...global, theme };
        } catch (error) {
            console.error('Failed to load settings:', error);
            return defaults;
        }
    }

    saveSettings() {
        const settings = {
            fontSize: parseInt(document.getElementById('fontSize').value),
            theme: (document.getElementById('themeSelect')?.value) || 'dark',
            smoothScrollDuration: parseInt(document.getElementById('smoothScroll')?.value ?? 100)
        };
        // Task start defaults (2026-10-28): three selects in Settings write
        // the same store the new-tab dialog seeds from and every auto-start
        // reads — one source, edited in one more place.
        const defaults = {
            model: document.getElementById('settingsDefaultModel')?.value || '',
            permissionMode: document.getElementById('settingsDefaultPermission')?.value || '',
            effort: document.getElementById('settingsDefaultEffort')?.value || ''
        };
        try {
            localStorage.setItem('cc-web-last-start-options', JSON.stringify(defaults));
        } catch (_) { /* TAB-25: no storage, no crash */ }
        try {
            // Update the global default (latest wins → new sessions inherit it).
            localStorage.setItem('cc-web-settings', JSON.stringify(settings));
            // And store as the active session's own settings.
            const sid = this.currentClaudeSessionId;
            if (sid) {
                const map = JSON.parse(localStorage.getItem('cc-web-session-settings') || '{}');
                const { theme: _theme, ...own } = settings; // the theme is global, not the session's
                map[sid] = own;
                localStorage.setItem('cc-web-session-settings', JSON.stringify(map));
            }
            this.applySettings(settings);
            this.saveScrollbackSetting();
            this.hideSettings();
        } catch (error) {
            console.error('Failed to save settings:', error);
        }
    }

    // Fire-and-report: the panel closes either way. A server setting failing to
    // save should say so, not hold the visual settings hostage — those already
    // went to localStorage by the time this runs.
    async saveScrollbackSetting() {
        const input = document.getElementById('scrollbackChunks');
        if (!input) return;
        const mb = parseFloat(input.value);
        if (!Number.isFinite(mb)) return;
        const bytes = Math.round(mb * 1024 * 1024);
        try {
            const res = await this.authFetch('/api/settings/scrollback', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ bytes })
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
                this.showToast(data.error || 'Could not save the scrollback setting', true);
                return;
            }
            // The server clamps to its own range, so report what it actually
            // took rather than letting the panel claim a number it did not.
            const tookMb = Math.round((data.bytes / (1024 * 1024)) * 10) / 10;
            input.value = tookMb;
            if (data.bytes !== bytes) {
                this.showToast(`History kept set to ${tookMb} MB (the allowed limit)`);
            }
        } catch (_) {
            this.showToast('Could not save the scrollback setting', true);
        }
    }

    // Apply a settings object live (no reload) to the main terminal + splits.
    applySettings(settings) {
        this.applyTheme(settings.theme);
        // Custom state icons (SET-19): global like the theme, applied at boot
        // and re-applied (idempotent) on every settings save.
        if (window.StateIcons) StateIcons.apply(StateIcons.load());
        this.terminal.options.fontSize = settings.fontSize;
        // The spaces sidebar's text answers to the same Font Size slider as the
        // terminal (user 2026-11-19): its font-size rules read this factor,
        // anchored to the UI's 14px base so 14 renders exactly the sizes the
        // stylesheet ships and every other value scales proportionally.
        document.documentElement.style.setProperty('--ui-scale', String(settings.fontSize / 14));
        const scrollDur = this.isMobile ? 0 : settings.smoothScrollDuration;
        this.terminal.options.smoothScrollDuration = scrollDur;
        if (this.splitContainer && this.splitContainer.splits) {
            this.splitContainer.splits.forEach((sp) => {
                if (sp && sp.terminal) {
                    sp.terminal.options.smoothScrollDuration = scrollDur;
                    sp.terminal.options.fontSize = settings.fontSize;
                }
            });
        }
        this.fitTerminal();
    }

    // Which palette the terminal is actually painted with. Sent with start_claude
    // so Claude's own theme matches the background we draw behind it.
    currentUiTheme() {
        return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    }

    // Live theme switch (no page reload): flip the `data-theme` attribute (CSS
    // chrome) and re-apply the xterm palette to every terminal.
    applyTheme(theme) {
        if (theme === 'light') {
            document.documentElement.setAttribute('data-theme', 'light');
        } else {
            document.documentElement.removeAttribute('data-theme');
        }
        const toggle = document.getElementById('themeToggleBtn');
        if (toggle) {
            const label = theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme';
            toggle.title = label;
            toggle.setAttribute('aria-label', label);
        }
        const meta = document.querySelector('meta[name="theme-color"]');
        if (meta) meta.setAttribute('content', theme === 'light' ? '#ffffff' : '#161b22');
        if (typeof applyTerminalPalette === 'function') {
            // Sets the palette AND the minimum-contrast correction the palette
            // depends on; assigning options.theme alone would leave light mode's
            // message band unreadable.
            applyTerminalPalette(this.terminal);
            // Background views too: the theme is app-wide, and a view parked
            // behind a split (or any other tab) kept the old palette.
            if (this.views) this.views.forEach(v => { if (v.terminal !== this.terminal) applyTerminalPalette(v.terminal); });
            if (this.splitContainer && this.splitContainer.splits) {
                this.splitContainer.splits.forEach((sp) => applyTerminalPalette(sp && sp.terminal));
            }
        }
    }

    // Header theme toggle (#themeToggleBtn). The theme is ONE global setting
    // (`cc-web-settings`), the same one Settings → Theme saves; no session
    // keeps its own, so switching tasks never changes it. A Claude already
    // running keeps its theme until it restarts, as with a theme changed in
    // Settings.
    toggleTheme() {
        const theme = this.currentUiTheme() === 'light' ? 'dark' : 'light';
        try {
            const global = JSON.parse(localStorage.getItem('cc-web-settings') || '{}');
            localStorage.setItem('cc-web-settings', JSON.stringify({ ...global, theme }));
        } catch (_) { /* no storage: still switch for this page */ }
        this.applyTheme(theme);
        const themeSelect = document.getElementById('themeSelect');
        if (themeSelect) themeSelect.value = theme;
    }

    // Apply a session's stored visual settings when it becomes the active tab.
    applySessionVisuals(sessionId) {
        this.applySettings(this.loadSettings(sessionId));
    }

    startHeartbeat() {
        // Every socket the page holds, not just the one on screen: background
        // views and split panes sit idle too, and an idle socket is what a
        // proxy times out. (During a split this.socket belongs to no view.)
        setInterval(() => {
            const socks = new Set([this.socket]);
            if (this.views) this.views.forEach(v => socks.add(v.socket));
            if (this.splitContainer) this.splitContainer.splits.forEach(s => socks.add(s.socket));
            socks.forEach((sock) => this.sendOnSocket(sock, { type: 'ping' }));
        }, 30000);
    }

    // New tab dialog (#newTabModal): folder, conversation, name and launch
    // options in one place. It replaced a chain of three — folder browser →
    // Create New Session → the Start prompt — so the folder controls kept their
    // old ids, which is what loadFolders / renderFolders / createFolder address.
    setupNewTabDialog() {
        const $ = (id) => document.getElementById(id);
        const modal = $('newTabModal');

        $('folderUpBtn').addEventListener('click', () => this.navigateToParent());
        $('folderHomeBtn').addEventListener('click', () => this.navigateToHome());
        // The path bar can be typed into: Enter navigates to the entered path,
        // Escape restores the current one.
        const pathInput = $('currentPathInput');
        pathInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                const target = pathInput.value.trim();
                if (target) this.loadFolders(target);
            } else if (e.key === 'Escape') {
                e.stopPropagation();
                pathInput.value = this.currentFolderPath || '';
                pathInput.blur();
            }
        });
        $('newTabBrowseBtn').addEventListener('click', () => this.toggleNewTabBrowser());
        $('newTabRecent').addEventListener('click', (e) => {
            const chip = e.target.closest('.nt-chip');
            if (chip) this.loadFolders(chip.dataset.dir);
        });
        $('showHiddenFolders').addEventListener('change', () => this.loadFolders(this.currentFolderPath));
        $('createFolderBtn').addEventListener('click', () => this.showCreateFolderInput());
        $('confirmCreateFolderBtn').addEventListener('click', () => this.createFolder());
        $('cancelCreateFolderBtn').addEventListener('click', () => this.hideCreateFolderInput());
        $('newFolderNameInput').addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                this.createFolder();
            } else if (e.key === 'Escape') {
                e.stopPropagation();
                this.hideCreateFolderInput();
            }
        });

        // New conversation vs continue one of Claude's conversations in the
        // chosen folder. The toggle only changes what 启动 does.
        $('sessionModeToggle').querySelectorAll('.session-mode-btn').forEach(btn => {
            btn.addEventListener('click', () => this.setNewSessionMode(btn.dataset.mode));
        });

        // Remember whether the name was typed rather than prefilled, so picking
        // a folder or a conversation can fill it in without overwriting the
        // user's own words.
        const nameInput = $('sessionName');
        nameInput.addEventListener('input', () => { nameInput.dataset.userEdited = 'true'; });
        nameInput.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                this.createNewSession();
            }
        });

        $('newTabStartBtn').addEventListener('click', () => this.createNewSession());
        $('newTabDangerousBtn').addEventListener('click', () => this.createNewSession({ dangerous: true }));
        $('cancelNewTabBtn').addEventListener('click', () => this.hideNewTabDialog());
        $('closeNewTabBtn').addEventListener('click', () => this.hideNewTabDialog());
        modal.addEventListener('click', (e) => {
            if (e.target === modal) this.hideNewTabDialog();
        });
        modal.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') this.hideNewTabDialog();
        });
    }

    // Open the new tab dialog prefilled, so the common case — another tab on
    // the project you are already in — is just Enter. `reason` says why it
    // opened (a folder we refuse), `options` carries launch options the user
    // already chose on the Start prompt.
    async openNewTabDialog({ reason = null, options = null, space = null } = {}) {
        const $ = (id) => document.getElementById(id);
        const modal = $('newTabModal');
        // The space this dialog was opened for (sidebar + on a space). Null for
        // the generic entries; the submit path uses it to file the new task.
        // With a space the folder is LOCKED to its dir — a task in space A
        // running somewhere else would defeat the grouping — and the default
        // name becomes task N (every row would otherwise read the folder name).
        this._newTabSpace = space || null;
        this.pendingStart = null;
        this.hideCreateFolderInput();
        const nameInput = $('sessionName');
        nameInput.value = '';
        nameInput.dataset.userEdited = 'false';
        const opts = options || this.loadStored('cc-web-last-start-options', {});
        $('newTabModelSelect').value = opts.model || '';
        $('newTabPermissionSelect').value = opts.permissionMode || '';
        $('newTabEffortSelect').value = opts.effort || '';
        // Always opens on "new" — continuing a conversation is a deliberate
        // act, not a state left over from the last time the dialog was used.
        this.setNewSessionMode('new');

        modal.classList.add('active');
        modal.classList.toggle('space-locked', !!this._newTabSpace);
        // The path bar is how a folder gets changed (typing + Enter, NEW-06);
        // a locked dialog must not offer a way out of the space's dir.
        $('currentPathInput').readOnly = !!this._newTabSpace;
        // Prevent body scroll on mobile when the dialog is open
        if (this.isMobile) document.body.style.overflow = 'hidden';

        let loaded = false;
        if (this._newTabSpace) {
            // Space mode: the space's dir, nothing else. Continuing a past
            // conversation of that dir still works (NEW-12) — it is a folder
            // property, not a folder change.
            loaded = await this.loadFolders(this._newTabSpace.dir);
        } else {
            // First recent folder that still opens; the ones that don't (deleted,
            // or no longer allowed) stop being offered. None left: open the tree,
            // that is what they need.
            for (const dir of this.newTabRecentDirs().filter(d => !this.nonProjectDirReason(d))) {
                if ((loaded = await this.loadFolders(dir))) break;
                // Forget it only when the server says it cannot be opened (403/404:
                // gone, or not allowed). Signed out, offline or a restarting
                // server says nothing about the folder — stop, and keep the list.
                if (this._lastFolderStatus === 403 || this._lastFolderStatus === 404) this.forgetRecentDir(dir);
                else break;
            }
        }
        this.toggleNewTabBrowser(!loaded && !this._newTabSpace);
        // Signed out: the login prompt is already up; asking again only
        // raises it a second time. Space mode never falls back to the base
        // folder either — a folder the space cannot open must not silently
        // become some other folder (the task would land in the wrong space).
        if (!loaded && !this._newTabSpace && this._lastFolderStatus !== 401) await this.loadFolders();
        this.setNewTabError(reason);
        // A locked dialog whose folder would not open: starting would create
        // the task in whatever folder was current before. Refuse and say why
        // (NEW-15's discipline).
        if (this._newTabSpace && !loaded) {
            this.setNewTabError(`Can't open the space folder: ${this._newTabSpace.dir}. Delete the space and create it again (its tasks are kept and move to Ungrouped).`);
            $('newTabStartBtn').disabled = true;
            $('newTabDangerousBtn').disabled = true;
        } else {
            $('newTabStartBtn').disabled = false;
            $('newTabDangerousBtn').disabled = false;
        }
        // Enter starts. A Dangerous start that sent the user here keeps its
        // meaning: focus lands on the button that does the same.
        $(opts.dangerouslySkipPermissions ? 'newTabDangerousBtn' : 'newTabStartBtn').focus();
    }

    // `cancelled` is false when the dialog closes because a tab was created.
    hideNewTabDialog({ cancelled = true } = {}) {
        const modal = document.getElementById('newTabModal');
        if (!modal.classList.contains('active')) return;
        modal.classList.remove('active');
        modal.classList.remove('space-locked');
        document.getElementById('currentPathInput').readOnly = false;
        this._newTabSpace = null;
        // A refused-folder dialog disables these (openNewTabDialog); every
        // close must re-arm them or the next dialog opens dead.
        document.getElementById('newTabStartBtn').disabled = false;
        document.getElementById('newTabDangerousBtn').disabled = false;
        // Restore body scroll
        if (this.isMobile) document.body.style.overflow = '';
        this.hideCreateFolderInput();
        // With no tab at all there is nothing behind the dialog. Leave the Start
        // prompt up — its button brings the dialog back — rather than a blank
        // terminal with no way forward.
        if (cancelled && (!this.sessionTabManager || this.sessionTabManager.tabs.size === 0)) {
            this.showOverlay('startPrompt');
        }
    }

    toggleNewTabBrowser(open) {
        const panel = document.getElementById('newTabBrowser');
        const show = typeof open === 'boolean' ? open : panel.style.display === 'none';
        panel.style.display = show ? 'flex' : 'none';
        document.getElementById('newTabBrowseBtn').setAttribute('aria-expanded', String(show));
    }

    setNewTabError(message) {
        const el = document.getElementById('newTabError');
        el.textContent = message || '';
        el.style.display = message ? '' : 'none';
    }

    // Folders to offer, most relevant first: the active tab's, the other open
    // tabs', then the ones started in lately on this browser.
    newTabRecentDirs() {
        const dirs = [this.currentWorkingDir];
        const sessions = this.sessionTabManager && this.sessionTabManager.activeSessions;
        if (sessions) sessions.forEach(s => dirs.push(s.workingDir));
        dirs.push(...this.loadStored('cc-web-recent-dirs', []));
        return [...new Set(dirs.filter(d => typeof d === 'string' && d))];
    }

    renderNewTabRecent() {
        const box = document.getElementById('newTabRecent');
        box.textContent = '';
        this.newTabRecentDirs().filter(d => !this.nonProjectDirReason(d)).slice(0, 8).forEach(dir => {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = dir === this.currentFolderPath ? 'nt-chip active' : 'nt-chip';
            chip.textContent = dir.split('/').pop() || dir;
            chip.title = dir;
            chip.dataset.dir = dir;
            box.appendChild(chip);
        });
    }

    // The folder is what the rest of the dialog hangs off: the default name,
    // the conversation list and the recent-folder highlight all follow it.
    newTabDirChanged() {
        if (!document.getElementById('newTabModal').classList.contains('active')) return;
        this.setNewTabError(null);
        this.renderNewTabRecent();
        if (this.newSessionMode === 'resume') this.setNewSessionMode('resume');
        else this.syncNewTabName();
    }

    // Prefill the name — the picked conversation's title, else the folder's
    // name — unless the user has typed one themselves.
    syncNewTabName() {
        const nameInput = document.getElementById('sessionName');
        if (nameInput.dataset.userEdited === 'true') return;
        nameInput.value = this.selectedConversation
            ? this.conversationName(this.selectedConversation)
            // In space mode the folder-name case becomes task N: the folder is
            // the same for every task in the group, so its name says nothing
            // about WHICH task this is.
            : (this._newTabSpace && this.spacesSidebar
                ? this.spacesSidebar.nextTaskName(this._newTabSpace.id)
                : ((this.currentFolderPath || '').split('/').pop() || ''));
    }

    loadStored(key, fallback) {
        try {
            const value = JSON.parse(localStorage.getItem(key));
            return value == null ? fallback : value;
        } catch (_) {
            return fallback;
        }
    }

    forgetRecentDir(dir) {
        try {
            const recent = this.loadStored('cc-web-recent-dirs', []).filter(d => d !== dir);
            localStorage.setItem('cc-web-recent-dirs', JSON.stringify(recent));
        } catch (_) { /* storage blocked: it just stays offered */ }
    }

    // What the next dialog prefills: this folder first among the recent ones,
    // and these launch options. Skipping permissions is never remembered — it
    // has to be asked for each time.
    rememberNewTab(dir, options) {
        try {
            const recent = [dir, ...this.loadStored('cc-web-recent-dirs', []).filter(d => d !== dir)].slice(0, 8);
            localStorage.setItem('cc-web-recent-dirs', JSON.stringify(recent));
            localStorage.setItem('cc-web-last-start-options', JSON.stringify({
                model: options.model || '',
                permissionMode: options.permissionMode || '',
                effort: options.effort || ''
            }));
        } catch (_) { /* storage full or blocked: prefill just falls back */ }
    }

    // Returns whether the folder loaded, so callers can fall back.
    async loadFolders(path = null) {
        const showHidden = document.getElementById('showHiddenFolders').checked;
        const params = new URLSearchParams();
        if (path) params.append('path', path);
        if (showHidden) params.append('showHidden', 'true');
        
        this._lastFolderStatus = 0; // 0 = no answer (network)
        try {
            const response = await this.authFetch(`/api/folders?${params}`);
            this._lastFolderStatus = response.status;
            if (!response.ok) {
                // Handle 401 specifically - show auth prompt
                if (response.status === 401) {
                    console.log('Authentication required - showing login prompt');
                    window.authManager.showLoginPrompt();
                    return false;
                }
                const error = await response.json();
                throw new Error(error.message || 'Failed to load folders');
            }
            
            const data = await response.json();
            this.currentFolderPath = data.currentPath;
            this.renderFolders(data);
            this.newTabDirChanged();
            return true;
        } catch (error) {
            console.error('Failed to load folders:', error);
            this.setNewTabError(`Can't open the folder: ${error.message}`);
            return false;
        }
    }

    renderFolders(data) {
        const pathInput = document.getElementById('currentPathInput');
        const folderList = document.getElementById('folderList');
        const upBtn = document.getElementById('folderUpBtn');
        
        // Update path display. Scrolled to its end: on a narrow screen the
        // folder's own name is the part worth seeing, not the /home/… prefix.
        pathInput.value = data.currentPath;
        if (document.activeElement !== pathInput) pathInput.scrollLeft = pathInput.scrollWidth;
        
        // Enable/disable up button
        upBtn.disabled = !data.parentPath;
        
        // Clear and populate folder list
        folderList.innerHTML = '';

        // ".." entry to step up to the parent, reachable directly from the list
        // (in addition to the up-arrow in the path bar). Shown even when there
        // are no subfolders, so you're never stuck in a leaf directory.
        if (data.parentPath) {
            const upItem = document.createElement('div');
            upItem.className = 'folder-item folder-item-parent';
            upItem.innerHTML = `
                <svg class="folder-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M14 19a2 2 0 0 0 2-2V9l-2-3H9a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2z"/>
                    <polyline points="12 15 9 12 12 9"/>
                    <line x1="9" y1="12" x2="16" y2="12"/>
                </svg>
                <span class="folder-name">.. (up one level)</span>
            `;
            upItem.addEventListener('click', () => this.loadFolders(data.parentPath));
            folderList.appendChild(upItem);
        }

        if (data.folders.length === 0) {
            const empty = document.createElement('div');
            empty.className = 'empty-folder-message';
            empty.textContent = data.parentPath ? 'No subfolders here' : 'No folders';
            folderList.appendChild(empty);
            return;
        }

        data.folders.forEach(folder => {
            const folderItem = document.createElement('div');
            folderItem.className = 'folder-item';
            folderItem.innerHTML = `
                <svg class="folder-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
                </svg>
                <span class="folder-name">${folder.name}</span>
                ${folder.isSymlink ? '<span class="folder-symlink" title="Symbolic link">↗</span>' : ''}
            `;
            folderItem.addEventListener('click', () => this.loadFolders(folder.path));
            folderList.appendChild(folderItem);
        });
    }

    async navigateToParent() {
        if (this.currentFolderPath) {
            const parentPath = this.currentFolderPath.split('/').slice(0, -1).join('/') || '/';
            await this.loadFolders(parentPath);
        }
    }

    async navigateToHome() {
        await this.loadFolders();
    }

    showCreateFolderInput() {
        const createBar = document.getElementById('folderCreateBar');
        const input = document.getElementById('newFolderNameInput');
        this.toggleNewTabBrowser(true);
        createBar.style.display = 'flex';
        input.value = '';
        input.focus();
    }

    hideCreateFolderInput() {
        const createBar = document.getElementById('folderCreateBar');
        const input = document.getElementById('newFolderNameInput');
        createBar.style.display = 'none';
        input.value = '';
    }

    // POST /api/create-folder. Shared by the new tab dialog and the file
    // explorer drawer; throws with the server's reason ("Folder already exists").
    async requestCreateFolder(parentPath, folderName) {
        const response = await this.authFetch('/api/create-folder', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ parentPath, folderName })
        });
        if (response.ok) return response.json();
        if (response.status === 401) {
            window.authManager.showLoginPrompt();
            throw new Error('Authentication required');
        }
        const error = await response.json().catch(() => ({}));
        throw new Error(error.message || 'Failed to create folder');
    }

    async createFolder() {
        const input = document.getElementById('newFolderNameInput');
        const folderName = input.value.trim();
        
        if (!folderName) {
            this.setNewTabError('Enter a folder name.');
            return;
        }
        
        if (folderName.includes('/') || folderName.includes('\\')) {
            this.setNewTabError('A folder name can\'t contain / or \\.');
            return;
        }
        
        try {
            await this.requestCreateFolder(this.currentFolderPath || '/', folderName);
            // Hide the input and reload the folder list
            this.hideCreateFolderInput();
            await this.loadFolders(this.currentFolderPath);
        } catch (error) {
            console.error('Failed to create folder:', error);
            this.setNewTabError(`Creating the folder failed: ${error.message}`);
        }
    }

    async closeSession() {
        try {
            // Send close session message via WebSocket if connected
            if (this.socket && this.socket.readyState === WebSocket.OPEN) {
                this.send({ type: 'close_session' });
            }
            
            // Clear the working directory on the server
            const response = await this.authFetch('/api/close-session', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                }
            });
            
            if (!response.ok) {
                const error = await response.json();
                throw new Error(error.message || 'Failed to close session');
            }
            
            // Reset the local state
            this.selectedWorkingDir = null;
            this.currentFolderPath = null;
            
            // Hide the close session button
            // Close session buttons removed with header
            
            // Disconnect WebSocket
            this.disconnect();
            
            // Clear terminal
            this.clearTerminal();
            
            // Show folder browser again
            this.openNewTabDialog();
            
        } catch (error) {
            console.error('Failed to close session:', error);
            this.showError(`Failed to close session: ${error.message}`);
        }
    }

    // Session Management Methods
    toggleSessionDropdown() {
        // Session dropdown removed with header - using tabs instead
    }
    
    showMobileSessionsModal() {
        document.getElementById('mobileSessionsModal').classList.add('active');
        
        // Prevent body scroll on mobile when modal is open
        if (this.isMobile) {
            document.body.style.overflow = 'hidden';
        }
        
        this.loadMobileSessions();
    }
    
    hideMobileSessionsModal() {
        document.getElementById('mobileSessionsModal').classList.remove('active');
        
        // Restore body scroll
        if (this.isMobile) {
            document.body.style.overflow = '';
        }
    }
    
    async loadMobileSessions() {
        try {
            const response = await this.authFetch('/api/sessions/list');
            if (!response.ok) throw new Error('Failed to load sessions');
            
            const data = await response.json();
            this.claudeSessions = data.sessions;
            this.renderMobileSessionList();
        } catch (error) {
            console.error('Failed to load sessions:', error);
        }
    }

    // The menu's Sessions list and the toolbar's are one panel (conversations.js),
    // so they cannot disagree: sessions AND the folder's unopened conversations,
    // in both places. This used to be a second, hand-rolled list that showed only
    // sessions — a conversation with no session was invisible here, and a session
    // that had never started Claude was invisible there.
    renderMobileSessionList() {
        const list = document.getElementById('mobileSessionList');
        if (!list || !window.conversationList) return;
        const dir = this.currentWorkingDir || this.selectedWorkingDir || null;
        window.conversationList.modalDir = dir;
        window.conversationList.renderPanel(list, { dir });
    }
    
    // Reconcile picker: shown on refresh only when the persisted tab set doesn't
    // match the server. Lists every server session; the user checks which to open
    // as tabs, picks the active one, can delete strays, or create a new session.
    showSessionReconcileModal(reconcile) {
        const esc = (t) => String(t == null ? '' : t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
        const { server = [], persisted = { ids: [], activeId: null }, dead = [], extra = [] } = reconcile || {};
        const persistedIds = new Set(persisted.ids);
        // Sessions new to this device (made on another one) are ticked too
        // (user 2026-11-07, 「同意」): left unticked they became ignored and
        // their spaces looked empty on the phone.
        const extraIds = new Set(extra);
        document.querySelectorAll('.session-reconcile-modal').forEach((m) => m.remove());
        const modal = document.createElement('div');
        modal.className = 'session-modal active session-reconcile-modal';
        const rows = server.map((sv) => {
            const checked = (persistedIds.has(sv.id) || extraIds.has(sv.id)) ? 'checked' : '';
            const isActive = sv.id === persisted.activeId;
            const folder = sv.workingDir ? sv.workingDir.split(/[\\/]/).filter(Boolean).pop() : '';
            const statusText = sv.active ? this.getAlias() + ' running' : 'Idle';
            const isNew = extraIds.has(sv.id) ? '<span class="rc-new">Created on another device</span>' : '';
            return `
            <div class="session-item reconcile-row" data-id="${esc(sv.id)}">
              <input type="checkbox" class="rc-open" ${checked} aria-label="Open">
              <div class="session-details">
                <div class="session-name">${esc(sv.name)}${isNew}</div>
                <div class="session-meta"><span class="dot ${sv.active ? 'dot-on' : 'dot-idle'}"></span> ${esc(statusText)}${folder ? ' · ' + esc(folder) : ''}</div>
              </div>
              <label class="rc-current" title="Make this the current task"><input type="radio" name="rc-active" value="${esc(sv.id)}" ${isActive ? 'checked' : ''}> Current</label>
              <button class="btn-icon rc-del" title="Delete task">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
              </button>
            </div>`;
        }).join('');
        const notes = [];
        if (dead.length) notes.push(`${dead.length} tab(s) on this device point to tasks that no longer exist and will be removed.`);
        if (extra.length) notes.push(`${extra.length} task(s) were created on another device and open here too by default. Untick any you don't want on this device; they still show, dimmed, under their space.`);
        modal.innerHTML = `
          <div class="modal-content">
            <div class="modal-header"><h2>Restore tasks</h2><button class="close-btn rc-close" type="button" aria-label="Close">&times;</button></div>
            <p class="rc-note">The tabs on this device don't match the tasks on the server. Choose the tasks to open:</p>
            ${notes.map((n) => `<p class="rc-note">${esc(n)}</p>`).join('')}
            <div class="session-list">${rows || '<div class="no-sessions">No tasks</div>'}</div>
            <div class="modal-actions">
              <button class="btn btn-secondary" id="rcNew">+ New task</button>
              <button class="btn btn-primary" id="rcConfirm">Open</button>
            </div>
          </div>`;
        document.body.appendChild(modal);

        const byId = new Map(server.map((s) => [s.id, s]));
        const stm = this.sessionTabManager;
        const openTabs = async (ids, activeId) => {
            ids.forEach((id) => { const sv = byId.get(id); if (sv) stm.addTab(sv.id, sv.name, sv.active ? 'active' : 'idle', sv.workingDir, false); });
        };
        const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); dismiss(); } };
        const teardown = () => { document.removeEventListener('keydown', onKey, true); modal.remove(); };

        // Closed without choosing (GAP-15): reopen what this device already
        // had and decide nothing else — no session is marked ignored, and the
        // new ones wait as dim rows in their spaces.
        const dismiss = async () => {
            teardown();
            const keep = persisted.ids.filter((id) => byId.has(id));
            await openTabs(keep);
            stm.saveTabState();
            const activeId = keep.includes(persisted.activeId) ? persisted.activeId : (keep[0] || null);
            this.hideOverlay();
            if (activeId) await stm.switchToTab(activeId);
            else if (stm.sidebar && stm.sidebar.isNarrow()) stm.sidebar.toggleDrawer();
        };
        document.addEventListener('keydown', onKey, true);
        modal.querySelector('.rc-close').addEventListener('click', dismiss);
        modal.addEventListener('click', (e) => { if (e.target === modal) dismiss(); });

        modal.querySelectorAll('.rc-del').forEach((btn) => btn.addEventListener('click', (e) => {
            e.preventDefault(); e.stopPropagation();
            const row = btn.closest('.reconcile-row');
            const id = row && row.dataset.id;
            if (id && confirm('Delete this task? This can\'t be undone.')) { this.deleteSession(id, { skipConfirm: true }); row.remove(); }
        }));
        modal.querySelector('#rcNew').addEventListener('click', () => { teardown(); this.openNewTabDialog(); });
        modal.querySelector('#rcConfirm').addEventListener('click', async () => {
            const rowsEls = [...modal.querySelectorAll('.reconcile-row')];
            const chosen = rowsEls.filter((r) => r.querySelector('.rc-open').checked).map((r) => r.dataset.id);
            const activeRadio = modal.querySelector('input[name="rc-active"]:checked');
            let activeId = activeRadio ? activeRadio.value : (chosen[0] || null);
            if (activeId && !chosen.includes(activeId)) activeId = chosen[0] || null;
            teardown();
            // Keep the persisted order for surviving ids, then append newly-chosen ones.
            const ordered = [...persisted.ids.filter((id) => chosen.includes(id)), ...chosen.filter((id) => !persisted.ids.includes(id))];
            await openTabs(ordered);
            // Sessions still on the server but left unchecked = seen-but-not-opened;
            // remember them so a later refresh doesn't re-prompt for the same ones.
            // They are not hidden: the sidebar lists them as dim rows.
            const chosenSet = new Set(chosen);
            // rowsEls was captured before modal.remove(); deleted rows are already
            // gone from it. Remaining-but-unchecked rows = seen-but-not-opened.
            const ignoredIds = rowsEls.map((r) => r.dataset.id).filter((id) => !chosenSet.has(id));
            stm.saveTabState(ignoredIds);
            if (activeId) { await stm.switchToTab(activeId); this.hideOverlay(); }
            else { this.hideOverlay(); this.openNewTabDialog(); }
        });
    }

    async loadSessions() {
        try {
            const response = await this.authFetch('/api/sessions/list');
            if (!response.ok) throw new Error('Failed to load sessions');
            
            const data = await response.json();
            this.claudeSessions = data.sessions;
            this.renderSessionList();
        } catch (error) {
            console.error('Failed to load sessions:', error);
        }
    }
    
    renderSessionList() {
        // This method is deprecated - sessions are now displayed as tabs
        // The sessionList element no longer exists as we use tabs instead
        // Keeping empty method to avoid errors from old code references
        return;
    }
    
    handleSessionAction(action, sessionId) {
        switch (action) {
            case 'join':
                this.showSession(sessionId);
                break;
            case 'leave':
                this.leaveSession();
                break;
            case 'delete':
                this.deleteSession(sessionId);
                break;
        }
    }
    
    async joinSession(sessionId) {
        // Ensure we're connected first
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
            // Check if we're already connecting (readyState === 0 means CONNECTING)
            if (this.socket && this.socket.readyState === WebSocket.CONNECTING) {
                // Wait for existing connection to complete
                await new Promise((resolve) => {
                    const checkConnection = setInterval(() => {
                        if (this.socket.readyState === WebSocket.OPEN) {
                            clearInterval(checkConnection);
                            resolve();
                        }
                    }, 50);
                    // Timeout after 5 seconds
                    setTimeout(() => {
                        clearInterval(checkConnection);
                        resolve();
                    }, 5000);
                });
            } else {
                // No socket or socket is closed, create new connection
                await this.connect();
                // Wait a bit for connection to establish
                await new Promise(resolve => setTimeout(resolve, 100));
            }
        }
        
        // Create a promise that resolves when we receive session_joined message
        return new Promise((resolve) => {
            // Store the resolve function to call when we get the response
            this.pendingJoinResolve = resolve;
            this.pendingJoinSessionId = sessionId;
            
            // Send the join request
            this.send({ type: 'join_session', sessionId });
            
            // Set a timeout in case the response never comes
            setTimeout(() => {
                if (this.pendingJoinResolve) {
                    this.pendingJoinResolve = null;
                    this.pendingJoinSessionId = null;
                    resolve(); // Resolve anyway after timeout
                }
            }, 2000);
        });
    }
    
    leaveSession() {
        this.send({ type: 'leave_session' });
        // Session dropdown removed - using tabs
    }
    
    // skipConfirm: for callers that already asked (the reconcile picker), so the
    // user isn't made to confirm the same deletion twice.
    async deleteSession(sessionId, { skipConfirm = false } = {}) {
        if (!skipConfirm && !confirm('Are you sure you want to delete this session? This will stop any running Claude process.')) {
            return;
        }

        try {
            const response = await this.authFetch(`/api/sessions/${sessionId}`, {
                method: 'DELETE'
            });
            
            if (!response.ok) throw new Error('Failed to delete session');
            
            this.loadSessions();
            
            if (sessionId === this.currentClaudeSessionId) {
                this.currentClaudeSessionId = null;
                this.currentClaudeSessionName = null;
                this.updateSessionButton('Sessions');
                this.clearTerminalWriteQueue();
                this.terminal.clear();
                this.showOverlay('startPrompt');
            }
        } catch (error) {
            console.error('Failed to delete session:', error);
            this.showError('Failed to delete session');
        }
    }
    
    // The active tab's name as the tab bar has it now. currentClaudeSessionName
    // is only written when a session is joined, so switching to a tab that was
    // already open, or renaming one, left it naming another session (GAP-09).
    activeSessionName() {
        const id = this.currentClaudeSessionId;
        if (!id) return null;
        const session = this.sessionTabManager && this.sessionTabManager.activeSessions.get(id);
        return (session && session.name) || this.currentClaudeSessionName || 'this session';
    }

    updateSessionButton(text) {
        // Session button removed with header - using tabs instead
        console.log('Session:', text);
    }
    
    setupMobileSessionsModal() {
        const closeMobileSessionsBtn = document.getElementById('closeMobileSessionsModal');
        const newSessionBtnMobile = document.getElementById('newSessionBtnMobile');
        
        if (closeMobileSessionsBtn) {
            closeMobileSessionsBtn.addEventListener('click', () => this.hideMobileSessionsModal());
        }
        if (newSessionBtnMobile) {
            newSessionBtnMobile.addEventListener('click', () => {
                this.hideMobileSessionsModal();
                this.openNewTabDialog();
            });
        }
    }
    
    // Switch the new tab dialog between starting empty and continuing one of
    // Claude's existing conversations in the chosen folder.
    setNewSessionMode(mode) {
        const resuming = mode === 'resume';
        this.newSessionMode = resuming ? 'resume' : 'new';
        this.selectedConversation = null;

        document.querySelectorAll('#sessionModeToggle .session-mode-btn').forEach(btn => {
            btn.classList.toggle('active', (btn.dataset.mode === 'resume') === resuming);
        });
        const picker = document.getElementById('resumePicker');
        if (picker) picker.style.display = resuming ? '' : 'none';
        this.syncNewTabName();

        if (!resuming || !window.conversationList || !this.currentFolderPath) return;
        window.conversationList.renderPicker(document.getElementById('newSessionConversations'), {
            dir: this.currentFolderPath,
            onPick: (conv) => {
                this.selectedConversation = conv;
                // The conversation's own title is a better tab name than the
                // folder name — unless the user has typed one themselves.
                this.syncNewTabName();
            }
        });
    }

    // A tab name from a conversation. Its title is a whole first prompt, which
    // is far more than a tab can show, so it is cut to tab length here rather
    // than left to be clipped in the middle of the tab strip.
    conversationName(conv) {
        const title = (conv.title || '').trim();
        if (!title) return `Conversation ${conv.id.slice(0, 8)}`;
        return title.length > 40 ? `${title.slice(0, 39)}…` : title;
    }

    async createNewSession({ dangerous = false } = {}) {
        // Every click while the request is in flight used to create another
        // session: the dialog stays open and the button stays live until the
        // POST comes back, so an impatient second click is a second session and
        // a second tab. Measured: three clicks, three sessions.
        if (this._creatingSession) return;
        this._creatingSession = true;
        const startBtn = document.getElementById('newTabStartBtn');
        const dangerBtn = document.getElementById('newTabDangerousBtn');
        const startLabel = startBtn.textContent;
        startBtn.disabled = dangerBtn.disabled = true;
        startBtn.textContent = 'Starting…';

        try {
            // A path typed into the bar but not yet entered is still the one meant.
            const typed = document.getElementById('currentPathInput').value.trim();
            if (typed && typed !== this.currentFolderPath && !(await this.loadFolders(typed))) return;

            const workingDir = this.currentFolderPath;
            if (!workingDir) {
                this.setNewTabError('Choose a project folder first.');
                return;
            }
            const reason = this.nonProjectDirReason(workingDir);
            if (reason) {
                this.setNewTabError(reason);
                return;
            }
            const resuming = this.newSessionMode === 'resume';
            if (resuming && !this.selectedConversation) {
                this.setNewTabError('Pick a conversation to continue from the list first.');
                return;
            }
            const resumeId = resuming ? this.selectedConversation.id : undefined;
            const name = document.getElementById('sessionName').value.trim()
                || (this._newTabSpace && this.spacesSidebar ? this.spacesSidebar.nextTaskName(this._newTabSpace.id) : '')
                || workingDir.split('/').pop() || `Session ${new Date().toLocaleString()}`;
            const options = {};
            const model = document.getElementById('newTabModelSelect').value;
            const permissionMode = document.getElementById('newTabPermissionSelect').value;
            const effort = document.getElementById('newTabEffortSelect').value;
            if (model) options.model = model;
            if (permissionMode) options.permissionMode = permissionMode;
            if (effort) options.effort = effort;
            if (dangerous) options.dangerouslySkipPermissions = true;

            // Typed, and still there: a box typed into and then emptied falls
            // back to the folder name above, which is not a name anyone gave.
            const nameBox = document.getElementById('sessionName');
            const customName = nameBox.dataset.userEdited === 'true' && nameBox.value.trim() !== '';
            const created = await this.requestSession({
                name, workingDir, resumeId, customName,
                spaceId: this._newTabSpace ? this._newTabSpace.id : undefined
            });
            if (!created) {
                // Refused (already open elsewhere, or gone). The list is stale, so
                // redraw it rather than leaving the dead row selected.
                if (resuming) this.setNewSessionMode('resume');
                return;
            }

            this.selectedWorkingDir = workingDir;
            this.rememberNewTab(workingDir, options);
            // Start as soon as the new tab joins: session_joined takes this
            // instead of raising the Start prompt. Set before the tab exists —
            // the join lands while attachSessionTab is still awaiting.
            this.pendingStart = { options, sessionId: created.sessionId };
            this.hideNewTabDialog({ cancelled: false });
            await this.attachSessionTab(created.sessionId, name, workingDir, created.session ? created.session.spaceId : undefined);
        } finally {
            // Always restored, including on the refusal paths above: a dialog
            // left with a dead button is worse than the duplicate it prevents.
            this._creatingSession = false;
            startBtn.disabled = dangerBtn.disabled = false;
            startBtn.textContent = startLabel;
        }
    }

    // POST /api/sessions/create, with the resume-specific failures spelled out.
    // Returns the created session, or null if the server refused.
    async requestSession({ name, workingDir, resumeId, customName = false, spaceId = undefined }) {
        try {
            const response = await this.authFetch('/api/sessions/create', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name, workingDir, resumeId, customName, spaceId })
            });

            if (response.status === 409) {
                // One conversation, one tab: a second Claude on the same
                // transcript would corrupt it. Go to the tab that has it.
                const data = await response.json().catch(() => ({}));
                // Held by another user: there is no tab of ours to go to.
                if (!data.sessionId) {
                    this.showToast(data.message || 'Another user is using this conversation', true, 5000);
                    return null;
                }
                this.showToast('This conversation is already open in another tab, switching to it', true);
                if (data.sessionId && this.sessionTabManager) {
                    this.hideNewTabDialog({ cancelled: false });
                    await this.sessionTabManager.switchToTab(data.sessionId);
                }
                return null;
            }
            if (response.status === 404) {
                this.showToast('This conversation is no longer in this folder', true);
                return null;
            }
            if (!response.ok) throw new Error(`create failed: ${response.status}`);

            return await response.json();
        } catch (error) {
            console.error('Failed to create session:', error);
            this.showToast('Creating the session failed. Check your connection and try again', true, 5000);
            return null;
        }
    }

    // Give a freshly created session a tab and switch to it. The caller passes
    // the server's own answer for the space (created.session.spaceId), which
    // already reflects any by-directory defaulting.
    async attachSessionTab(sessionId, name, workingDir, spaceId = undefined) {
        if (this.sessionTabManager) {
            this.sessionTabManager.addTab(sessionId, name, 'idle', workingDir, true, spaceId);
            // switchToTab will handle joining the session
            await this.sessionTabManager.switchToTab(sessionId);
        } else {
            // No tab manager, open it directly — still through showSession, so it
            // gets its own terminal and keeps it.
            await this.showSession(sessionId);
        }
        this.loadSessions();
    }

    // Toolbar history entry (conversations.js): open a recorded conversation in
    // a new tab, resumed. Returns false when the server refused, so the caller
    // can put its list back up.
    async openConversationInTab(conv, dir) {
        const workingDir = dir || this.currentWorkingDir || this.selectedWorkingDir;
        if (!workingDir) {
            this.showToast('No folder selected', true);
            return false;
        }
        const name = this.conversationName(conv);
        const created = await this.requestSession({ name, workingDir, resumeId: conv.id });
        if (!created) return false;
        await this.attachSessionTab(created.sessionId, name, workingDir);
        return true;
    }
    
    setupPlanDetector() {
        // Plan detection is now driven by structured Claude Code hook events
        // (see the 'hook_event' WebSocket case) instead of scraping terminal
        // output. This only wires the plan modal's buttons.
        this.planModal = document.getElementById('planModal');

        const acceptBtn = document.getElementById('acceptPlanBtn');
        const rejectBtn = document.getElementById('rejectPlanBtn');
        const closeBtn = document.getElementById('closePlanBtn');

        if (acceptBtn) acceptBtn.addEventListener('click', () => this.acceptPlan());
        if (rejectBtn) rejectBtn.addEventListener('click', () => this.rejectPlan());
        if (closeBtn) closeBtn.addEventListener('click', () => this.hidePlanModal());
    }
    
    // A structured Claude Code hook event relayed by the server — from a view,
    // or from a split pane whose session has no connected view (splits.js).
    handleHookEvent(message, fallbackSessionId = null) {
        const sessionId = message.sessionId || fallbackSessionId;
        // The ExitPlanMode PreToolUse event carries the full plan text —
        // this replaces the old terminal-scraping plan detector.
        if (message.tool_name === 'ExitPlanMode' &&
            message.tool_input && message.tool_input.plan) {
            this.showPlanModal({ content: message.tool_input.plan, sessionId });
        }
        // ccweb-companion mod: a Bash call waiting for the web dialog's
        // answer. The mod's request is held server-side until a button.
        if (message.event === 'ccweb_permission_request') {
            this.showPermissionRequestCard(message);
        }
        // ccweb-companion mod: a hand-off between tasks moved a step.
        if (message.event === 'ccweb_peer_thread') {
            if (window.peerThreads) window.peerThreads.onThread(message.thread);
            return;
        }
        if (this.sessionTabManager) this.sessionTabManager.hookEvent(sessionId, message);
        // A finished turn is when a new question lands in the
        // transcript — re-match that session's rail right away.
        if (message.event === 'Stop') this.refreshTurnRails(sessionId, true);
    }

    showPlanModal(plan) {
        const modal = document.getElementById('planModal');
        const content = document.getElementById('planContent');

        content.innerHTML = this.renderPlanMarkdown(plan.content || '');
        // The answer goes to the session that asked, which is not always the
        // one on screen (a background tab, the other split pane).
        this._planSessionId = plan.sessionId || null;
        modal.classList.add('active');
        // The statusbar stops sending keystrokes while a menu is on screen —
        // anything sent would answer the plan approval instead.
        if (this.sessionStatusbar) this.sessionStatusbar.refresh();

        // Play a subtle notification sound (optional)
        this.playNotificationSound();
    }

    // ccweb-companion mod: a Bash call awaiting the web dialog's answer. The
    // mod's POST is held server-side until one of these buttons POSTs the
    // decision back, or 120 s pass and the server allows through on its own.
    showPermissionRequestCard(message) {
        const callId = message.call_id;
        const sessionId = message.sessionId;
        if (!callId || !sessionId) return;
        if (document.getElementById('ccwebPermCard')) return; // one at a time

        const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const card = document.createElement('div');
        card.id = 'ccwebPermCard';
        card.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:10000;display:flex;align-items:center;justify-content:center;';
        card.innerHTML = `
          <div style="background:var(--bg-elevated,#1e1e1e);color:var(--text,#eee);border-radius:10px;padding:20px;max-width:560px;width:92%;box-shadow:0 8px 40px rgba(0,0,0,.5);">
            <div style="font-weight:600;font-size:15px;margin-bottom:10px;">Claude wants to run a command (ccweb-companion)</div>
            <pre style="background:rgba(127,127,127,.15);padding:10px;border-radius:6px;white-space:pre-wrap;word-break:break-all;max-height:200px;overflow:auto;font-size:12px;margin:0 0 14px;">${esc(message.tool_input && message.tool_input.command)}</pre>
            <div style="display:flex;gap:10px;justify-content:flex-end;">
              <button data-decision="deny" style="padding:8px 16px;border-radius:6px;border:1px solid #888;background:transparent;color:inherit;cursor:pointer;">Deny</button>
              <button data-decision="allow" style="padding:8px 16px;border-radius:6px;border:0;background:#2f7df6;color:#fff;cursor:pointer;">Allow</button>
            </div>
          </div>`;
        card.addEventListener('click', (ev) => {
            const decision = ev.target && ev.target.dataset && ev.target.dataset.decision;
            if (!decision) return;
            card.remove();
            this.answerPermissionRequest(sessionId, callId, decision);
        });
        document.body.appendChild(card);
        this.playNotificationSound();
    }

    async answerPermissionRequest(sessionId, callId, decision) {
        try {
            await fetch(`/api/hooks/${encodeURIComponent(sessionId)}/answer`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...window.authManager.getAuthHeaders() },
                body: JSON.stringify({ call_id: callId, decision })
            });
        } catch (_) { /* the server's 120 s timeout allows through */ }
    }
    
    // Render the plan markdown (from Claude's ExitPlanMode tool_input.plan) to
    // safe HTML. HTML is escaped first (the text is model output), fenced code
    // blocks are pulled out before inline formatting so their contents aren't
    // mangled by the bold/italic/backtick passes, then headings and inline marks
    // are applied to the prose. The container is `white-space: pre-wrap`, so
    // line breaks are preserved without extra <br>/<p> wrapping.
    renderPlanMarkdown(md) {
        const esc = (s) => s
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');

        // 1) Extract fenced code blocks to placeholders (before escaping prose).
        const blocks = [];
        let text = md.replace(/```[^\n`]*\n?([\s\S]*?)```/g, (_, code) => {
            const i = blocks.push(`<pre><code>${esc(code.replace(/\n$/, ''))}</code></pre>`) - 1;
            return ` CB${i} `;
        });

        // 2) Escape the remaining prose, then apply block/inline markdown.
        text = esc(text)
            .replace(/^### (.*)$/gm, '<h3>$1</h3>')
            .replace(/^## (.*)$/gm, '<h2>$1</h2>')
            .replace(/^# (.*)$/gm, '<h1>$1</h1>')
            .replace(/`([^`]+)`/g, '<code>$1</code>')
            .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
            .replace(/\*([^*]+)\*/g, '<em>$1</em>');

        // 3) Restore the code blocks.
        return text.replace(/ CB(\d+) /g, (_, i) => blocks[Number(i)]);
    }

    hidePlanModal() {
        const modal = document.getElementById('planModal');
        modal.classList.remove('active');
        // The statusbar's keystroke guard lifts with the menu.
        if (this.sessionStatusbar) this.sessionStatusbar.refresh();
    }
    
    acceptPlan() {
        // Current Claude presents plan approval as a menu (❯1. Yes … / 2 / 3),
        // not a y/n prompt. Enter selects the highlighted default ("Yes"), which
        // approves the plan. (The old 'y\n' only worked by accident via the \n.)
        // Enter → approve (select default menu item)
        if (!this.sendInput('\r', this._planSessionId)) {
            this.showToast('That task is not connected; answer in its terminal', true);
            return;
        }

        this.hidePlanModal();

        // Show confirmation
        this.showNotification('Plan accepted! Claude will begin implementation.');
    }
    
    rejectPlan() {
        // Reject = back out of the plan-approval menu. Escape cancels the menu
        // and returns to plan mode (verified against Claude 2.1.218) without
        // approving. (The old 'n\n' actually approved: 'n' isn't a menu key and
        // the trailing newline selected the default "Yes".)
        // Escape → cancel approval, stay in plan mode
        if (!this.sendInput('\x1b', this._planSessionId)) {
            this.showToast('That task is not connected; answer in its terminal', true);
            return;
        }

        this.hidePlanModal();

        // Show confirmation
        this.showNotification('Plan rejected. You can provide feedback to Claude.');
    }
    
    updatePlanModeIndicator(isActive) {
        const statusElement = document.getElementById('status');
        if (!statusElement) return; // No explicit status area in current UI
        if (isActive) {
            statusElement.innerHTML = `<span class="icon" style="color: var(--success);">${window.icons?.clipboard?.(14) || ''}</span> Plan Mode Active`;
        } else {
            if (this.socket && this.socket.readyState === WebSocket.OPEN) {
                statusElement.textContent = 'Connected';
                statusElement.className = 'status connected';
            }
        }
    }
    
    showNotification(message) {
        // Simple notification - you could enhance this with a toast notification
        const notification = document.createElement('div');
        notification.className = 'notification';
        notification.textContent = message;
        notification.style.cssText = `
            position: fixed;
            top: 20px;
            right: 20px;
            background: var(--accent);
            color: white;
            padding: 12px 20px;
            border-radius: 8px;
            z-index: 10002;
            animation: slideIn 0.3s ease;
        `;
        
        document.body.appendChild(notification);
        
        setTimeout(() => {
            notification.style.animation = 'slideOut 0.3s ease';
            setTimeout(() => notification.remove(), 300);
        }, 3000);
    }
    
    // The plan modal's chime. It used to play an embedded WAV that was cut
    // short (its header promised 1546 bytes of samples, 568 were there), so
    // the browser refused it and it never sounded (GAP-10). Now the same
    // WebAudio blip as the bell, a fifth lower so the two can be told apart.
    playNotificationSound() {
        this.playBeep(660);
    }

}

// Add animation keyframes
const style = document.createElement('style');
style.textContent = `
    @keyframes slideIn {
        from { transform: translateX(100%); opacity: 0; }
        to { transform: translateX(0); opacity: 1; }
    }
    @keyframes slideOut {
        from { transform: translateX(0); opacity: 1; }
        to { transform: translateX(100%); opacity: 0; }
    }
`;
document.head.appendChild(style);

document.addEventListener('DOMContentLoaded', () => {
    const app = new ClaudeCodeWebInterface();
    window.app = app;
    app.startHeartbeat();
});
