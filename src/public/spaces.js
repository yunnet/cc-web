// spaces.js — the spaces sidebar: 空间 (named working-directory groups) with
// 任务 (the session tabs) nested under each.
//
// Division of labour with session-manager.js is deliberate: the tab manager
// stays the single owner of the .session-tab rows — marks, rename, drag,
// context menu, keyboard shortcuts all keep working where they always lived —
// and this module owns everything AROUND them: the space groups they sit in,
// the 未分组 pseudo-group at the bottom, the header breadcrumb, the narrow-
// screen drawer and the space CRUD (rename / delete / create-a-task-here).
//
// Spaces come from the server (GET /api/spaces, persisted in spaces.json) so
// every device sees the same groups; a session's group comes with its row in
// GET /api/sessions/list (spaceId), so a tab opened on one device lands in the
// right space on another. Which groups are expanded stays in this browser's
// localStorage — like tab order (TAB-10), that is a per-device view thing.

class SpacesSidebar {
    constructor(claudeInterface) {
        this.app = claudeInterface;
        this.spaces = [];
        // sessionId → spaceId (null = 未分组). Filled from /api/sessions/list
        // rows, create responses and PATCH moves — one index every call site
        // shares, so addTab callers never have to know about spaces.
        this.sessionSpaces = new Map();
        // Every session the server lists for this user, tab or not (id → the
        // /api/sessions/list row). The ones with no tab on this device are
        // drawn as dim rows in their space, so a task made on another device
        // never looks lost (user 2026-11-07: a phone's 「Restore sessions」
        // hid six tasks and their spaces looked empty).
        this.serverSessions = new Map();
        this.collapsed = this.loadCollapsed();
        // Pinned tasks lead their group in EITHER sort mode (DSH). Per-device
        // view memory, like the collapsed list — grouping itself stays
        // server-side.
        const state = this.loadState();
        this.pinned = new Set(Array.isArray(state.pinned) ? state.pinned : []);
        this.sortMode = state.sortMode === 'recent' ? 'recent' : 'manual';
        // The dragged sidebar width in px, per-device like pinned/sortMode;
        // null = never dragged, the CSS default (264px) applies.
        this.width = Number.isFinite(state.width) ? state.width : null;
        // Per-space row watermark (DSH's 渐显): how many task rows a group
        // shows. In-memory only — folding a space resets it, a reload forgets.
        this._watermarks = new Map();
        this._searchQuery = '';
        this.setupDom();
    }

    // One entry for everything that changes what the sidebar should be
    // showing right now: watermark re-evaluation, group visibility, the
    // breadcrumb and the live search results. The tab manager calls this on
    // every state change that crosses a display boundary.
    refresh() {
        this.orderAllGroups();
        this.renderRemote();
        // Watermarks run AFTER the dim rows exist: renderRemote rebuilds its
        // box on change, and the fresh rows must be counted and hidden in the
        // same pass, not one refresh late.
        this.applyWatermarks();
        this.updateUngroupedVisibility();
        this.applyEmptyState();
        this.renderSearchResults();
        this.renderRail();
        this.updateBreadcrumb();
    }

    // ---- persistence of the per-device bits (collapsed groups) -------------
    //
    // ONE list is the truth: the ids a person folded. The DOM's .collapsed
    // class is the live copy of it. (The previous model tracked an `expanded`
    // set beside it and derived the toggle direction from "not in expanded" —
    // which is true for a FOLDED group too, so a folded group could never be
    // unfolded. Reproduced live on 32352: cgs-master folded once, chevron
    // dead from then on.)

    static STATE_KEY = 'cc-web-sidebar-state';

    loadCollapsed() {
        return new Set([...this.loadState().collapsed]);
    }

    // Everything the sidebar remembers between visits, in one place: which
    // groups are folded, which tasks are pinned, how groups are sorted.
    loadState() {
        try {
            const raw = JSON.parse(localStorage.getItem(SpacesSidebar.STATE_KEY) || '{}');
            return {
                collapsed: Array.isArray(raw.collapsed) ? raw.collapsed : [],
                pinned: Array.isArray(raw.pinned) ? raw.pinned : [],
                sortMode: raw.sortMode === 'recent' ? 'recent' : 'manual',
                width: Number.isFinite(raw.width) ? raw.width : null,
            };
        } catch (_) {
            return { collapsed: [], pinned: [], sortMode: 'manual', width: null }; // TAB-25: no storage, no crash
        }
    }

    saveState() {
        try {
            localStorage.setItem(SpacesSidebar.STATE_KEY, JSON.stringify({
                collapsed: [...this.collapsed],
                pinned: [...this.pinned],
                sortMode: this.sortMode,
                width: this.width,
            }));
        } catch (_) { /* ignore */ }
    }

    saveCollapsed() {
        try {
            localStorage.setItem(SpacesSidebar.STATE_KEY, JSON.stringify({ collapsed: [...this.collapsed] }));
        } catch (_) { /* ignore */ }
    }

    isCollapsed(id) {
        return this.collapsed.has(id);
    }

    setCollapsed(id, collapsed) {
        if (!id) return;
        if (collapsed) this.collapsed.add(id);
        else this.collapsed.delete(id);
        const group = this.tree()?.querySelector(`.space-group[data-space="${cssEscape(id)}"]`);
        group?.classList.toggle('collapsed', collapsed);
        // Folding resets the group's watermark (DSH: a reset watermark still
        // covers the interesting rows — applyWatermarks recomputes). Run it
        // HERE: nothing else does at unfold time, and the rows kept their
        // stale expanded state until the next unrelated refresh (2026-11-25).
        if (collapsed) this._watermarks.delete(id);
        this.applyWatermarks();
        this.saveState();
    }

    // ---- pinned tasks & sort mode ------------------------------------------

    isPinned(sessionId) {
        return this.pinned.has(sessionId);
    }

    togglePin(sessionId) {
        if (this.pinned.has(sessionId)) this.pinned.delete(sessionId);
        else this.pinned.add(sessionId);
        this.saveState();
        this.refresh();
    }

    toggleSortMode() {
        this.sortMode = this.sortMode === 'recent' ? 'manual' : 'recent';
        this.saveState();
        this.updateSortButton();
        this.refresh();
    }

    updateSortButton() {
        const btn = document.getElementById('sidebarSortBtn');
        if (!btn) return;
        const recent = this.sortMode === 'recent';
        btn.classList.toggle('active', recent);
        btn.setAttribute('aria-pressed', String(recent));
        btn.title = recent ? 'Sort: recently updated (click for manual)' : 'Sort: manual (click for recently updated)';
        btn.setAttribute('aria-label', btn.title);
    }

    // Order the rows inside one group: pinned first, then — in 手动 — the
    // drag order, in 最近 — strictly by last activity, newest first. The
    // manual order is rebuilt from the tab manager's tabOrder (what drags
    // maintain), NOT from this group's current DOM: pinning re-parents rows
    // for display, and un-pinning must be able to put a task back where the
    // person left it (DSH: unpinning leaves the saved position unchanged).
    orderGroupTasks(tasksEl) {
        const tabs = this.app.sessionTabManager;
        const rows = [...tasksEl.querySelectorAll('.session-tab')];
        const posOf = new Map(tabs ? tabs.getOrderedTabIds().map((id, i) => [id, i]) : []);
        const activity = (row) => {
            const s = tabs && tabs.activeSessions.get(row.dataset.sessionId);
            return s ? (s.lastActivity || s.lastAccessed || 0) : 0;
        };
        const ordered = [...rows].sort((a, b) => {
            const pa = this.pinned.has(a.dataset.sessionId) ? 0 : 1;
            const pb = this.pinned.has(b.dataset.sessionId) ? 0 : 1;
            if (pa !== pb) return pa - pb;
            if (this.sortMode === 'recent') return activity(b) - activity(a);
            return (posOf.get(a.dataset.sessionId) ?? 0) - (posOf.get(b.dataset.sessionId) ?? 0);
        });
        if (ordered.some((row, i) => row !== rows[i])) {
            ordered.forEach(row => tasksEl.appendChild(row));
        }
    }

