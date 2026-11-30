// The first line of Claude's reply, whitespace folded, short enough for a
// notification body.
function replyOpening(text) {
    const line = String(text || '').split('\n').map(l => l.replace(/\s+/g, ' ').trim()).find(Boolean) || '';
    return line.length > 100 ? line.slice(0, 99) + '…' : line;
}

class SessionTabManager {
    constructor(claudeInterface) {
        this.claudeInterface = claudeInterface;
        this.tabs = new Map(); // sessionId -> tab element
        this.activeSessions = new Map(); // sessionId -> session data
        this.activeTabId = null;
        this.tabOrder = []; // visual order of tabs
        this.tabHistory = []; // most recently used order
        // The spaces sidebar (spaces.js), injected by app.js right after it is
        // built. Owns the groups this manager's .session-tab rows sit in.
        this.sidebar = null;
        this.notificationsEnabled = false;
        this.requestNotificationPermission();
    }

    getAlias() {
        if (this.claudeInterface && typeof this.claudeInterface.getAlias === 'function') {
            return this.claudeInterface.getAlias();
        }
        return 'Claude';
    }
    
    requestNotificationPermission() {
        if ('Notification' in window) {
            if (Notification.permission === 'default') {
                // Request permission
                Notification.requestPermission().then(permission => {
                    this.notificationsEnabled = permission === 'granted';
                    if (this.notificationsEnabled) {
                        console.log('Desktop notifications enabled');
                    } else {
                        console.log('Desktop notifications denied');
                    }
                });
            } else if (Notification.permission === 'granted') {
                this.notificationsEnabled = true;
                console.log('Desktop notifications already enabled');
            } else {
                this.notificationsEnabled = false;
                console.log('Desktop notifications blocked');
            }
        } else {
            console.log('Desktop notifications not supported in this browser');
        }
    }
    
    sendNotification(title, body, sessionId) {
        // Don't send notification for active tab
        if (sessionId === this.activeTabId) return;
        
        // Only send notifications if the page is not visible
        if (document.visibilityState === 'visible') return;
        
        // Try desktop notifications first (won't work on iOS Safari)
        if ('Notification' in window && Notification.permission === 'granted') {
            try {
                const notification = new Notification(title, {
                    body: body,
                    icon: '/favicon.ico',
                    tag: sessionId,
                    requireInteraction: false,
                    silent: false
                });
                
                notification.onclick = () => {
                    window.focus();
                    this.switchToTab(sessionId);
                    notification.close();
                };
                
                setTimeout(() => notification.close(), 5000);
                console.log(`Desktop notification sent: ${title}`);
                return; // Exit if desktop notification worked
            } catch (error) {
                console.error('Desktop notification failed:', error);
            }
        }
        
        // Fallback for mobile: Use visual + audio/vibration
        this.showMobileNotification(title, body, sessionId);
    }
    
    showMobileNotification(title, body, sessionId) {
        // Update page title to show notification. Between flashes and after,
        // the app's own title comes back as it is NOW (updatePageTitle), not
        // as it was when the flashing began: the ✓ may have come off since.
        const app = this.claudeInterface;
        const restore = () => { if (app && app.updatePageTitle) app.updatePageTitle(); };
        let flashCount = 0;
        const flashInterval = setInterval(() => {
            if (flashCount % 2 === 0) document.title = `• ${title}`;
            else restore();
            flashCount++;
            if (flashCount > 6) {
                clearInterval(flashInterval);
                restore();
            }
        }, 1000);
        
        // Try to vibrate if available (Android)
        if ('vibrate' in navigator) {
            try {
                navigator.vibrate([200, 100, 200]);
            } catch (e) {
                console.log('Vibration not available');
            }
        }
        
        // Show a toast-style notification at the top of the screen
        const toast = document.createElement('div');
        toast.className = 'mobile-notification';
        toast.style.cssText = `
            position: fixed;
            top: 10px;
            left: 50%;
            transform: translateX(-50%);
            background: #3b82f6;
            color: white;
            padding: 12px 20px;
            border-radius: 8px;
            box-shadow: 0 4px 12px rgba(0, 0, 0, 0.3);
            z-index: 10001;
            max-width: 90%;
            text-align: center;
            cursor: pointer;
            animation: slideDown 0.3s ease-out;
        `;
        
        // textContent, never markup: the body can be Claude's topic, which is
        // text from the terminal title, not markup.
        const titleEl = document.createElement('div');
        titleEl.style.cssText = 'font-weight: bold; margin-bottom: 4px;';
        titleEl.textContent = title;
        const bodyEl = document.createElement('div');
        bodyEl.style.cssText = 'font-size: 14px; opacity: 0.9;';
        bodyEl.textContent = body;
        toast.append(titleEl, bodyEl);
        
        // Add CSS animation
        if (!document.querySelector('#mobileNotificationStyles')) {
            const style = document.createElement('style');
            style.id = 'mobileNotificationStyles';
            style.textContent = `
                @keyframes slideDown {
                    from {
                        transform: translateX(-50%) translateY(-100%);
                        opacity: 0;
                    }
                    to {
                        transform: translateX(-50%) translateY(0);
                        opacity: 1;
                    }
                }
                @keyframes slideUp {
                    from {
                        transform: translateX(-50%) translateY(0);
                        opacity: 1;
                    }
                    to {
                        transform: translateX(-50%) translateY(-100%);
                        opacity: 0;
                    }
                }
            `;
            document.head.appendChild(style);
        }
        
        toast.onclick = () => {
            this.switchToTab(sessionId);
            toast.style.animation = 'slideUp 0.3s ease-out';
            setTimeout(() => toast.remove(), 300);
        };
        
        document.body.appendChild(toast);
        
        // Auto-remove after 5 seconds
        setTimeout(() => {
            if (toast.parentNode) {
                toast.style.animation = 'slideUp 0.3s ease-out';
                setTimeout(() => toast.remove(), 300);
            }
        }, 5000);
        
        // Play a sound if possible (create a simple beep)
        try {
            const audioContext = new (window.AudioContext || window.webkitAudioContext)();
            const oscillator = audioContext.createOscillator();
            const gainNode = audioContext.createGain();
            
            oscillator.connect(gainNode);
            gainNode.connect(audioContext.destination);
            
            oscillator.frequency.value = 800;
            oscillator.type = 'sine';
            
            gainNode.gain.setValueAtTime(0.3, audioContext.currentTime);
            gainNode.gain.exponentialRampToValueAtTime(0.01, audioContext.currentTime + 0.2);
            
            oscillator.start(audioContext.currentTime);
            oscillator.stop(audioContext.currentTime + 0.2);
        } catch (e) {
            console.log('Audio notification not available');
        }
    }

    getOrderedTabIds() {
        // Filter out any ids that may have been removed without updating the order array
        this.tabOrder = this.tabOrder.filter(id => this.tabs.has(id));
        return [...this.tabOrder];
    }

    getOrderedTabElements() {
        return this.getOrderedTabIds()
            .map(id => this.tabs.get(id))
            .filter(Boolean);
    }