    orderAllGroups() {
        const tabs = this.app.sessionTabManager;
        this.tree()?.querySelectorAll('.space-tasks').forEach((el) => {
            this.orderGroupTasks(el);
            // The pinned marker lives on the row (accent pin, always lit).
            if (tabs) {
                el.querySelectorAll('.session-tab').forEach((row) => {
                    row.classList.toggle('pinned', this.pinned.has(row.dataset.sessionId));
                });
            }
        });
    }

    // ---- data -----------------------------------------------------------

    async load() {
        const [spacesRes, sessionsRes] = await Promise.all([
            this.app.authFetch('/api/spaces'),
            this.app.authFetch('/api/sessions/list'),
        ]);
        if (spacesRes && spacesRes.ok) {
            const data = await spacesRes.json();
            this.spaces = Array.isArray(data.spaces) ? data.spaces : [];
        }
        if (sessionsRes && sessionsRes.ok) {
            const data = await sessionsRes.json();
            this.sessionSpaces.clear();
            this.setServerSessions(data.sessions || []);
        }
        this.render();
    }

    setServerSessions(list) {
        this.serverSessions = new Map(list.map(s => [s.id, s]));
        list.forEach(s => this.sessionSpaces.set(s.id, s.spaceId || null));
    }

    // Re-read the session list only — not the spaces, whose heads render()
    // rebuilds and would cut a rename in progress. Runs when the page comes
    // back to the front and once a minute, which is how a task created or
    // deleted on another device shows up here: session_created goes only to
    // the socket that made it.
    async syncServerSessions() {
        const res = await this.app.authFetch('/api/sessions/list').catch(() => null);
        if (!res || !res.ok) return;
        const data = await res.json().catch(() => null);
        if (!data || !Array.isArray(data.sessions)) return;
        this.setServerSessions(data.sessions);
        if (data.sessions.some(s => s.spaceId && !this.spaceById(s.spaceId))) {
            await this.reloadSpaces();   // a space made elsewhere; renders too
        } else {
            this.refresh();
        }
    }

    // The dim rows: sessions on the server with no tab on this device, under
    // their own space, newest first. Rebuilt whole on every refresh — they
    // are few and carry no state of their own.
    renderRemote() {
        const tree = this.tree();
        const tabs = this.app.sessionTabManager;
        if (!tree) return;
        const bySpace = new Map();
        for (const s of this.serverSessions.values()) {
            if (tabs && tabs.tabs.has(s.id)) continue;
            const key = (s.spaceId && this.spaceById(s.spaceId)) ? s.spaceId : '';
            if (!bySpace.has(key)) bySpace.set(key, []);
            bySpace.get(key).push(s);
        }
        if (bySpace.has('')) this.getTaskContainer(null);   // make sure 未分组 exists
        for (const group of tree.querySelectorAll('.space-group')) {
            const list = (bySpace.get(group.dataset.space || '') || [])
                .sort((a, b) => String(b.lastActivity || '').localeCompare(String(a.lastActivity || '')));
            let box = group.querySelector('.space-remote');
            group.classList.toggle('has-remote', list.length > 0);
            if (!list.length) { box?.remove(); continue; }
            if (!box) {
                box = document.createElement('div');
                box.className = 'space-remote';
                group.appendChild(box);
            }
            // refresh() runs on every tab status change; leave the rows (and
            // a finger already on one) alone unless they actually changed.
            const sig = list.map(s => `${s.id}\u0000${s.name || ''}`).join('\u0001');
            if (box.dataset.sig === sig) continue;
            box.dataset.sig = sig;
            box.innerHTML = '';
            for (const s of list) box.appendChild(this.buildRemoteRow(s));
        }
    }

    buildRemoteRow(s) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'remote-task';
        row.dataset.sessionId = s.id;
        row.title = `${s.name || 'Session'}\nNot open on this device, click to open`;
        row.innerHTML = `
            <span class="remote-dot" aria-hidden="true"></span>
            <span class="remote-name">${escapeHtml(s.name || 'Session')}</span>
            <span class="remote-hint">Not open on this device</span>
        `;
        row.addEventListener('click', () => this.openRemote(s));
        return row;
    }

    // Same path as the Sessions panel's "open it as a tab": addTab drops the
    // id from this device's ignored list, so it stays open after a reload.
    async openRemote(s) {
        if (this.app.attachSessionTab) {
            await this.app.attachSessionTab(s.id, s.name, s.workingDir, s.spaceId || null);
        }
    }

    async reloadSpaces() {
        const res = await this.app.authFetch('/api/spaces');
        if (res && res.ok) {
            const data = await res.json();
            this.spaces = Array.isArray(data.spaces) ? data.spaces : [];
            // Can the server open a folder in its own file manager (SPACE-2x)?
            // Absent field (an older server, or the read failed) stays off — the
            // menu item must not render on a guess.
            this.folderOpen = !!(data.folderOpen && data.folderOpen.available);
            // A deleted space leaves sessions pointing at a ghost; fold them
            // back into 未分组 so they never disappear from the sidebar.
            const live = new Set(this.spaces.map(s => s.id));
            for (const [sessionId, spaceId] of this.sessionSpaces) {
                if (spaceId && !live.has(spaceId)) this.sessionSpaces.set(sessionId, null);
            }
            this.render();
        }
    }

    spaceById(id) {
        return this.spaces.find(s => s.id === id) || null;
    }

    sessionSpace(sessionId) {
        const id = this.sessionSpaces.get(sessionId) || null;
        return (id && this.spaceById(id)) ? id : null;
    }

    // A freshly created / moved session announces its group here (create
    // response, WS session_created, PATCH move) — one index, every entry point.
    noteSession(sessionId, spaceId) {
        this.sessionSpaces.set(sessionId, spaceId || null);
        // Self-heal: a space this page has never heard of — created in
        // another window, or after this page loaded — would otherwise park
        // the task in 未分组 forever (reproduced live: the dsh reports).
        // Fetch the list once; render() re-parents the row into its group.
        if (spaceId && !this.spaceById(spaceId)) this.reloadSpaces();
    }

    // The tab manager drops a closed session from the index; its group's
    // 未分组 visibility may change with it.
    forgetSession(sessionId) {
        this.sessionSpaces.delete(sessionId);
        // A closed tab is a deleted session; without this it would come back
        // as a dim row until the next sync.
        this.serverSessions.delete(sessionId);
        this.updateUngroupedVisibility();
        this.updateBreadcrumb();
    }

    // "task N": one more than the highest N already used in this space, so
    // closing task 2 of three and adding another does not collide with task 3.
    nextTaskName(spaceId) {
        let max = 0;
        const tabs = this.app.sessionTabManager;
        for (const [sessionId, session] of tabs.activeSessions) {
            if (this.sessionSpace(sessionId) !== spaceId) continue;
            const m = /^task (\d+)$/.exec(session.name || '');
            if (m) max = Math.max(max, parseInt(m[1], 10));
        }
        return `task ${max + 1}`;
    }

    // ---- DOM ------------------------------------------------------------

    setupDom() {
        // The header toggle is the one control for both directions, at both
        // widths (user 2026-11-04: the in-sidebar collapse button was removed).
        const toggle = document.getElementById('sidebarToggleBtn');
        toggle?.addEventListener('click', () => this.toggleDrawer());
        this.updateToggleState();
        this.setupResize();
        // Crossing 768px swaps which state the button reports (fold vs drawer);
        // a narrowed window also re-clamps a remembered width.
        window.addEventListener('resize', () => {
            this.updateToggleState();
            if (this.width !== null) this.applyWidth(this.width);
        });

        // Phones: the header's task name is the way into the task list.
        document.getElementById('headerBreadcrumb')?.addEventListener('click', () => {
            if (this.isNarrow()) this.toggleDrawer();
        });

        // Tasks made or deleted on another device: re-read the list when this
        // page comes back to the front (a phone unlocked) and once a minute.
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) this.syncServerSessions();
        });
        setInterval(() => { if (!document.hidden) this.syncServerSessions(); }, 60000);

        document.getElementById('sidebarBackdrop')?.addEventListener('click', () => this.closeDrawer());
        document.getElementById('newSpaceBtn')?.addEventListener('click', () => this.openNewSpaceDialog());

        // Search (DSH): a collapsed header action that expands an input; a
        // non-blank query replaces the grouped tree with one flat result list.
        document.getElementById('sidebarSearchBtn')?.addEventListener('click', () => this.toggleSearch());
        document.getElementById('sidebarSortBtn')?.addEventListener('click', () => this.toggleSortMode());
        this.updateSortButton();
        const searchInput = document.getElementById('sidebarSearchInput');
        searchInput?.addEventListener('input', () => {
            this._searchQuery = searchInput.value;
            this.refresh();
        });
        searchInput?.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') { e.stopPropagation(); this.clearSearch(); }
        });
        document.getElementById('newSpaceBrowseBtn')?.addEventListener('click', () => this.toggleNewSpaceBrowser());
        document.getElementById('newSpaceUpBtn')?.addEventListener('click', () => this.nsUp());
        document.getElementById('newSpacePickBtn')?.addEventListener('click', () => this.nsPick());
        document.getElementById('newSpaceHiddenToggle')?.addEventListener('change', () => {
            if (this._nsPath) this.nsBrowse(this._nsPath);
        });

        document.getElementById('railAddBtn')?.addEventListener('click', () => {
            document.body.classList.remove('sidebar-hidden');
            this.updateToggleState();
            this.openNewSpaceDialog();
        });

        // Quiet scrollbars (DSH): a thumb only while the pointer is in the
        // column, lingering 2s after it leaves. The width is reserved at all
        // times, so rows never move when a thumb appears.
        for (const el of [document.getElementById('spacesTree'), document.getElementById('sidebarSearchResults')]) {
            if (!el) continue;
            let linger = null;
            el.addEventListener('pointerenter', () => {
                clearTimeout(linger);
                el.classList.add('scroll-active');
            });
            el.addEventListener('pointerleave', () => {
                clearTimeout(linger);
                linger = setTimeout(() => el.classList.remove('scroll-active'), 2000);
            });
        }
    }

    // The folder picker inside #newSpaceModal: the same /api/folders data and
    // the same .folder-item rows as the new-tab dialog's browser (so it reads
    // as one control in two places), with its own state so the two never
    // fight over currentFolderPath. Click a row = enter it; 选定此目录 fills
    // the dir input.
    toggleNewSpaceBrowser() {
        const box = document.getElementById('newSpaceBrowser');
        if (!box) return;
        const opening = box.hidden;
        box.hidden = !opening;
        if (opening) {
            const typed = document.getElementById('newSpaceDir').value.trim();
            // No path → the server answers with its base folder, same as the
            // new-tab dialog's 回到起始目录.
            this.nsBrowse(typed || null);
        }
    }

    async nsBrowse(path) {
        const list = document.getElementById('newSpaceList');
        if (!list) return;
        const hidden = document.getElementById('newSpaceHiddenToggle')?.checked;
        const params = new URLSearchParams();
        if (path) params.append('path', path);
        if (hidden) params.append('showHidden', 'true');
        list.innerHTML = '<div class="nsb-empty">Loading…</div>';
        try {
            const res = await this.app.authFetch(`/api/folders?${params}`);
            if (!res || !res.ok) {
                if (res && res.status === 401 && window.authManager) { window.authManager.showLoginPrompt(); return; }
                list.innerHTML = '<div class="nsb-empty">Cannot open this folder</div>';
                return;
            }
            const data = await res.json();
            this._nsPath = data.currentPath;
            document.getElementById('newSpaceUpBtn').disabled = !data.parentPath;
            this.renderNsCrumbs(data.currentPath);
            const pickBtn = document.getElementById('newSpacePickBtn');
            if (pickBtn) pickBtn.title = data.currentPath;

            list.innerHTML = '';
            if (!data.folders || data.folders.length === 0) {
                // An empty folder is a perfectly good project dir — say so,
                // or "empty" reads as "wrong place".
                list.innerHTML = '<div class="nsb-empty">This folder is empty. If it is the folder you want, click Use this folder.</div>';
                return;
            }
            data.folders.forEach(folder => {
                const row = document.createElement('div');
                row.className = 'folder-item';
                row.title = folder.path;
                row.innerHTML = `
                    <svg class="folder-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
                    </svg>
                    <span class="folder-name">${escapeHtml(folder.name)}</span>
                    ${folder.isSymlink ? '<span class="folder-symlink" title="Symbolic link">↗</span>' : ''}
                `;
                row.addEventListener('click', () => this.nsBrowse(folder.path));
                list.appendChild(row);
            });
        } catch (error) {
            list.innerHTML = '<div class="nsb-empty">Cannot open this folder</div>';
        }
    }

    // The breadcrumb: every segment is a jump, the last one is where you are.
    // A scrollable strip rather than middle-truncation — the tail (the part
    // that differs between sibling projects) stays visible, same reasoning as
    // the new-tab dialog's path bar.
    renderNsCrumbs(path) {
        const box = document.getElementById('newSpaceCrumbs');
        if (!box) return;
        box.innerHTML = '';
        const parts = String(path || '').split('/').filter(Boolean);

        const seg = (label, target, current) => {
            const el = document.createElement('button');
            el.type = 'button';
            el.className = 'crumb' + (current ? ' current' : '');
            el.textContent = label;
            el.title = target;
            el.addEventListener('click', () => this.nsBrowse(target));
            return el;
        };

        box.appendChild(seg('/', '/', parts.length === 0));
        let acc = '';
        parts.forEach((name, i) => {
            acc += '/' + name;
            const sep = document.createElement('span');
            sep.className = 'crumb-sep';
            sep.textContent = '/';
            box.appendChild(sep);
            box.appendChild(seg(name, acc, i === parts.length - 1));
        });
        box.scrollLeft = box.scrollWidth;
    }

    async nsUp() {
        if (!this._nsPath) return;
        const parent = this._nsPath.split('/').slice(0, -1).join('/') || '/';
        await this.nsBrowse(parent);
    }

    nsPick() {
        if (!this._nsPath) return;
        document.getElementById('newSpaceDir').value = this._nsPath;
        const nameInput = document.getElementById('newSpaceName');
        if (!nameInput.value.trim()) {
            nameInput.value = this._nsPath.split('/').pop() || this._nsPath;
        }
        document.getElementById('newSpaceBrowser').hidden = true;
        this.setNewSpaceError(null);
        document.getElementById('newSpaceName').focus();
    }

    // ---- search -----------------------------------------------------------
    //
    // Case-insensitive substring over task names and space names — pure
    // client-side filtering of what is already loaded (content search would
    // need a server API; deliberately out of P1). A hit row mirrors its
    // task's status dot; opening one clears the search, expands the owning
    // space and lands on the row, exactly like DSH.

    toggleSearch() {
        const bar = document.getElementById('sidebarSearchBar');
        if (!bar) return;
        const opening = bar.hidden;
        bar.hidden = !opening;
        if (opening) {
            const input = document.getElementById('sidebarSearchInput');
            if (input) { input.focus(); input.select(); }
        } else {
            this.clearSearch();
        }
    }

    clearSearch() {
        this._searchQuery = '';
        const input = document.getElementById('sidebarSearchInput');
        if (input) input.value = '';
        const bar = document.getElementById('sidebarSearchBar');
        if (bar) bar.hidden = true;
        this.refresh();
    }

    renderSearchResults() {
        const box = document.getElementById('sidebarSearchResults');
        const tree = this.tree();
        if (!box || !tree) return;
        const q = this._searchQuery.trim().toLowerCase();
        if (!q) {
            box.hidden = true;
            tree.classList.remove('searching');
            return;
        }
        tree.classList.add('searching');
        box.hidden = false;

        const tabs = this.app.sessionTabManager;
        box.innerHTML = '';
        let count = 0;
        if (tabs) {
            for (const [sessionId, session] of tabs.activeSessions) {
                const spaceId = this.sessionSpace(sessionId);
                const space = spaceId ? this.spaceById(spaceId) : null;
                const spaceName = space ? space.name : 'Ungrouped';
                const name = (session && session.name) || 'Session';
                if (!name.toLowerCase().includes(q) && !spaceName.toLowerCase().includes(q)) continue;
                count++;
                const row = document.createElement('div');
                row.className = 'search-hit';
                const tabEl = tabs.tabs.get(sessionId);
                const dotCls = tabEl ? ((tabEl.querySelector('.tab-status')?.className || '').replace('tab-status', '').trim()) : '';
                row.innerHTML = `
                    <span class="session-tab state-icon-host"><span class="tab-status ${dotCls}"></span></span>
                    <span class="search-hit-name">${escapeHtml(name)}</span>
                    <span class="search-hit-space">${escapeHtml(spaceName)}</span>
                `;
                // The dot's shape comes from the mark rules, which are scoped
                // to .session-tab[data-x] .tab-status — the neutral host above
                // carries the mark ATTRIBUTES, the dot the status class — or a
                // folded hibernated/stopped task reads as a plain blue dot
                // here (2026-11-25).
                this.copyTabMarks(tabEl, row.querySelector('.state-icon-host'));
                row.addEventListener('click', () => this.openSearchHit(sessionId, spaceId));
                box.appendChild(row);
            }
        }
        // Tasks with no tab on this device are found too, marked as such.
        for (const s of this.serverSessions.values()) {
            if (tabs && tabs.tabs.has(s.id)) continue;
            const space = (s.spaceId && this.spaceById(s.spaceId)) || null;
            const spaceName = space ? space.name : 'Ungrouped';
            const name = s.name || 'Session';
            if (!name.toLowerCase().includes(q) && !spaceName.toLowerCase().includes(q)) continue;
            count++;
            const row = document.createElement('div');
            row.className = 'search-hit search-hit-remote';
            row.innerHTML = `
                <span class="remote-dot" aria-hidden="true"></span>
                <span class="search-hit-name">${escapeHtml(name)}</span>
                <span class="search-hit-space">${escapeHtml(spaceName)} · Not open on this device</span>
            `;
            row.addEventListener('click', () => { this.clearSearch(); this.openRemote(s); });
            box.appendChild(row);
        }
        if (count === 0) {
            box.innerHTML = '<div class="nsb-empty">No matching tasks</div>';
        }
    }

    async openSearchHit(sessionId, spaceId) {
        this.clearSearch();
        // Expand the owning space (a hidden group defeats the scroll-into-view)
        // and let switchToTab → ensureTabVisible land the row in view.
        if (spaceId && this.isCollapsed(spaceId)) this.setCollapsed(spaceId, false);
        await this.app.sessionTabManager.switchToTab(sessionId);
    }

    // ---- the 56px rail (folded sidebar, DSH) ------------------------------
    //
    // Folding no longer blanks the sidebar: every space keeps a badge (its
    // name's first character); the current task's space fills with the
    // accent; a space holding a running / awaiting / unread-✓ task carries a
    // status dot. A click expands the sidebar and lands on that space.

    renderRail() {
        const rail = document.getElementById('sidebarRail');
        if (!rail) return;
        const list = rail.querySelector('.rail-badges');
        if (!list) return;
        const tabs = this.app.sessionTabManager;
        list.innerHTML = '';
        if (!this.spaces.length) return;

        const currentSpace = tabs && tabs.activeTabId ? this.sessionSpace(tabs.activeTabId) : null;
        for (const space of this.spaces) {
            const badge = document.createElement('button');
            badge.type = 'button';
            badge.className = 'rail-badge' + (space.id === currentSpace ? ' current' : '');
            badge.textContent = [...space.name][0] || '·';
            badge.title = space.name;
            let dot = '';
            if (tabs) {
                for (const [sid, tab] of tabs.tabs) {
                    if (this.sessionSpace(sid) !== space.id) continue;
                    if (tab.hasAttribute('data-awaiting')) { dot = 'awaiting'; break; }
                    if (tab.hasAttribute('data-working') || tab.hasAttribute('data-done')) dot = dot || 'busy';
                }
            }
            if (dot) {
                const d = document.createElement('span');
                d.className = `rail-dot ${dot}`;
                badge.appendChild(d);
            }
            badge.addEventListener('click', () => this.expandAtSpace(space.id));
            list.appendChild(badge);
        }
    }

    expandAtSpace(spaceId) {
        document.body.classList.remove('sidebar-hidden');
        this.updateToggleState();
        if (spaceId && this.isCollapsed(spaceId)) this.setCollapsed(spaceId, false);
        const group = this.tree()?.querySelector(`.space-group[data-space="${cssEscape(spaceId)}"]`);
        group?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }

    // ---- empty states -----------------------------------------------------

    // Nothing at all (fresh install): the tree becomes one guiding hint
    // instead of a lone empty 未分组 group. An expanded space with no tasks
    // gets its grey （空） from CSS (:empty) — no JS needed for that one.
    applyEmptyState() {
        const tree = this.tree();
        const empty = document.getElementById('sidebarEmpty');
        if (!tree || !empty) return;
        const tabs = this.app.sessionTabManager;
        const nothing = this.spaces.length === 0 && (!tabs || tabs.tabs.size === 0)
            && this.serverSessions.size === 0;
        empty.hidden = !nothing;
        tree.classList.toggle('tree-empty', nothing);
    }

    // ---- new space dialog (#newSpaceModal) --------------------------------
    //
    // Name + working directory. The recent dirs (the new-tab dialog's own
    // list, cc-web-recent-dirs) are offered as one-tap fills; the path itself
    // is validated server-side on create — a 403 names the real reason, which
    // beats re-implementing the folder browser a second time for a field most
    // often filled by paste or recents anyway.

    openNewSpaceDialog() {
        const modal = document.getElementById('newSpaceModal');
        if (!modal) return;
        this.closeDrawer();
        document.getElementById('newSpaceName').value = '';
        document.getElementById('newSpaceDir').value = '';
        this.setNewSpaceError(null);
        // Folder picker: fresh state per open.
        this._nsPath = null;
        const browser = document.getElementById('newSpaceBrowser');
        if (browser) browser.hidden = true;
        const listEl = document.getElementById('newSpaceList');
        if (listEl) listEl.innerHTML = '';
        const crumbsEl = document.getElementById('newSpaceCrumbs');
        if (crumbsEl) crumbsEl.innerHTML = '';
        const hiddenToggle = document.getElementById('newSpaceHiddenToggle');
        if (hiddenToggle) hiddenToggle.checked = false;
        this.renderNewSpaceRecents();
        modal.classList.add('active');

        const close = () => this.closeNewSpaceDialog();
        const cancel = document.getElementById('newSpaceCancelBtn');
        const closeX = document.getElementById('newSpaceCloseX');
        const create = document.getElementById('newSpaceCreateBtn');
        const name = document.getElementById('newSpaceName');
        const dir = document.getElementById('newSpaceDir');
        // Rebind per open: the listeners below read the current input values.
        create.onclick = () => this.submitNewSpace();
        cancel.onclick = close;
        closeX.onclick = close;
        name.onkeydown = dir.onkeydown = (e) => {
            if (e.key === 'Enter') { e.preventDefault(); this.submitNewSpace(); }
            if (e.key === 'Escape') close();
        };
        modal.onmousedown = (e) => { if (e.target === modal) close(); };
        setTimeout(() => name.focus(), 0);
    }

    closeNewSpaceDialog() {
        document.getElementById('newSpaceModal')?.classList.remove('active');
    }

    setNewSpaceError(message) {
        const el = document.getElementById('newSpaceError');
        if (!el) return;
        el.hidden = !message;
        el.textContent = message || '';
    }

    renderNewSpaceRecents() {
        const box = document.getElementById('newSpaceRecents');
        if (!box) return;
        const dirs = (this.app.newTabRecentDirs ? this.app.newTabRecentDirs() : [])
            .filter(d => !this.spaces.some(s => s.dir === d));
        box.innerHTML = '';
        if (dirs.length === 0) return;
        dirs.forEach(dir => {
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'new-space-recent-chip';
            chip.textContent = dir.split('/').pop() || dir;
            chip.title = dir;
            chip.onclick = () => {
                document.getElementById('newSpaceDir').value = dir;
                const nameInput = document.getElementById('newSpaceName');
                // A dir you have worked in before probably names the space
                // for you; typing over it is one keystroke, not a punishment.
                if (!nameInput.value.trim()) nameInput.value = dir.split('/').pop() || dir;
            };
            box.appendChild(chip);
        });
    }

    async submitNewSpace() {
        const nameInput = document.getElementById('newSpaceName');
        const dirInput = document.getElementById('newSpaceDir');
        const dir = dirInput.value.trim();
        const name = nameInput.value.trim() || (dir ? (dir.split('/').pop() || dir) : '');
        this.setNewSpaceError(null);
        if (!dir) {
            this.setNewSpaceError('Enter a working folder');
            dirInput.focus();
            return;
        }
        if (this.spaces.some(s => s.dir === dir)) {
            this.setNewSpaceError('This folder is already the working folder of another space');
            dirInput.focus();
            return;
        }
        const btn = document.getElementById('newSpaceCreateBtn');
        btn.disabled = true;
        try {
            const res = await this.app.authFetch('/api/spaces', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name, dir })
            });
            if (!res || !res.ok) {
                const data = res ? await res.json().catch(() => ({})) : {};
                this.setNewSpaceError(data.message || data.error || 'Could not create the space, check the folder path');
                return;
            }
            this.closeNewSpaceDialog();
            await this.reloadSpaces();
            if (this.app.showToast) this.app.showToast(`Space "${name}" created`);
        } catch (error) {
            this.setNewSpaceError('Could not create the space, check the connection and try again');
        } finally {
            btn.disabled = false;
        }
    }

    isNarrow() {
        return window.innerWidth <= 768;
    }

    // Desktop: show / fold to the rail. Narrow: open / close the drawer.
    toggleDrawer() {
        const sidebar = document.getElementById('spacesSidebar');
        if (!sidebar) return;
        if (!this.isNarrow()) {
            document.body.classList.toggle('sidebar-hidden');
            this.updateToggleState();
            return;
        }
        // A sidebar folded on desktop must not stay folded inside the drawer.
        document.body.classList.remove('sidebar-hidden');
        const opening = !sidebar.classList.contains('drawer-open');
        sidebar.classList.toggle('drawer-open', opening);
        const backdrop = document.getElementById('sidebarBackdrop');
        if (backdrop) backdrop.hidden = !opening;
        this.updateToggleState();
    }

    // aria-expanded and the tooltip follow what the next click will do.
    updateToggleState() {
        const toggle = document.getElementById('sidebarToggleBtn');
        const sidebar = document.getElementById('spacesSidebar');
        if (!toggle || !sidebar) return;
        const open = this.isNarrow()
            ? sidebar.classList.contains('drawer-open')
            : !document.body.classList.contains('sidebar-hidden');
        toggle.setAttribute('aria-expanded', String(open));
        toggle.title = open ? 'Collapse sidebar' : 'Expand sidebar';
    }

    closeDrawer() {
        const sidebar = document.getElementById('spacesSidebar');
        sidebar?.classList.remove('drawer-open');
        const backdrop = document.getElementById('sidebarBackdrop');
        if (backdrop) backdrop.hidden = true;
        this.updateToggleState();
    }

    // ---- drag to resize (right-edge handle) -------------------------------
    //
    // The width lives in --sidebar-w on the element; the CSS default (264px)
    // is the var's fallback. The folded rail and the ≤768px drawer keep their
    // own fixed widths (higher specificity / later in the sheet), so a custom
    // width never leaks into them. The terminal refits on its own: the
    // terminal wrapper and the split container each carry a ResizeObserver
    // (app.js / splits.js), so this only moves one CSS var per frame.

    static DEFAULT_WIDTH = 264;

    clampWidth(w) {
        const min = 180;
        // 40% of the viewport, capped at 720px (user 2026-11-19: 70% felt
        // too greedy — a wider sidebar eats the terminal for little gain).
        const max = Math.max(min, Math.min(720, window.innerWidth * 0.4));
        return Math.min(max, Math.max(min, w));
    }

    applyWidth(w) {
        const sidebar = document.getElementById('spacesSidebar');
        if (!sidebar) return;
        this.width = this.clampWidth(w);
        sidebar.style.setProperty('--sidebar-w', this.width + 'px');
    }

    setupResize() {
        const sidebar = document.getElementById('spacesSidebar');
        if (!sidebar) return;

        // Restore the remembered width, clamped to this window (a width set
        // on a bigger screen must not eat the terminal here).
        if (this.width !== null) this.applyWidth(this.width);

        // The handle is created here like the explorer's drawer handle (its
        // edge strip), not baked into the page markup.
        const handle = document.createElement('div');
        handle.className = 'sidebar-resize-handle';
        handle.id = 'sidebarResizeHandle';
        handle.title = 'Drag to resize';
        sidebar.appendChild(handle);

        // Pointer events, not mouse events: this is a mobile-first PWA (same
        // as the explorer's handle). The sidebar hugs the left edge of the
        // body row, so the width is just the pointer's x.
        let dragging = false;
        handle.addEventListener('pointerdown', (e) => {
            dragging = true;
            try { handle.setPointerCapture(e.pointerId); } catch (_) {}
            document.body.style.cursor = 'col-resize';
            document.body.style.userSelect = 'none';
            e.preventDefault();
        });
        document.addEventListener('pointermove', (e) => {
            if (!dragging) return;
            e.preventDefault(); // stop touch-drag from scrolling the page instead
            this.applyWidth(e.clientX);
        });
        const endDrag = () => {
            if (!dragging) return;
            dragging = false;
            document.body.style.cursor = '';
            document.body.style.userSelect = '';
            this.saveState();
        };
        document.addEventListener('pointerup', endDrag);
        document.addEventListener('pointercancel', endDrag);

        // Double-click puts the default width back.
        handle.addEventListener('dblclick', () => {
            this.applyWidth(SpacesSidebar.DEFAULT_WIDTH);
            this.saveState();
        });
    }

    tree() {
        return document.getElementById('spacesTree');
    }

    // The container a session tab is appended to. Unknown space ids (a space
    // deleted since this device last synced) resolve to 未分组, never to null —
    // a task must always have somewhere to live.
    getTaskContainer(spaceId) {
        const tree = this.tree();
        if (!tree) return null;
        const effective = (spaceId && this.spaceById(spaceId)) ? spaceId : '';
        let container = tree.querySelector(`.space-tasks[data-space="${cssEscape(effective)}"]`);
        if (!container) {
            const group = this.buildGroup(effective === '' ? null : this.spaceById(effective));
            tree.appendChild(group);
            container = group.querySelector('.space-tasks');
        }
        return container;
    }

    // Rebuild the group shells. The .session-tab rows are NOT rebuilt — they
    // belong to session-manager; render() only re-parents them into the right
    // group, in their existing relative order.
    render() {
        const tree = this.tree();
        if (!tree) return;

        const wanted = [...this.spaces];
        const existing = new Map(
            [...tree.querySelectorAll('.space-group')].map(g => [g.dataset.space || '', g])
        );

        // Server order for groups; 未分组 always last; drop groups for spaces
        // the server no longer lists (their tabs re-parent to 未分组 below).
        const ordered = wanted.map(s => s.id);
        for (const id of ordered) {
            let group = existing.get(id);
            if (!group) {
                group = this.buildGroup(this.spaceById(id));
            } else {
                this.refreshGroupHead(group, this.spaceById(id));
            }
            tree.appendChild(group); // moves, never destroys, the tasks inside
        }
        const ungrouped = existing.get('') || this.buildGroup(null);
        tree.appendChild(ungrouped);

        // Remove stale groups (deleted spaces); their tabs move into 未分组.
        for (const [id, group] of existing) {
            if (id === '' || ordered.includes(id)) continue;
            group.remove();
        }

        // Re-parent every live tab into its group, preserving DOM order.
        const tabs = this.app.sessionTabManager;
        if (tabs) {
            for (const tab of tabs.getOrderedTabElements()) {
                const sid = tab.dataset.sessionId;
                const container = this.getTaskContainer(sid ? this.sessionSpace(sid) : null);
                if (container && tab.parentElement !== container) container.appendChild(tab);
            }
        }

        this.refresh();
    }

    buildGroup(space) {
        const group = document.createElement('div');
        group.className = 'space-group';
        group.dataset.space = space ? space.id : '';

        const head = document.createElement('div');
        head.className = 'space-head';
        this.fillGroupHead(head, space);
        group.appendChild(head);

        const tasks = document.createElement('div');
        tasks.className = 'space-tasks';
        tasks.dataset.space = space ? space.id : '';
        // session-manager owns the rows; it also owns the drag handlers, which
        // it attaches per container (attachTaskContainerDnd).
        if (this.app.sessionTabManager?.attachTaskContainerDnd) {
            this.app.sessionTabManager.attachTaskContainerDnd(tasks);
        }
        group.appendChild(tasks);

        this.applyCollapsed(group);
        return group;
    }

    refreshGroupHead(group, space) {
        const head = group.querySelector('.space-head');
        if (head) this.fillGroupHead(head, space);
        this.applyCollapsed(group);
    }

    fillGroupHead(head, space) {
        const id = space ? space.id : '';
        head.innerHTML = `
            <span class="space-chevron" aria-hidden="true">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <polyline points="9 18 15 12 9 6"/>
                </svg>
            </span>
            <span class="space-name" title="${space ? escapeHtml(space.dir) : 'Tasks not in any space'}">${space ? escapeHtml(space.name) : 'Ungrouped'}</span>
            <span class="space-dir" title="${space ? escapeHtml(space.dir) : ''}">${space ? escapeHtml(space.dir) : ''}</span>
            <span class="space-actions">
                <button class="space-action space-menu" title="Space menu" aria-label="Space menu">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <circle cx="5" cy="12" r="1.6"/>
                        <circle cx="12" cy="12" r="1.6"/>
                        <circle cx="19" cy="12" r="1.6"/>
                    </svg>
                </button>
            </span>
        `;

        // Wire the head ONCE (user 2026-11-24: 「空间有时候收缩/展开失效，
        // 点击没反应」). fillGroupHead reruns on every render — innerHTML swaps
        // the CHILDREN but never removes the head's own listeners, so every
        // render added another click/dblclick/contextmenu; an even count
        // flipped the group twice and read as "nothing happened". dataset
        // lives on the head itself, so it survives every refill. The wired
        // handlers resolve the space LIVE — a closure over the first fill's
        // space object would rename from a stale name after a rename.
        if (!head.dataset.wired) {
            head.dataset.wired = '1';
            head.addEventListener('click', (e) => {
                if (e.target.closest('.space-action') || e.target.closest('.space-name-input')) return;
                if (e.target.closest('.space-name')) return;
                this.toggleCollapsed(id);
            });
            head.addEventListener('dblclick', (e) => {
                if (!space) return;
                if (!e.target.closest('.space-name')) return;
                this.renameSpace(this.spaceById(id) || space, head);
            });
            head.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                this.openSpaceMenu(this.spaceById(id) || space, e.clientX, e.clientY);
            });
        }

        // The head's one button is ⋯ (user 2026-11-14: New task and Delete moved
        // into it). Right-click opens the same menu; touch has no right button,
        // so the ⋯ is always there.
        head.querySelector('.space-menu')?.addEventListener('click', (e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            this.openSpaceMenu(this.spaceById(id) || space, Math.min(r.left, window.innerWidth - 240), r.bottom);
        });
    }

    applyCollapsed(group) {
        const id = group.dataset.space || '';
        // 未分组 is never collapsed away — it is the fallback every task lands
        // in; hiding it could look like tasks vanished.
        if (id === '') return;
        group.classList.toggle('collapsed', this.isCollapsed(id));
    }

    // The chevron/head click. Direction comes from what the group IS showing
    // right now — the DOM class, the live copy of the collapsed list — so the
    // toggle always flips, whichever state it starts from.
    toggleCollapsed(id) {
        if (!id) return;
        const group = this.tree()?.querySelector(`.space-group[data-space="${cssEscape(id)}"]`);
        const isFolded = group ? group.classList.contains('collapsed') : this.isCollapsed(id);
        this.setCollapsed(id, !isFolded);
    }

    renameSpace(space, head) {
        const nameSpan = head.querySelector('.space-name');
        const currentName = space.name;
        const input = document.createElement('input');
        input.type = 'text';
        input.value = currentName;
        input.className = 'space-name-input';
        nameSpan.replaceWith(input);
        input.focus();
        input.select();

        // The same double-save guard as renameTab: replacing a focused input
        // fires blur and the second save would hit a detached node.
        let saved = false;
        const save = () => {
            if (saved) return;
            saved = true;
            const name = input.value.trim() || currentName;
            const span = document.createElement('span');
            span.className = 'space-name';
            span.textContent = name;
            input.replaceWith(span);
            if (name === currentName) return;
            this.app.authFetch(`/api/spaces/${encodeURIComponent(space.id)}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name })
            }).then(res => {
                if (res && res.ok) {
                    space.name = name;
                    span.textContent = name;
                    this.updateBreadcrumb();
                } else {
                    span.textContent = currentName;
                    if (this.app.showToast) this.app.showToast('Rename space failed', true);
                }
            }).catch(() => {
                span.textContent = currentName;
                if (this.app.showToast) this.app.showToast('Rename space failed', true);
            });
        };
        input.addEventListener('blur', save);
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') save();
            else if (e.key === 'Escape') { input.value = currentName; save(); }
        });
    }

    // The space's menu (null = Ungrouped, which only offers New task): start a
    // task in it, where it sits in the sidebar (order is the server's — one list
    // per account, every device sees it), and delete it.
    openSpaceMenu(space, clientX, clientY) {
        document.querySelectorAll('.pane-session-menu').forEach(m => m.remove());
        const menu = document.createElement('div');
        menu.className = 'pane-session-menu';
        const addItem = (label, fn, disabled = false) => {
            const el = document.createElement('div');
            el.className = 'pane-session-item' + (disabled ? ' used' : '');
            el.textContent = label;
            if (!disabled) el.onclick = () => { try { fn(); } finally { menu.remove(); } };
            menu.appendChild(el);
        };
        addItem('New task in this space', () => {
            this.closeDrawer();
            if (this.app.openNewTabDialog) this.app.openNewTabDialog({ space: space || null });
        });
        if (space) {
            const at = this.spaces.findIndex(s => s.id === space.id);
            const last = this.spaces.length - 1;
            addItem('Move to top', () => this.moveSpace(space.id, 0), at <= 0);
            addItem('Move up', () => this.moveSpace(space.id, at - 1), at <= 0);
            addItem('Move down', () => this.moveSpace(space.id, at + 1), at >= last);
            addItem('Move to bottom', () => this.moveSpace(space.id, last), at >= last);
            // Open the space's folder in the SERVER's file manager (SPACE-2x) —
            // the machine the spaces live on; in the local deployment that is
            // the user's own Finder/Explorer. Rendered only when the server's
            // capability probe said it can (no dead menu items), and never for
            // Ungrouped, which has no directory. Failure toasts the server's
            // message; success needs no feedback — the window is already up.
            if (this.folderOpen) {
                addItem('Open folder', async () => {
                    const res = await this.app.authFetch(`/api/spaces/${space.id}/open`, { method: 'POST' }).catch(() => null);
                    if (!res || !res.ok) {
                        const d = res ? await res.json().catch(() => ({})) : {};
                        this.app.showToast(d.message || 'Could not open folder', true);
                    }
                });
            }
            // Tasks are kept (they move to Ungrouped); deleteSpace still asks first.
            addItem('Delete space', () => this.deleteSpace(space));
        }
        document.body.appendChild(menu);
        menu.style.top = `${clientY + 4}px`;
        menu.style.left = `${clientX + 4}px`;
        const close = (ev) => { if (!menu.contains(ev.target)) { menu.remove(); document.removeEventListener('mousedown', close, true); } };
        setTimeout(() => document.addEventListener('mousedown', close, true), 0);
    }

    // Put a space at index `to`. The sidebar moves at once; the server keeps it,
    // and a refusal puts the server's order back.
    async moveSpace(spaceId, to) {
        const from = this.spaces.findIndex(s => s.id === spaceId);
        if (from < 0 || to < 0 || to >= this.spaces.length || to === from) return;
        const [moved] = this.spaces.splice(from, 1);
        this.spaces.splice(to, 0, moved);
        this.render();
        let ok = false;
        try {
            const res = await this.app.authFetch('/api/spaces/reorder', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ids: this.spaces.map(s => s.id) })
            });
            ok = !!(res && res.ok);
        } catch (e) { ok = false; }
        if (!ok) {
            if (this.app.showToast) this.app.showToast('Could not save the space order', true);
            await this.reloadSpaces();
        }
    }

    async deleteSpace(space) {
        const count = this.countTasks(space.id);
        const ok = await this.app.confirmDialog({
            title: 'Delete space',
            body: `Delete space "${space.name}"? Its ${count} task(s) are kept and move to Ungrouped.`,
            confirmText: 'Delete space',
            danger: true,
        });
        if (!ok) return;
        const res = await this.app.authFetch(`/api/spaces/${encodeURIComponent(space.id)}`, { method: 'DELETE' });
        if (!res || !res.ok) {
            if (this.app.showToast) this.app.showToast('Delete space failed', true);
            return;
        }
        await this.reloadSpaces();
        if (this.app.showToast) this.app.showToast(`Space deleted, ${count} task(s) moved to Ungrouped`);
    }

    // Every task of the space on the server, not just the ones open here —
    // the delete dialog promises all of them are kept.
    countTasks(spaceId) {
        const ids = new Set(this.serverSessions.keys());
        const tabs = this.app.sessionTabManager;
        if (tabs) for (const id of tabs.tabs.keys()) ids.add(id);
        let n = 0;
        for (const sessionId of ids) {
            if (this.sessionSpace(sessionId) === spaceId) n++;
        }
        return n;
    }

    updateUngroupedVisibility() {
        const tree = this.tree();
        if (!tree) return;
        const ungrouped = tree.querySelector('.space-group[data-space=""]');
        if (!ungrouped) return;
        const has = ungrouped.querySelector('.session-tab, .remote-task') !== null;
        const spacesExist = this.spaces.length > 0;
        // Hidden when empty AND real spaces exist; when there are no spaces at
        // all the sidebar would otherwise be blank, so show it (tasks + the
        // 新建空间 button) instead.
        ungrouped.classList.toggle('hidden-group', !has && spacesExist);
    }

    // ---- watermark (DSH's 渐显) ------------------------------------------
    //
    // A group lists its first N task rows (5 by default) so one busy space
    // cannot flood the sidebar. Rows that MATTER are always kept visible:
    // running, awaiting approval, unread ✓, or the task you are on — the
    // watermark rises to cover the last such row within the first 50. It
    // never falls on its own; 显示更多 raises it, 收起 (and folding the
    // space) resets it.

    static WATERMARK_DEFAULT = 5;
    static WATERMARK_SCAN = 50;

    taskIsInteresting(tabEl, sessionId) {
        if (sessionId === this.app.sessionTabManager.activeTabId) return true;
        if (tabEl.hasAttribute('data-working') || tabEl.hasAttribute('data-awaiting')
            || tabEl.hasAttribute('data-done')) return true;
        const session = this.app.sessionTabManager.activeSessions.get(sessionId);
        return !!(session && (session.status === 'active' || session.unreadOutput));
    }

    applyWatermarks() {
        const tree = this.tree();
        const tabs = this.app.sessionTabManager;
        if (!tree || !tabs) return;

        for (const group of tree.querySelectorAll('.space-group')) {
            const id = group.dataset.space || '';
            const rows = this.spaceRows(group);
            const moreRow = this.moreRowFor(group);
            // Show more is the LAST thing in the group — below the dim rows
            // too (user 2026-11-25: 「show more应该在cgs-master空间所有任务之
            // 下」). renderRemote rebuilds its box after this row was first
            // created, so re-anchor it to the group's end on every pass.
            group.appendChild(moreRow);

            if (rows.length === 0) { moreRow.remove(); continue; }

            // What must stay visible: the stored watermark, RAISED to the
            // last interesting row in the first 50 (never lowered by one —
            // an early interesting row must not shrink the default 5).
            let wanted = this._watermarks.get(id) || SpacesSidebar.WATERMARK_DEFAULT;
            let scan = 0;
            for (const row of rows) {
                if (++scan > SpacesSidebar.WATERMARK_SCAN) break;
                if (this.taskIsInteresting(row, row.dataset.sessionId)) wanted = Math.max(wanted, scan);
            }
            this._watermarks.set(id, wanted);

            rows.forEach((row, i) => row.classList.toggle('wm-hidden', i >= wanted));
            // Every non-empty group carries the row (user 2026-11-25: 「按理
            // 每个空间下都有这个」) — disabled and count-free when nothing is
            // hidden, so it never offers a dead click. Only an EMPTY group
            // drops it (no list, no "more"). Inert means nothing hidden AND
            // nothing to collapse: a fully expanded list must keep the row
            // CLICKABLE as Show less, or the collapse would be impossible
            // (e2e 2026-11-25: the idle rule caught the expanded state too).
            moreRow.disabled = wanted >= rows.length && wanted <= SpacesSidebar.WATERMARK_DEFAULT;
            if (wanted >= rows.length) {
                moreRow.textContent = wanted > SpacesSidebar.WATERMARK_DEFAULT ? 'Show less' : 'Show more';
            } else {
                moreRow.textContent = `Show more (${rows.length - wanted} more)`;
            }
            moreRow.hidden = false;
        }
    }

    // Every row a space lists, in display order: the tasks opened on this
    // device, then the dim "not open here" rows (SPACE-19) below them. The
    // watermark and the Show more count both span the two — 3 opened tabs +
    // 15 server-only sessions is a 18-row space that shows five (user
    // 2026-11-25, cgs-master), not a 3-row space with the dim rows parked
    // under the button.
    spaceRows(group) {
        return [
            ...group.querySelectorAll('.space-tasks .session-tab'),
            ...group.querySelectorAll('.space-remote .remote-task'),
        ];
    }

    // The per-group 显示更多 / 收起 row, created on demand right after the
    // task list.
    moreRowFor(group) {
        let el = group.querySelector('.space-more');
        if (!el) {
            el = document.createElement('button');
            el.type = 'button';
            el.className = 'space-more';
            group.querySelector('.space-tasks').after(el);
            el.addEventListener('click', () => {
                const id = group.dataset.space || '';
                const count = this.spaceRows(group).length;
                const current = this._watermarks.get(id) || SpacesSidebar.WATERMARK_DEFAULT;
                if (current >= count) {
                    this._watermarks.delete(id);           // 收起 resets
                } else {
                    // One click reveals every hidden task (user 2026-11-25:
                    // 「点击功能展开所有会话」，替代此前每次 +5); Show less resets.
                    this._watermarks.set(id, count);
                }
                this.applyWatermarks();
            });
        }
        return el;
    }

    // ---- breadcrumb -----------------------------------------------------

    // The header's 空间 · 任务 · 目录 line. One writer, called on tab switches
    // and status changes (the same discipline as app.updatePageTitle).
    updateBreadcrumb() {
        const tabs = this.app.sessionTabManager;
        const crumbSpace = document.getElementById('crumbSpace');
        const crumbTask = document.getElementById('crumbTask');
        const crumbDir = document.getElementById('crumbDir');
        const breadcrumb = document.getElementById('headerBreadcrumb');
        if (!breadcrumb || !tabs) return;

        const sessionId = tabs.activeTabId;
        const session = sessionId ? tabs.activeSessions.get(sessionId) : null;
        const tab = sessionId ? tabs.tabs.get(sessionId) : null;

        if (!session) {
            breadcrumb.classList.add('empty');
            return;
        }
        breadcrumb.classList.remove('empty');

        const spaceId = this.sessionSpace(sessionId);
        const space = spaceId ? this.spaceById(spaceId) : null;
        if (crumbSpace) {
            crumbSpace.textContent = space ? space.name : 'Ungrouped';
            crumbSpace.title = space ? `${space.name} · ${space.dir}` : 'Ungrouped';
            crumbSpace.classList.toggle('ungrouped', !space);
        }
        if (crumbTask) {
            const nameEl = tab?.querySelector('.tab-name');
            crumbTask.textContent = (nameEl && nameEl.textContent) || session.name || '';
            crumbTask.title = nameEl?.title || '';
        }
        if (crumbDir) {
            crumbDir.textContent = session.workingDir || '';
            crumbDir.title = session.workingDir || '';
        }

        // The status dot mirrors the active tab's own dot (working / done /
        // awaiting marks included) — one source of truth, copied.
        const dot = breadcrumb.querySelector('.crumb-dot');
        if (dot && tab) {
            const source = tab.querySelector('.tab-status');
            if (source) dot.className = `crumb-dot ${source.className.replace('tab-status', '').trim()}`;
            this.copyTabMarks(tab, dot);
        }
    }

    // One copy list, two readers: the breadcrumb dot and the search-hit dot.
    copyTabMarks(tabEl, dotEl) {
        if (!tabEl || !dotEl) return;
        for (const attr of ['data-working', 'data-done', 'data-awaiting', 'data-hibernated', 'data-stopped', 'data-fresh']) {
            if (tabEl.hasAttribute(attr)) dotEl.setAttribute(attr, '');
            else dotEl.removeAttribute(attr);
        }
    }

    // Called by session-manager on every tab switch: expand the space the task
    // lives in (a task reached by Alt+N in a collapsed space must show), close
    // the drawer on narrow screens, refresh the breadcrumb and watermark.
    setActive(sessionId) {
        const spaceId = this.sessionSpace(sessionId);
        if (spaceId && this.isCollapsed(spaceId)) this.setCollapsed(spaceId, false);
        if (this.isNarrow()) this.closeDrawer();
        this.refresh();
    }

    // Moving a task between spaces (context menu → 移动到空间…).
    async moveSession(sessionId, spaceId) {
        const res = await this.app.authFetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ spaceId: spaceId || null })
        });
        if (!res || !res.ok) {
            if (this.app.showToast) this.app.showToast('Move task failed', true);
            return;
        }
        this.noteSession(sessionId, spaceId || null);
        this.render();
        const space = spaceId ? this.spaceById(spaceId) : null;
        if (this.app.showToast) this.app.showToast(spaceId ? `Moved to "${space ? space.name : ''}"` : 'Moved to Ungrouped');
    }

    // Where Ctrl+T / the header + create: the space of the active task, so a
    // new task joins what you are looking at.
    activeSpaceContext() {
        const tabs = this.app.sessionTabManager;
        if (!tabs || !tabs.activeTabId) return null;
        const id = this.sessionSpace(tabs.activeTabId);
        return id ? this.spaceById(id) : null;
    }
}

// attribute-value escape for the [data-space="…"] selectors (space ids are
// uuids today, but the selector must not rot the day they are not).
function cssEscape(value) {
    return String(value).replace(/["\\]/g, '\\$&');
}

function escapeHtml(text) {
    return String(text)
        .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

window.SpacesSidebar = SpacesSidebar;