    // Persist the exact tab set (ordered session-ids + which is active) so a
    // refresh can reconcile against the server and restore 1:1 instead of
    // adopting whatever the server happens to list (which caused stray/misordered
    // tabs). See reconcileSessions().
    saveTabState(ignoredIds) {
        try {
            const ids = this.getOrderedTabIds();
            // ignoredIds = server sessions the user has seen but chose not to open,
            // so a refresh doesn't re-prompt for them. Preserve across tab ops;
            // opening one un-ignores it.
            let ignored = Array.isArray(ignoredIds) ? ignoredIds : ((this.loadTabState() || {}).ignoredIds || []);
            ignored = ignored.filter(id => !ids.includes(id));
            localStorage.setItem('cc-web-tabs', JSON.stringify({
                ids,
                activeId: this.activeTabId || null,
                ignoredIds: ignored
            }));
        } catch (_) { /* storage disabled */ }
    }

    loadTabState() {
        try {
            const raw = localStorage.getItem('cc-web-tabs');
            if (!raw) return null;
            const st = JSON.parse(raw);
            if (!st || !Array.isArray(st.ids)) return null;
            return {
                ids: st.ids.filter(Boolean),
                activeId: st.activeId || null,
                ignoredIds: Array.isArray(st.ignoredIds) ? st.ignoredIds.filter(Boolean) : []
            };
        } catch (_) { return null; }
    }

    syncOrderFromDom() {
        // Tasks sit in per-space containers now, so the order is read across
        // the whole tree — group order first, tasks within each group second.
        const ids = Array.from(document.querySelectorAll('.spaces-tree .session-tab'))
            .map(tab => tab.dataset.sessionId)
            .filter(Boolean);
        if (ids.length) {
            this.tabOrder = ids;
        }
        this.saveTabState();
    }

    ensureTabVisible(sessionId) {
        const tab = this.tabs.get(sessionId);
        if (!tab) return;
        const scrollContainer = tab.closest('.spaces-tree');
        if (!scrollContainer) return;
        const tabRect = tab.getBoundingClientRect();
        const containerRect = scrollContainer.getBoundingClientRect();

        if (tabRect.top < containerRect.top) {
            scrollContainer.scrollTop += tabRect.top - containerRect.top - 16;
        } else if (tabRect.bottom > containerRect.bottom) {
            scrollContainer.scrollTop += tabRect.bottom - containerRect.bottom + 16;
        }
    }

    // The trailing relative time on every task row: 刚刚 / N 分钟 / N 小时 /
    // N 天 / M/D. Words, never a timestamp — the absolute moment lives in the
    // tooltip.
    static relativeTime(from) {
        const ms = Date.now() - (from || 0);
        if (ms < 60000) return 'now';
        const minutes = Math.floor(ms / 60000);
        if (minutes < 60) return `${minutes}m`;
        const hours = Math.floor(minutes / 60);
        if (hours < 24) return `${hours}h`;
        const days = Math.floor(hours / 24);
        if (days < 7) return `${days}d`;
        const t = new Date(from);
        return `${t.getMonth() + 1}/${t.getDate()}`;
    }

    // Hover marquee for a task name that does not fit (see .tab-name-run in
    // style.css). The text moves inside a span made for the hover and undone
    // on leave, so everything else that reads or writes the name's
    // textContent keeps working; a write mid-hover simply drops the span.
    // Measured one frame after the pointer arrives, when the hover layout
    // (time hidden, room kept for the row buttons) is in place. Reduced
    // motion: no marquee, the tooltip has the whole name.
    startNameMarquee(tab) {
        const name = tab.querySelector('.tab-name');
        if (!name || name.querySelector('.tab-name-run')) return;
        if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
        requestAnimationFrame(() => {
            if (!tab.matches(':hover') || !name.isConnected) return;
            const overflow = name.scrollWidth - name.clientWidth;
            if (overflow <= 2) return;
            const run = document.createElement('span');
            run.className = 'tab-name-run';
            run.textContent = name.textContent;
            // ~30px a second, never faster than 1.2s for the trip; the trip
            // is 80% of one cycle, the rest is the hold at each end.
            const trip = Math.max(1.2, overflow / 30);
            run.style.setProperty('--marquee-shift', `-${overflow}px`);
            run.style.animationDuration = `${(trip / 0.8).toFixed(2)}s`;
            name.textContent = '';
            name.appendChild(run);
            name.classList.add('marquee');
        });
    }

    stopNameMarquee(tab) {
        const name = tab.querySelector('.tab-name');
        if (!name) return;
        const run = name.querySelector('.tab-name-run');
        if (run) name.textContent = run.textContent;
        name.classList.remove('marquee');
    }

    updateRowTime(tabEl, session) {
        const el = tabEl.querySelector('.tab-time');
        if (!el) return;
        // lastActivity only — lastAccessed is a viewing artifact (refresh
        // would otherwise reset every row to 刚刚, the reported bug).
        const from = session ? session.lastActivity : 0;
        el.textContent = SessionTabManager.relativeTime(from);
        el.title = from ? new Date(from).toLocaleString() : '';
    }

    updateRowTimes() {
        for (const [sessionId, tab] of this.tabs) {
            this.updateRowTime(tab, this.activeSessions.get(sessionId));
        }
    }

    updateTabHistory(sessionId) {
        this.tabHistory = this.tabHistory.filter(id => id !== sessionId && this.tabs.has(id));
        this.tabHistory.unshift(sessionId);
        if (this.tabHistory.length > 50) {
            this.tabHistory.length = 50;
        }
    }

    removeFromHistory(sessionId) {
        this.tabHistory = this.tabHistory.filter(id => id !== sessionId);
    }

    async init() {
        this.setupTabBar();
        this.setupKeyboardShortcuts();
        // The row's trailing "3 分钟" (DSH's row detail). One minute is as
        // precise as the wording gets, so one shared timer for every row —
        // skipped while the page is hidden.
        this._timeTimer = setInterval(() => {
            if (!document.hidden) this.updateRowTimes();
        }, 60000);
        const reconcile = await this.reconcileSessions();
        
        // Show notification permission prompt after a slight delay
        setTimeout(() => {
            this.checkAndPromptForNotifications();
        }, 2000);
        return reconcile;
    }

    // Reconcile the persisted tab set against the server's session list on load.
    //  - no memory (first run): adopt whatever the server lists.
    //  - exact match (no missing/extra ids): restore the tabs 1:1 (order + active).
    //  - mismatch: return { mode:'conflict', ... } so the app can prompt the user
    //    to pick which sessions to open (instead of silently adopting strays or,
    //    worse, auto-creating a new session on a refresh race).
    async reconcileSessions() {
        let server = null; // null = we never got an answer; [] = server really has none
        try {
            // authFetch (not a bare fetch) so a 401 raises the login prompt like
            // everywhere else instead of looking like an empty session list.
            const res = this.claudeInterface && this.claudeInterface.authFetch
                ? await this.claudeInterface.authFetch('/api/sessions/list')
                : await fetch('/api/sessions/list', { headers: window.authManager ? window.authManager.getAuthHeaders() : {} });
            if (res.ok) {
                const data = await res.json();
                if (Array.isArray(data.sessions)) server = data.sessions;
            }
        } catch (error) {
            console.error('reconcileSessions: failed to load sessions', error);
        }

        // Couldn't reach the server (offline, 401, malformed body). Do NOT treat
        // that as "no sessions exist" — that path persists an empty tab set and
        // permanently destroys the user's tab selection + order. Leave the stored
        // state untouched and let init fall through to the folder picker.
        if (server === null) {
            return { mode: 'unavailable', server: [], activeId: null };
        }

        const byId = new Map(server.map(s => [s.id, s]));
        const serverIds = server.map(s => s.id);
        const addTabsFor = (ids) => ids.forEach(id => {
            const sv = byId.get(id);
            if (sv) {
                this.addTab(sv.id, sv.name, sv.active ? 'active' : 'idle', sv.workingDir, false, undefined, sv.lastActivity);
                this.setTabProcessState(sv.id, this.processStateFrom(sv));
            }
        });

        // No sessions on the server at all → let init show the folder picker
        // (create the first session), never an empty reconcile modal.
        if (serverIds.length === 0) {
            this.saveTabState();
            return { mode: 'adopted', server: [], activeId: null };
        }

        const persisted = this.loadTabState();
        if (!persisted || persisted.ids.length === 0) {
            addTabsFor(serverIds);
            this.saveTabState();
            return { mode: 'adopted', server, activeId: serverIds[0] || null };
        }

        const ignored = new Set((persisted.ignoredIds || []).filter(id => byId.has(id)));
        const dead = persisted.ids.filter(id => !byId.has(id));
        const extra = serverIds.filter(id => !persisted.ids.includes(id) && !ignored.has(id));
        if (dead.length === 0 && extra.length === 0) {
            addTabsFor(persisted.ids);
            const activeId = byId.has(persisted.activeId) ? persisted.activeId : persisted.ids[0];
            this.saveTabState();
            return { mode: 'restored', server, activeId };
        }
        return { mode: 'conflict', server, persisted, dead, extra };
    }
    
    checkAndPromptForNotifications() {
        if ('Notification' in window && Notification.permission === 'default') {
            // Create a small prompt to enable notifications
            const promptDiv = document.createElement('div');
            promptDiv.style.cssText = `
                position: fixed;
                top: 60px;
                right: 20px;
                background: #1e293b;
                border: 1px solid #475569;
                border-radius: 8px;
                padding: 12px 16px;
                color: #e2e8f0;
                font-size: 14px;
                z-index: 10000;
                box-shadow: 0 4px 6px rgba(0, 0, 0, 0.3);
                max-width: 300px;
            `;
            promptDiv.innerHTML = `
                <div style="margin-bottom: 10px;">
                    <strong>Enable Desktop Notifications?</strong><br>
                    Get notified when ${this.getAlias()} completes tasks in background tabs.
                </div>
                <div style="display: flex; gap: 10px;">
                    <button id="enableNotifications" style="
                        background: #3b82f6;
                        color: white;
                        border: none;
                        padding: 6px 12px;
                        border-radius: 4px;
                        cursor: pointer;
                        font-size: 13px;
                    ">Enable</button>
                    <button id="dismissNotifications" style="
                        background: #475569;
                        color: white;
                        border: none;
                        padding: 6px 12px;
                        border-radius: 4px;
                        cursor: pointer;
                        font-size: 13px;
                    ">Not Now</button>
                </div>
            `;
            document.body.appendChild(promptDiv);
            
            document.getElementById('enableNotifications').onclick = () => {
                this.requestNotificationPermission();
                promptDiv.remove();
            };
            
            document.getElementById('dismissNotifications').onclick = () => {
                promptDiv.remove();
            };
            
            // Auto-dismiss after 10 seconds
            setTimeout(() => {
                if (promptDiv.parentNode) {
                    promptDiv.remove();
                }
            }, 10000);
        }
    }

    setupTabBar() {
        const newTaskBtn = document.getElementById('headerNewTaskBtn');

        // New task in the header — Ctrl+T and the Sessions panel's New Session
        // all land here too (createNewSession).
        newTaskBtn?.addEventListener('click', () => {
            this.createNewSession();
        });
    }

    // Drag & drop inside one space's task list (the sidebar replaced the old
    // single horizontal bar, so the handlers attach per container, vertical).
    // Dragging a tab into a split pane is a different gesture owned by
    // splits.js and unaffected here.
    attachTaskContainerDnd(container) {
        if (!container || container.dataset.dndAttached) return;
        container.dataset.dndAttached = '1';

        container.addEventListener('dragstart', (e) => {
            if (e.target.classList.contains('session-tab')) {
                e.dataTransfer.effectAllowed = 'copyMove';
                const sid = e.target.dataset.sessionId;
                if (sid) {
                    e.dataTransfer.setData('text/plain', sid);
                    e.dataTransfer.setData('application/x-session-id', sid);
                    e.dataTransfer.setData('x-source-pane', '-1');
                }
                e.target.classList.add('dragging');
            }
        });

        container.addEventListener('dragend', (e) => {
            if (e.target.classList.contains('session-tab')) {
                e.target.classList.remove('dragging');
                this.syncOrderFromDom();
                // Swapping the tab order swaps the split panes' sides too.
                const app = this.claudeInterface;
                if (app && app.splitContainer && typeof app.splitContainer.syncPaneOrderToTabs === 'function') {
                    app.splitContainer.syncPaneOrderToTabs(this.tabOrder);
                }
            }
        });

        container.addEventListener('dragover', (e) => {
            // 最近-order is read-only (DSH's Manual vs Last updated): the rows
            // answer to activity, not to the pointer.
            if (this.sidebar && this.sidebar.sortMode === 'recent') return;
            e.preventDefault();
            const draggingTab = container.querySelector('.dragging');
            if (!draggingTab) return;
            const afterElement = this.getDragAfterElement(container, e.clientY);

            if (afterElement == null) {
                container.appendChild(draggingTab);
            } else {
                container.insertBefore(draggingTab, afterElement);
            }
        });

        container.addEventListener('drop', (e) => {
            e.preventDefault();
        });
    }


    setupKeyboardShortcuts() {
        document.addEventListener('keydown', (e) => {
            // Ctrl/Cmd + T: New tab
            if ((e.ctrlKey || e.metaKey) && e.key === 't') {
                e.preventDefault();
                this.createNewSession();
            }
            
            // Ctrl/Cmd + W: Close current tab
            if ((e.ctrlKey || e.metaKey) && e.key === 'w') {
                e.preventDefault();
                if (this.activeTabId) {
                    this.closeSession(this.activeTabId);
                }
            }
            
            // Ctrl/Cmd + Tab: Next tab
            if ((e.ctrlKey || e.metaKey) && e.key === 'Tab' && !e.shiftKey) {
                e.preventDefault();
                this.switchToNextTab();
            }
            
            // Ctrl/Cmd + Shift + Tab: Previous tab
            if ((e.ctrlKey || e.metaKey) && e.key === 'Tab' && e.shiftKey) {
                e.preventDefault();
                this.switchToPreviousTab();
            }
            
            // Alt + 1-9: Switch to tab by number
            if (e.altKey && e.key >= '1' && e.key <= '9') {
                e.preventDefault();
                const index = parseInt(e.key) - 1;
                this.switchToTabByIndex(index);
            }
            
        });
    }

    async loadSessions() {
        try {
            console.log('[SessionManager.loadSessions] Fetching sessions from server...');
            const authHeaders = window.authManager ? window.authManager.getAuthHeaders() : {};
            const response = await fetch('/api/sessions/list', {
                headers: authHeaders
            });
            const data = await response.json();
            
            console.log('[SessionManager.loadSessions] Got data:', data);
            
            // Sort sessions by creation time (assuming older sessions should be less recent)
            // This provides a default order that will be updated as tabs are accessed
            const sessions = data.sessions || [];
            
            console.log('[SessionManager.loadSessions] Processing', sessions.length, 'sessions');
            
            sessions.forEach((session, index) => {
                console.log('[SessionManager.loadSessions] Adding tab for:', session.id);
                // Don't auto-switch when loading existing sessions
                this.addTab(session.id, session.name, session.active ? 'active' : 'idle', session.workingDir, false, undefined, session.lastActivity);
                // The same payload carries the process state: paint the
                // fresh/stopped/hibernated mark a refreshed page starts with.
                this.setTabProcessState(session.id, this.processStateFrom(session));
                // Set initial timestamps based on order (older sessions get older timestamps)
                const sessionData = this.activeSessions.get(session.id);
                if (sessionData) {
                    sessionData.lastAccessed = Date.now() - (sessions.length - index) * 1000;
                }
            });

            console.log('[SessionManager.loadSessions] Final tabs.size:', this.tabs.size);
            
            return sessions;
        } catch (error) {
            console.error('Failed to load sessions:', error);
            return [];
        }
    }

    addTab(sessionId, sessionName, status = 'idle', workingDir = null, autoSwitch = true, spaceId = undefined, lastActivity = null) {
        // Which space group this task belongs to: the explicit argument when
        // the caller knows (create flow), else the index spaces.js keeps from
        // /api/sessions/list — so panels that open an existing session as a
        // tab (conversations panel, ?sessionId= links) land it in its space.
        const effectiveSpaceId = spaceId !== undefined && spaceId !== null
            ? spaceId
            : (this.sidebar ? this.sidebar.sessionSpace(sessionId) : null);
        const tabsContainer = this.sidebar
            ? this.sidebar.getTaskContainer(effectiveSpaceId)
            : document.getElementById('tabsContainer');
        if (!tabsContainer) return;
        
        // Check if tab already exists
        if (this.tabs.has(sessionId)) {
            return;
        }
        
        const tab = document.createElement('div');
        tab.className = 'session-tab';
        tab.dataset.sessionId = sessionId;
        tab.draggable = true;
        
        // Determine display name:
        // 1. If session name is customized (not default "Session ..."), use it
        // 2. Otherwise, use folder name if available
        // 3. Fall back to session name
        const isDefaultSessionName = sessionName.startsWith('Session ') && sessionName.includes(':');
        const folderName = workingDir ? workingDir.split('/').pop() || '/' : null;
        const displayName = !isDefaultSessionName ? sessionName : (folderName || sessionName);
        
        tab.innerHTML = `
            <div class="tab-content">
                <span class="tab-status ${status}"></span>
                <span class="tab-ctx" hidden></span>
                <span class="tab-name" title="${workingDir ? `${displayName} · ${workingDir}` : displayName}">${displayName}</span>
            </div>
            <span class="tab-time" title=""></span>
            <span class="tab-pin-mark" aria-hidden="true">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M12 17v5"/>
                    <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1z"/>
                </svg>
            </span>
            <button class="tab-menu" type="button" title="Task menu">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <circle cx="5" cy="12" r="1.6"/>
                    <circle cx="12" cy="12" r="1.6"/>
                    <circle cx="19" cy="12" r="1.6"/>
                </svg>
            </button>
        `;

        // The context ring opens the usage panel for this tab, without
        // switching to it.
        tab.querySelector('.tab-ctx').addEventListener('click', (e) => {
            e.stopPropagation();
            if (window.usagePanel) window.usagePanel.open(sessionId);
        });

        // Tab click handler
        tab.addEventListener('click', async (e) => {
            if (!e.target.closest('.tab-menu')) {
                await this.switchToTab(sessionId);
            }
        });

        // ⋯ — the context menu, reachable without a right button (touch; on
        // desktop it appears with the row's hover). Same menu right-click opens.
        tab.querySelector('.tab-menu').addEventListener('click', (e) => {
            e.stopPropagation();
            const r = e.currentTarget.getBoundingClientRect();
            this.openTabContextMenu(sessionId, Math.min(r.left, window.innerWidth - 240), r.bottom);
        });

        // A name wider than its row runs as a marquee while the pointer is on
        // it (user 2026-11-12): only the part that does not fit scrolls, right
        // to left, holds at the end, and comes back.
        tab.addEventListener('mouseenter', () => this.startNameMarquee(tab));
        tab.addEventListener('mouseleave', () => this.stopNameMarquee(tab));
        
        // Double-click to rename
        tab.addEventListener('dblclick', (e) => {
            if (!e.target.closest('.tab-menu')) {
                this.renameTab(sessionId);
            }
        });

        // Middle click to close (VS Code behavior)
        tab.addEventListener('auxclick', (e) => {
            if (e.button === 1) {
                e.preventDefault();
                e.stopPropagation();
                this.closeSession(sessionId);
            }
        });

        // Context menu: Close Others, Split Right, Move to Split
        tab.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            this.openTabContextMenu(sessionId, e.clientX, e.clientY);
        });
        
        tabsContainer.appendChild(tab);
        this.tabs.set(sessionId, tab);
        if (this._usage && this._usage.has(sessionId)) this.setTabUsage(sessionId, this._usage.get(sessionId));
        if (!this.tabOrder.includes(sessionId)) {
            this.tabOrder.push(sessionId);
        }
        this.saveTabState();

        // Store session data with timestamp and activity tracking
        this.activeSessions.set(sessionId, {
            id: sessionId,
            name: sessionName,
            status: status,
            workingDir: workingDir,
            spaceId: effectiveSpaceId,
            lastAccessed: Date.now(),
            // The conversation's real last-activity stamp, straight from the
            // server's session record when the tab comes from its list — the
            // row time is "how long since anything happened in this task"
            // (DSH's semantics), never "how long since THIS page loaded".
            lastActivity: lastActivity ? new Date(lastActivity).getTime() : Date.now(),
            unreadOutput: false,
            hasError: false
        });

        if (this.sidebar) {
            this.sidebar.noteSession(sessionId, effectiveSpaceId);
            this.sidebar.refresh();
        }
        this.updateRowTime(tab, this.activeSessions.get(sessionId));

        // If this is the first tab and autoSwitch is enabled, make it active
        if (this.tabs.size === 1 && autoSwitch) {
            this.switchToTab(sessionId);
        }
    }

    async switchToTab(sessionId, options = {}) {
        if (!this.tabs.has(sessionId)) return;

        const { skipHistoryUpdate = false } = options;

        // Remove active class from all tabs
        this.tabs.forEach(tab => tab.classList.remove('active'));

        // Add active class to selected tab
        const tab = this.tabs.get(sessionId);
        if (!tab) return;
        tab.classList.add('active');
        this.activeTabId = sessionId;
        this.saveTabState();
        this.ensureTabVisible(sessionId);

        // Update last accessed timestamp and clear unread indicator
        const session = this.activeSessions.get(sessionId);
        if (session) {
            session.lastAccessed = Date.now();
            if (session.unreadOutput) this.updateUnreadIndicator(sessionId, false);
        }
        this.setTabDone(sessionId, false);
        this.setTabAwaiting(sessionId, false);

        if (!skipHistoryUpdate) {
            this.updateTabHistory(sessionId);
        }

        // In split mode the tab targets the active pane (VS Code-style). Do NOT
        // show a main view: the main terminal area is hidden, and a view shown
        // there would report its size and fight the panes over the shared PTY.
        const app = this.claudeInterface;
        if (app && app.splitContainer && app.splitContainer.enabled) {
            await app.splitContainer.onTabSwitch(sessionId);
        } else {
            // showSession, not joinSession: each tab owns a terminal that stays
            // alive in the background, so switching is a matter of which one is
            // visible. joinSession reset the terminal and replayed the server's
            // buffer, which is what threw the scrollback away every time you came
            // back to a tab.
            await app.showSession(sessionId);
        }
        // The sidebar follows the switch: breadcrumb, drawer (narrow screens),
        // and the owning space's expansion.
        if (this.sidebar) this.sidebar.setActive(sessionId);
        // The statusbar follows it too — its three controls act on the tab
        // you are looking at.
        if (app && app.sessionStatusbar) app.sessionStatusbar.setActive(sessionId);
    }

    // Closing a task deletes the session server-side (stopping its Claude).
    // The user asked on 2026-10-26 that deletion always confirm — one dialog,
    // shown here at the single funnel every close path goes through (×,
    // middle-click, Ctrl+W, Close Others). skipConfirm is for callers that
    // just asked the question themselves (the conversations panel's trash, the
    // Close Others batch); a session_deleted from another window arrives with
    // skipServerRequest and never confirms either — it is news, not an act.
    async confirmClose(sessionIds, { keeper = null } = {}) {
        if (!this.claudeInterface || !this.claudeInterface.confirmDialog) return true;
        const nameOf = (id) => {
            const s = this.activeSessions.get(id);
            return (s && s.name) || 'Session';
        };
        const running = sessionIds.filter(id => {
            const s = this.activeSessions.get(id);
            return s && s.status === 'active';
        });
        const first = sessionIds.length === 1
            ? `Delete task "${nameOf(sessionIds[0])}"?`
            : (keeper
                ? `Delete the ${sessionIds.length} tasks other than "${nameOf(keeper)}"?`
                : `Delete these ${sessionIds.length} tasks?`);
        const body = [first,
            running.length > 0 ? `${running.length} of them are running Claude, which will be stopped.` : null,
            'The conversation history is kept; you can pick it up later from "Continue a conversation".'].filter(Boolean).join('\n');
        return this.claudeInterface.confirmDialog({
            title: sessionIds.length === 1 ? 'Delete task' : 'Delete other tasks',
            body,
            confirmText: 'Delete',
            danger: true,
        });
    }

    closeSession(sessionId, { skipServerRequest = false, skipConfirm = false } = {}) {
        const tab = this.tabs.get(sessionId);
        if (!tab) return;

        if (!skipConfirm && !skipServerRequest) {
            // Fire-and-forget on purpose: closeSession has synchronous callers
            // (click handlers); the dialog resolves and does the real close.
            this.confirmClose([sessionId]).then((ok) => { if (ok) this.closeSession(sessionId, { skipConfirm: true }); });
            return;
        }

        const orderedIds = this.getOrderedTabIds();
        const closedIndex = orderedIds.indexOf(sessionId);

        // Its terminal and socket go with it — and before the delete below, so
        // the server's session_deleted finds no socket of ours to land on.
        if (this.claudeInterface && this.claudeInterface.disposeView) this.claudeInterface.disposeView(sessionId);
        // A split pane showing it would be left on a deleted session: fold the
        // split onto the other pane (splits.js onSessionClosed).
        const split = this.claudeInterface && this.claudeInterface.splitContainer;
        if (split && typeof split.onSessionClosed === 'function') split.onSessionClosed(sessionId);

        // Remove tab
        tab.remove();
        this.tabs.delete(sessionId);
        this.activeSessions.delete(sessionId);
        this.tabOrder = orderedIds.filter(id => id !== sessionId);
        this.removeFromHistory(sessionId);
        this.saveTabState();

        if (this.sidebar) this.sidebar.forgetSession(sessionId);

        if (!skipServerRequest) {
            const authHeaders = window.authManager ? window.authManager.getAuthHeaders() : {};
            fetch(`/api/sessions/${sessionId}`, { 
                method: 'DELETE',
                headers: authHeaders
            })
                .catch(err => console.error('Failed to delete session:', err));
        }

        // If this was the active tab, switch to another
        if (this.activeTabId === sessionId) {
            this.activeTabId = null;
            let fallbackId = this.tabHistory.find(id => this.tabs.has(id));
            if (!fallbackId && this.tabOrder.length > 0) {
                const nextIndex = closedIndex >= 0 ? Math.min(closedIndex, this.tabOrder.length - 1) : 0;
                fallbackId = this.tabOrder[nextIndex];
            }

            if (fallbackId) {
                this.switchToTab(fallbackId);
            } else if (this.claudeInterface && this.claudeInterface.showOverlay) {
                // Last tab gone: the Start prompt, whose button opens a new tab,
                // rather than an empty terminal.
                this.claudeInterface.showOverlay('startPrompt');
            }
        }

    }

    renameTab(sessionId) {
        const tab = this.tabs.get(sessionId);
        if (!tab) return;
        
        const nameSpan = tab.querySelector('.tab-name');
        const currentName = nameSpan.textContent;
        
        const input = document.createElement('input');
        input.type = 'text';
        input.value = currentName;
        input.className = 'tab-name-input';
        input.style.width = '100%';
        
        nameSpan.replaceWith(input);
        input.focus();
        input.select();
        
        // Reached twice for a single rename: replacing a focused input takes it
        // out of the DOM, the browser fires blur, and the second run calls
        // replaceWith on a node that is no longer there — NotFoundError, once
        // per rename. Commit exactly once.
        let saved = false;
        const saveNewName = () => {
            if (saved) return;
            saved = true;
            const newName = input.value.trim() || currentName;
            const newNameSpan = document.createElement('span');
            newNameSpan.className = 'tab-name';
            newNameSpan.textContent = newName;
            const dir = this.activeSessions.get(sessionId)?.workingDir;
            newNameSpan.title = dir ? `${newName} · ${dir}` : newName;
            input.replaceWith(newNameSpan);
            
            // Update session data
            const session = this.activeSessions.get(sessionId);
            if (session) {
                session.name = newName;
            }

            // Persist it. Until now the new name lived only in this browser's
            // memory: the tab state in localStorage keeps ids and nothing else,
            // so a reload dropped the rename, and it never reached
            // sessions.json or any other device. Best-effort — the tab already
            // shows the new name, and a failed write should not undo that.
            fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json', ...window.authManager.getAuthHeaders() },
                body: JSON.stringify({ name: newName })
            }).catch(err => console.warn('[renameTab] could not persist the name:', err));
        };
        
        input.addEventListener('blur', saveNewName);
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                saveNewName();
            } else if (e.key === 'Escape') {
                input.value = currentName;
                saveNewName();
            }
        });
    }

    // Close all other tabs except the given session — ONE confirmation for
    // the whole batch (the user's 2026-10-26 rule is "deletion confirms", not
    // "confirms N times").
    async closeOthers(sessionId) {
        const ids = this.getOrderedTabIds().filter(id => id !== sessionId);
        if (ids.length === 0) return;
        if (!(await this.confirmClose(ids, { keeper: sessionId }))) return;
        ids.forEach(id => this.closeSession(id, { skipConfirm: true }));
    }

    // Context menu for a session tab
    openTabContextMenu(sessionId, clientX, clientY) {
        // Remove existing menus
        document.querySelectorAll('.pane-session-menu').forEach(m => m.remove());
        const menu = document.createElement('div');
        menu.className = 'pane-session-menu';
        const addItem = (label, fn, disabled = false) => {
            const el = document.createElement('div');
            el.className = 'pane-session-item' + (disabled ? ' used' : '');
            el.textContent = label;
            if (!disabled) el.onclick = () => { try { fn(); } finally { menu.remove(); } };
            return el;
        };
        menu.appendChild(addItem('Close Others', () => this.closeOthers(sessionId)));
        menu.appendChild(addItem('Context and usage', () => window.usagePanel && window.usagePanel.open(sessionId)));
        menu.appendChild(addItem('Hand off to…', () => window.peerThreads && window.peerThreads.openHandoff(sessionId)));
        menu.appendChild(addItem('Hand-offs', () => {
            if (!window.peerThreads) return;
            if (this.activeTabId !== sessionId) this.switchToTab(sessionId);
            window.peerThreads.open('task');
        }));
        // Manual hibernate (START-19): free this task's ~1.3 GB now; the
        // conversation comes back on the next visit. English like its
        // neighbours; the server no-ops when Claude is not running.
        menu.appendChild(addItem('Hibernate', () => this.claudeInterface && this.claudeInterface.sendHibernate(sessionId)));
        // Pin/unpin — leads the task to the front of its group (either sort
        // mode), per-device.
        if (this.sidebar) {
            const pinned = this.sidebar.isPinned(sessionId);
            menu.appendChild(addItem(pinned ? 'Unpin' : 'Pin', () => this.sidebar.togglePin(sessionId)));
        }
        // Moving a task between spaces — every space except the one it is in
        // (and out, into 未分组). Only when spaces exist at all.
        if (this.sidebar && this.sidebar.spaces.length > 0) {
            const current = this.sidebar.sessionSpace(sessionId);
            const targets = this.sidebar.spaces.filter(s => s.id !== current);
            if (targets.length > 0 || current) {
                const move = document.createElement('div');
                move.className = 'pane-session-item pane-submenu';
                move.textContent = 'Move to space…';
                const sub = document.createElement('div');
                sub.className = 'pane-submenu-list';
                if (current) {
                    sub.appendChild(addItem('Ungrouped', () => this.sidebar.moveSession(sessionId, null)));
                }
                targets.forEach(space => {
                    sub.appendChild(addItem(space.name, () => this.sidebar.moveSession(sessionId, space.id)));
                });
                move.appendChild(sub);
                menu.appendChild(move);
            }
        }
        // The row has one button, ⋯; deleting lives here (it still confirms).
        menu.appendChild(addItem('Delete task', () => this.closeSession(sessionId)));
        document.body.appendChild(menu);
        menu.style.top = `${clientY + 4}px`;
        menu.style.left = `${clientX + 4}px`;
        const close = (ev) => { if (!menu.contains(ev.target)) { menu.remove(); document.removeEventListener('mousedown', close, true); } };
        setTimeout(() => document.addEventListener('mousedown', close, true), 0);
    }

    // The header +, Ctrl+T and the Sessions panel's New Session all land here.
    // With the sidebar, a "new task" defaults to the active task's space.
    createNewSession() {
        if (!this.claudeInterface) return;
        const space = this.sidebar ? this.sidebar.activeSpaceContext() : null;
        this.claudeInterface.openNewTabDialog(space ? { space } : undefined);
    }

    switchToNextTab() {
        if (this.tabHistory.length > 1) {
            const nextId = this.tabHistory.find((id) => id !== this.activeTabId && this.tabs.has(id));
            if (nextId) {
                this.switchToTab(nextId);
                return;
            }
        }

        const tabIds = this.getOrderedTabIds();
        if (tabIds.length === 0) return;
        const currentIndex = tabIds.indexOf(this.activeTabId);
        const nextIndex = currentIndex >= 0 ? (currentIndex + 1) % tabIds.length : 0;
        this.switchToTab(tabIds[nextIndex]);
    }

    switchToPreviousTab() {
        const tabIds = this.getOrderedTabIds();
        if (tabIds.length === 0) return;
        const currentIndex = tabIds.indexOf(this.activeTabId);
        const prevIndex = currentIndex >= 0 ? (currentIndex - 1 + tabIds.length) % tabIds.length : tabIds.length - 1;
        this.switchToTab(tabIds[prevIndex]);
    }

    switchToTabByIndex(index) {
        const tabIds = this.getOrderedTabIds();
        if (index < tabIds.length) {
            this.switchToTab(tabIds[index]);
        }
    }


    // Claude is working in this session (its terminal title leads with ◐/◑,
    // see claude-title.js), or no longer is. An attribute on the tab, not a
    // class on the dot: updateTabStatus rewrites the dot's className wholesale
    // on every status change and would wipe a class. The topic — Claude's own
    // short name for the task — joins the folder in the tab's tooltip.
    setTabWorking(sessionId, working, topic) {
        const tab = this.tabs.get(sessionId);
        if (!tab) return;
        // The title changes about once a second while Claude works; touch the
        // DOM only when something actually changed.
        if (working !== tab.hasAttribute('data-working')) {
            if (working) {
                tab.dataset.working = '';
                // A new turn: whatever the last one said is spent.
                if (this._doneByStop) this._doneByStop.delete(sessionId);
                if (this._lastReply) this._lastReply.delete(sessionId);
                this.setTabDone(sessionId, false);
                this.setTabAwaiting(sessionId, false);
            } else {
                delete tab.dataset.working;
                // Only a title says Claude finished; the process stopping or
                // exiting (called without a topic) is not an answer.
                if (topic !== undefined) this.scheduleTabDone(sessionId, topic);
            }
        }
        const nameEl = tab.querySelector('.tab-name');
        if (!nameEl || topic === undefined) return;
        if (nameEl.dataset.baseTitle === undefined) nameEl.dataset.baseTitle = nameEl.title || '';
        const base = nameEl.dataset.baseTitle;
        const next = topic && topic !== 'Claude Code' ? (base ? `${base} · ${topic}` : topic) : base;
        if (nameEl.title !== next) nameEl.title = next;
        // Working/not-working moves a task across the watermark's
        // "interesting" line — re-evaluate what each space shows.
        this.sidebar?.refresh();
    }

    // Claude stopped working (◐ → ✳). That is not yet "finished": waiting for
    // a permission answer turns the title to ✳ too, and the permission_prompt
    // hook only arrives about 6s later (measured on 2.1.278). So wait a little
    // longer than that; new work, a permission request or opening the tab in
    // the meantime calls it off (setTabDone(…, false) clears the timer).
    //
    // This is the fallback now: the Stop hook (turnFinished) says it sooner and
    // for sure, but a Claude started before it was registered, or a hook that
    // never arrives, still gets its ✓ this way.
    // First-layer process state on a task row (TAB-26): never-started ○,
    // hibernated 🌙, stopped ⏻ — as attributes, because updateTabStatus
    // rewrites the dot's className wholesale. Mutually exclusive; null clears
    // all three (a running Claude is none of the dead states).
    setTabProcessState(sessionId, state) {
        const tab = this.tabs.get(sessionId);
        if (!tab) return;
        const marks = { hibernated: 'data-hibernated', stopped: 'data-stopped', fresh: 'data-fresh' };
        for (const key of Object.keys(marks)) {
            if (state === key) tab.setAttribute(marks[key], '');
            else tab.removeAttribute(marks[key]);
        }
    }

    // Which process-state mark a session record (the server's list/joined
    // payload) calls for. Order matters: never-started outranks everything
    // (nothing has happened yet); a remembered hibernation outranks a plain
    // stop, because the wake paths treat them differently.
    processStateFrom(record) {
        if (!record) return null;
        if (record.claudeStarted === false) return 'fresh';
        if (record.hibernatedAt) return 'hibernated';
        if (record.active === false && record.claudeStarted) return 'stopped';
        return null;
    }

    scheduleTabDone(sessionId, topic) {
        // Stop already put the ✓ up for this turn (it can beat the ✳ title).
        if (this._doneByStop && this._doneByStop.has(sessionId)) return;
        this.setTabDone(sessionId, false);
        this._doneTimers = this._doneTimers || new Map();
        this._doneTimers.set(sessionId, setTimeout(() => {
            this._doneTimers.delete(sessionId);
            const tab = this.tabs.get(sessionId);
            if (!tab || tab.hasAttribute('data-working') || tab.hasAttribute('data-awaiting')) return;
            if (this.isSessionInView(sessionId)) return;
            this.markTabDone(sessionId, topic);
        }, ClaudeTitle.DONE_GRACE_MS));
    }

    // The turn ended — the Stop hook. Unlike the title turning ✳, it does not
    // happen while Claude waits on you (measured on 2.1.278), so a tab nobody
    // is looking at gets its ✓ now instead of after the grace period. A tab
    // being watched when the turn ended keeps the grace timer as it always
    // did (leaving within it still earns the ✓); it only borrows the reply
    // for that notification.
    turnFinished(sessionId, reply) {
        const tab = this.tabs.get(sessionId);
        if (!tab) return;
        this._lastReply = this._lastReply || new Map();
        if (reply) this._lastReply.set(sessionId, reply);
        if (this.isSessionInView(sessionId) || tab.hasAttribute('data-awaiting')) return;
        this.setTabDone(sessionId, false);   // calls off the grace timer
        this._doneByStop = this._doneByStop || new Set();
        this._doneByStop.add(sessionId);
        this.markTabDone(sessionId);
    }

    // Put the ✓ up and say so. The body is the opening of Claude's reply when
    // the Stop hook brought one, else Claude's topic for the task.
    markTabDone(sessionId, topic) {
        this.setTabDone(sessionId, true);
        const session = this.activeSessions.get(sessionId);
        const name = (session && session.name) || 'Session';
        const reply = this._lastReply && this._lastReply.get(sessionId);
        const body = replyOpening(reply) || (topic && topic !== 'Claude Code' ? topic : '');
        this.sendNotification(`${name} is done`, body, sessionId);
    }

    // A hook event relayed by the server, for the tab marks. app.js and
    // splits.js both hand theirs here; the plan modal (ExitPlanMode) stays
    // with app.js.
    hookEvent(sessionId, msg) {
        if (msg.event === 'Notification' && msg.notification_type === 'permission_prompt') {
            this.permissionRequested(sessionId, msg.message);
        } else if (msg.event === 'Stop') {
            this.turnFinished(sessionId, msg.last_assistant_message);
        } else if (msg.event === 'ccweb_statusline') {
            this.setTabUsage(sessionId, msg.usage);
            // The statusbar follows Claude's own model/effort report.
            const app = this.claudeInterface;
            if (app && app.sessionStatusbar) app.sessionStatusbar.updateFromUsage(sessionId, msg.usage);
        }
    }

    // The context ring: how full Claude's context window is, from its
    // statusLine snapshot (session_joined carries the last one, hook_event the
    // new ones). Kept per session so a tab built later still gets it. The
    // level is an attribute on the ring, not the tab, so updateTabStatus'
    // className rewrite cannot touch it.
    setTabUsage(sessionId, usage) {
        if (!usage || typeof ContextRing === 'undefined') return;
        if (!this._usage) this._usage = new Map();
        this._usage.set(sessionId, usage);
        const tab = this.tabs.get(sessionId);
        const ring = tab && tab.querySelector('.tab-ctx');
        if (!ring) return;
        if (typeof usage.ctxPct !== 'number') {
            ring.hidden = true;
            return;
        }
        ring.innerHTML = ContextRing.svg(usage.ctxPct);
        ring.dataset.ctx = ContextRing.level(usage.ctxPct);
        ring.title = ContextRing.tooltip(usage);
        ring.hidden = false;
    }

    // The ✓ on a tab whose answer arrived while nobody was looking. Clearing
    // it also calls off an answer still inside its grace period.
    setTabDone(sessionId, done) {
        if (!done && this._doneTimers && this._doneTimers.has(sessionId)) {
            clearTimeout(this._doneTimers.get(sessionId));
            this._doneTimers.delete(sessionId);
        }
        const tab = this.tabs.get(sessionId);
        if (!tab || done === tab.hasAttribute('data-done')) return;
        if (done) tab.dataset.done = '';
        else delete tab.dataset.done;
        if (this.claudeInterface && this.claudeInterface.updatePageTitle) this.claudeInterface.updatePageTitle();
        // ✓ appearing (or leaving) changes what the watermark must keep visible.
        this.sidebar?.refresh();
    }

    // Claude is waiting for a permission answer (the permission_prompt hook)
    // in a tab nobody is looking at: mark it and say so. Whoever is looking
    // sees the question on screen already.
    permissionRequested(sessionId, message) {
        // Whatever else, this is not "finished" (see scheduleTabDone).
        this.setTabDone(sessionId, false);
        if (!this.tabs.has(sessionId) || this.isSessionInView(sessionId)) return;
        this.setTabAwaiting(sessionId, true);
        const session = this.activeSessions.get(sessionId);
        const name = (session && session.name) || 'Session';
        this.sendNotification(`${name} is awaiting approval`, message || '', sessionId);
    }

    // The yellow mark. It outranks ✓: a tab waiting for an answer has not
    // finished.
    setTabAwaiting(sessionId, awaiting) {
        const tab = this.tabs.get(sessionId);
        if (!tab || awaiting === tab.hasAttribute('data-awaiting')) return;
        if (awaiting) {
            tab.dataset.awaiting = '';
            this.setTabDone(sessionId, false);
        } else {
            delete tab.dataset.awaiting;
        }
        // 待批准 outranks ✓, and both matter to the watermark.
        this.sidebar?.refresh();
        // The statusbar stops (and resumes) sending keystrokes with this mark:
        // while Claude waits for an answer, any keystroke would feed that menu.
        const app = this.claudeInterface;
        if (app && app.sessionStatusbar) app.sessionStatusbar.refresh();
    }

    // Coming back to the page: what is on screen now has been seen.
    clearSeenMarks() {
        for (const sessionId of this.tabs.keys()) {
            if (!this.isSessionInView(sessionId)) continue;
            this.setTabDone(sessionId, false);
            this.setTabAwaiting(sessionId, false);
        }
    }

    // Is someone looking at this session right now: the page is showing and it
    // is the active tab, or one of the visible split panes.
    isSessionInView(sessionId) {
        if (document.hidden) return false;
        if (sessionId === this.activeTabId) return true;
        const split = this.claudeInterface && this.claudeInterface.splitContainer;
        return !!(split && split.enabled && split.splits.some(s => s.sessionId === sessionId));
    }

    updateTabStatus(sessionId, status) {
        const tab = this.tabs.get(sessionId);
        if (tab) {
            const statusEl = tab.querySelector('.tab-status');
            if (statusEl) {
                // Get current session info
                const session = this.activeSessions.get(sessionId);
                const wasActive = session && session.status === 'active';
                
                // Preserve unread class if it exists
                const hasUnread = statusEl.classList.contains('unread');
                statusEl.className = `tab-status ${status}`;
                
                // When transitioning from active to idle for background tabs, mark as unread
                if (wasActive && status === 'idle' && sessionId !== this.activeTabId) {
                    statusEl.classList.add('unread');
                    if (session) {
                        session.unreadOutput = true;
                    }
                } else if (hasUnread) {
                    statusEl.classList.add('unread');
                }
                
                // Update visual indicator based on status
                if (status === 'active') {
                    statusEl.classList.add('pulse');
                } else {
                    statusEl.classList.remove('pulse');
                }
            }
            
            const session = this.activeSessions.get(sessionId);
            if (session) {
                session.status = status;
                session.lastActivity = Date.now();

                // Clear error state if status is not error
                if (status !== 'error') {
                    session.hasError = false;
                }
            }

            // The breadcrumb dot mirrors the active tab's dot, and the active
            // row is on the watermark's interesting list.
            if (sessionId === this.activeTabId && this.sidebar) this.sidebar.refresh();
        }
    }
    
    markSessionActivity(sessionId, hasOutput = false, outputData = '') {
        const session = this.activeSessions.get(sessionId);
        if (!session) return;
        
        const previousActivity = session.lastActivity || 0;
        const wasActive = session.status === 'active';
        session.lastActivity = Date.now();
        
        // Update status to active if there's output
        if (hasOutput) {
            this.updateTabStatus(sessionId, 'active');
            
            // Don't mark as unread immediately - wait for completion
            // This prevents the blue indicator from showing while Claude is still working
            
            // Clear any existing timeouts
            clearTimeout(session.idleTimeout);
            clearTimeout(session.workCompleteTimeout);
            
            // Set a 90-second timeout to detect when Claude has likely finished working
            session.workCompleteTimeout = setTimeout(() => {
                const currentSession = this.activeSessions.get(sessionId);
                if (currentSession && currentSession.status === 'active') {
                    // Claude has been idle for 90 seconds - likely finished working
                    this.updateTabStatus(sessionId, 'idle');
                    
                    // Only notify and mark as unread if Claude was previously active
                    if (wasActive) {
                        const sessionName = currentSession.name || 'Session';
                        const duration = Date.now() - previousActivity;
                        
                        // Mark as unread if this is a background tab (blue indicator)
                        if (sessionId !== this.activeTabId) {
                            currentSession.unreadOutput = true;
                            this.updateUnreadIndicator(sessionId, true);
                            
                            // Send notification that Claude appears to have finished
                            this.sendNotification(
                                `${sessionName} — ${this.getAlias()} appears finished`,
                                `No output for 90 seconds (worked for ${Math.round(duration / 1000)}s)`,
                                sessionId
                            );
                        }
                    }
                }
            }, 90000); // 90 seconds
            
            // Keep the original 5-minute timeout for full idle state
            session.idleTimeout = setTimeout(() => {
                const currentSession = this.activeSessions.get(sessionId);
                if (currentSession && currentSession.status === 'idle') {
                    // Already marked as idle by the 90-second timeout, no need to do anything
                }
            }, 300000); // 5 minutes
        }
        
        // Check for command completion patterns
        if (hasOutput && outputData) {
            this.checkForCommandCompletion(sessionId, outputData, previousActivity);
        }
    }
    
    checkForCommandCompletion(sessionId, outputData, previousActivity) {
        const session = this.activeSessions.get(sessionId);
        if (!session) return;
        
        // Pattern matching for common completion indicators
        const completionPatterns = [
            /build\s+successful/i,
            /compilation\s+finished/i,
            /tests?\s+passed/i,
            /deployment\s+complete/i,
            /npm\s+install.*completed/i,
            /successfully\s+compiled/i,
            /✓\s+All\s+tests\s+passed/i,
            /Done\s+in\s+\d+\.\d+s/i
        ];
        
        const hasCompletion = completionPatterns.some(pattern => pattern.test(outputData));
        
        if (hasCompletion && sessionId !== this.activeTabId) {
            const duration = Date.now() - previousActivity;
            const sessionName = session.name || 'Session';
            
            // Extract a meaningful message from the output
            let message = 'Task completed successfully';
            if (/build\s+successful/i.test(outputData)) {
                message = 'Build completed successfully';
            } else if (/tests?\s+passed/i.test(outputData)) {
                message = 'All tests passed';
            } else if (/deployment\s+complete/i.test(outputData)) {
                message = 'Deployment completed';
            }
            
            // Mark tab as unread (blue indicator) for completed tasks
            session.unreadOutput = true;
            this.updateUnreadIndicator(sessionId, true);
            
            this.sendNotification(
                `${sessionName}`,
                message,
                sessionId
            );
        }
    }
    
    updateUnreadIndicator(sessionId, hasUnread) {
        const tab = this.tabs.get(sessionId);
        if (tab) {
            const statusEl = tab.querySelector('.tab-status');
            if (hasUnread) {
                tab.classList.add('has-unread');
                // Add unread class to status indicator instead of creating new element
                if (statusEl) {
                    statusEl.classList.add('unread');
                }
            } else {
                tab.classList.remove('has-unread');
                // Remove unread class from status indicator
                if (statusEl) {
                    statusEl.classList.remove('unread');
                }
            }
        }
        
        const session = this.activeSessions.get(sessionId);
        if (session) {
            session.unreadOutput = hasUnread;
        }
    }
    
    markSessionError(sessionId, hasError = true) {
        const session = this.activeSessions.get(sessionId);
        if (session) {
            session.hasError = hasError;
            if (hasError) {
                this.updateTabStatus(sessionId, 'error');
                
                // Send notification for error in background session
                const sessionName = session.name || 'Session';
                this.sendNotification(
                    `Error in ${sessionName}`,
                    'A command has failed or the session encountered an error',
                    sessionId
                );
            }
        }
    }

    // Vertical drop target: which task the dragged row should land BEFORE.
    getDragAfterElement(container, y) {
        const draggableElements = [...container.querySelectorAll('.session-tab:not(.dragging)')];

        return draggableElements.reduce((closest, child) => {
            const box = child.getBoundingClientRect();
            const offset = y - box.top - box.height / 2;
            
            if (offset < 0 && offset > closest.offset) {
                return { offset: offset, element: child };
            } else {
                return closest;
            }
        }, { offset: Number.NEGATIVE_INFINITY }).element;
    }
}

// Export for use in app.js
window.SessionTabManager = SessionTabManager;
