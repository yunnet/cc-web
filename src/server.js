const express = require('express');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const ClaudeBridge = require('./claude-bridge');
const SessionStore = require('./utils/session-store');
const SpaceStore = require('./utils/space-store');
const { PeerThreads } = require('./peer-messages');
const UserStore = require('./utils/user-store');
const { ConversationOwners } = require('./utils/conversation-owners');
const { registerAccountRoutes, registerAdminRoutes } = require('./account-routes');
const AuthManager = require('./utils/auth');
const { safeEqual } = require('./utils/password');
const { parseCookies, serializeCookie } = require('./utils/cookies');
const claudeHistory = require('./utils/claude-history');
const claudeUsage = require('./utils/claude-usage');
const claudeTheme = require('./utils/claude-theme');
const claudeConfig = require('./utils/claude-config');
const { inlineLocalAssets } = require('./utils/inline-assets');
const instanceLock = require('./instance-lock');
const gitBranches = require('./git-branches');
const gitIde = require('./git-ide');
const hibernation = require('./hibernation');
const { SharedPlaywright } = require('./shared-mcp');
const skills = require('./skills');
const os = require('os');

// What the chunk-counted setting defaulted to, so an untouched old setting can
// be told apart from a deliberate one on upgrade.
const LEGACY_DEFAULT_CHUNKS = 500;

// "Open folder" (SPACE-2x): can this HOST hand a directory to a native file
// manager? macOS and Windows always carry one; a Linux does when it is WSL
// (the Windows desktop takes the path) or a display server is announced —
// a headless or containerised Linux answers false, which is what keeps the
// menu item from rendering there (DSH's canOpenNativePath, pared down).
function folderOpenCapability({ platform = process.platform, env = process.env } = {}) {
  if (platform === 'darwin' || platform === 'win32') return { available: true, platform };
  if (platform !== 'linux') return { available: false, platform };
  const desktop = Boolean(env.DISPLAY || env.WAYLAND_DISPLAY || env.WSL_DISTRO_NAME
    || /microsoft/i.test(String(env.PROC_VERSION || '')));
  return { available: desktop, platform };
}

class ClaudeCodeWebServer {
  constructor(options = {}) {
    this.port = options.port || 32352;
    // A short fingerprint of the source tree, computed once at startup, so two
    // instances (dev 32353 / stable 32352) can be compared at a glance in the UI:
    // same buildId = same code, different = one side wasn't redeployed.
    this.buildId = this.computeBuildId();
    this.auth = options.auth;
    this.noAuth = options.noAuth || false;
    this.dev = options.dev || false;
    this.useHttps = options.https || false;
    this.certFile = options.cert;
    this.keyFile = options.key;
    this.folderMode = options.folderMode !== false; // Default to true
    this.baseFolder = process.cwd(); // The folder where the app runs from
    // Explicit plan directories for GET /api/plan. When non-empty they OVERRIDE
    // the default (auto-discovered `<project>/.claude/plans`): only files under
    // these dirs are served, and the `.claude/plans` path segment isn't required.
    // Runtime-editable list of extra plan directories. A persisted list (edited
    // via /api/plan-dirs) takes precedence; otherwise seed from --plans-dir.
    const seededPlanDirs = (options.planDirs || []).map((p) => path.resolve(p));
    // Constructed before the plan dirs are read: it owns `storageDir`, which is
    // now the single answer to "where is the data dir" for every file we keep
    // there (see dataDirFile).
    this.sessionStore = new SessionStore();
    // Scrollback depth is a user setting (Settings panel → /api/settings/scrollback).
    // Applied to the store immediately so the very first autosave already honours it.
    this.sessionStore.maxOutputChunks = this.loadScrollbackChunks();
    // Git IDE push gate (phase E): default-off, instance-wide, admin/token
    // only. Read here so the very first push attempt is already gated.
    this.gitIdePushEnabled = this.readGitIdePushFlag();
    // Sidebar spaces (named working-directory groups). Same data dir as the
    // sessions; loaded in loadPersistedSessions, where the one-time migration
    // needs both sides in hand.
    this.spaceStore = new SpaceStore();
    // Per-owner data (see tenant()). '' is the unowned tenant: the data dir
    // root and the stores above, i.e. exactly the single-user layout.
    this.tenants = new Map([['', {
      ownerId: null,
      sessionStore: this.sessionStore,
      spaceStore: this.spaceStore,
      spaces: [],
      selectedWorkingDir: null,
    }]]);
    // Platform users and their login sessions (<dataDir>/platform). Resolved
    // through dataDirFile on every access, like everything else in the data dir.
    this.userStore = new UserStore(() => this.dataDirFile('platform'));
    // Which account each Claude conversation belongs to (the 总览's 按账号).
    this.conversationOwners = new ConversationOwners(() => path.join(this.dataDirFile('platform'), 'conversation-owners.json'));
    // Rate limiting for the login and first-admin routes (GAP-01: this class
    // existed but nothing called it).
    this.loginLimiter = new AuthManager();
    // Wrong shared-token guesses per client address (see checkToken).
    this.tokenFailures = new Map();
    const persistedPlanDirs = this.loadPlanDirs();
    this.planDirs = persistedPlanDirs !== null ? persistedPlanDirs : seededPlanDirs;
    this.app = express();
    this.claudeSessions = new Map(); // Persistent sessions, keyed by session id
    // Web-dialog permission requests (ccweb-companion mod): callId → { res, timer }.
    // The mod's POST is held open until the browser presses a button or 120 s pass.
    this.pendingPermissionRequests = new Map();
    this.webSocketConnections = new Map(); // Maps WebSocket connection ID to session info
    // Single-use, short-lived credentials for ONE file each (see createFileTicket).
    // They are what lets the explorer render html/svg without putting the
    // long-lived auth token in a URL the rendered page can read back.
    this.fileTickets = new Map();
    this.claudeBridge = new ClaudeBridge();
    this.autoSaveInterval = null;
    // Idle hibernation (src/hibernation.js): settings from the environment,
    // the sweep timer started with the autosave.
    this.hibernation = hibernation.configFromEnv();
    this.hibernateInterval = null;
    // Can this host hand a directory to a native file manager (SPACE-2x)?
    this.folderOpen = folderOpenCapability();
    this.startTime = Date.now(); // Track server start time
    this.isShuttingDown = false; // Flag to prevent duplicate shutdown
    // Commands dropdown removed
    // Assistant aliases (for UI display only)
    this.aliases = {
      claude: options.claudeAlias || process.env.CLAUDE_ALIAS || 'Claude',
    };
    
    this.setupExpress();
    // Tracked so a caller (the tests, or anything that needs the sessions and
    // spaces actually loaded before acting) can await the initial load instead
    // of racing it.
    this._initialLoad = this.loadPersistedSessions();
    this.setupAutoSave();
  }
  
  // --- Tenants: whose data ---------------------------------------------------
  // A tenant is one owner's slice of the data dir: sessions, spaces, scrollback
  // and the selected working dir. A platform user's is <dataDir>/<uid>/. The
  // unowned tenant (ownerId null) is the data dir root — the single-user layout
  // — used before any administrator exists and with --disable-auth. Running
  // sessions all stay in this.claudeSessions, each carrying its ownerId.

  // Which Claude directory (CLAUDE_CONFIG_DIR) an owner's Claude runs on: null
  // for everyone = ~/.claude, its login, history, settings and plugins, exactly
  // like the single-user cc-web (user 2026-11-06: 「能不能和main分支一样，共用
  // 吗？」 → 「完全和 main 一样」). This replaces M3's <dataDir>/<uid>/claude;
  // the signature stays so every reader still asks per owner.
  claudeDirFor(_ownerId) {
    return null;
  }

  // Where M3 kept an owner's Claude, read only to bring a conversation started
  // there back into ~/.claude (startClaude).
  legacyClaudeDirFor(ownerId) {
    return ownerId ? path.join(this.sessionStore.storageDir, ownerId, 'claude') : null;
  }

  // Where that owner's Claude keeps its transcripts — what the history list,
  // the resume check and the prompt rail read.
  projectsDirFor(ownerId) {
    return claudeConfig.projectsDir(this.claudeDirFor(ownerId));
  }

  // Everything a spawn needs from the owner's Claude directory, made ready:
  // first-run answers seeded, cc-web's themes written (once per directory per
  // process), and the platform key, read fresh so a changed key file applies
  // at the next start. The unowned tenant gets nothing — no directory, no key.
  prepareClaudeFor(ownerId) {
    const claudeConfigDir = this.claudeDirFor(ownerId);
    if (!claudeConfigDir) return { claudeConfigDir: null, apiKey: '', oauthToken: '' };
    // The shared subscription when configured, else the platform key.
    const { apiKey, oauthToken } = claudeConfig.platformCredentials(this.dataDirFile('platform'));
    claudeConfig.seedConfig(claudeConfigDir, { apiKey });
    if (!this.themedClaudeDirs) this.themedClaudeDirs = new Set();
    if (!this.themedClaudeDirs.has(claudeConfigDir)) {
      claudeTheme.ensureThemes(claudeConfigDir);
      this.themedClaudeDirs.add(claudeConfigDir);
    }
    return { claudeConfigDir, apiKey, oauthToken };
  }

  // The unowned tenant's spaces, under the name every caller used before there
  // were tenants.
  get spaces() { return this.tenants.get('').spaces; }
  set spaces(list) { this.tenants.get('').spaces = list; }
  get selectedWorkingDir() { return this.tenants.get('').selectedWorkingDir; }
  set selectedWorkingDir(dir) { this.tenants.get('').selectedWorkingDir = dir; }

  tenant(ownerId) {
    const key = ownerId || '';
    let t = this.tenants.get(key);
    if (!t) {
      // Under the root store's dir, read now: a test that redirects the data
      // dir after construction takes every tenant with it.
      const dir = path.join(this.sessionStore.storageDir, ownerId);
      t = {
        ownerId,
        sessionStore: new SessionStore(dir),
        spaceStore: new SpaceStore(dir),
        spaces: [],
        selectedWorkingDir: null,
      };
      t.sessionStore.maxOutputChunks = this.loadScrollbackChunks(ownerId);
      this.tenants.set(key, t);
    }
    // Cross-session message threads (src/peer-messages.js): made on first use,
    // for the unowned tenant too (built in the constructor, before this).
    if (!t.peerThreads) t.peerThreads = new PeerThreads(path.join(this.sessionStore.storageDir, ownerId || ''));
    // Git IDE undo ledger (src/git-ide.js): same per-owner single-file shape,
    // 30-minute TTL, consumed on use.
    if (!t.gitIdeUndo) t.gitIdeUndo = gitIde.makeUndoStore(path.join(this.sessionStore.storageDir, ownerId || ''));
    return t;
  }

  // Whose data a request acts on: the signed-in user (the shared token is the
  // first admin, set by the auth middleware). With auth off, or before any
  // administrator exists, nobody's — the unowned tenant.
  actorOf(user) {
    return (this.authEnabled() && user && user.id) || null;
  }

  // The same for the browser-navigation routes (plan / file links), which run
  // before the auth middleware: the login cookie's user, else — the shared
  // token having been checked already — the first admin.
  navActor(req) {
    const user = this.navUser(req);
    return user ? user.id : null;
  }

  navUser(req) {
    if (!this.authEnabled()) return null;
    const login = this.cookieLogin(req);
    if (login) return login.user;
    return this.userStore.firstAdmin();
  }

  // --- Browse roots (M4) -----------------------------------------------------
  // Where a user may browse, create sessions and spaces, upload, delete and
  // pull. null = anywhere (administrators, the shared token, auth off) -- the
  // behaviour every user had before M4. A regular user gets their rootDirs, or
  // <dataDir>/<uid>/workspace when an admin set none. Not a security boundary:
  // Claude itself still runs as the server's OS user (accepted, see section 3).
  browseRoots(user) {
    if (!this.authEnabled() || !user || user.role === 'admin') return null;
    const dirs = (Array.isArray(user.rootDirs) ? user.rootDirs : []).filter((d) => typeof d === 'string' && d);
    if (dirs.length) return dirs.map((d) => path.resolve(d));
    const workspace = path.join(this.sessionStore.storageDir, user.id, 'workspace');
    try { fs.mkdirSync(workspace, { recursive: true, mode: 0o700 }); } catch (_) { /* reported by the browse itself */ }
    return [workspace];
  }

  // Where browsing starts and what the home button goes to.
  homeFor(user) {
    const roots = this.browseRoots(user);
    return roots ? roots[0] : this.baseFolder;
  }

  // The real path of `p`, or of its nearest existing ancestor with the rest
  // appended -- so a path that does not exist yet (a folder about to be made)
  // is judged by where it would land, and a symlink cannot step outside.
  static realish(p) {
    let head = path.resolve(p);
    const tail = [];
    for (;;) {
      try { return path.join(fs.realpathSync(head), ...tail.reverse()); } catch (_) { /* go up */ }
      const parent = path.dirname(head);
      if (parent === head) return path.resolve(p);
      tail.push(path.basename(head));
      head = parent;
    }
  }

  static isInside(target, root) {
    const norm = (x) => (process.platform === 'win32' ? x.toLowerCase() : x);
    const t = norm(ClaudeCodeWebServer.realish(target));
    const r = norm(ClaudeCodeWebServer.realish(root));
    return t === r || t.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
  }

  // The session with this id if `actorId` owns it. Someone else's session is
  // treated as not existing: callers answer 404 / "Session not found".
  getOwnedSession(actorId, id) {
    const session = typeof id === 'string' ? this.claudeSessions.get(id) : null;
    return session && (session.ownerId || null) === (actorId || null) ? session : null;
  }

  ownedSessions(actorId) {
    return [...this.claudeSessions.values()].filter((s) => (s.ownerId || null) === (actorId || null));
  }

  // Every tenant with data: the unowned one unless its data was handed to the
  // first administrator, plus every platform user.
  tenantOwners() {
    const owners = [];
    if (!fs.existsSync(this.dataDirFile('migrated-to-admin.json'))) owners.push(null);
    for (const user of this.userStore.listUsers()) owners.push(user.id);
    return owners;
  }

  async loadPersistedSessions() {
    // Let the constructor's caller finish first: a test that points the data
    // dir somewhere else does it right after `new`, and every read below must
    // see that.
    await Promise.resolve();
    const merged = new Map();
    for (const ownerId of this.tenantOwners()) {
      const t = this.tenant(ownerId);
      try {
        const sessions = await t.sessionStore.loadSessions();
        for (const [id, session] of sessions) {
          session.ownerId = ownerId;
          merged.set(id, session);
        }
      } catch (error) {
        console.error('Failed to load persisted sessions:', error);
      }
    }
    // Sessions created while this was loading are kept, not replaced.
    for (const [id, session] of this.claudeSessions) merged.set(id, session);
    this.claudeSessions = merged;
    if (merged.size > 0) {
      console.log(`Loaded ${merged.size} persisted sessions`);
    }
    for (const ownerId of this.tenantOwners()) {
      await this.loadSpacesAndMigrate(this.tenant(ownerId));
    }
  }

  // Hand the single-user data to the first administrator, once: run when the
  // real server starts (not in the constructor — tests build servers against
  // the real data dir) and right after the first administrator is created.
  // Files are moved one by one with rename and never deleted; whatever cannot
  // be moved stays where it is and the owner is still set in memory, so the
  // next autosave writes it into the administrator's folder. The marker file
  // stops the root from being read again — otherwise the legacy sessions.json
  // there would bring deleted sessions back.
  async migrateUnownedToAdmin() {
    if (!this.authEnabled()) return false;
    const admin = this.userStore.firstAdmin();
    if (!admin) return false;
    const root = this.sessionStore.storageDir;
    const marker = this.dataDirFile('migrated-to-admin.json');
    if (fs.existsSync(marker)) return false;

    const target = path.join(root, admin.id);
    let moved = 0;
    try {
      fs.mkdirSync(path.join(target, 'sessions'), { recursive: true, mode: 0o700 });
      let files = [];
      try { files = fs.readdirSync(path.join(root, 'sessions')).filter((f) => f.endsWith('.json')); } catch (_) { /* none */ }
      for (const f of files) {
        const to = path.join(target, 'sessions', f);
        if (fs.existsSync(to)) continue;
        try { fs.renameSync(path.join(root, 'sessions', f), to); moved++; } catch (error) {
          console.warn(`[migrate] keeping ${f} in place: ${error.message}`);
        }
      }
      const spacesFrom = path.join(root, 'spaces.json');
      const spacesTo = path.join(target, 'spaces.json');
      if (fs.existsSync(spacesFrom) && !fs.existsSync(spacesTo)) {
        try { fs.renameSync(spacesFrom, spacesTo); } catch (error) {
          console.warn(`[migrate] keeping spaces.json in place: ${error.message}`);
        }
      }
      const scrollFrom = path.join(root, 'scrollback.json');
      const scrollTo = path.join(target, 'scrollback.json');
      if (fs.existsSync(scrollFrom) && !fs.existsSync(scrollTo)) {
        try { fs.copyFileSync(scrollFrom, scrollTo); } catch (_) { /* default applies */ }
      }
    } catch (error) {
      console.warn(`[migrate] could not prepare ${target}: ${error.message}`);
    }

    // In memory: the unowned tenant's sessions and spaces become the admin's.
    const from = this.tenants.get('');
    const to = this.tenant(admin.id);
    to.sessionStore.maxOutputChunks = this.loadScrollbackChunks(admin.id);
    let sessions = 0;
    for (const session of this.claudeSessions.values()) {
      if (!session.ownerId) { session.ownerId = admin.id; sessions++; }
    }
    if (from.spaces.length > 0) {
      const known = new Set(to.spaces.map((s) => s.id));
      to.spaces = to.spaces.concat(from.spaces.filter((s) => !known.has(s.id)));
      from.spaces = [];
      await to.spaceStore.saveSpaces(to.spaces);
    }
    if (from.selectedWorkingDir && !to.selectedWorkingDir) to.selectedWorkingDir = from.selectedWorkingDir;
    from.selectedWorkingDir = null;

    try {
      fs.writeFileSync(marker, JSON.stringify({ adminId: admin.id, at: new Date().toISOString(), filesMoved: moved }, null, 2), { mode: 0o600 });
    } catch (error) {
      console.warn(`[migrate] could not write ${marker}: ${error.message}`);
    }
    await this.saveSessionsToDisk();
    if (sessions > 0 || moved > 0) {
      console.log(`[migrate] ${sessions} sessions and their spaces now belong to administrator "${admin.username}" (${target})`);
    }
    return true;
  }

  // Spaces load after the sessions they group. First run on an existing
  // install — no spaces.json but sessions exist — runs the one-time
  // migration: one space per distinct working directory (name = the folder's
  // basename, disambiguated on a clash), every session assigned to its dir's
  // space. The sidebar then arrives organised instead of dumping everything
  // into 未分组 on upgrade day.
  async loadSpacesAndMigrate(t = this.tenants.get('')) {
    try {
      t.spaces = await t.spaceStore.loadSpaces();
      const sessionsOfTenant = this.ownedSessions(t.ownerId);
      if (t.spaces.length > 0 || t.spaceStore.fileExisted || sessionsOfTenant.length === 0) return;

      const byDir = new Map();
      const usedNames = new Set();
      for (const session of sessionsOfTenant) {
        const dir = session.workingDir;
        if (!dir || byDir.has(dir)) continue;

        // basename alone, then parent/basename if another dir already claimed
        // that name — two cgs-master checkouts must not both read
        // "cgs-master" in the sidebar.
        let name = path.basename(dir) || dir;
        if (usedNames.has(name)) {
          name = path.join(path.basename(path.dirname(dir)), path.basename(dir) || dir);
        }
        while (usedNames.has(name)) name = `${name} ${usedNames.size + 1}`;
        usedNames.add(name);

        const now = new Date().toISOString();
        byDir.set(dir, { id: uuidv4(), name, dir, createdAt: now, updatedAt: now });
      }

      t.spaces = [...byDir.values()];
      for (const session of sessionsOfTenant) {
        const space = byDir.get(session.workingDir);
        if (space) session.spaceId = space.id;
      }
      await t.spaceStore.saveSpaces(t.spaces);
      await this.saveSessionsToDisk();
      if (t.spaces.length > 0) {
        console.log(`Migrated ${sessionsOfTenant.length} sessions into ${t.spaces.length} spaces by working directory`);
      }
    } catch (error) {
      console.error('Failed to load spaces:', error.message);
    }
  }

  // A session's sidebar group. Unknown or absent ids degrade to null
  // (ungrouped) rather than erroring: creating a task must not fail because
  // some device still holds a stale space list.
  resolveSpaceId(raw, ownerId = null) {
    return typeof raw === 'string' && this.tenant(ownerId).spaces.some((s) => s.id === raw) ? raw : null;
  }

  // Default a session with no explicit (or no longer known) space to the one
  // bound to its working directory: opening a task in a directory that IS a
  // space joins it, rather than landing in 未分组 because nobody passed the id.
  // A space's dir is walked by folder pickers and becomes the working dir its
  // tasks start in; a path that merely RESOLVES (a typo, an unexpanded ~)
  // sails through validatePath and leaves every task in it unable to start.
  // Same discipline as POST /api/plan-dirs: it must be a real directory.
  spaceDirIsReal(dir) {
    try {
      return fs.statSync(dir).isDirectory();
    } catch (_) {
      return false;
    }
  }

  spaceIdForDir(dir, ownerId = null) {
    if (!dir) return null;
    // Resolved on both sides, and case-blind on Windows: there d:\work, D:\work
    // and D:/work/ are one folder, and the working dir arrives resolved anyway.
    const key = (p) => {
      const r = path.resolve(p);
      return process.platform === 'win32' ? r.toLowerCase() : r;
    };
    const want = key(dir);
    const space = this.tenant(ownerId).spaces.find((s) => key(s.dir) === want);
    return space ? space.id : null;
  }
  
  setupAutoSave() {
    // Auto-save sessions every 30 seconds
    this.autoSaveInterval = setInterval(() => {
      this.saveSessionsToDisk();
      this.sweepRevokedAccess();
    }, 30000);
    // Once a minute: hibernate the Claudes nobody is using. unref, so a test
    // that constructs a server is never held open by it.
    this.hibernateInterval = setInterval(() => {
      this.sweepHibernation().catch((e) => console.warn('[hibernate] sweep failed:', e.message));
    }, 60000);
    if (this.hibernateInterval.unref) this.hibernateInterval.unref();

    // Also save on process exit. Keep references so dispose() can remove them:
    // otherwise every server instance leaks these listeners, and the beforeExit
    // handler (which does async I/O) re-arms the event loop forever, hanging any
    // process that constructs a server without listening (e.g. the test run).
    this._onSigint = () => this.handleShutdown();
    this._onSigterm = () => this.handleShutdown();
    this._onBeforeExit = () => this.saveSessionsToDisk();
    process.on('SIGINT', this._onSigint);
    process.on('SIGTERM', this._onSigterm);
    process.on('beforeExit', this._onBeforeExit);
  }

  // Release the auto-save timer and the process listeners registered in
  // setupAutoSave, so a disposed server no longer keeps the process alive.
  dispose() {
    if (this.autoSaveInterval) {
      clearInterval(this.autoSaveInterval);
      this.autoSaveInterval = null;
    }
    if (this.hibernateInterval) {
      clearInterval(this.hibernateInterval);
      this.hibernateInterval = null;
    }
    if (this.sharedPlaywright) this.sharedPlaywright.stop();
    if (this._onSigint) process.removeListener('SIGINT', this._onSigint);
    if (this._onSigterm) process.removeListener('SIGTERM', this._onSigterm);
    if (this._onBeforeExit) process.removeListener('beforeExit', this._onBeforeExit);
    this._onSigint = this._onSigterm = this._onBeforeExit = null;
    this.retractInstanceLock();
  }

  // Is another *live* server already pointed at our data directory?
  //
  // This is the check that was missing on 2026-09-03, when a restart lost its
  // CCW_DATA_DIR and the dev instance quietly adopted stable's directory. Both
  // then read and wrote the same sessions with no indication anything was wrong.
  // Per-session files stop that from destroying data; this stops it happening.
  //
  // Our own stale lock from a previous run is not a conflict — its pid is gone,
  // and refusing to restart after a crash would be worse than the problem.
  findDataDirConflict() {
    try {
      const mine = instanceLock.dataDir();
      for (const record of instanceLock.listLocks()) {
        if (record.port === this.port) continue;
        if (record.pid === process.pid) continue;
        if (record.dataDir !== mine) continue;
        if (instanceLock.isLockLive(record)) return record;
      }
    } catch (_) {
      // The check is a safety net, not a gate. If it cannot run, start anyway.
    }
    return null;
  }

  // Announce this instance in <dataDir>/instances/<port>.lock: which source tree
  // it runs from, which data dir it owns, and the auth token. Before this, the
  // only way to answer "which port is which checkout" was reading /proc, and the
  // token lived in argv where any user on the box could read it.
  //
  // Deliberately best-effort. The registry is a convenience; a server that
  // refused to run because it could not write a note about itself would be a
  // worse trade than no registry at all.
  publishInstanceLock() {
    try {
      const pruned = instanceLock.pruneStaleLocks();
      if (pruned.length && this.dev) {
        console.log(`Pruned stale instance locks: ${pruned.join(', ')}`);
      }
      const written = instanceLock.writeLock({
        port: this.port,
        sourceDir: path.resolve(__dirname, '..'),
        version: require('../package.json').version,
        buildId: this.buildId,
        https: !!this.useHttps,
        authToken: this.noAuth ? null : this.auth,
      });
      this.instanceLockPath = written;
      if (!written) console.warn('Could not write the instance lock (continuing without it)');
    } catch (error) {
      console.warn('Could not write the instance lock:', error.message);
    }
  }

  retractInstanceLock() {
    if (!this.instanceLockPath) return;
    try { instanceLock.removeLock(this.port); } catch (_) { /* best effort */ }
    this.instanceLockPath = null;
  }
  
  // Each session into its owner's folder.
  async saveSessionsToDisk() {
    if (this.claudeSessions.size === 0) return;
    const byOwner = new Map();
    for (const [id, session] of this.claudeSessions) {
      const key = session.ownerId || '';
      if (!byOwner.has(key)) byOwner.set(key, new Map());
      byOwner.get(key).set(id, session);
    }
    await Promise.all([...byOwner].map(([key, sessions]) => this.tenant(key || null).sessionStore.saveSessions(sessions)));
  }
  
  async handleShutdown() {
    // Prevent multiple shutdown attempts
    if (this.isShuttingDown) {
      return;
    }
    this.isShuttingDown = true;

    console.log('\nGracefully shutting down...');
    this.retractInstanceLock();
    await this.saveSessionsToDisk();
    if (this.autoSaveInterval) {
      clearInterval(this.autoSaveInterval);
    }
    this.close();
    process.exit(0);
  }

  isPathWithinBase(targetPath) {
    // The folder browser must let a NEW session be created in ANY project
    // directory, so navigation is not locked to the launch directory — a user
    // creating a session picks wherever their project lives. `baseFolder` is
    // only the default starting directory shown when the browser opens (and the
    // target of the "home" button). This is a local, auth-protected tool running
    // as the user, so it may browse anywhere the user's own account can.
    // Any resolvable absolute path is allowed.
    try {
      path.resolve(targetPath);
      return true;
    } catch (error) {
      return false;
    }
  }

  // Express 4 does not catch a rejected promise from an `async` handler: it
  // surfaces as an unhandledRejection, and Node 22 turns that into process
  // exit — taking every live PTY with it. A single `?path=a&path=b` did
  // exactly that, because a repeated query param arrives as an Array and
  // path.resolve throws on it. Every async route goes through this wrapper, so
  // a throw ends as a 500 the way it would in a sync handler.
  static asyncRoute(handler) {
    return (req, res, next) => {
      Promise.resolve(handler(req, res, next)).catch((error) => {
        console.error('[async route]', req.method, req.originalUrl, error);
        if (!res.headersSent) res.status(500).json({ error: 'Internal error', message: error.message });
      });
    };
  }

  // A query param can arrive as a string, as undefined, or — when it is
  // repeated — as an Array. Callers want the single-string case or nothing.
  static singleQueryValue(value) {
    if (value === undefined) return { ok: true, value: undefined };
    if (typeof value === 'string') return { ok: true, value };
    return { ok: false };
  }

  // Collect the named query params into one object, rejecting a repeated ?x=
  // (which arrives as an Array) with a message the route answers 400 with.
  static queryObject(query, keys) {
    const out = {};
    for (const key of keys) {
      const raw = ClaudeCodeWebServer.singleQueryValue(query[key]);
      if (!raw.ok) return { invalid: `${key} must be a single value` };
      if (raw.value !== undefined) out[key] = raw.value;
    }
    return out;
  }

  // --- Authentication --------------------------------------------------------
  // Two credentials are accepted: a platform user's login cookie, and the shared
  // startup token (header for REST, query for the WebSocket, path segment for
  // plan/file links). The token stands for the first admin, and is also what
  // creates that admin when no user exists yet.

  authEnabled() {
    return !this.noAuth && !!this.auth;
  }

  // Cookies are not scoped by port, so stable (32352) and dev (32353) on one
  // host would overwrite each other's login under a shared name.
  cookieName() {
    return `ccw_sid_${this.port}`;
  }

  // The shared token, checked with a guess limit: after 10 wrong tokens in a
  // minute from one address, that address is refused even the right one until
  // the minute has passed. 'none' (no token, or the `-` placeholder in a link)
  // is not a guess and is not counted. Returns 'ok' | 'none' | 'bad' | 'blocked'.
  checkToken(req, value) {
    if (typeof value !== 'string' || !value || value === '-') return 'none';
    const now = Date.now();
    const addr = this.clientAddress(req);
    if (this.tokenFailures.size > 5000) {
      for (const [k, times] of this.tokenFailures) {
        if (!times.some((t) => now - t < 60000)) this.tokenFailures.delete(k);
      }
    }
    const recent = (this.tokenFailures.get(addr) || []).filter((t) => now - t < 60000);
    if (recent.length >= 10) {
      this.tokenFailures.set(addr, recent);
      return 'blocked';
    }
    if (this.tokenMatches(value)) return 'ok';
    recent.push(now);
    this.tokenFailures.set(addr, recent);
    return 'bad';
  }

  tokenMatches(value) {
    if (!this.auth || typeof value !== 'string' || !value) return false;
    const token = value.startsWith('Bearer ') ? value.slice(7) : value;
    return safeEqual(token, this.auth);
  }

  // { session, user } for a request carrying a live login cookie, else null.
  // Given `res`, re-sends the cookie when the server slid the expiry forward,
  // so the browser's 30 days slide with it instead of running out from sign-in.
  cookieLogin(req, res) {
    const sid = parseCookies(req && req.headers && req.headers.cookie)[this.cookieName()];
    const login = sid ? this.userStore.getLoginSession(sid) : null;
    if (login && login.refreshed && res && !res.headersSent) {
      res.setHeader('Set-Cookie', this.sessionCookie(req, sid, UserStore.SESSION_TTL_MS / 1000));
    }
    return login;
  }

  // Behind ngrok or a local reverse proxy every request arrives from loopback;
  // only then, where nobody remote can forge them, are forwarded headers used.
  static fromLoopback(req) {
    const remote = (req && req.socket && req.socket.remoteAddress) || '';
    return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  }

  static firstHeaderValue(req, name) {
    return String((req && req.headers && req.headers[name]) || '').split(',')[0].trim();
  }

  clientAddress(req) {
    const forwarded = ClaudeCodeWebServer.firstHeaderValue(req, 'x-forwarded-for');
    if (forwarded && ClaudeCodeWebServer.fromLoopback(req)) return forwarded;
    return (req && req.socket && req.socket.remoteAddress) || 'unknown';
  }

  // Served over https directly, or by a local proxy / ngrok tunnel that says so.
  isSecureRequest(req) {
    if (this.useHttps) return true;
    return ClaudeCodeWebServer.fromLoopback(req)
      && ClaudeCodeWebServer.firstHeaderValue(req, 'x-forwarded-proto') === 'https';
  }

  // No Origin header (curl, same-origin GET in some browsers) is allowed; one
  // naming another host is not. X-Forwarded-Host covers a reverse proxy that
  // rewrites Host.
  sameOrigin(req) {
    const origin = req && req.headers && req.headers.origin;
    if (!origin) return true;
    let host;
    try { host = new URL(origin).host; } catch (_) { return false; }
    const forwarded = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    return host === req.headers.host || (!!forwarded && host === forwarded);
  }

  sessionCookie(req, value, maxAgeSec) {
    return serializeCookie(this.cookieName(), value, {
      maxAge: maxAgeSec,
      httpOnly: true,
      sameSite: 'Strict',
      secure: this.isSecureRequest(req),
    });
  }

  startLoginSession(req, res, user) {
    const sid = this.userStore.createLoginSession(user.id, {
      ua: req.headers['user-agent'] || '',
      ip: this.clientAddress(req),
    });
    res.setHeader('Set-Cookie', this.sessionCookie(req, sid, UserStore.SESSION_TTL_MS / 1000));
    return sid;
  }

  // 10 attempts a minute per client address, and 50 per username so a spread
  // of addresses cannot grind one account either. The username budget is the
  // larger one, and a request the address limit already refused does not spend
  // it, so one noisy client cannot lock an account out for everyone else.
  allowLoginAttempt(req, username) {
    if (this.loginLimiter.rateLimiter.size > 5000) this.loginLimiter.cleanupRateLimit();
    if (!this.loginLimiter.rateLimit(`ip:${this.clientAddress(req)}`, 10, 60000)) return false;
    return this.loginLimiter.rateLimit(`user:${String(username || '').toLowerCase()}`, 50, 60000);
  }

  // Browsers cannot set headers on a WebSocket, so it is the login cookie
  // (same origin only) or the shared token in the query.
  verifyWebSocketClient(info) {
    if (!this.authEnabled()) return true;
    const login = this.cookieLogin(info.req);
    if (login && this.sameOrigin(info.req) && !login.user.mustChangePassword) {
      info.req.ccwUser = login.user;
      info.req.ccwLoginId = login.session.id;
      return true;
    }
    const url = new URL(info.req.url, 'ws://localhost');
    if (this.checkToken(info.req, url.searchParams.get('token')) === 'ok') {
      info.req.ccwUser = this.userStore.firstAdmin();
      return true;
    }
    return false;
  }

  // `user` is whoever is asking (req.user, or the session owner on the
  // WebSocket); see browseRoots for who is limited and to what.
  validatePath(targetPath, user = null) {
    if (!targetPath) {
      return { valid: false, error: 'Path is required' };
    }

    const resolvedPath = path.resolve(targetPath);

    if (!this.isPathWithinBase(resolvedPath)) {
      return {
        valid: false,
        error: 'Access denied: Path is outside the allowed directory'
      };
    }

    const roots = this.browseRoots(user);
    if (roots && !roots.some((root) => ClaudeCodeWebServer.isInside(resolvedPath, root))) {
      return { valid: false, error: 'Outside the folders you can access' };
    }

    return { valid: true, path: resolvedPath };
  }

  setupExpress() {
    this.app.use(cors());
    this.app.use(express.json());
    
    // Serve manifest.json with correct MIME type
    this.app.get('/manifest.json', (req, res) => {
      res.setHeader('Content-Type', 'application/manifest+json');
      res.sendFile(path.join(__dirname, 'public', 'manifest.json'));
    });
    
    this.app.use(express.static(path.join(__dirname, 'public')));

    // PWA Icon routes - generate icons dynamically
    const iconSizes = [16, 32, 144, 180, 192, 512];
    iconSizes.forEach(size => {
      this.app.get(`/icon-${size}.png`, (req, res) => {
        // Single green Claude-robot icon for the browser tab / PWA / apple-touch.
        // Fixed 24-unit viewBox scaled to `size`, so it stays crisp at 16px too.
        const svg = `
          <svg width="${size}" height="${size}" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">
            <rect width="24" height="24" rx="5" fill="#2ea043"/>
            <g fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <line x1="12" y1="2.5" x2="12" y2="5"/>
              <rect x="4" y="5" width="16" height="15" rx="4"/>
              <path d="M9 11h.01M15 11h.01"/>
              <path d="M9 16c1.2 .9 2.4 .9 3.6 0"/>
            </g>
          </svg>
        `;
        const svgBuffer = Buffer.from(svg);
        res.setHeader('Content-Type', 'image/svg+xml');
        // Short cache so an icon change actually reaches users (the previous
        // one-year cache was why a stale icon stuck around).
        res.setHeader('Cache-Control', 'public, max-age=3600');
        res.send(svgBuffer);
      });
    });

    // Auth status endpoint - always accessible. `user` / `setupRequired` were
    // added with platform users; the original two fields keep their meaning.
    this.app.get('/auth-status', (req, res) => {
      const authRequired = this.authEnabled();
      const login = authRequired ? this.cookieLogin(req, res) : null;
      res.json({
        authRequired,
        authenticated: !!login,
        user: login ? UserStore.publicUser(login.user) : null,
        setupRequired: authRequired && !this.userStore.hasUsers(),
      });
    });

    // Auth verify endpoint - check if the shared token is valid. On success it
    // also signs the browser in as the first admin (when one exists), so a
    // token typed once survives restarts like a password login does.
    this.app.post('/auth-verify', (req, res) => {
      if (!this.authEnabled()) {
        return res.json({ valid: true }); // No auth required
      }

      const { token } = req.body || {};
      const check = this.checkToken(req, token);
      if (check === 'blocked') {
        return res.status(429).json({ valid: false, error: 'Too many attempts. Please wait a minute and try again.' });
      }
      if (check !== 'ok') {
        return res.status(401).json({ valid: false, error: 'Invalid token' });
      }
      const admin = this.userStore.firstAdmin();
      if (admin) this.startLoginSession(req, res, admin);
      res.json({
        valid: true,
        session: !!admin,
        setupRequired: !this.userStore.hasUsers(),
      });
    });

    // Platform-user login. Registered before the global auth middleware: these
    // are how a browser without credentials gets some.
    this.app.post('/api/auth/login', ClaudeCodeWebServer.asyncRoute(async (req, res) => {
      if (!this.authEnabled()) return res.status(400).json({ error: 'Authentication is disabled' });
      if (!this.sameOrigin(req)) return res.status(403).json({ error: 'Cross-origin request refused' });
      const { username, password } = req.body || {};
      if (!this.allowLoginAttempt(req, username)) {
        return res.status(429).json({ error: 'Too many attempts. Please wait a minute and try again.' });
      }
      const user = await this.userStore.verifyLogin(username, password);
      if (!user) return res.status(401).json({ error: 'Invalid username or password' });
      this.startLoginSession(req, res, user);
      res.json({ user: UserStore.publicUser(user) });
    }));

    this.app.post('/api/auth/logout', (req, res) => {
      if (!this.sameOrigin(req)) return res.status(403).json({ error: 'Cross-origin request refused' });
      const sid = parseCookies(req.headers.cookie)[this.cookieName()];
      const loginId = sid ? this.userStore.deleteLoginSession(sid) : null;
      // An open socket outlives the cookie that opened it; close the ones this
      // login opened so signing out actually ends terminal access.
      if (loginId) this.closeLoginSockets([loginId], 'Signed out');
      res.setHeader('Set-Cookie', this.sessionCookie(req, '', 0));
      res.json({ ok: true });
    });

    this.app.get('/api/auth/me', (req, res) => {
      const login = this.authEnabled() ? this.cookieLogin(req, res) : null;
      if (!login) return res.status(401).json({ error: 'Unauthorized' });
      res.json({ user: UserStore.publicUser(login.user) });
    });

    // Invite sign-up, own password, own devices (src/account-routes.js).
    registerAccountRoutes(this);

    // First admin. Only while no user exists, and only for whoever holds the
    // startup token — the same secret that guarded the instance until now.
    this.app.post('/api/auth/setup', ClaudeCodeWebServer.asyncRoute(async (req, res) => {
      if (!this.authEnabled()) return res.status(400).json({ error: 'Authentication is disabled' });
      if (!this.sameOrigin(req)) return res.status(403).json({ error: 'Cross-origin request refused' });
      if (this.userStore.hasUsers()) return res.status(409).json({ error: 'An administrator already exists' });
      const { token, username, password } = req.body || {};
      if (!this.allowLoginAttempt(req, 'setup')) {
        return res.status(429).json({ error: 'Too many attempts. Please wait a minute and try again.' });
      }
      if (!this.tokenMatches(token)) return res.status(401).json({ error: 'Invalid token' });
      let user;
      try {
        user = await this.userStore.createUser({ username, password, role: 'admin', onlyIfNoUsers: true });
      } catch (error) {
        return res.status(error.status || 500).json({ error: error.message });
      }
      console.log(`[auth] administrator "${user.username}" created`);
      // Everything made before there were accounts is now theirs.
      if (this.listening) await this.migrateUnownedToAdmin();
      this.startLoginSession(req, res, user);
      res.json({ user: UserStore.publicUser(user) });
    }));

    // Claude Code hook relay endpoint. bin/cc-hook.js (invoked by Claude via the
    // hooks injected in claude-bridge) POSTs its event JSON here; we forward it
    // over WebSocket to the session's browsers as a `hook_event`. Registered
    // BEFORE the global auth middleware because it authenticates with a
    // per-session hook token (not the global token, to shrink the leak surface)
    // and only accepts loopback callers — the relay always runs on this host.
    this.app.post('/api/hooks/:sessionId', (req, res) => this.handleHookEvent(req, res));

    // Serve a development-plan markdown file so the terminal's plan links can open
    // it in a new browser tab. Registered BEFORE the global auth middleware because
    // opening a tab is a browser navigation that can't send an Authorization header
    // — so, like the WebSocket, it authenticates with a query token (still required).
    this.app.get('/api/plan', (req, res) => this.servePlanFile(req, res));
    // Plugin-friendly variant: the URL ends in `.md` (the plan path is the last
    // segment, the token is a path segment, no query string) so browser Markdown
    // extensions — which trigger on URLs ending in `.md` — activate on it. The
    // plan path is a single percent-encoded segment (slashes as %2F); Express
    // decodes it back before servePlanFile resolves it.
    this.app.get('/api/plan/:token/:file', (req, res) => this.servePlanFile(req, res));
    // Session-scoped form: the plan link carries the active session id so the
    // allow-list uses that session's workingDir + its own planDirs (plus the
    // global ones). `-` means "no session" (falls back to all sessions).
    this.app.get('/api/plan/:token/:session/:file', (req, res) => this.servePlanFile(req, res));

    // Serve an arbitrary file for the file explorer to open in a new browser tab.
    // Like /api/plan it's a browser-navigation exception (a new tab can't send an
    // Authorization header) so it authenticates with a token in the URL, and is
    // registered BEFORE the global auth middleware. The path form ends in the
    // file's real extension so the browser renders it natively (images/text/pdf).
    this.app.get('/api/fs/file/:token/:file', (req, res) => this.serveFile(req, res));

    if (this.authEnabled()) {
      this.app.use((req, res, next) => {
        // A login cookie, or the shared token in the Authorization header.
        // Header-only for the token: it must not travel in the query string (it
        // would leak into access logs, browser history, and Referer). The page
        // itself is served by express.static before this middleware; the
        // WebSocket authenticates separately in verifyClient.
        const login = this.cookieLogin(req, res);
        if (login) {
          // A cookie rides along on cross-site requests too; refuse writes
          // that a page on another origin started.
          if (req.method !== 'GET' && req.method !== 'HEAD' && !this.sameOrigin(req)) {
            return res.status(403).json({ error: 'Cross-origin request refused' });
          }
          // A one-time password only buys the password change itself (the
          // /api/auth/* routes are registered before this middleware).
          if (login.user.mustChangePassword) {
            return res.status(403).json({ error: 'Password change required', code: 'password_change_required', message: 'Change your password first' });
          }
          req.user = login.user;
          req.loginId = login.session.id;
          return next();
        }
        const check = this.checkToken(req, req.headers.authorization);
        if (check === 'blocked') return res.status(429).json({ error: 'Too many attempts' });
        if (check !== 'ok') return res.status(401).json({ error: 'Unauthorized' });
        req.user = this.userStore.firstAdmin();
        next();
      });
    }

    // User and invite management (src/account-routes.js); admins only.
    registerAdminRoutes(this);

    // Image upload for pasting/dropping images into the terminal. Saves the
    // image into <session workingDir>/.ccw-uploads and returns its absolute
    // path; the client then injects that path into the PTY input so Claude
    // Code reads it as an image. Route-scoped express.raw keeps the global
    // express.json() untouched. Registered after the auth middleware so it is
    // protected by the same token check.
    const IMAGE_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
    this.app.post('/api/upload-image',
      express.raw({ type: Object.keys(IMAGE_EXT), limit: '15mb' }),
      (req, res) => {
        try {
          const session = this.getOwnedSession(this.actorOf(req.user), req.query.sessionId);
          if (!session) {
            return res.status(404).json({ error: 'Session not found' });
          }
          if (!session.active) {
            return res.status(400).json({ error: 'Start Claude in this session before pasting an image' });
          }
          const ext = IMAGE_EXT[(req.headers['content-type'] || '').split(';')[0].trim()];
          if (!ext) {
            return res.status(415).json({ error: 'Unsupported image type' });
          }
          if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
            return res.status(400).json({ error: 'Empty image body' });
          }
          const workingDir = session.workingDir;
          if (!workingDir || !fs.existsSync(workingDir)) {
            return res.status(400).json({ error: 'Session has no valid working directory' });
          }
          const dir = path.join(workingDir, '.ccw-uploads');
          const firstTime = !fs.existsSync(dir);
          fs.mkdirSync(dir, { recursive: true });
          // Make the folder self-ignoring so pasted images never dirty the repo.
          if (firstTime) {
            try { fs.writeFileSync(path.join(dir, '.gitignore'), '*\n'); } catch (_) { /* best-effort */ }
          }
          const filename = `img-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
          const filePath = path.join(dir, filename);
          fs.writeFileSync(filePath, req.body);
          res.json({ path: filePath });
        } catch (error) {
          if (this.dev) console.error('Image upload failed:', error.message);
          res.status(500).json({ error: 'Image upload failed', message: error.message });
        }
      });

    // Commands API removed

    // Counts are the caller's own: other users' sessions are none of theirs.
    this.app.get('/api/health', (req, res) => {
      const ownerId = this.actorOf(req.user);
      let connections = 0;
      for (const info of this.webSocketConnections.values()) {
        if ((info.userId || null) === ownerId) connections++;
      }
      res.json({
        status: 'ok',
        claudeSessions: this.ownedSessions(ownerId).length,
        activeConnections: connections
      });
    });
    
    // Get session persistence info
    this.app.get('/api/sessions/persistence', ClaudeCodeWebServer.asyncRoute(async (req, res) => {
      const ownerId = this.actorOf(req.user);
      const metadata = await this.tenant(ownerId).sessionStore.getSessionMetadata();
      res.json({
        ...metadata,
        currentSessions: this.ownedSessions(ownerId).length,
        autoSaveEnabled: true,
        autoSaveInterval: 30000
      });
    }));

    // List all Claude sessions
    this.app.get('/api/sessions/list', (req, res) => {
      const sessionList = this.ownedSessions(this.actorOf(req.user)).map((session) => ({
        id: session.id,
        name: session.name,
        created: session.created,
        active: session.active,
        // Same process-state trio as session_joined: the sidebar paints the
        // fresh/stopped/hibernated marks from this list after a refresh.
        claudeStarted: !!session.claudeStarted,
        hibernatedAt: session.hibernatedAt || null,
        hibernatedReason: session.hibernatedReason || null,
        workingDir: session.workingDir,
        spaceId: session.spaceId || null,
        connectedClients: session.connections.size,
        lastActivity: session.lastActivity,
        permissionMode: session.permissionMode || null
      }));
      res.json({ sessions: sessionList });
    });

    // Create a new session. Optionally bound to an existing Claude conversation
    // (`resumeId`) picked from the history list — see createSession.
    this.app.post('/api/sessions/create',
      ClaudeCodeWebServer.asyncRoute((req, res) => this.createSession(req, res)));

    // Conversations Claude has already recorded for a directory, so a new tab
    // can continue one instead of always starting empty. Read-only, header auth.
    this.app.get('/api/claude-sessions',
      ClaudeCodeWebServer.asyncRoute((req, res) => this.listClaudeConversations(req, res)));

    // The typed questions of one conversation, in order — the turn rail's
    // anchor list (src/public/turn-rail.js). Read-only, header auth; the
    // working dir comes from the server's own session record, not the client.
    this.app.get('/api/sessions/:sessionId/prompts',
      ClaudeCodeWebServer.asyncRoute(async (req, res) => {
        const session = this.getOwnedSession(this.actorOf(req.user), req.params.sessionId);
        if (!session) {
          return res.status(404).json({ error: 'Session not found' });
        }
        res.json(await claudeHistory.listUserPrompts(session.workingDir, session.id, { root: this.projectsDirFor(session.ownerId || null) }));
      }));

    // What one tab's conversation used — tokens, the per-request trend,
    // compactions, tools — for the usage panel (src/public/usage-panel.js).
    // Read-only, header auth; the conversation is the one Claude is writing
    // to now (resumeIdFor), found in the owner's own Claude directory.
    this.app.get('/api/sessions/:sessionId/usage',
      ClaudeCodeWebServer.asyncRoute(async (req, res) => {
        const session = this.getOwnedSession(this.actorOf(req.user), req.params.sessionId);
        if (!session) return res.status(404).json({ error: 'Session not found' });
        const usage = await claudeUsage.conversationUsage(session.workingDir, this.resumeIdFor(session), {
          root: this.projectsDirFor(session.ownerId || null)
        });
        res.json({ name: session.name, workingDir: session.workingDir, liveUsage: session.liveUsage || null, usage });
      }));

    // The same for a conversation no tab holds (the Sessions panel's history
    // rows). The folder is checked like the conversation list's.
    this.app.get('/api/claude-sessions/:conversationId/usage',
      ClaudeCodeWebServer.asyncRoute(async (req, res) => {
        const dirParam = ClaudeCodeWebServer.singleQueryValue(req.query.dir);
        if (!dirParam.ok || !dirParam.value) return res.status(400).json({ error: 'Invalid dir parameter' });
        const validation = this.validatePath(dirParam.value, req.user);
        if (!validation.valid) return res.status(403).json({ error: validation.error });
        if (!claudeHistory.UUID.test(req.params.conversationId)) return res.status(400).json({ error: 'Invalid conversation id' });
        const usage = await claudeUsage.conversationUsage(validation.path, req.params.conversationId, {
          root: this.projectsDirFor(this.actorOf(req.user))
        });
        if (!usage) return res.status(404).json({ error: 'Conversation not found' });
        res.json({ workingDir: validation.path, usage });
      }));

    // Every conversation in ~/.claude, summed: the usage panel's 总览. Everyone
    // shares that directory, so a user whose browsing is limited sees only the
    // conversations whose folder validatePath lets them open. range is 7d /
    // 30d / all; tz is the browser's getTimezoneOffset(), so days are the
    // reader's days.
    this.app.get('/api/usage/overview',
      ClaudeCodeWebServer.asyncRoute(async (req, res) => {
        const rangeParam = ClaudeCodeWebServer.singleQueryValue(req.query.range);
        const tzParam = ClaudeCodeWebServer.singleQueryValue(req.query.tz);
        const range = rangeParam.ok && ['7d', '30d', 'all'].includes(rangeParam.value) ? rangeParam.value : '7d';
        const tz = tzParam.ok && /^-?\d{1,4}$/.test(tzParam.value || '') && Math.abs(Number(tzParam.value)) <= 14 * 60 ? Number(tzParam.value) : 0;
        const actor = this.actorOf(req.user);
        const now = Date.now();
        const sinceMs = range === 'all' ? 0 : now - (range === '7d' ? 7 : 30) * 86400000;
        const limited = this.browseRoots(req.user) !== null;
        // 按账号: owner is all / me / none (no cc-web account) / a user id. An
        // administrator sees every account by name; anyone else sees their own
        // and one 「其他」 for the rest, and can pick only all or me.
        const ownerParam = ClaudeCodeWebServer.singleQueryValue(req.query.owner);
        let owner = ownerParam.ok && ownerParam.value ? ownerParam.value : 'all';
        const admin = !!(req.user && req.user.role === 'admin');
        if (!admin && owner !== 'me') owner = 'all';
        const byAccount = !!actor;
        const ownerOfConversation = (id) => {
          const recorded = this.conversationOwners.get(id);
          if (recorded) return recorded;
          const holder = this.sessionHoldingConversation(id);
          const s = holder && this.claudeSessions.get(holder);
          return (s && s.ownerId) || '';
        };
        const groupOf = !byAccount ? null : admin ? ownerOfConversation
          : (id) => (ownerOfConversation(id) === actor ? actor : 'others');
        const group = !byAccount || owner === 'all' ? null
          : owner === 'me' ? actor : owner === 'none' ? '' : owner;
        const result = await claudeUsage.overview(this.projectsDirFor(actor), {
          sinceMs, tzOffsetMin: tz, now, chartDays: range === '7d' ? 7 : 30,
          include: limited ? (cwd) => !!cwd && this.validatePath(cwd, req.user).valid : null,
          groupOf, group
        });
        if (result.groups) {
          for (const g of result.groups) {
            const u = g.id && g.id !== 'others' ? this.userStore.getUser(g.id) : null;
            g.me = g.id === actor;
            g.name = u ? u.username : g.id === 'others' ? 'Other accounts' : g.id ? 'Deleted account' : 'Outside cc-web';
          }
          const names = new Map(result.groups.map((g) => [g.id, g.name]));
          for (const s of result.sessions) {
            if (s.group !== undefined) s.account = names.get(s.group) || '';
            delete s.group;
          }
        }
        result.owner = byAccount ? owner : 'all';
        // A conversation a tab of this user already holds opens by switching.
        for (const s of result.sessions) {
          const holder = this.sessionHoldingConversation(s.id);
          if (holder && this.getOwnedSession(actor, holder)) s.openSessionId = holder;
        }
        result.range = range;
        res.json(result);
      }));

    // Get session details
    this.app.get('/api/sessions/:sessionId', (req, res) => {
      const session = this.getOwnedSession(this.actorOf(req.user), req.params.sessionId);
      if (!session) {
        return res.status(404).json({ error: 'Session not found' });
      }
      
      res.json({
        id: session.id,
        name: session.name,
        created: session.created,
        active: session.active,
        workingDir: session.workingDir,
        connectedClients: session.connections.size,
        lastActivity: session.lastActivity,
        // The statusbar's stored launch options, so any client can read back
        // what a PATCH (its own or another device's) left on the session.
        model: session.model || null,
        effort: session.effort || null,
        permissionMode: session.permissionMode || 'default'
      });
    });

    // Rename a session, move it between sidebar spaces, or both in one call.
    // Without this the new name lived only in the renaming browser's memory:
    // the tab state in localStorage keeps ids and nothing else, so a reload
    // dropped it, and it never reached sessions.json or any other device —
    // even though the persisted session already has a name.
    this.app.patch('/api/sessions/:sessionId', (req, res) => {
      const session = this.getOwnedSession(this.actorOf(req.user), req.params.sessionId);
      if (!session) {
        return res.status(404).json({ error: 'Session not found' });
      }
      const body = req.body || {};

      // The session statusbar's three dropdowns PATCH their choice here — both
      // while Claude runs (the /model, /effort or Shift+Tab keystrokes went to
      // the PTY already; this records what they did so a restart repeats it)
      // and while it is stopped (the next start passes them as launch flags).
      // '' means "back to Claude's default" and stores null, matching the
      // launch options, where an absent key sends no flag at all. 'bypass' is
      // deliberately off the whitelist: it only ever comes from launching with
      // --dangerously-skip-permissions, never from a dropdown.
      const LAUNCH_OPTION_KEYS = ['model', 'effort', 'permissionMode'];
      const touchesLaunchOptions = LAUNCH_OPTION_KEYS.some((k) => body[k] !== undefined);
      let optionsChanged = false;

      // The sidebar's 移动到空间… sends { spaceId }; null means 未分组.
      if (body.spaceId !== undefined) {
        if (body.spaceId === null || body.spaceId === '') {
          session.spaceId = null;
        } else {
          const resolved = this.resolveSpaceId(body.spaceId, session.ownerId || null);
          if (!resolved) {
            return res.status(400).json({ error: 'spaceId must reference an existing space' });
          }
          session.spaceId = resolved;
        }
      }

      if (body.name === undefined) {
        if (body.spaceId === undefined && !touchesLaunchOptions) {
          return res.status(400).json({ error: 'nothing to update' });
        }
      } else {
        if (typeof body.name !== 'string') {
          return res.status(400).json({ error: 'name must be a string' });
        }
        const name = body.name.trim();
        if (!name) {
          return res.status(400).json({ error: 'name must not be empty' });
        }
        if (name.length > 200) {
          return res.status(400).json({ error: 'name must be at most 200 characters' });
        }
        // Renamed by hand — but only if it actually changed: the tab's rename box
        // PATCHes on every blur and on Escape, and marking an untouched folder
        // name as typed would pass it to `claude --name` and freeze the title.
        if (name !== session.name) session.nameIsCustom = true;
        session.name = name;
      }

      // Model / effort / permission mode: whitelisted exactly like launchArgs
      // (the same values `claude --model` / `--effort` / `--permission-mode`
      // take), so a stored choice is always a flag the bridge will accept on
      // the next start. permissionMode also drives the hand-off picker's
      // "· mode" label, and startClaude overwrites it on every start — a
      // stopped-session choice made here simply becomes that value early.
      const LAUNCH_WHITELISTS = { model: ClaudeBridge.MODELS, effort: ClaudeBridge.EFFORTS, permissionMode: ClaudeBridge.PERMISSION_MODES };
      for (const key of LAUNCH_OPTION_KEYS) {
        if (body[key] === undefined) continue;
        if (body[key] !== null && typeof body[key] !== 'string') {
          return res.status(400).json({ error: `${key} must be a string or null` });
        }
        const value = body[key] === '' ? null : body[key];
        if (value !== null && !LAUNCH_WHITELISTS[key].includes(value)) {
          return res.status(400).json({ error: `${key} must be one of: ${LAUNCH_WHITELISTS[key].join(', ')} (or null/'')` });
        }
        if (session[key] !== value) {
          session[key] = value;
          optionsChanged = true;
        }
      }

      this.saveSessionsToDisk();
      // Other devices' statusbars follow without a reload — the same "changed
      // only" rule as the statusline broadcasts keeps idle PATCHes quiet.
      if (optionsChanged) {
        this.broadcastToSession(req.params.sessionId, {
          type: 'session_updated',
          sessionId: req.params.sessionId,
          model: session.model || null,
          effort: session.effort || null,
          permissionMode: session.permissionMode || 'default'
        });
      }
      res.json({
        success: true,
        id: session.id,
        name: session.name,
        spaceId: session.spaceId || null,
        model: session.model || null,
        effort: session.effort || null,
        permissionMode: session.permissionMode || 'default'
      });
    });

    // Delete a Claude session
    this.app.delete('/api/sessions/:sessionId', (req, res) => {
      const sessionId = req.params.sessionId;
      const session = this.getOwnedSession(this.actorOf(req.user), sessionId);
      
      if (!session) {
        return res.status(404).json({ error: 'Session not found' });
      }
      
      // Stop Claude process if running
      if (session.active) {
        this.claudeBridge.stopSession(sessionId);
      }
      
      // Disconnect all WebSocket connections for this session
      session.connections.forEach(wsId => {
        const wsInfo = this.webSocketConnections.get(wsId);
        if (wsInfo && wsInfo.ws.readyState === WebSocket.OPEN) {
          wsInfo.ws.send(JSON.stringify({
            type: 'session_deleted',
            sessionId,
            message: 'Session has been deleted'
          }));
          wsInfo.ws.close();
        }
      });
      
      // Best-effort: remove pasted-image scratch dir for this session.
      try {
        if (session.workingDir) {
          const uploadsDir = path.join(session.workingDir, '.ccw-uploads');
          if (fs.existsSync(uploadsDir)) fs.rmSync(uploadsDir, { recursive: true, force: true });
        }
      } catch (_) { /* best-effort cleanup */ }

      this.claudeSessions.delete(sessionId);

      // Deleting used to be implicit: saveSessions() rewrote the whole file, so
      // a session missing from the map simply vanished. Per-session files have
      // no such side effect — and deliberately so, since that side effect is
      // what let two instances erase each other. Say it explicitly instead.
      this.tenant(session.ownerId || null).sessionStore.deleteSession(sessionId);
      this.saveSessionsToDisk();

      res.json({ success: true, message: 'Session deleted' });
    });

    this.app.get('/api/config', (req, res) => {
      res.json({
        folderMode: this.folderMode,
        selectedWorkingDir: this.tenant(this.actorOf(req.user)).selectedWorkingDir,
        baseFolder: this.homeFor(req.user),
        // A user limited to their own directories starts there, not in ~.
        homeDir: this.browseRoots(req.user) ? this.homeFor(req.user) : os.homedir(),
        aliases: this.aliases,
        version: require('../package.json').version,
        port: this.port,
        buildId: this.buildId
      });
    });

    this.app.post('/api/create-folder', (req, res) => {
      const { parentPath, folderName } = req.body;
      
      if (!folderName || !folderName.trim()) {
        return res.status(400).json({ message: 'Folder name is required' });
      }
      
      if (folderName.includes('/') || folderName.includes('\\')) {
        return res.status(400).json({ message: 'Invalid folder name' });
      }
      
      const basePath = parentPath || this.homeFor(req.user);
      const fullPath = path.join(basePath, folderName);
      
      // Validate that the parent path and resulting path are within base folder
      const parentValidation = this.validatePath(basePath, req.user);
      if (!parentValidation.valid) {
        return res.status(403).json({ 
          message: 'Cannot create folder outside the allowed area' 
        });
      }
      
      const fullValidation = this.validatePath(fullPath, req.user);
      if (!fullValidation.valid) {
        return res.status(403).json({ 
          message: 'Cannot create folder outside the allowed area' 
        });
      }
      
      try {
        // Check if folder already exists
        if (fs.existsSync(fullValidation.path)) {
          return res.status(409).json({ message: 'Folder already exists' });
        }
        
        // Create the folder
        fs.mkdirSync(fullValidation.path, { recursive: true });
        
        res.json({
          success: true,
          path: fullValidation.path,
          message: `Folder "${folderName}" created successfully`
        });
      } catch (error) {
        console.error('Failed to create folder:', error);
        res.status(500).json({ 
          message: `Failed to create folder: ${error.message}` 
        });
      }
    });

    this.app.get('/api/folders', (req, res) => {
      const requestedPath = req.query.path || this.homeFor(req.user);
      
      // Validate the requested path
      const validation = this.validatePath(requestedPath, req.user);
      if (!validation.valid) {
        return res.status(403).json({ 
          error: validation.error,
          message: 'Access to this directory is not allowed' 
        });
      }
      
      const currentPath = validation.path;
      
      try {
        const items = fs.readdirSync(currentPath, { withFileTypes: true });
        const folders = items
          .filter(item => {
            // Regular directory.
            if (item.isDirectory()) return true;
            // Symlink pointing at a directory: readdir reports the link type
            // (not the target), so isDirectory() is false — resolve the target.
            if (item.isSymbolicLink()) {
              try {
                return fs.statSync(path.join(currentPath, item.name)).isDirectory();
              } catch (_) {
                return false; // broken/dangling symlink
              }
            }
            return false;
          })
          .filter(item => !item.name.startsWith('.') || req.query.showHidden === 'true')
          .map(item => ({
            name: item.name,
            path: path.join(currentPath, item.name),
            isDirectory: true,
            isSymlink: item.isSymbolicLink()
          }))
          .sort((a, b) => a.name.localeCompare(b.name));
        
        const parentDir = path.dirname(currentPath);
        const canGoUp = this.validatePath(parentDir, req.user).valid && parentDir !== currentPath;
        
        res.json({
          currentPath,
          parentPath: canGoUp ? parentDir : null,
          folders,
          home: this.homeFor(req.user),
          baseFolder: this.homeFor(req.user)
        });
      } catch (error) {
        res.status(403).json({ 
          error: 'Cannot access directory',
          message: error.message 
        });
      }
    });

    // File explorer directory listing: like /api/folders but returns files AND
    // folders (with size/mtime) for a read-only Explorer-style browser. Normal
    // header auth (a regular fetch), unlike /api/fs/file which is a browser-nav
    // token exception.
    this.app.get('/api/fs/list', (req, res) => this.listDirectory(req, res));

    // Mint a single-use ticket for one file so the explorer can open a RENDERED
    // html/svg in a new tab without the auth token riding the URL. Normal header
    // auth (a regular fetch), so the ticket itself is the only thing the opened
    // page can read out of its own location — and it is dead on arrival.
    this.app.post('/api/fs/ticket', (req, res) => this.createFileTicket(req, res));

    // Upload one file into the directory the explorer is showing. Route-scoped
    // express.raw parses the body (same trick as /api/upload-image) so the global
    // express.json() is untouched. Registered after the auth middleware, so this
    // is normal header auth — unlike /api/fs/file, an upload is a fetch and can
    // carry an Authorization header, so it needs no browser-nav token exception.
    this.app.post('/api/fs/upload',
      express.raw({ type: '*/*', limit: '50mb' }),
      (req, res) => this.uploadFile(req, res));

    // Delete one file or folder (a folder with everything in it) from the
    // explorer. Header auth, like upload. See deleteEntry for what it refuses.
    this.app.post('/api/fs/delete', ClaudeCodeWebServer.asyncRoute((req, res) => this.deleteEntry(req, res)));

    // Current branch of every git repository one level under a directory — the
    // "many sub-projects in one big directory" layout. Read-only, header auth,
    // and NOT on a timer: it runs only when the panel is opened or refreshed.
    // `?status=1` adds the working-tree state, which costs a git process per
    // repo instead of a single file read, so it is opt-in per request.
    this.app.get('/api/git/branches', ClaudeCodeWebServer.asyncRoute((req, res) => this.listBranches(req, res)));

    // Fast-forward one repository. The only write in the branch panel, so it is
    // deliberately narrow: --ff-only, refused outright over a dirty tree, and
    // the target must actually be a git repository — validatePath alone would
    // otherwise amount to "run git in any directory you can name".
    this.app.post('/api/git/pull', ClaudeCodeWebServer.asyncRoute((req, res) => this.pullRepo(req, res)));
    this.app.post('/api/git/fetch', ClaudeCodeWebServer.asyncRoute((req, res) => this.fetchRepos(req, res)));

    // Switch, create and rename branches across the repos ticked in the panel.
    // Local only — nothing is pushed and no remote branch is touched. Same
    // narrowing as pull (single-segment repo names, must be a repository) and
    // the branch name is validated before git sees it. /refs feeds the picker.
    this.app.post('/api/git/refs', ClaudeCodeWebServer.asyncRoute((req, res) => this.listRepoRefs(req, res)));
    this.app.post('/api/git/switch', ClaudeCodeWebServer.asyncRoute((req, res) => this.branchOp(req, res, 'switch')));
    this.app.post('/api/git/create', ClaudeCodeWebServer.asyncRoute((req, res) => this.branchOp(req, res, 'create')));
    this.app.post('/api/git/rename', ClaudeCodeWebServer.asyncRoute((req, res) => this.branchOp(req, res, 'rename')));

    // Git IDE panel (single-repo depth, read-only in this phase): summary,
    // refs, paged log, commit detail, one file's diff. Same path policy and
    // the same git job queue as the branch panel; `path` names the repository
    // itself. Not on a timer — opened/refreshed by user action only.
    this.app.get('/api/git/ide/summary', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeSummary(req, res)));
    this.app.get('/api/git/ide/refs', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeRefs(req, res)));
    this.app.get('/api/git/ide/log', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeLog(req, res)));
    this.app.get('/api/git/ide/commit', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeCommit(req, res)));
    this.app.get('/api/git/ide/diff', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeDiff(req, res)));

    // Git IDE writes (phase C): stage / unstage / discard / commit + the
    // grouped change list. All through the git job queue; the module refuses
    // anything while a merge/rebase owns the repo. No push here.
    this.app.get('/api/git/ide/status', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeRead(req, res, null, (p) => gitIde.statusDetail(p))));
    this.app.post('/api/git/ide/stage', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeWrite(req, res, 'stage')));
    this.app.post('/api/git/ide/unstage', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeWrite(req, res, 'unstage')));
    this.app.post('/api/git/ide/discard', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeWrite(req, res, 'discard')));
    this.app.post('/api/git/ide/commit', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeWrite(req, res, 'commit')));

    // History operations (phase D). The destructive two (branch delete,
    // reset --hard) record an undo point in the caller's ledger first;
    // POST /undo spends it. Same resolver, same queue, same guards.
    this.app.post('/api/git/ide/checkout', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeWrite(req, res, 'checkout')));
    this.app.post('/api/git/ide/branch', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeWrite(req, res, 'branch')));
    this.app.post('/api/git/ide/tag', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeWrite(req, res, 'tag')));
    this.app.post('/api/git/ide/delete-branch', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeWrite(req, res, 'delete-branch')));
    this.app.post('/api/git/ide/cherry-pick', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeWrite(req, res, 'cherry-pick')));
    this.app.post('/api/git/ide/revert', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeWrite(req, res, 'revert')));
    this.app.post('/api/git/ide/reset', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeWrite(req, res, 'reset')));
    this.app.post('/api/git/ide/merge', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeWrite(req, res, 'merge')));
    this.app.post('/api/git/ide/rebase', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeWrite(req, res, 'rebase')));
    this.app.post('/api/git/ide/abort', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeWrite(req, res, 'abort')));
    this.app.post('/api/git/ide/undo', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdeWrite(req, res, 'undo')));

    // Push (phase E): the only network write, running on the SERVER's git
    // credentials. Default-off, persisted per instance, admin/token only —
    // both to flip the switch and to push.
    this.app.get('/api/git/ide/push-enabled', (req, res) => this.gitIdePushState(req, res));
    this.app.post('/api/git/ide/push-enabled', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdePushToggle(req, res)));
    this.app.post('/api/git/ide/push', ClaudeCodeWebServer.asyncRoute((req, res) => this.gitIdePush(req, res)));

    // Runtime-editable plan directories (additive to auto-discovery). Normal
    // header auth. GET returns the configured dirs plus active session roots (the
    // latter are already auto-covered, shown for context). POST replaces the list
    // after validating each entry is a real existing directory, and persists it.
    this.app.get('/api/plan-dirs', (req, res) => this.getPlanDirs(req, res));
    this.app.post('/api/plan-dirs', (req, res) => this.setPlanDirs(req, res));

    // Sidebar spaces: named working-directory groups above the session tabs.
    // A space is metadata only — deleting one keeps its sessions; they fall
    // back to the sidebar's 未分组 pseudo-group until moved elsewhere.
    // Changing a space's dir only changes where NEW tasks default to; existing
    // sessions keep their own workingDir.
    this.app.get('/api/spaces', (req, res) => {
      res.json({ spaces: this.tenant(this.actorOf(req.user)).spaces, folderOpen: this.folderOpen });
    });
    this.app.post('/api/spaces', (req, res) => {
      const cleaned = SpaceStore.cleanName(req.body && req.body.name);
      if (cleaned.error) return res.status(400).json({ error: cleaned.error });
      const validation = this.validatePath(req.body.dir, req.user);
      if (!validation.valid) {
        return res.status(403).json({ error: validation.error, message: 'Cannot create a space outside the allowed area' });
      }
      if (!this.spaceDirIsReal(validation.path)) {
        return res.status(400).json({ error: 'Not a directory', message: 'The working folder does not exist or is not a folder; check the path' });
      }
      const now = new Date().toISOString();
      const space = { id: uuidv4(), name: cleaned.name, dir: validation.path, createdAt: now, updatedAt: now };
      const mine = this.tenant(this.actorOf(req.user));
      mine.spaces.push(space);
      mine.spaceStore.saveSpaces(mine.spaces);
      res.json({ success: true, space });
    });
    // Arrange the sidebar: the body's ids lead, in order; spaces it leaves out
    // keep their relative order after them.
    this.app.post('/api/spaces/reorder', (req, res) => {
      const mine = this.tenant(this.actorOf(req.user));
      const ids = req.body && req.body.ids;
      if (!Array.isArray(ids)) return res.status(400).json({ error: 'ids must be a list' });
      const ordered = SpaceStore.reorder(mine.spaces, ids);
      mine.spaces.splice(0, mine.spaces.length, ...ordered);
      mine.spaceStore.saveSpaces(mine.spaces);
      res.json({ success: true, ids: mine.spaces.map((x) => x.id) });
    });
    this.app.patch('/api/spaces/:id', (req, res) => {
      const mine = this.tenant(this.actorOf(req.user));
      const space = mine.spaces.find((s) => s.id === req.params.id);
      if (!space) return res.status(404).json({ error: 'Space not found' });
      const body = req.body || {};

      if (body.name !== undefined) {
        const cleaned = SpaceStore.cleanName(body.name);
        if (cleaned.error) return res.status(400).json({ error: cleaned.error });
        space.name = cleaned.name;
      }
      if (body.dir !== undefined) {
        const validation = this.validatePath(body.dir, req.user);
        if (!validation.valid) {
          return res.status(403).json({ error: validation.error, message: 'Cannot point a space outside the allowed area' });
        }
        if (!this.spaceDirIsReal(validation.path)) {
          return res.status(400).json({ error: 'Not a directory', message: 'The working folder does not exist or is not a folder; check the path' });
        }
        space.dir = validation.path;
      }

      space.updatedAt = new Date().toISOString();
      mine.spaceStore.saveSpaces(mine.spaces);
      res.json({ success: true, space });
    });
    // Open a space's folder in the OS file manager (SPACE-2x). The command
    // runs on the SERVER — the machine the spaces live on; in the local
    // deployment that is the user's own desktop. Fire-and-forget: execFile
    // with array args (no shell), detached, stdio ignored; explorer's exit 1
    // is a normal handoff (DSH measured), anything else is a 400.
    this.app.post('/api/spaces/:id/open', ClaudeCodeWebServer.asyncRoute((req, res) => this.openSpaceFolder(req.params.id, req.user, res)));
    this.app.delete('/api/spaces/:id', (req, res) => {
      const ownerId = this.actorOf(req.user);
      const mine = this.tenant(ownerId);
      const index = mine.spaces.findIndex((s) => s.id === req.params.id);
      if (index === -1) return res.status(404).json({ error: 'Space not found' });
      mine.spaces.splice(index, 1);
      // The tasks survive; they lose their group and show under 未分组.
      let orphaned = 0;
      for (const session of this.ownedSessions(ownerId)) {
        if (session.spaceId === req.params.id) {
          session.spaceId = null;
          orphaned++;
        }
      }
      mine.spaceStore.saveSpaces(mine.spaces);
      if (orphaned > 0) this.saveSessionsToDisk();
      res.json({ success: true, orphaned });
    });

    // Skills — what Claude can already do, and what it could. Three reads and
    // ONE write: keeping every mutation behind a single route means the
    // whitelist, the mutex and the audit line each exist in exactly one place.
    // See src/skills.js for why a plugin is the unit that gets installed.
    this.app.get('/api/skills', ClaudeCodeWebServer.asyncRoute((req, res) => this.getSkills(req, res)));
    this.app.get('/api/skills/catalog', ClaudeCodeWebServer.asyncRoute((req, res) => this.getSkillsCatalog(req, res)));
    this.app.get('/api/skills/file', ClaudeCodeWebServer.asyncRoute((req, res) => this.getSkillFile(req, res)));
    this.app.post('/api/skills/action', ClaudeCodeWebServer.asyncRoute((req, res) => this.postSkillAction(req, res)));

    // How many chunks of terminal scrollback are kept: persisted, replayed on
    // reconnect, and held in memory. Global rather than per session — it is a
    // disk and WebSocket budget, not a per-project preference.
    this.app.get('/api/settings/scrollback', (req, res) => this.getScrollback(req, res));
    this.app.post('/api/settings/scrollback', (req, res) => this.setScrollback(req, res));

    // Which Claude Code is installed vs what npm publishes. Display only.
    this.app.get('/api/version', ClaudeCodeWebServer.asyncRoute((req, res) => this.getVersionInfo(req, res)));

    // The browser's answer to a ccweb_permission_request card: resolves the
    // companion mod's held POST (registered in handleHookEvent). Normal header
    // auth — the browser knows the global token, not the per-session hook token.
    // Cross-session message threads the ccweb-companion mod reported.
    this.app.get('/api/peer-threads', (req, res) => this.listPeerThreads(req, res));

    this.app.post('/api/hooks/:sessionId/answer', ClaudeCodeWebServer.asyncRoute((req, res) => this.answerPermissionRequest(req, res)));

    this.app.post('/api/set-working-dir', (req, res) => {
      const { path: selectedPath } = req.body;

      // Validate the path
      const validation = this.validatePath(selectedPath, req.user);
      if (!validation.valid) {
        return res.status(403).json({ 
          error: validation.error,
          message: 'Cannot set working directory outside the allowed area' 
        });
      }
      
      const validatedPath = validation.path;
      
      try {
        if (!fs.existsSync(validatedPath)) {
          return res.status(404).json({ error: 'Directory does not exist' });
        }
        
        const stats = fs.statSync(validatedPath);
        if (!stats.isDirectory()) {
          return res.status(400).json({ error: 'Path is not a directory' });
        }
        
        const mine = this.tenant(this.actorOf(req.user));
        mine.selectedWorkingDir = validatedPath;
        res.json({
          success: true,
          workingDir: mine.selectedWorkingDir
        });
      } catch (error) {
        res.status(500).json({ 
          error: 'Failed to set working directory',
          message: error.message 
        });
      }
    });

    this.app.post('/api/folders/select', (req, res) => {
      try {
        const { path: selectedPath } = req.body;
        
        // Validate the path
        const validation = this.validatePath(selectedPath, req.user);
        if (!validation.valid) {
          return res.status(403).json({ 
            error: validation.error,
            message: 'Cannot select directory outside the allowed area' 
          });
        }
        
        const validatedPath = validation.path;
        
        // Verify the path exists and is a directory
        if (!fs.existsSync(validatedPath) || !fs.statSync(validatedPath).isDirectory()) {
          return res.status(400).json({ 
            error: 'Invalid directory path' 
          });
        }
        
        // Store the selected working directory
        const mine = this.tenant(this.actorOf(req.user));
        mine.selectedWorkingDir = validatedPath;

        res.json({
          success: true,
          workingDir: mine.selectedWorkingDir
        });
      } catch (error) {
        res.status(500).json({ 
          error: 'Failed to set working directory',
          message: error.message 
        });
      }
    });

    this.app.post('/api/close-session', (req, res) => {
      try {
        // Clear the selected working directory
        this.tenant(this.actorOf(req.user)).selectedWorkingDir = null;
        
        res.json({ 
          success: true,
          message: 'Working directory cleared'
        });
      } catch (error) {
        res.status(500).json({ 
          error: 'Failed to clear working directory',
          message: error.message 
        });
      }
    });

    this.app.get('/', (req, res) => {
      res.sendFile(path.join(__dirname, 'public', 'index.html'));
    });
  }

  async start() {
    // Write cc-web's Claude themes before anything can spawn Claude — a spawn
    // needs a WebSocket, which needs us listening, so start() is early enough.
    // Deliberately NOT in the constructor: the tests build a server to call its
    // handlers directly, and doing this there would write into the real
    // ~/.claude/themes/ on every `npm test`.
    //
    // Claude hot-reloads edits to that directory, but only notices it at all if
    // it existed when Claude started — created later, it takes one restart.
    // Best-effort: themeForUi falls back to the built-in presets on failure.
    claudeTheme.ensureThemes();

    // The one Playwright MCP every Claude shares (src/shared-mcp.js). Here and
    // not in the constructor for the same reason as the themes: a test that
    // builds a server must not start a browser server.
    this.sharedPlaywright = new SharedPlaywright();
    this.sharedPlaywright.start();

    let server;

    if (this.useHttps) {
      if (!this.certFile || !this.keyFile) {
        throw new Error('HTTPS requires both --cert and --key options');
      }
      
      const cert = fs.readFileSync(this.certFile);
      const key = fs.readFileSync(this.keyFile);
      server = https.createServer({ cert, key }, this.app);
    } else {
      server = http.createServer(this.app);
    }

    this.wss = new WebSocket.Server({ 
      server,
      verifyClient: (info) => this.verifyWebSocketClient(info)
    });

    this.wss.on('connection', (ws, req) => {
      ws.isAlive = true;
      ws.on('pong', () => { ws.isAlive = true; });
      this.handleWebSocketConnection(ws, req);
    });

    // Heartbeat. A phone that loses its network or sleeps leaves a half-open
    // socket the server cannot see for hours, and that socket keeps its size
    // vote — the shared pty stays at phone width on every other device. A
    // client that misses one ping round is terminated, which runs the normal
    // close path and re-negotiates the size.
    this.heartbeatInterval = setInterval(() => this.heartbeatTick(this.wss.clients), ClaudeCodeWebServer.HEARTBEAT_MS);
    this.heartbeatInterval.unref();

    return new Promise((resolve, reject) => {
      server.listen(this.port, (err) => {
        if (err) {
          reject(err);
        } else {
          this.server = server;
          // Only now: a lock written before listen succeeds would advertise a
          // port this process never got, and the next instance would find a
          // record pointing at nothing.
          const conflict = this.findDataDirConflict();
          if (conflict) {
            console.error(
              `\nAnother instance is already using this data directory.\n` +
              `  this instance : port ${this.port}\n` +
              `  already there : port ${conflict.port} (pid ${conflict.pid}), started ${conflict.startedAt}\n` +
              `  data dir      : ${conflict.dataDir}\n\n` +
              `Two servers sharing a data directory read and write each other's sessions.\n` +
              `Set CCW_DATA_DIR to give this instance its own, or stop the other one.\n`,
            );
            server.close();
            process.exit(1);
          }
          this.publishInstanceLock();
          // Only a real, listening server moves data to the first admin; see
          // migrateUnownedToAdmin for why never from the constructor.
          this.listening = true;
          this._initialLoad
            .then(() => this.migrateUnownedToAdmin())
            .catch((error) => console.error('[migrate] failed:', error.message));
          resolve(server);
        }
      });
    });
  }

  handleWebSocketConnection(ws, req) {
    const wsId = uuidv4(); // Unique ID for this WebSocket connection
    const url = new URL(req.url, `ws://localhost`);
    const claudeSessionId = url.searchParams.get('sessionId');
    
    if (this.dev) {
      console.log(`New WebSocket connection: ${wsId}`);
      if (claudeSessionId) {
        console.log(`Joining Claude session: ${claudeSessionId}`);
      }
    }

    // Store WebSocket connection info
    const wsInfo = {
      id: wsId,
      ws,
      claudeSessionId: null,
      // Which login opened this socket, so signing out can close it.
      loginId: req.ccwLoginId || null,
      // Whose sessions this socket may join (see getOwnedSession).
      userId: this.actorOf(req.ccwUser),
      created: new Date()
    };
    this.webSocketConnections.set(wsId, wsInfo);

    ws.on('message', async (message) => {
      try {
        const data = JSON.parse(message);
        await this.handleMessage(wsId, data);
      } catch (error) {
        if (this.dev) {
          console.error('Error handling message:', error);
        }
        this.sendToWebSocket(ws, {
          type: 'error',
          message: 'Failed to process message'
        });
      }
    });

    ws.on('close', () => {
      if (this.dev) {
        console.log(`WebSocket connection closed: ${wsId}`);
      }
      this.cleanupWebSocketConnection(wsId);
    });

    ws.on('error', (error) => {
      if (this.dev) {
        console.error(`WebSocket error for connection ${wsId}:`, error);
      }
      this.cleanupWebSocketConnection(wsId);
    });

    // Send initial connection message
    this.sendToWebSocket(ws, {
      type: 'connected',
      connectionId: wsId
    });

    // If sessionId provided, auto-join that session — only one of our own.
    if (claudeSessionId && this.getOwnedSession(wsInfo.userId, claudeSessionId)) {
      this.joinClaudeSession(wsId, claudeSessionId);
    }
  }

  async handleMessage(wsId, data) {
    const wsInfo = this.webSocketConnections.get(wsId);
    if (!wsInfo) return;

    switch (data.type) {
      case 'create_session':
        await this.createAndJoinSession(wsId, data.name, data.workingDir, data.spaceId);
        break;

      case 'join_session':
        await this.joinClaudeSession(wsId, data.sessionId);
        break;

      case 'leave_session':
        await this.leaveClaudeSession(wsId);
        break;

      // A client that is still attached but no longer on screen — a background
      // tab. It keeps its session (so its terminal keeps filling) but stops
      // voting on the size, because the pty runs at the MINIMUM across attached
      // clients and a hidden view's stale size would pin the pty smaller than the
      // window it is no longer in. detachClientSize has been here since v4.5.0
      // with nothing calling it; this is the caller it was written for.
      case 'detach_size':
        await this.detachClientSize(wsId);
        break;

      case 'start_claude':
        await this.startClaude(wsId, data.options || {}, data.cols, data.rows, data.uiTheme);
        break;
      
      case 'input':
        if (wsInfo.claudeSessionId) {
          // Verify the session exists and the WebSocket is part of it
          const session = this.claudeSessions.get(wsInfo.claudeSessionId);
          if (session && session.connections.has(wsId)) {
            // Only send if Claude is running in this session
            if (session.active) {
              session.lastInputAt = Date.now();
              session.awaitingPermission = false;
              try {
                await this.claudeBridge.sendInput(wsInfo.claudeSessionId, data.data);
              } catch (error) {
                if (this.dev) {
                  console.error(`Failed to send input to session ${wsInfo.claudeSessionId}:`, error.message);
                }
                this.sendToWebSocket(wsInfo.ws, {
                  type: 'error',
                  message: 'Claude is not running in this session. Start it first.'
                });
              }
            } else {
              this.sendToWebSocket(wsInfo.ws, {
                type: 'info',
                message: 'Claude is not running. Start it to send input.'
              });
            }
          }
        }
        break;
      
      case 'resize':
        if (wsInfo.claudeSessionId) {
          // Verify the session exists and the WebSocket is part of it
          const session = this.claudeSessions.get(wsInfo.claudeSessionId);
          if (session && session.connections.has(wsId)) {
            // Record what THIS client can display, then give the pty the
            // largest canvas that fits inside every attached client. Applying
            // this client's size directly is what let the last joiner win and
            // pushed Claude's bottom rows off every other device.
            this.recordClientSize(wsId, data.cols, data.rows);
            await this.negotiatePtySize(session);
          }
        }
        break;

      case 'pause':
      case 'resume':
        if (wsInfo.claudeSessionId) {
          const session = this.claudeSessions.get(wsInfo.claudeSessionId);
          if (session && session.connections.has(wsId)) {
            this.handleFlowControl(session, wsId, data.type === 'pause');
          }
        }
        break;

      case 'stop':
        // The joined session — reached only through an owner-checked join — and
        // still owned and attached, the same test input/resize apply.
        if (wsInfo.claudeSessionId) {
          const session = this.getOwnedSession(wsInfo.userId, wsInfo.claudeSessionId);
          if (session && session.connections.has(wsId)) {
            await this.stopClaude(wsInfo.claudeSessionId);
          }
        }
        break;

      case 'hibernate':
        // Manual hibernate (START-19): the task menu's Hibernate. Same guards
        // as 'stop' plus session.active — a stopped session is a no-op, because
        // the menu item is always visible. Routed through hibernateClaude so
        // the browsers get the hibernated notice (not a bare stop) and the wake
        // paths can tell reason 'manual' from the idle sweep's.
        if (wsInfo.claudeSessionId) {
          const session = this.getOwnedSession(wsInfo.userId, wsInfo.claudeSessionId);
          if (session && session.connections.has(wsId) && session.active) {
            await this.hibernateClaude(session, { reason: 'manual', idleMs: 0 });
          }
        }
        break;

      case 'ping':
        this.sendToWebSocket(wsInfo.ws, { type: 'pong' });
        break;

        break;

      default:
        if (this.dev) {
          console.log(`Unknown message type: ${data.type}`);
        }
    }
  }

  // POST /api/sessions/create — the REST twin of createAndJoinSession.
  //
  // With `resumeId` the new session takes that id as its OWN id, because the
  // cc-web session id IS the Claude conversation id (`--session-id` on the first
  // start, `--resume` on every one after — see claude-bridge). Marking it
  // already-started is therefore the whole of "continue this conversation": the
  // first start resumes it, every later start (a restart included) resumes it
  // again, and everything said from now on is appended to that transcript.
  async createSession(req, res) {
    const { name, workingDir, resumeId, customName, spaceId } = req.body || {};
    const ownerId = this.actorOf(req.user);
    const mine = this.tenant(ownerId);

    let validWorkingDir = this.homeFor(req.user);
    if (workingDir) {
      const validation = this.validatePath(workingDir, req.user);
      if (!validation.valid) {
        return res.status(403).json({
          error: validation.error,
          message: 'Cannot create session with working directory outside the allowed area'
        });
      }
      validWorkingDir = validation.path;
    } else if (mine.selectedWorkingDir) {
      validWorkingDir = mine.selectedWorkingDir;
    }

    let sessionId = uuidv4();
    let resumed = false;
    if (resumeId !== undefined && resumeId !== null && resumeId !== '') {
      if (!claudeHistory.UUID.test(String(resumeId))) {
        return res.status(400).json({ error: 'Invalid conversation id' });
      }
      // One conversation, one tab: two Claude processes resuming the same
      // transcript would interleave writes into it. The list greys these out;
      // this is the check that holds when another device got there first.
      // Another user's tab counts too — each user has their own transcripts
      // now, so only a guessed id gets here — but its id is not ours to hand out.
      const holder = this.sessionHoldingConversation(resumeId);
      if (holder) {
        const holderSession = this.claudeSessions.get(holder);
        if (holderSession && (holderSession.ownerId || null) !== ownerId) {
          return res.status(409).json({
            error: 'Conversation in use by another user',
            message: 'Another user is using this conversation.'
          });
        }
        return res.status(409).json({
          error: 'Conversation already open',
          message: 'That conversation is already open in another tab.',
          sessionId: holder
        });
      }
      // `--resume` only finds a conversation recorded in the same directory, so
      // a mismatch here would surface later as a failed start.
      if (!(await claudeHistory.hasConversation(validWorkingDir, resumeId, { root: this.projectsDirFor(ownerId) }))) {
        return res.status(404).json({
          error: 'Conversation not found',
          message: 'No Claude conversation with that id in this directory.'
        });
      }
      sessionId = resumeId;
      resumed = true;
    }

    const session = {
      id: sessionId,
      name: name || `Session ${new Date().toLocaleString()}`,
      // A name a person typed, as opposed to one we derived (folder name,
      // a conversation's clipped title). Only those reach `claude --name`.
      nameIsCustom: customName === true && !!name,
      created: new Date(),
      lastActivity: new Date(),
      active: false,
      workingDir: validWorkingDir,
      // The sidebar space this task belongs to. resolveSpaceId degrades an
      // unknown id to null; from there the working dir's own space (if any)
      // is the natural default.
      spaceId: this.resolveSpaceId(spaceId, ownerId) || this.spaceIdForDir(validWorkingDir, ownerId),
      ownerId,
      planDirs: [], // per-session extra plan directories (additive to global + auto-discovery)
      // Claude has been started under this id before — by us, or (when resuming
      // a conversation from the history list) by whoever recorded it.
      claudeStarted: resumed,
      // A conversation the user explicitly picked. It must never silently fall
      // back to a fresh launch: that would leave the tab looking resumed while
      // holding an empty conversation. See startClaude / claude-bridge.
      resumedConversation: resumed,
      connections: new Set(),
      // Flow control: connections that have asked us to pause the PTY (slow
      // renderer). The PTY stays paused while any connection is in this set.
      pausedConnections: new Set(),
      flowResumeTimer: null,
      outputBuffer: [],
      maxBufferSize: this.maxBufferSize(ownerId)
    };

    this.claudeSessions.set(sessionId, session);
    this.saveSessionsToDisk();

    if (this.dev) {
      console.log(`Created new session: ${sessionId} (${session.name})${resumed ? ' [resuming]' : ''}`);
    }

    res.json({
      success: true,
      sessionId,
      resumed,
      session: {
        id: sessionId,
        name: session.name,
        workingDir: session.workingDir,
        spaceId: session.spaceId || null,
        resumedConversation: resumed
      }
    });
  }

  // GET /api/claude-sessions?dir= — conversations Claude has recorded for a
  // directory, newest first, each flagged with whether a tab already holds it.
  async listClaudeConversations(req, res) {
    const dirParam = ClaudeCodeWebServer.singleQueryValue(req.query.dir);
    if (!dirParam.ok) return res.status(400).json({ error: 'Invalid dir parameter' });

    const ownerId = this.actorOf(req.user);
    let dir = dirParam.value || this.tenant(ownerId).selectedWorkingDir || this.homeFor(req.user);
    const validation = this.validatePath(dir, req.user);
    if (!validation.valid) return res.status(403).json({ error: validation.error });
    dir = validation.path;

    const conversations = await claudeHistory.listConversations(dir, { limit: 50, root: this.projectsDirFor(ownerId) });
    res.json({
      dir,
      // A conversation another user's tab holds is just as taken, but it is
      // not a tab of ours to switch to. (With a Claude directory per user this
      // only happens for an id both happen to have — kept as the backstop.)
      conversations: conversations.map((c) => {
        const holder = this.claudeSessions.get(c.id);
        const inUseByOther = !!holder && (holder.ownerId || null) !== ownerId;
        return { ...c, openInTab: !!holder, ...(inUseByOther ? { inUseByOther: true } : {}) };
      })
    });
  }

  async createAndJoinSession(wsId, name, workingDir, spaceId) {
    const wsInfo = this.webSocketConnections.get(wsId);
    if (!wsInfo) return;
    const ownerId = wsInfo.userId || null;
    const mine = this.tenant(ownerId);

    // Validate working directory if provided
    const wsUser = ownerId ? this.userStore.getUser(ownerId) : null;
    let validWorkingDir = this.homeFor(wsUser);
    if (workingDir) {
      const validation = this.validatePath(workingDir, wsUser);
      if (!validation.valid) {
        this.sendToWebSocket(wsInfo.ws, {
          type: 'error',
          message: 'Cannot create session with working directory outside the allowed area'
        });
        return;
      }
      validWorkingDir = validation.path;
    } else if (mine.selectedWorkingDir) {
      validWorkingDir = mine.selectedWorkingDir;
    }

    // Create new Claude session
    const sessionId = uuidv4();
    const session = {
      id: sessionId,
      name: name || `Session ${new Date().toLocaleString()}`,
      created: new Date(),
      lastActivity: new Date(),
      active: false,
      workingDir: validWorkingDir,
      spaceId: this.resolveSpaceId(spaceId, ownerId) || this.spaceIdForDir(validWorkingDir, ownerId),
      ownerId,
      connections: new Set([wsId]),
      // Flow control: connections that have asked us to pause the PTY.
      pausedConnections: new Set(),
      flowResumeTimer: null,
      outputBuffer: [],
      maxBufferSize: this.maxBufferSize(ownerId)
    };
    
    this.claudeSessions.set(sessionId, session);
    wsInfo.claudeSessionId = sessionId;
    
    // Save sessions after creating new one
    this.saveSessionsToDisk();
    
    this.sendToWebSocket(wsInfo.ws, {
      type: 'session_created',
      sessionId,
      sessionName: session.name,
      workingDir: session.workingDir,
      spaceId: session.spaceId || null
    });
  }

  async joinClaudeSession(wsId, claudeSessionId) {
    const wsInfo = this.webSocketConnections.get(wsId);
    if (!wsInfo) return;

    const session = this.getOwnedSession(wsInfo.userId || null, claudeSessionId);
    if (!session) {
      this.sendToWebSocket(wsInfo.ws, {
        type: 'error',
        message: 'Session not found'
      });
      return;
    }

    // Leave current session if any
    if (wsInfo.claudeSessionId) {
      await this.leaveClaudeSession(wsId);
    }

    // Join new session
    wsInfo.claudeSessionId = claudeSessionId;
    session.connections.add(wsId);
    session.lastActivity = new Date();
    session.lastAccessed = Date.now();

    // Send session info and replay buffer
    this.sendToWebSocket(wsInfo.ws, {
      type: 'session_joined',
      sessionId: claudeSessionId,
      sessionName: session.name,
      workingDir: session.workingDir,
      active: session.active,
      // The process state a joining browser cannot infer from `active` alone:
      // never-started (fresh), hibernated (and why — a manual one must not be
      // auto-resumed by a refresh), for the tab marks and the wake gates.
      claudeStarted: !!session.claudeStarted,
      hibernatedAt: session.hibernatedAt || null,
      hibernatedReason: session.hibernatedReason || null,
      // Replay depth follows the same setting as persistence — it used to be a
      // separate hard-coded 200, which meant raising the persist cap changed
      // nothing the browser could actually show — but bounded by bytes as well,
      // since this message is sent on every reconnect. See replaySlice.
      outputBuffer: this.replaySlice(session.outputBuffer, session.ownerId),
      // The context ring's last value, so a tab opened now shows it at once.
      liveUsage: session.liveUsage || null,
      // The statusbar's starting values: the stored launch options (a choice
      // made while stopped) and Claude's permission mode. model/effort switch
      // to the snapshot's own values on the first ccweb_statusline broadcast.
      model: session.model || null,
      effort: session.effort || null,
      permissionMode: session.permissionMode || 'default'
    });

    // No forced repaint here. v4.6.3 used to nudge the pty down a row and back
    // on every join, because Claude's FULLSCREEN renderer drew its input box and
    // status line at the last rows of the pty and a client joining at a
    // different row count saw nothing there. v4.8.0 forced the classic
    // renderer, which draws that UI inline with the conversation, so the
    // failure the nudge existed for cannot happen — while the nudge itself
    // became the visible bug: the replay draws Claude's UI block, the fake
    // resize makes Claude print a FRESH block below it, and the user gets two
    // input boxes with only the lower one live. Instrumented in the browser:
    // one status bar after the replay, two after the post-resize repaint.
    //
    // A genuine size change still resizes the pty (negotiatePtySize) and still
    // makes Claude reprint below the old block — the same thing a native
    // terminal does, and only when the size really changed.

    if (this.dev) {
      console.log(`WebSocket ${wsId} joined Claude session ${claudeSessionId}`);
    }
  }

  async leaveClaudeSession(wsId) {
    const wsInfo = this.webSocketConnections.get(wsId);
    if (!wsInfo || !wsInfo.claudeSessionId) return;

    const session = this.claudeSessions.get(wsInfo.claudeSessionId);
    if (session) {
      session.connections.delete(wsId);
      this.clearConnectionFlowControl(session, wsId);
      session.lastActivity = new Date();
      // This client no longer constrains the canvas; the ones still attached
      // may now fit something larger.
      delete wsInfo.cols; delete wsInfo.rows;
      await this.negotiatePtySize(session);
    }

    wsInfo.claudeSessionId = null;
    
    this.sendToWebSocket(wsInfo.ws, {
      type: 'session_left'
    });
  }

  // Circuit breaker for the start->exit->restart loop: when Claude keeps dying
  // right after start (e.g. a session id that can neither --resume nor be claimed
  // fresh), stop retrying and surface something actionable.
  startCircuitOpen(session) {
    const fails = session && session._startFails;
    return !!(fails && fails.count >= 3 && (Date.now() - fails.last) < 20000);
  }

  // Send the breaker's explanation and report that the start was refused.
  refuseStart(wsInfo) {
    const alias = (this.aliases && this.aliases.claude) || 'Claude';
    this.sendToWebSocket(wsInfo.ws, {
      type: 'error',
      message: `${alias} keeps exiting immediately, so automatic retries have stopped. This session id may be in use or corrupted — please create a new session.`
    });
    return true;
  }

  // Feed the breaker from a bridge's onExit: a non-zero exit within a few seconds
  // of the start counts as a rapid failure; anything else clears the streak.
  recordStartExit(session, code) {
    if (!session) return;
    const c = (code && typeof code === 'object') ? code.exitCode : code;
    const quick = session._startAt && (Date.now() - session._startAt) < 12000;
    if (c !== 0 && quick) {
      session._startFails = session._startFails || { count: 0, last: 0 };
      session._startFails.count++;
      session._startFails.last = Date.now();
    } else {
      session._startFails = { count: 0, last: 0 };
    }
  }

  async startClaude(wsId, options, cols, rows, uiTheme) {
    // start_claude carries this client's terminal size and is often the ONLY
    // size it ever sends — a client that creates a session and never resizes
    // would otherwise be invisible to the negotiation, and a bigger client
    // joining later would grow the pty past what this one can display.
    this.recordClientSize(wsId, cols, rows);
    const wsInfo = this.webSocketConnections.get(wsId);
    if (!wsInfo) return; // connection already gone — nobody to answer
    if (!wsInfo.claudeSessionId) {
      this.sendToWebSocket(wsInfo.ws, {
        type: 'error',
        message: 'No session joined'
      });
      return;
    }

    const session = this.claudeSessions.get(wsInfo.claudeSessionId);
    if (!session) return;

    if (session.active) {
      this.sendToWebSocket(wsInfo.ws, {
        type: 'error',
        message: 'Claude is already running in this session'
      });
      return;
    }

    // Capture the session ID to avoid closure issues
    const sessionId = wsInfo.claudeSessionId;

    // A start already in flight for this session. session.active is only set
    // after several awaits below, so two views asking at nearly the same moment
    // (a split pane and the tab it came from) both got past the check above and
    // the loser came back as an error overlay. The first start broadcasts
    // claude_started to every client of the session, the second asker included.
    if (session._starting) {
      // Answered with the first start's outcome: claude_started reaches every
      // client of the session; a failure is sent to each one that asked.
      session._startWaiters.add(wsInfo.ws);
      return;
    }

    if (this.startCircuitOpen(session)) return void this.refuseStart(wsInfo);
    session._startAt = Date.now();
    session._starting = true;
    session._startWaiters = new Set([wsInfo.ws]);

    // Per-session secret for the hook relay endpoint. Generated once and reused
    // across resumes so the injected hook command stays valid for the session.
    if (!session.hookToken) session.hookToken = uuidv4();

    try {
      // Only these four come from the browser, and they go FIRST: everything
      // after is the server's. They used to be spread last (`...options`), so
      // a client could replace workingDir (skipping validatePath) or hookScript
      // (a file node would run as the hook). Values are whitelisted by the
      // bridge (ClaudeBridge.launchArgs); this only decides which keys exist.
      const { model, permissionMode, effort, dangerouslySkipPermissions } = options || {};
      // Shown next to the task in the hand-off picker: two sessions in
      // different modes hold each other's messages for approval.
      session.permissionMode = dangerouslySkipPermissions === true ? 'bypass' : (typeof permissionMode === 'string' && permissionMode ? permissionMode.slice(0, 40) : 'default');
      const claudeEnv = this.prepareClaudeFor(session.ownerId || null);
      // A session that last ran on its owner's M3 directory resumes on
      // ~/.claude now; bring its conversation along so --resume still finds it.
      const legacyDir = this.legacyClaudeDirFor(session.ownerId || null);
      if (legacyDir && session.claudeStarted) {
        await claudeHistory.adoptConversation(session.workingDir, this.resumeIdFor(session), {
          from: claudeConfig.projectsDir(legacyDir),
          to: claudeConfig.projectsDir(claudeEnv.claudeConfigDir)
        });
      }
      await this.claudeBridge.startSession(sessionId, {
        ...claudeEnv,
        model, permissionMode, effort, dangerouslySkipPermissions: dangerouslySkipPermissions === true,
        name: session.nameIsCustom ? session.name : '',
        workingDir: session.workingDir,
        // The browser terminal IS the background, so Claude's theme follows the
        // UI's light/dark setting rather than the user's global settings.json.
        uiTheme,
        // Wire the plan hook: Claude's ExitPlanMode PreToolUse event is relayed
        // by bin/cc-hook.js back to /api/hooks/:sessionId and broadcast to the UI.
        hookScript: path.join(__dirname, '..', 'bin', 'cc-hook.js'),
        hookPort: this.port,
        hookToken: session.hookToken,
        // Claude's statusLine snapshot (context window, cost) for the tab's
        // context ring; relayed by bin/cc-statusline.js to the same endpoint.
        statusLineScript: path.join(__dirname, '..', 'bin', 'cc-statusline.js'),
        // The ccweb-companion mod: reports cross-session messages (SendMessage
        // sent / received / held / answered) to the same endpoint, which is
        // what the peer threads drawer shows. Loaded for every session (user
        // 2026-11-11); it only observes and tags threads, never approves.
        companionModDir: path.join(__dirname, '..', 'mods', 'ccweb-companion'),
        // Resume the Claude conversation if this cc-web session has started Claude
        // before (bound to this session id via --session-id). Survives server
        // restarts / dead PTYs instead of starting a brand-new conversation.
        resume: !!session.claudeStarted,
        // ...and resume what Claude is ACTUALLY writing to, which is our own id
        // until a /clear moves it. See resumeIdFor.
        resumeId: this.resumeIdFor(session),
        // A conversation the user picked from the history list must not quietly
        // become a new empty one when --resume fails: the tab would claim to be
        // continuing a conversation it is not. Fail loudly instead.
        allowFreshFallback: !session.resumedConversation,
        // Spawn the PTY at the client's real terminal size so the program uses
        // the full width. Without this it defaults to 80 cols and wide screens
        // show a blank strip on the right. (Falls back to the bridge default.)
        cols, rows,
        onOutput: (data) => {
          // Get the current session again to ensure we have the right reference
          const currentSession = this.claudeSessions.get(sessionId);
          if (!currentSession) return;
          
          currentSession.lastOutputAt = Date.now();
          // Add to buffer
          currentSession.outputBuffer.push(data);
          if (currentSession.outputBuffer.length > currentSession.maxBufferSize) {
            currentSession.outputBuffer.shift();
          }
          
          // Broadcast to all connected clients for THIS specific session
          this.broadcastToSession(sessionId, {
            type: 'output',
            data
          });
        },
        onExit: (code, signal) => {
          const currentSession = this.claudeSessions.get(sessionId);
          if (currentSession) {
            currentSession.active = false;
            this.recordStartExit(currentSession, code);
            // Stopped on purpose by hibernateClaude, which has already told
            // the browsers; an "exited with code 1" would read as a crash.
            // Its notice goes out HERE, once the process is gone: Claude's own
            // exit output ("Resume this session with...") arrives after the
            // kill, and sent earlier the notice landed inside Claude's UI box
            // while that output marked the tab running again.
            if (currentSession.hibernating) {
              currentSession.hibernating = false;
              const notice = currentSession.hibernationNotice;
              currentSession.hibernationNotice = null;
              if (notice) this.broadcastToSession(sessionId, notice);
              return;
            }
          }
          this.broadcastToSession(sessionId, {
            type: 'exit',
            code,
            signal
          });
        },
        onError: (error) => {
          const currentSession = this.claudeSessions.get(sessionId);
          if (currentSession) {
            currentSession.active = false;
          }
          this.broadcastToSession(sessionId, {
            type: 'error',
            message: error.message
          });
        }
      });

      session.active = true;
      session.lastActivity = new Date();
      session.startedAt = Date.now();
      session.hibernating = false;
      session.hibernationNotice = null;
      // A running Claude is none of the dead states a tab can mark.
      session.hibernatedAt = null;
      session.hibernatedReason = null;
      session.awaitingPermission = false;
      // One more running Claude may push the count over the cap; settle it
      // soon, not at the next minute's sweep.
      setTimeout(() => {
        this.sweepHibernation().catch((e) => console.warn('[hibernate] sweep failed:', e.message));
      }, 5000).unref?.();
      if (session.ownerId) this.conversationOwners.record(this.resumeIdFor(session), session.ownerId);
      // Remember that Claude has been started under this session id so future
      // starts (incl. after a server restart) resume the conversation instead of
      // starting fresh. Persist it so the flag survives a restart.
      if (!session.claudeStarted) {
        session.claudeStarted = true;
        this.saveSessionsToDisk();
      }
      this.broadcastToSession(sessionId, {
        type: 'claude_started',
        sessionId: sessionId
      });

    } catch (error) {
      if (this.dev) {
        console.error(`Error starting Claude in session ${wsInfo.claudeSessionId}:`, error);
      }
      const failure = { type: 'error', message: `Failed to start Claude Code: ${error.message}` };
      for (const ws of session._startWaiters || [wsInfo.ws]) this.sendToWebSocket(ws, failure);
    } finally {
      session._starting = false;
      session._startWaiters = null;
    }
  }

  // Close the sockets these logins opened (sign-out, a revoked device, a
  // password change elsewhere).
  closeLoginSockets(loginIds, reason) {
    const ids = new Set(loginIds || []);
    if (!ids.size) return;
    for (const info of this.webSocketConnections.values()) {
      if (info.loginId && ids.has(info.loginId) && info.ws) {
        try { info.ws.close(4001, reason); } catch (_) { /* already closing */ }
      }
    }
  }

  // What `cc-web user disable|passwd` did from outside the process: the
  // store already refuses those logins, but sockets opened with them stay up
  // until someone closes them. Runs with the autosave, so within 30 seconds.
  sweepRevokedAccess() {
    if (!this.authEnabled()) return;
    const owners = new Set();
    for (const info of this.webSocketConnections.values()) {
      if (info.loginId && !this.userStore.isLoginLive(info.loginId) && info.ws) {
        try { info.ws.close(4001, 'Signed out'); } catch (_) { /* already closing */ }
      }
      if (info.userId) owners.add(info.userId);
    }
    for (const s of this.claudeSessions.values()) if (s.ownerId && s.active) owners.add(s.ownerId);
    for (const id of owners) {
      const user = this.userStore.getUser(id);
      if (!user || user.disabled) this.endUserAccess(id, 'Account disabled').catch(() => {});
    }
  }

  // A disabled, deleted or reset account: every socket of theirs closes and
  // every Claude they have running stops. Their sessions stay, as after a
  // restart, so the work is there when they are allowed back.
  async endUserAccess(userId, reason) {
    for (const info of this.webSocketConnections.values()) {
      if (info.userId === userId && info.ws) {
        try { info.ws.close(4001, reason); } catch (_) { /* already closing */ }
      }
    }
    const running = [...this.claudeSessions.values()].filter((s) => (s.ownerId || null) === userId && s.active);
    await Promise.all(running.map((s) => this.stopClaude(s.id).catch(() => {})));
  }

  async stopClaude(claudeSessionId) {
    const session = this.claudeSessions.get(claudeSessionId);
    if (!session || !session.active) return;

    await this.claudeBridge.stopSession(claudeSessionId);
    session.active = false;
    session.lastActivity = new Date();

    this.broadcastToSession(claudeSessionId, {
      type: 'claude_stopped'
    });
  }

  // The open route's body, method-shaped so tests drive it without express.
  async openSpaceFolder(id, user, res) {
    const mine = this.tenant(this.actorOf(user));
    const space = mine.spaces.find((s) => s.id === id);
    if (!space) return res.status(404).json({ error: 'Space not found' });
    const validation = this.validatePath(space.dir, user);
    if (!validation.valid) {
      return res.status(403).json({ error: validation.error, message: '目录不可访问：' + (validation.error || '') });
    }
    const dir = validation.path;
    const platform = process.platform;
    const command = platform === 'darwin' ? 'open'
      : platform === 'win32' ? 'explorer'
        : 'xdg-open';
    const args = platform === 'darwin' ? ['-R', dir]
      : platform === 'win32' ? ['/select,', dir]
        : [dir];
    // Fire-and-forget: array args (no shell), detached, stdio ignored.
    // explorer's exit 1 is a normal handoff (DSH measured), anything else is
    // a 400 with a user-facing message.
    const spawned = await new Promise((resolve) => {
      const spawn = this.__execFileForOpen || require('child_process').execFile;
      spawn(command, args, { detached: true, stdio: 'ignore' }, (err) => {
        const tolerated = !err || (platform === 'win32' && err.code === 1);
        resolve(tolerated ? null : err);
      });
    });
    if (spawned) {
      return res.status(400).json({ error: 'Could not open folder', message: '打开目录失败：' + spawned.message });
    }
    res.json({ success: true });
  }

  // --- Idle hibernation (src/hibernation.js) --------------------------------

  // A running session as the policy sees it. "Viewed" is a client that is
  // attached AND on screen: a background view withdraws its size (detach_size),
  // so a connection with a size is one somebody is looking at.
  hibernationRecord(session, now = Date.now()) {
    const viewed = [...session.connections].some((id) => {
      const info = this.webSocketConnections.get(id);
      return !!(info && info.cols);
    });
    if (viewed) session.lastViewedAt = now;
    return {
      id: session.id,
      viewed,
      awaiting: !!session.awaitingPermission,
      lastOutputAt: session.lastOutputAt,
      lastInputAt: session.lastInputAt,
      lastViewedAt: session.lastViewedAt,
      startedAt: session.startedAt,
    };
  }

  async sweepHibernation() {
    if (this._hibernationSweep) return [];
    this._hibernationSweep = true;
    const stopped = [];
    try {
      const running = [...this.claudeSessions.values()].filter((s) => s.active && !s.hibernating);
      const now = Date.now();
      const picks = hibernation.pickHibernations(running.map((s) => this.hibernationRecord(s, now)), now, this.hibernation);
      if (!picks.length) return stopped;

      const table = await hibernation.readProcessTable();
      for (const pick of picks) {
        const session = this.claudeSessions.get(pick.id);
        if (!session || !session.active || session.hibernating) continue;
        // The process query took a while: look again before acting, so a click
        // or a keystroke in the meantime keeps the Claude.
        const again = hibernation.pickHibernations(
          running.filter((s) => s.active).map((s) => this.hibernationRecord(s)), Date.now(), this.hibernation);
        if (!again.some((p) => p.id === pick.id)) continue;
        const bridged = this.claudeBridge.sessions && this.claudeBridge.sessions.get(session.id);
        const pid = bridged && bridged.process && bridged.process.pid;
        if (hibernation.isBusy(table, pid, this.hibernation.startupGraceMs)) continue;
        await this.hibernateClaude(session, pick);
        stopped.push(pick);
      }
    } finally {
      this._hibernationSweep = false;
    }
    return stopped;
  }

  async hibernateClaude(session, pick) {
    const minutes = Math.round((pick.idleMs || 0) / 60000);
    session.hibernating = true;
    session.hibernatedAt = Date.now();
    // Why it was put to sleep — the browser gates the auto-resume paths on
    // 'manual' (a manual hibernate truly sleeps), so the reason must survive
    // in memory for a page refresh to see. Cleared on the next start.
    session.hibernatedReason = pick.reason;
    // Sent by onExit once the process has gone (see there); the timer is the
    // fallback for an exit that never reports.
    session.hibernationNotice = {
      type: 'claude_hibernated',
      sessionId: session.id,
      reason: pick.reason,
      idleMinutes: minutes,
    };
    await this.claudeBridge.stopSession(session.id);
    session.active = false;
    session.lastActivity = new Date();
    console.log(`[hibernate] ${session.id} "${session.name}" stopped (${pick.reason}, idle ${minutes} min)`);
    setTimeout(() => {
      const notice = session.hibernationNotice;
      if (!notice) return;
      session.hibernationNotice = null;
      session.hibernating = false;
      this.broadcastToSession(session.id, notice);
    }, 10000).unref?.();
  }

  sendToWebSocket(ws, data) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(data));
    }
  }

  // Apply a pause/resume request from one connection. The PTY stays paused as
  // long as ANY connection is paused (the slowest renderer drives the pace), so
  // a fast client isn't throttled by a slow one and vice versa.
  handleFlowControl(session, wsId, wantPause) {
    if (!session.pausedConnections) session.pausedConnections = new Set();
    const wasPaused = session.pausedConnections.size > 0;
    if (wantPause) {
      session.pausedConnections.add(wsId);
    } else {
      session.pausedConnections.delete(wsId);
    }
    const shouldPause = session.pausedConnections.size > 0;
    if (shouldPause && !wasPaused) {
      this.pauseSessionPty(session);
      // Safety valve: never stay paused forever (e.g. a client that paused then
      // vanished). Force-resume after 5s; a still-backed-up client re-pauses.
      if (session.flowResumeTimer) clearTimeout(session.flowResumeTimer);
      session.flowResumeTimer = setTimeout(() => {
        session.flowResumeTimer = null;
        session.pausedConnections.clear();
        this.resumeSessionPty(session);
      }, 5000);
    } else if (!shouldPause && wasPaused) {
      if (session.flowResumeTimer) { clearTimeout(session.flowResumeTimer); session.flowResumeTimer = null; }
      this.resumeSessionPty(session);
    }
  }

  pauseSessionPty(session) {
    if (!session || !session.active) return;
    try { this.claudeBridge.pause(session.id); } catch (_) {}
  }

  resumeSessionPty(session) {
    if (!session) return;
    try { this.claudeBridge.resume(session.id); } catch (_) {}
  }

  // Remove a connection from a session's flow-control set and resume the PTY if
  // no one else is holding it paused. Called when a connection leaves/closes so
  // a disconnect can't leave the PTY stuck paused.
  clearConnectionFlowControl(session, wsId) {
    if (!session || !session.pausedConnections) return;
    if (session.pausedConnections.delete(wsId) && session.pausedConnections.size === 0) {
      if (session.flowResumeTimer) { clearTimeout(session.flowResumeTimer); session.flowResumeTimer = null; }
      this.resumeSessionPty(session);
    }
  }

  // Handle a Claude Code hook relay POST (from bin/cc-hook.js). Loopback-only,
  // authenticated with the session's own hookToken, then rebroadcast to the
  // session's browsers as a `hook_event`. Extracted from the route so it is
  // unit-testable with mock req/res, without binding a socket.
  // The part of a statusLine snapshot the browser shows, as plain numbers.
  // Measured on 2.1.304: context_window.used_percentage is an integer and
  // context_window_size is the model's real window (1M on Opus 5.5); cost is
  // what Claude prices the session at, which for a subscription is the API
  // equivalent, not a bill. Anything missing stays null rather than 0, so the
  // ring can tell "unknown" from "empty". Null for a snapshot with no numbers.
  static liveUsageFrom(event) {
    const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const cw = (event && typeof event.context_window === 'object' && event.context_window) || {};
    const cur = (cw.current_usage && typeof cw.current_usage === 'object') ? cw.current_usage : null;
    const cost = (event && typeof event.cost === 'object' && event.cost) || {};
    const limits = (event && typeof event.rate_limits === 'object' && event.rate_limits) || {};
    const ctxUsed = cur
      ? ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']
        .reduce((sum, k) => sum + (num(cur[k]) || 0), 0)
      : null;
    const usage = {
      ctxPct: num(cw.used_percentage),
      ctxUsed,
      ctxSize: num(cw.context_window_size),
      costUsd: num(cost.total_cost_usd),
      durationMs: num(cost.total_duration_ms),
      linesAdded: num(cost.total_lines_added),
      linesRemoved: num(cost.total_lines_removed),
      model: (event.model && typeof event.model.display_name === 'string') ? event.model.display_name.slice(0, 60) : null,
      // Session statusbar sync: Claude's own idea of the model and effort, so a
      // switch typed into the terminal (/model, /effort) comes back to every
      // browser. model.id ("claude-opus-5-5") maps to a launch alias more
      // reliably than display_name ("Opus 5.5"); effort is whitelisted against
      // the same list --effort takes (claude-bridge). prompt_cache.warm
      // (documented 2.1.251+) predicts the /model warm-cache confirm dialog.
      modelId: (event.model && typeof event.model.id === 'string') ? event.model.id.slice(0, 100) : null,
      effort: (event.effort && ClaudeBridge.EFFORTS.includes(event.effort.level)) ? event.effort.level : null,
      promptCacheWarm: (event.prompt_cache && typeof event.prompt_cache.warm === 'boolean') ? event.prompt_cache.warm : null,
      fiveHourPct: num(limits.five_hour && limits.five_hour.used_percentage),
      sevenDayPct: num(limits.seven_day && limits.seven_day.used_percentage),
      at: Date.now()
    };
    if (usage.ctxPct === null && usage.ctxUsed === null && usage.costUsd === null) return null;
    return usage;
  }

  handleHookEvent(req, res) {
    const remote = (req.socket && req.socket.remoteAddress) || '';
    const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    if (!isLoopback) return res.status(403).json({ error: 'Forbidden' });

    const sessionId = req.params.sessionId;
    const session = this.claudeSessions.get(sessionId);
    if (!session || !session.hookToken) return res.status(404).json({ error: 'Unknown session' });
    if (req.headers.authorization !== `Bearer ${session.hookToken}`) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const event = req.body || {};

    // ccweb-companion mod: a Bash call wanting the web dialog's answer. Hold the
    // mod's POST open (this is its whole point) until the browser answers via
    // /api/hooks/:sessionId/answer, or 120 s pass — then allow-through, so a
    // sleeping browser degrades to the terminal flow, never a lost command.
    if (event.hook_event_name === 'ccweb_permission_request') {
      const callId = String(event.call_id || '');
      if (!callId) return res.json({ decision: 'allow-through' });
      this.broadcastToSession(sessionId, {
        type: 'hook_event',
        sessionId,
        event: 'ccweb_permission_request',
        call_id: callId,
        tool_name: event.tool,
        tool_input: { command: event.command }
      });
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.pendingPermissionRequests.delete(`${sessionId}:${callId}`);
          resolve(res.json({ decision: 'allow-through' }));
        }, 120000);
        this.pendingPermissionRequests.set(`${sessionId}:${callId}`, {
          resolve: (decision) => {
            clearTimeout(timer);
            resolve(res.json({ decision }));
          }
        });
      });
    }

    // The ccweb-companion mod's cross-session message reports. ccweb_peer_send
    // is answered with the thread id the mod tags the message with.
    if (typeof event.hook_event_name === 'string' && event.hook_event_name.startsWith('ccweb_peer_')) {
      try {
        return res.json(this.handlePeerEvent(session, event));
      } catch (error) {
        console.error('Peer thread report failed:', error.message);
        return res.json({ ok: false });
      }
    }

    // Claude's statusLine snapshot, relayed by bin/cc-statusline.js. Kept on the
    // session (and persisted) for the context ring; broadcast only when it
    // changed, since Claude also calls it on start with nothing new.
    if (event.hook_event_name === 'ccweb_statusline') {
      const usage = ClaudeCodeWebServer.liveUsageFrom(event);
      if (!usage) return res.json({ ok: true });
      const before = session.liveUsage ? JSON.stringify({ ...session.liveUsage, at: 0 }) : '';
      session.liveUsage = usage;
      if (before !== JSON.stringify({ ...usage, at: 0 })) {
        this.broadcastToSession(sessionId, { type: 'hook_event', sessionId, event: 'ccweb_statusline', usage });
      }
      return res.json({ ok: true });
    }

    const message = {
      type: 'hook_event',
      sessionId,
      event: event.hook_event_name,
      tool_name: event.tool_name,
      tool_input: event.tool_input
    };
    if (event.hook_event_name === 'Notification') {
      message.notification_type = event.notification_type;
      message.message = event.message;
      // A Claude waiting for a person to answer is never hibernated.
      if (event.notification_type === 'permission_prompt') session.awaitingPermission = true;
    }
    if (event.hook_event_name === 'Stop') {
      session.awaitingPermission = false;
      // A peer task this session was working on is done for now.
      for (const t of this.tenant(session.ownerId || null).peerThreads.stopped(session.id)) this.broadcastPeerThread(session.ownerId || null, t);
    }
    if (event.hook_event_name === 'Stop' && typeof event.last_assistant_message === 'string') {
      // Every turn ends with one; only the opening is needed (a notification
      // body), so a long answer is not broadcast whole.
      message.last_assistant_message = event.last_assistant_message.slice(0, 300);
    }
    if (event.hook_event_name === 'SessionStart') {
      // Only persist when it actually moved: Claude fires SessionStart on every
      // start, and the common case reports back the id we asked for.
      if (this.recordClaudeSessionStart(session, event)) this.saveSessionsToDisk();
      message.claudeSessionId = session.claudeConversationId;
      message.source = event.source;
    }
    this.broadcastToSession(sessionId, message);
    res.json({ ok: true });
  }

  // --- Peer threads (cross-session messages) ---------------------------------
  // Reports from the ccweb-companion mod, one per step of a SendMessage hand-off.
  // Only the reporting session's owner's threads are touched, and a target is
  // looked up among that owner's sessions only.
  handlePeerEvent(session, event) {
    const ownerId = session.ownerId || null;
    const store = this.tenant(ownerId).peerThreads;
    const name = event.hook_event_name;
    const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
    const threadId = str(event.threadId, 40);
    if (this.dev) {
      console.log(`[peer] ${session.id} ${name} ${JSON.stringify({ ...event, text: undefined, head: str(event.text, 400) })}`);
    }
    let touched = [];
    let answer = { ok: true };
    if (name === 'ccweb_peer_send') {
      const toName = str(event.to, 300);
      const target = this.peerTargetByName(ownerId, toName, session.id);
      const { thread, isReply } = store.beginSend({
        fromSessionId: session.id, fromName: session.name || null,
        toName, toSessionId: target ? target.id : null, text: str(event.text, 20000),
      });
      touched = [thread];
      answer = { ok: true, threadId: thread.id, isReply };
    } else if (name === 'ccweb_peer_sent') {
      touched = [store.sent(threadId, { isDelivered: event.isDelivered === true, reason: str(event.reason, 500) })];
    } else if (name === 'ccweb_peer_msgid') {
      const msgId = str(event.msgId, 36).toLowerCase();
      if (/^[0-9a-f-]{36}$/.test(msgId)) touched = [store.pairMsgId(threadId, msgId, event.notifyWhenIdle === true)];
    } else if (name === 'ccweb_peer_notice') {
      const msgId = str(event.msgId, 36).toLowerCase();
      touched = [store.notice(session.id, { msgId: /^[0-9a-f-]{36}$/.test(msgId) ? msgId : null, text: str(event.text, 2000) })];
    } else if (name === 'ccweb_peer_receive') {
      const text = str(event.text, 20000);
      // The engine's wrapper, when the mod sees it: who sent it, and the
      // address a reply goes to.
      const fromAddress = (text.match(/<cross-session-message[^>]*\sfrom="([^"]{1,300})"/) || [])[1] || null;
      const fromName = (text.match(/<cross-session-message[^>]*\sfrom-name="([^"]{1,300})"/) || [])[1] || null;
      const body = text.replace(/^\s*<cross-session-message[^>]*>\s*/, '').replace(/\s*<\/cross-session-message>\s*$/, '');
      touched = [store.received(session.id, { threadId: threadId || null, text: body, toName: session.name || null, fromAddress, fromName })];
    } else if (name === 'ccweb_peer_processing') {
      touched = [store.processing(session.id)];
    }
    for (const t of touched) if (t) this.broadcastPeerThread(ownerId, t);
    return answer;
  }

  // The owner's one session carrying exactly this name, else null (none or
  // several: the thread then waits for the receiver to report itself).
  peerTargetByName(ownerId, name, exceptId) {
    if (!name) return null;
    const hits = this.ownedSessions(ownerId).filter((s) => s.id !== exceptId && s.name === name);
    return hits.length === 1 ? hits[0] : null;
  }

  // Every socket the owner has open, whichever task it shows: a hand-off's
  // status matters on the sender's tab even when the page sits on another one.
  broadcastPeerThread(ownerId, thread) {
    const data = { type: 'hook_event', event: 'ccweb_peer_thread', thread };
    for (const info of this.webSocketConnections.values()) {
      if ((info.userId || null) === (ownerId || null) && info.ws && info.ws.readyState === WebSocket.OPEN) {
        this.sendToWebSocket(info.ws, { ...data, sessionId: info.claudeSessionId || null });
      }
    }
  }

  // GET /api/peer-threads[?sessionId=] — the caller's own threads, newest first.
  listPeerThreads(req, res) {
    const ownerId = this.actorOf(req.user);
    const q = ClaudeCodeWebServer.singleQueryValue(req.query.sessionId);
    if (!q.ok) return res.status(400).json({ error: 'sessionId must be a single value' });
    const sessionId = q.value || null;
    if (sessionId && !this.getOwnedSession(ownerId, sessionId)) return res.status(404).json({ error: 'Session not found' });
    res.json({ threads: this.tenant(ownerId).peerThreads.list(sessionId || null).slice(0, 100) });
  }

  // The browser pressed a button on a ccweb_permission_request card. Resolve the
  // held mod POST; unknown/expired callIds answer plainly so the client can't tell.
  answerPermissionRequest(req, res) {
    const sessionId = req.params.sessionId;
    if (!this.getOwnedSession(this.actorOf(req.user), sessionId)) return res.status(404).json({ error: 'Unknown session' });
    const { call_id: callId, decision } = req.body || {};
    if (!callId || (decision !== 'allow' && decision !== 'deny')) {
      return res.status(400).json({ error: 'call_id and decision (allow|deny) required' });
    }
    const key = `${sessionId}:${callId}`;
    const pending = this.pendingPermissionRequests.get(key);
    if (!pending) return res.json({ ok: false, error: 'no such pending request (timeout?)' });
    this.pendingPermissionRequests.delete(key);
    pending.resolve(decision);
    res.json({ ok: true });
  }

  // Record the conversation id Claude reports at SessionStart. Returns true when
  // it changed, which is the only case worth a disk write.
  // Claude sends `session_id`; nothing else in the payload is trusted here.
  recordClaudeSessionStart(session, event) {
    const real = event && event.session_id;
    if (!real || !claudeHistory.UUID.test(String(real))) return false;
    if (session.claudeConversationId === real) return false;
    session.claudeConversationId = real;
    if (session.ownerId) this.conversationOwners.record(real, session.ownerId);
    return true;
  }

  // Which Claude conversation a (re)start should re-attach to.
  //
  // cc-web mints the id and binds it with `--session-id`, so for most of a
  // session's life this IS the session id. They part company the moment Claude
  // starts a transcript of its own — `/clear` does exactly that — and from then
  // on resuming our own id would bring back the conversation from before the
  // clear. The SessionStart hook tells us where Claude went; this is where that
  // knowledge is spent. Re-validated rather than trusted: the value round-trips
  // through a session file on disk and is about to become a CLI argument.
  resumeIdFor(session) {
    if (!session) return null;
    const real = session.claudeConversationId;
    return (real && claudeHistory.UUID.test(String(real))) ? real : session.id;
  }

  // The session, if any, that is already writing to conversation `convId` —
  // either because it was created under that id or because Claude moved it
  // there. Keeps "one conversation, one tab" true across a /clear: the forked
  // conversation shows up in the history list like any other, and opening it
  // would put a second Claude on a transcript a live tab already owns.
  sessionHoldingConversation(convId) {
    if (this.claudeSessions.has(convId)) return convId;
    for (const [id, session] of this.claudeSessions) {
      if (session && session.claudeConversationId === convId) return id;
    }
    return null;
  }

  // Serve a plan markdown file for GET /api/plan. Extracted so it is unit-testable
  // with mock req/res. Security: query/path token auth (still required), and a
  // strict allow-list — the resolved real path must be a `.md` under EITHER a
  // `.claude/plans/` directory inside an auto root (base folder / active session
  // working dir) OR a configured plan dir. realpath() resolves symlinks so links
  // can't escape.
  servePlanFile(req, res) {
    // Token and path come from either the query (`?path=&token=`) or the
    // plugin-friendly path form (`/api/plan/:token/:file`). Express has already
    // decoded the path params.
    const params = req.params || {};
    if (this.authEnabled()) {
      const token = params.token !== undefined ? params.token : req.query.token;
      if (!this.cookieLogin(req)) {
        const check = this.checkToken(req, token);
        if (check === 'blocked') return res.status(429).json({ error: 'Too many attempts' });
        if (check !== 'ok') return res.status(401).json({ error: 'Unauthorized' });
      }
    }

    let raw = params.file !== undefined ? params.file : req.query.path;
    if (typeof raw !== 'string' || raw.length === 0 || raw.indexOf('\0') !== -1) {
      return res.status(404).json({ error: 'Not found' });
    }
    // Claude prints home-relative plan paths with a leading ~ (e.g.
    // ~/proj/.claude/plans/x.md), so the clickable link carries that ~. Expand it
    // to an absolute path here; otherwise it's treated as relative and joined
    // under the roots as `<root>/~/...`, which never exists (404).
    if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~' + path.sep)) {
      raw = path.join(os.homedir(), raw.slice(1));
    }

    // Allowed roots are the UNION of two sets (additive, not override):
    //  • auto roots — the base folder plus session working dir(s); a file here
    //    must also sit under a `.claude/plans/` segment (so we serve the current
    //    project's plans automatically without serving arbitrary md).
    //  • plan dirs — the global `this.planDirs` (--plans-dir / runtime) plus, when
    //    the request names a session, that session's own `planDirs` — any `.md`
    //    under them, no segment requirement.
    // The `/api/plan/:token/:session/:file` route scopes to one session (its
    // workingDir + its planDirs). The 2-segment route (or `-`) has no session, so
    // it falls back to every active session's workingDir (global planDirs only).
    // Only the caller's own sessions count, scoped or not.
    const ownerId = this.navActor(req);
    const scoped = params.session && params.session !== '-'
      ? this.getOwnedSession(ownerId, params.session)
      : null;
    const autoRoots = [this.baseFolder];
    const planDirsForReq = this.planDirs.slice();
    if (scoped) {
      if (scoped.workingDir) autoRoots.push(scoped.workingDir);
      if (Array.isArray(scoped.planDirs)) planDirsForReq.push(...scoped.planDirs);
    } else {
      for (const s of this.ownedSessions(ownerId)) {
        if (s && s.workingDir) autoRoots.push(s.workingDir);
      }
    }
    const realAutoRoots = [];
    for (const r of autoRoots) {
      try { realAutoRoots.push(fs.realpathSync(r)); } catch (_) { /* skip unreadable root */ }
    }
    const realPlanDirs = [];
    for (const r of planDirsForReq) {
      try { realPlanDirs.push(fs.realpathSync(r)); } catch (_) { /* skip */ }
    }
    const under = (real, roots) => roots.some((rr) => real === rr || real.startsWith(rr + path.sep));

    const PLANS_SEGMENT = `${path.sep}.claude${path.sep}plans${path.sep}`;
    // Relative paths are resolved against every candidate root.
    const candidates = path.isAbsolute(raw)
      ? [raw]
      : [...autoRoots, ...planDirsForReq].map((r) => path.join(r, raw));
    for (const cand of candidates) {
      try {
        const real = fs.realpathSync(cand);
        if (!real.endsWith('.md')) continue;
        const inPlanDir = under(real, realPlanDirs);
        const inAutoRoot = under(real, realAutoRoots) && real.indexOf(PLANS_SEGMENT) !== -1;
        if (!inPlanDir && !inAutoRoot) continue;
        const stat = fs.statSync(real);
        if (!stat.isFile() || stat.size > 2 * 1024 * 1024) continue;
        // text/plain (not text/markdown): Chrome has no native markdown viewer,
        // so text/markdown gets downloaded rather than rendered as a page —
        // browser Markdown extensions can only transform a rendered text page.
        return this.sendInlineFile(res, real, 'text/plain; charset=utf-8', fs.readFileSync(real));
      } catch (_) { /* try the next candidate */ }
    }
    return res.status(404).json({ error: 'Not found' });
  }

  // Shared inline-file response for the plan/file endpoints. Sets the safe header
  // set once: nosniff (no MIME sniffing), no-referrer (the token rides these URLs,
  // so never leak it via Referer), no-cache, and an RFC 5987 filename* so non-ASCII
  // (e.g. Chinese) names don't throw in setHeader (a raw non-latin1 value throws).
  sendInlineFile(res, realPath, contentType, content) {
    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(path.basename(realPath))}`);
    return res.send(content);
  }

  // GET /api/fs/list?path=&hidden= — directory listing (files + folders) for the
  // read-only file explorer. Folders first, then files, each with size/mtime.
  // Scope matches the folder browser: any path the user's account can read (this
  // is a local, auth-protected, single-user tool).
  // Run git work one job at a time.
  //
  // Every git operation here forks a process — a status scan forks one per repo,
  // a pull forks one and can sit there for a minute. Letting a browser fire
  // those in parallel multiplies the fork count across a server that shares its
  // single thread with live terminals. A failing job must not wedge the queue,
  // hence the same handler on both settle paths.
  queueGitJob(job) {
    const next = (this.gitJobChain || Promise.resolve()).then(job, job);
    this.gitJobChain = next.catch(() => {});
    return next;
  }

  runStatusScan(repos) {
    return this.queueGitJob(() => gitBranches.attachStatus(repos));
  }

  static isRepoSegment(name) {
    return typeof name === 'string' && !!name && !name.includes('/') && !name.includes('\\') && name !== '..';
  }

  // Parent directory + one repo name → { repoPath }, or { status, body } saying
  // why not. Every write in the branch panel goes through this.
  resolveRepoTarget(raw, name, user) {
    if (typeof raw !== 'string' || !raw) {
      return { status: 400, body: { error: 'path is required' } };
    }
    if (name !== undefined && !ClaudeCodeWebServer.isRepoSegment(name)) {
      return { status: 400, body: { error: 'name must be a single path segment' } };
    }
    // '.' is how the scan reports "the directory itself is the repository".
    const target = (!name || name === '.') ? raw : path.join(raw, name);
    const validation = this.validatePath(target, user);
    if (!validation.valid) {
      return { status: 403, body: { error: validation.error, message: 'Access to this directory is not allowed', reason: 'forbidden' } };
    }
    // Second gate, and the important one: these endpoints execute a write. A
    // path that is not a repository is refused before git is invoked at all.
    if (!gitBranches.readHead(validation.path)) {
      return { status: 400, body: { error: 'Not a git repository', reason: 'not-a-repo' } };
    }
    return { repoPath: validation.path };
  }

  // The `names` of a multi-repo request: 1..MAX_REPOS single path segments.
  static repoNames(body) {
    const names = body && body.names;
    if (!Array.isArray(names) || !names.length || names.length > gitBranches.MAX_REPOS) return null;
    if (!names.every((n) => ClaudeCodeWebServer.isRepoSegment(n))) return null;
    return [...new Set(names)];
  }

  // POST /api/git/refs { path, names[] }
  // Each repo's local branches, plus the remote-only ones a switch could track.
  async listRepoRefs(req, res) {
    const body = req.body || {};
    if (typeof body.path !== 'string' || !body.path) return res.status(400).json({ error: 'path is required' });
    const names = ClaudeCodeWebServer.repoNames(body);
    if (!names) return res.status(400).json({ error: `names must be 1-${gitBranches.MAX_REPOS} single path segments` });
    const repos = {};
    await this.queueGitJob(async () => {
      for (const name of names) {
        const target = this.resolveRepoTarget(body.path, name, req.user);
        repos[name] = target.repoPath
          ? ((await gitBranches.listRefs(target.repoPath)) || { error: 'failed' })
          : { error: target.body.reason || 'failed' };
      }
    });
    res.json({ repos });
  }

  // POST /api/git/{switch,create,rename} { path, names[], branch[, checkout] }
  //
  // One repo after another inside a single queued job, each with its own
  // result, so one refusal never stops the rest. The branch name is checked
  // once up front: a bad name is the caller's mistake, not a per-repo outcome.
  async branchOp(req, res, op) {
    const body = req.body || {};
    if (typeof body.path !== 'string' || !body.path) return res.status(400).json({ error: 'path is required' });
    const names = ClaudeCodeWebServer.repoNames(body);
    if (!names) return res.status(400).json({ error: `names must be 1-${gitBranches.MAX_REPOS} single path segments` });
    if (!(await gitBranches.isValidBranchName(body.branch))) {
      return res.status(400).json({ error: 'invalid branch name', reason: 'invalid-name' });
    }
    const run = {
      switch: (p) => gitBranches.switchBranch(p, body.branch),
      create: (p) => gitBranches.createBranch(p, body.branch, { checkout: body.checkout !== false }),
      rename: (p) => gitBranches.renameBranch(p, body.branch),
    }[op];
    try {
      const results = await this.queueGitJob(async () => {
        const out = [];
        for (const name of names) {
          const target = this.resolveRepoTarget(body.path, name, req.user);
          out.push(target.repoPath
            ? { name, ...(await run(target.repoPath)) }
            : { name, ok: false, reason: target.body.reason || 'failed', message: target.body.error });
        }
        return out;
      });
      res.json({ results });
    } catch (error) {
      res.status(500).json({ error: 'failed', message: gitBranches.redactCredentials(error.message) });
    }
  }

  // POST /api/git/pull { path, name }
  //
  // Takes the parent directory plus a repo NAME rather than a full path,
  // because listBranches deliberately strips absolute paths out of its
  // response — the client renders names and has no business holding the
  // filesystem layout. `name` is one path segment, checked as such, so
  // rejoining cannot climb anywhere.
  async pullRepo(req, res) {
    const target = this.resolveRepoTarget(req.body && req.body.path, req.body && req.body.name, req.user);
    if (!target.repoPath) return res.status(target.status).json(target.body);
    try {
      const result = await this.queueGitJob(() => gitBranches.pullRepo(target.repoPath));
      res.json(result);
    } catch (error) {
      res.status(500).json({ ok: false, reason: 'failed', message: gitBranches.redactCredentials(error.message) });
    }
  }

  // POST /api/git/fetch { path, names[] }
  //
  // `git fetch origin --prune` in each named repo: refreshes the remote-tracking
  // refs so the behind counts and the remote branch list are current. It moves
  // no branch and touches no working tree. One queued job, a few repos at a
  // time inside it, one result per repo.
  async fetchRepos(req, res) {
    const body = req.body || {};
    if (typeof body.path !== 'string' || !body.path) return res.status(400).json({ error: 'path is required' });
    const names = ClaudeCodeWebServer.repoNames(body);
    if (!names) return res.status(400).json({ error: `names must be 1-${gitBranches.MAX_REPOS} single path segments` });
    try {
      const results = await this.queueGitJob(async () => {
        const targets = names.map((name) => ({ name, target: this.resolveRepoTarget(body.path, name, req.user) }));
        const ok = targets.filter((t) => t.target.repoPath);
        const fetched = await gitBranches.fetchRepos(ok.map((t) => t.target.repoPath));
        const byName = new Map(ok.map((t, i) => [t.name, fetched[i]]));
        return targets.map(({ name, target }) => (target.repoPath
          ? { name, ...byName.get(name) }
          : { name, ok: false, reason: target.body.reason || 'failed', message: target.body.error }));
      });
      res.json({ results });
    } catch (error) {
      res.status(500).json({ error: 'failed', message: gitBranches.redactCredentials(error.message) });
    }
  }

  // ── Git IDE reads: single-repo depth for the IDE panel ───────────────────
  //
  // Shared plumbing for the five /api/git/ide/* routes. `path` names the
  // repository itself (an absolute path the branches panel already scanned),
  // so resolveRepoTarget needs no repo-name segment; its validatePath +
  // must-be-a-repo gates answer access-control and "not a repo" before any git
  // fork happens. The read itself runs in the git job queue like every other
  // fork, and param/git errors come back as 400 with the module's wording — a
  // bad ref or a missing commit is a filter typo on the caller's side, not a
  // server fault, and the panel shows the message inline.
  resolveGitIdeRepo(req, res) {
    const raw = ClaudeCodeWebServer.singleQueryValue(req.query.path);
    if (!raw.ok) {
      res.status(400).json({ error: 'path must be a single value' });
      return null;
    }
    if (!raw.value) {
      res.status(400).json({ error: 'path is required' });
      return null;
    }
    const target = this.resolveRepoTarget(raw.value, undefined, req.user);
    if (target.repoPath) return target.repoPath;
    res.status(target.status).json(target.body);
    return null;
  }

  async gitIdeRead(req, res, invalid, fn) {
    const repoPath = this.resolveGitIdeRepo(req, res);
    if (!repoPath) return;
    if (invalid) return res.status(400).json({ error: invalid });
    let result;
    try {
      result = await this.queueGitJob(() => fn(repoPath));
    } catch (error) {
      return res.status(500).json({ error: 'failed', message: gitBranches.redactCredentials(error.message) });
    }
    if (!result || result.error !== undefined) {
      return res.status(400).json({ error: (result && result.error) || 'failed' });
    }
    res.json(result);
  }

  async gitIdeSummary(req, res) {
    return this.gitIdeRead(req, res, null, (p) => gitIde.summary(p));
  }

  async gitIdeRefs(req, res) {
    return this.gitIdeRead(req, res, null, (p) => gitIde.refs(p));
  }

  async gitIdeLog(req, res) {
    const q = ClaudeCodeWebServer.queryObject(req.query, ['scope', 'text', 'author', 'file', 'offset', 'limit']);
    return this.gitIdeRead(req, res, q.invalid, (p) => gitIde.log(p, q));
  }

  async gitIdeCommit(req, res) {
    const q = ClaudeCodeWebServer.queryObject(req.query, ['sha']);
    return this.gitIdeRead(req, res, q.invalid, (p) => gitIde.commitDetail(p, q.sha));
  }

  async gitIdeDiff(req, res) {
    const q = ClaudeCodeWebServer.queryObject(req.query, ['commit', 'file']);
    return this.gitIdeRead(req, res, q.invalid, (p) => gitIde.diff(p, q.commit, q.file));
  }

  // ── push gate (phase E) ──────────────────────────────────────────────────
  // The flag lives in <dataDir>/git-ide-push.json, read at startup and on
  // every flip; default off; flipping and pushing are admin/token-only. A
  // regular user can still SEE the state (the panel greys the entry on it).
  readGitIdePushFlag() {
    try {
      return !!JSON.parse(fs.readFileSync(path.join(this.sessionStore.storageDir, 'git-ide-push.json'), 'utf8')).enabled;
    } catch (_) { return false; }
  }

  gitIdePushState(req, res) {
    res.json({
      enabled: this.gitIdePushEnabled,
      canSet: !this.authEnabled() || !req.user || req.user.role === 'admin'
    });
  }

  async gitIdePushToggle(req, res) {
    if (this.authEnabled() && req.user && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'admins only' });
    }
    const enabled = !!(req.body || {}).enabled;
    const target = path.join(this.sessionStore.storageDir, 'git-ide-push.json');
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      const tmp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ enabled }, null, 2));
      fs.renameSync(tmp, target);
    } catch (error) {
      return res.status(500).json({ error: 'could not persist the setting', message: error.message });
    }
    this.gitIdePushEnabled = enabled;
    res.json({ enabled });
  }

  async gitIdePush(req, res) {
    if (!this.gitIdePushEnabled) {
      return res.status(403).json({ error: 'push is disabled for this server (Settings → Git IDE)' });
    }
    if (this.authEnabled() && req.user && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'admins only' });
    }
    const repoPath = this.resolveGitIdeRepo({ query: { path: (req.body || {}).path } }, res);
    if (!repoPath) return;
    let result;
    try {
      result = await this.queueGitJob(() => gitIde.pushUpstream(repoPath));
    } catch (error) {
      return res.status(500).json({ error: 'failed', message: gitBranches.redactCredentials(error.message) });
    }
    if (!result || result.error !== undefined) {
      return res.status(400).json({ error: (result && result.error) || 'push failed' });
    }
    res.json(result);
  }

  // Writes share the read resolver's gates (validatePath + must-be-a-repo)
  // and add the body validation inside the module. Same queue, so a write
  // never runs beside a pull or another write. The per-user undo ledger rides
  // along for the two operations that record one.
  async gitIdeWrite(req, res, op) {
    const repoPath = this.resolveGitIdeRepo({ query: { path: (req.body || {}).path } }, res);
    if (!repoPath) return;
    const body = req.body || {};
    const undoStore = this.tenant(req.user ? req.user.id : null).gitIdeUndo;
    let result;
    try {
      result = await this.queueGitJob(() => {
        switch (op) {
          case 'stage': return gitIde.stageFiles(repoPath, body.files);
          case 'unstage': return gitIde.unstageFiles(repoPath, body.files);
          case 'discard': return gitIde.discardFiles(repoPath, body.files);
          case 'commit': return gitIde.commit(repoPath, body.message, !!body.amend);
          case 'checkout': return gitIde.checkoutRef(repoPath, body.ref);
          case 'branch': return gitIde.createBranch(repoPath, body.name, body);
          case 'tag': return gitIde.createTag(repoPath, body.name, body.sha);
          case 'delete-branch': return gitIde.deleteBranch(repoPath, body.name, undoStore);
          case 'cherry-pick': return gitIde.cherryPick(repoPath, body.sha);
          case 'revert': return gitIde.revertCommit(repoPath, body.sha);
          case 'reset': return gitIde.resetTo(repoPath, body.sha, body.mode, undoStore);
          case 'merge': return gitIde.mergeBranch(repoPath, body.name, body.mode);
          case 'rebase': return gitIde.rebaseOnto(repoPath, body.onto);
          case 'abort': return gitIde.abortOp(repoPath);
          case 'undo': return gitIde.undo(repoPath, body.id, undoStore);
          default: return { error: 'unknown operation' };
        }
      });
    } catch (error) {
      return res.status(500).json({ error: 'failed', message: gitBranches.redactCredentials(error.message) });
    }
    if (!result || result.error !== undefined) {
      return res.status(400).json({ error: (result && result.error) || 'failed' });
    }
    // After a write that could have moved anything, the client refreshes; the
    // undo id travels so its toast can spend it.
    res.json(result);
  }
  // GET /api/git/branches?path=<dir>[&status=1]
  // The default response is a pure file read (~13ms for 11 repos) so the panel
  // paints immediately. status=1 shells out to git once per repo and is only
  // requested when the user asks for it, because it measured ~18x slower.
  async listBranches(req, res) {
    // A repeated ?path= arrives as an Array. path.resolve throws on it, and in
    // an async handler that throw used to end the process — so reject the shape
    // up front rather than relying on the wrapper to catch it.
    const raw = ClaudeCodeWebServer.singleQueryValue(req.query.path);
    if (!raw.ok) {
      return res.status(400).json({ error: 'path must be a single value' });
    }
    const requested = raw.value || this.homeFor(req.user);
    const validation = this.validatePath(requested, req.user);
    if (!validation.valid) {
      return res.status(403).json({ error: validation.error, message: 'Access to this directory is not allowed' });
    }
    try {
      const result = gitBranches.scanBranches(validation.path);
      if (req.query.status === '1' || req.query.status === 'true') {
        await this.runStatusScan(result.repos);
        result.status = true;
      }
      // The absolute path of each repo is only needed server-side; the client
      // renders names, so don't hand the filesystem layout back to the browser.
      res.json({
        path: result.path,
        repos: result.repos.map(({ path: _p, ...rest }) => rest),
        truncated: result.truncated,
        // Directories the entry cap stopped us looking at. The client shows
        // this: a partial scan must never be presented as a complete one.
        unexamined: result.unexamined,
        status: !!result.status,
        error: result.error
      });
    } catch (error) {
      res.status(500).json({ error: 'Cannot scan branches', message: error.message });
    }
  }

  listDirectory(req, res) {
    const MAX_ITEMS = 2000; // Bound the per-entry stat cost so a huge directory
                            // (node_modules, /nix/store) can't freeze the shared
                            // single-threaded server with 10k+ sync stat calls.
    const requested = req.query.path || this.homeFor(req.user);
    const validation = this.validatePath(requested, req.user);
    if (!validation.valid) {
      return res.status(403).json({ error: validation.error, message: 'Access to this directory is not allowed' });
    }
    const dir = validation.path;
    const showHidden = req.query.hidden === '1' || req.query.hidden === 'true';
    try {
      // First pass: classify (no syscall except for the rare symlink) and sort.
      // Only the second pass stats for size, and only for the capped slice.
      const classified = [];
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!showHidden && ent.name.startsWith('.')) continue;
        const isSymlink = ent.isSymbolicLink();
        let isDir = ent.isDirectory();
        if (isSymlink) {
          try { isDir = fs.statSync(path.join(dir, ent.name)).isDirectory(); } catch (_) { continue; } // broken link
        }
        classified.push({ name: ent.name, isDir, isSymlink });
      }
      // Folders first, then files; each alphabetical (case-insensitive).
      classified.sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      const truncated = classified.length > MAX_ITEMS;
      const items = (truncated ? classified.slice(0, MAX_ITEMS) : classified).map((e) => {
        let size = 0;
        if (!e.isDir) {
          try { size = fs.statSync(path.join(dir, e.name)).size; } catch (_) { /* unreadable; keep 0 */ }
        }
        return { name: e.name, type: e.isDir ? 'dir' : 'file', size, isSymlink: e.isSymlink };
      });
      const parentDir = path.dirname(dir);
      res.json({ path: dir, parent: parentDir !== dir && this.validatePath(parentDir, req.user).valid ? parentDir : null, home: this.homeFor(req.user), items, truncated });
    } catch (error) {
      const status = error && error.code === 'ENOENT' ? 404 : 403;
      res.status(status).json({ error: 'Cannot access directory', message: error.message });
    }
  }

  // POST /api/fs/upload?path=<dir>&name=<file> — write one uploaded file into the
  // directory the explorer is currently showing. The body is the raw bytes; the
  // route-scoped express.raw that parses it is registered with the route, the way
  // /api/upload-image does it, so the global express.json() stays untouched and no
  // multipart parser has to join the dependency list. One file per request: the
  // client loops, which costs a request each but lets every file fail on its own.
  //
  // The directory is deliberately as unrestricted as browsing is (validatePath →
  // isPathWithinBase: any resolvable path, this being a local single-user tool).
  // That makes the FILENAME the thing that keeps the write where you can see it:
  // it must be a bare basename, so `name=../../.bashrc` cannot reach past the
  // directory on screen no matter which directory that is.
  uploadFile(req, res) {
    const query = req.query || {};
    const validation = this.validatePath(query.path, req.user);
    if (!validation.valid) {
      return res.status(403).json({ error: validation.error, message: 'Uploading to this directory is not allowed' });
    }
    const dir = validation.path;

    const name = typeof query.name === 'string' ? query.name : '';
    // Not a sanitiser: a name that is not already its own basename is rejected
    // rather than trimmed, so nothing lands under a name the user did not pick.
    if (!name || name !== path.basename(name) || name === '.' || name === '..') {
      return res.status(400).json({ error: 'Invalid file name', message: 'The file name must not contain a path' });
    }

    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).json({ error: 'Empty upload body' });
    }

    try {
      if (!fs.statSync(dir).isDirectory()) {
        return res.status(404).json({ error: 'Not a directory', message: 'Upload target is not a directory' });
      }
    } catch (error) {
      return res.status(404).json({ error: 'Directory not found', message: error.message });
    }

    const target = path.join(dir, name);
    try {
      // 'wx' is O_EXCL: the kernel refuses the write if the name is taken, so an
      // existing file cannot be clobbered by a request that raced a stat check.
      fs.writeFileSync(target, req.body, { flag: 'wx' });
    } catch (error) {
      if (error && error.code === 'EEXIST') {
        // Deliberately does not name the file: the client prefixes every failure
        // with it, and a message that repeats it reads "a.txt: a.txt is already…".
        return res.status(409).json({ error: 'File already exists', message: 'A file with this name is already in this folder' });
      }
      if (this.dev) console.error('Upload failed:', error.message);
      const status = error && (error.code === 'EACCES' || error.code === 'EPERM') ? 403 : 500;
      return res.status(status).json({ error: 'Upload failed', message: error.message });
    }

    return res.json({ path: target, name, size: req.body.length });
  }

  // POST /api/fs/delete {path} — delete one file, symlink or folder (recursively)
  // from the explorer. The client asks for confirmation first; this is the part
  // that must hold even if it did not.
  //
  // Refused, whatever the browser sends:
  //  • `/`, the home directory and the directory the server was launched from,
  //    and anything ABOVE them (deleting /home takes the home directory along);
  //  • a directory any session is working in, and anything above one — the
  //    project a running Claude is editing must not vanish under it.
  // Compared on real paths (the parent resolved, the name kept), so a symlinked
  // alias of a protected directory is caught too. A symlink itself is deleted as
  // a link: its target is never touched. Async (fs.promises.rm): a large tree
  // would otherwise block this single-threaded server — and every session on it
  // — for as long as the delete takes.
  // The protected directory that deleting `target` (a real path) would take
  // with it, or null. Separate from deleteEntry so the refusals can be tested
  // on `/` and the home directory without ever calling a delete on them.
  protectedDirHit(target) {
    const real = (p) => { try { return fs.realpathSync(p); } catch (_) { return path.resolve(p); } };
    // Windows paths ignore case: c:\users\me must not slip past C:\Users\me.
    const key = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const within = (inner, outer) => {
      inner = key(inner);
      outer = key(outer);
      return inner === outer || inner.startsWith(outer.endsWith(path.sep) ? outer : outer + path.sep);
    };
    target = path.resolve(target);
    const protectedDirs = [path.parse(target).root, os.homedir(), this.baseFolder]
      .concat([...this.claudeSessions.values()].map(s => s && s.workingDir))
      .filter(Boolean).map(real);
    return protectedDirs.find(dir => within(dir, target)) || null;
  }

  async deleteEntry(req, res) {
    const raw = req.body && req.body.path;
    if (typeof raw !== 'string' || !raw || raw.indexOf('\0') !== -1) {
      return res.status(400).json({ error: 'Invalid path', message: 'A path is required' });
    }
    const validation = this.validatePath(raw, req.user);
    if (!validation.valid) return res.status(403).json({ error: validation.error, message: 'Deleting here is not allowed' });

    let target;
    let stat;
    try {
      target = path.join(fs.realpathSync(path.dirname(validation.path)), path.basename(validation.path));
      stat = fs.lstatSync(target);
    } catch (error) {
      return res.status(404).json({ error: 'Not found', message: 'It no longer exists' });
    }

    // A symlink only removes the link, so it cannot take a protected directory
    // with it — but a real directory at or above one would.
    if (!stat.isSymbolicLink()) {
      const hit = this.protectedDirHit(target);
      if (hit) {
        return res.status(403).json({
          error: 'Protected directory',
          message: hit === target
            ? 'This folder is protected (the root, your home, the launch folder, or a session\'s working folder)'
            : `This folder contains ${hit}, which is protected`
        });
      }
    }

    try {
      await fs.promises.rm(target, { recursive: stat.isDirectory() && !stat.isSymbolicLink(), force: false });
    } catch (error) {
      const status = error && (error.code === 'EACCES' || error.code === 'EPERM') ? 403 : 500;
      return res.status(status).json({ error: 'Delete failed', message: error.message });
    }
    return res.json({ deleted: target, type: stat.isSymbolicLink() ? 'symlink' : stat.isDirectory() ? 'dir' : 'file' });
  }

  // GET /api/fs/file/:token/:file — serve a file's bytes so the explorer can open
  // it in a new tab. Browser-nav token exception (like /api/plan): token and path
  // are path segments (a new tab can't send a header). Content-Type is picked by
  // extension so the browser renders images/text/pdf natively; the realpath is
  // resolved (symlinks) and the target must be a regular file ≤ 10 MB.
  serveFile(req, res) {
    const params = req.params || {};
    // Two ways a browser navigation can authenticate here:
    //  • a single-use ticket bound to one file — consumed on first use, and the
    //    ONLY credential we let a *rendered* html/svg see in its own location;
    //  • the long-lived auth token — still accepted (plan links, direct URLs),
    //    but then html/svg fall back to text/plain source, because a rendered
    //    page can read `location` and POST the token anywhere.
    // Auth is decided before any fs call so an unauthenticated caller can't probe
    // for file existence through the status code.
    const ticket = this.takeFileTicket(params.token);
    if (!ticket && this.authEnabled() && !this.cookieLogin(req)) {
      const check = this.checkToken(req, params.token);
      if (check === 'blocked') return res.status(429).json({ error: 'Too many attempts' });
      if (check !== 'ok') return res.status(401).json({ error: 'Unauthorized' });
    }
    const raw = params.file;
    if (typeof raw !== 'string' || raw.length === 0 || raw.indexOf('\0') !== -1) {
      return res.status(404).json({ error: 'Not found' });
    }
    const validation = this.validatePath(raw, this.navUser(req));
    if (!validation.valid) {
      return res.status(404).json({ error: 'Not found' });
    }
    try {
      const real = fs.realpathSync(validation.path);
      const stat = fs.statSync(real);
      if (!stat.isFile()) return res.status(404).json({ error: 'Not found' });

      // Download: hand the bytes over as an attachment. No render, so no CSP
      // and no content sniffing to worry about — and no size cap either, since
      // the reason to cap a preview (don't paint half a gigabyte) doesn't apply
      // to saving a file. Streamed rather than read whole: this server is
      // single-threaded and shared, and readFileSync on a large file blocks it.
      if (ticket && ticket.download && ticket.real === real) {
        return this.sendAttachment(res, real, stat.size);
      }

      if (stat.size > 10 * 1024 * 1024) return res.status(413).json({ error: 'File too large' });
      // Render only via a ticket that matches this exact file (and is now spent).
      // Deliberately not relaxed for --disable-auth: one rule for every mode beats
      // "renders on my box, shows source in production".
      const render = !!(ticket && ticket.real === real);
      const csp = this.renderSandboxCsp(real, render);
      if (csp) res.setHeader('Content-Security-Policy', csp);
      let body = fs.readFileSync(real);

      // A rendered page has no network: opaque origin, `default-src 'none'`,
      // `img-src data: blob:`. So a page that points at its own screenshots by
      // relative path showed nothing — four <img> blocked as "violates ...
      // img-src data: blob:", naturalWidth 0 — and relaxing the CSP would not
      // even have been enough: the render URL keeps the whole absolute path in
      // ONE segment, so a sibling resolves against the ticket, and the ticket is
      // already spent by this very request.
      //
      // `img-src data:` is allowed, so carry the bytes in the page instead.
      // Nothing about the sandbox moves. Only for html, only when rendering:
      // the source view must stay byte-for-byte the file on disk.
      if (render && /\.html?$/i.test(real)) {
        const inlined = inlineLocalAssets(body.toString('utf8'), path.dirname(real));
        body = Buffer.from(inlined.html, 'utf8');
        if (this.dev && (inlined.inlined || inlined.skipped)) {
          console.log(`Inlined ${inlined.inlined} asset(s), ${inlined.bytes} bytes, skipped ${inlined.skipped} for ${real}`);
        }
      }
      return this.sendInlineFile(res, real, this.contentTypeForFile(real, render), body);
    } catch (_) {
      return res.status(404).json({ error: 'Not found' });
    }
  }

  // Stream a file to the browser as a download. Same header hygiene as
  // sendInlineFile (nosniff, no-referrer, RFC 5987 name for non-ASCII), but
  // `attachment`, which also guarantees the browser never renders it.
  sendAttachment(res, realPath, size) {
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Content-Length', size);
    res.setHeader('Content-Disposition',
      `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(realPath))}`);
    const stream = fs.createReadStream(realPath);
    stream.on('error', () => { if (!res.headersSent) res.status(404).json({ error: 'Not found' }); else res.destroy(); });
    res.on('close', () => stream.destroy());   // client went away mid-download
    return stream.pipe(res);
  }

  // POST /api/fs/ticket {path} — mint a single-use, 30s credential for ONE file.
  // Normal header auth. Kept deliberately worthless: bound to one realpath, spent
  // on first read, so a rendered page that scrapes it out of its own URL gains
  // nothing. This is what keeps the long-lived auth token out of rendered URLs.
  createFileTicket(req, res) {
    const requested = (req.body && req.body.path) || '';
    // A download ticket serves the file as an attachment instead of rendering
    // it. Downloads land in the browser's download history, which outlives a
    // tab, so they get a ticket for the same reason rendering does: whatever
    // ends up recorded there must be spent already.
    const download = !!(req.body && req.body.download);
    const validation = this.validatePath(requested, req.user);
    if (!validation.valid) return res.status(404).json({ error: 'Not found' });
    let real;
    try {
      real = fs.realpathSync(validation.path);
      if (!fs.statSync(real).isFile()) return res.status(404).json({ error: 'Not found' });
    } catch (_) {
      return res.status(404).json({ error: 'Not found' });
    }
    this.pruneFileTickets();
    const ticket = `t_${uuidv4().replace(/-/g, '')}`;
    this.fileTickets.set(ticket, { real, download, expires: Date.now() + 30000 });
    return res.json({ ticket, expiresInMs: 30000 });
  }

  // Look up and CONSUME a ticket. Returns null for anything that isn't a live
  // ticket, so callers fall through to the normal token check.
  takeFileTicket(value) {
    if (typeof value !== 'string' || !value.startsWith('t_')) return null;
    const entry = this.fileTickets.get(value);
    if (!entry) return null;
    this.fileTickets.delete(value); // single use, hit or miss
    if (entry.expires <= Date.now()) return null;
    return entry;
  }

  // Drop expired tickets, and bound the map so a loop of mint requests can't grow
  // it without limit (oldest first — Map keeps insertion order).
  pruneFileTickets() {
    const now = Date.now();
    for (const [key, entry] of this.fileTickets) {
      if (entry.expires <= now) this.fileTickets.delete(key);
    }
    while (this.fileTickets.size >= 200) {
      this.fileTickets.delete(this.fileTickets.keys().next().value);
    }
  }

  // CSP for a rendered html/svg: an opaque origin (no allow-same-origin) AND no
  // network at all. The sandbox alone is not enough — it stops the page reading
  // this origin's storage, but not the page reading its own URL and shipping it
  // out via fetch/img/window.open/location. `default-src 'none'` closes the
  // subresource routes; dropping allow-popups closes window.open; the ticket
  // being single-use closes what's left (a top-level `location =` escape, which
  // CSP cannot block since navigate-to is gone). Returns '' when not rendering.
  renderSandboxCsp(filePath, render) {
    if (!render) return '';
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.html' || ext === '.htm') {
      // Scripts run so inlined diagram/chart code still draws; they just have
      // nowhere to send anything. External CDN subresources will not load.
      return "sandbox allow-scripts; default-src 'none'; img-src data: blob:; " +
        "media-src data: blob:; font-src data:; style-src 'unsafe-inline'; " +
        "script-src 'unsafe-inline' 'unsafe-eval'; form-action 'none'; base-uri 'none'";
    }
    if (ext === '.svg') {
      // A graphic needs no script at all, so don't grant allow-scripts.
      return "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'; " +
        "form-action 'none'; base-uri 'none'";
    }
    return '';
  }

  // Pick a Content-Type from the file extension. HTML and SVG are text/plain
  // (source, the safe default) UNLESS `render` — see serveFile: rendering is
  // granted only when the URL carries no reusable credential, and then
  // renderSandboxCsp puts the page in an opaque origin with no network.
  contentTypeForFile(filePath, render = false) {
    const ext = path.extname(filePath).toLowerCase();
    const images = {
      '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
      '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.ico': 'image/x-icon'
    };
    const textExts = [
      '.txt', '.log', '.md', '.markdown', '.json', '.js', '.mjs', '.cjs', '.ts', '.tsx',
      '.jsx', '.css', '.scss', '.less', '.xml', '.yml', '.yaml',
      '.sh', '.bash', '.zsh', '.py', '.rb', '.go', '.rs', '.java', '.kt', '.c', '.h',
      '.cc', '.cpp', '.hpp', '.cs', '.php', '.pl', '.lua', '.r', '.ini', '.conf', '.cfg',
      '.toml', '.env', '.sql', '.csv', '.tsv', '.gitignore', '.dockerfile', '.makefile'
    ];
    if (ext === '.pdf') return 'application/pdf';
    if (ext === '.html' || ext === '.htm') return render ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8';
    if (ext === '.svg') return render ? 'image/svg+xml' : 'text/plain; charset=utf-8';
    if (images[ext]) return images[ext];
    if (textExts.includes(ext)) return 'text/plain; charset=utf-8';
    return 'application/octet-stream';
  }

  // Fingerprint the served source tree (path + size + mtime of every file under
  // src/, minus the static vendor bundle) into a short hash. Computed once at
  // startup; surfaced via /api/config so the UI can show which build is running.
  computeBuildId() {
    try {
      const root = __dirname; // this file lives in src/
      const parts = [];
      const walk = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          if (ent.name.startsWith('.') || ent.name === 'vendor' || ent.name === 'node_modules') continue;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) walk(full);
          else if (ent.isFile()) {
            const st = fs.statSync(full);
            parts.push(`${path.relative(root, full)}:${st.size}:${Math.round(st.mtimeMs)}`);
          }
        }
      };
      walk(root);
      parts.sort();
      return crypto.createHash('sha1').update(parts.join('\n')).digest('hex').slice(0, 8);
    } catch (_) {
      return 'unknown';
    }
  }

  // Where the runtime plan-dirs list is persisted — same data dir as SessionStore
  // (CCW_DATA_DIR override, else ~/.cc-web/data), so it survives restarts.
  // Every file we keep beside the sessions resolves through here, so there is
  // one answer to "where is the data dir" rather than a copy per caller. It
  // reads the store's own storageDir: session-store.js:70 records what happened
  // the last time two places disagreed about that path.
  dataDirFile(name) {
    return path.join(this.sessionStore.storageDir, name);
  }

  planDirsFile() {
    return this.dataDirFile('plan-dirs.json');
  }

  // Load the persisted plan dirs, or null if none/invalid (caller then seeds from
  // the --plans-dir flag). Resolved to absolute paths.
  loadPlanDirs() {
    try {
      const arr = JSON.parse(fs.readFileSync(this.planDirsFile(), 'utf8'));
      if (Array.isArray(arr)) return arr.filter((x) => typeof x === 'string').map((p) => path.resolve(p));
    } catch (_) { /* no file / invalid → fall back to the flag seed */ }
    return null;
  }

  // --- Shared PTY size -------------------------------------------------------
  // A session can be open on several devices at once, all attached to ONE pty.
  // Each client used to force the pty to its own size on join, so the last one
  // to arrive won and everyone else was left mismatched. That is not cosmetic:
  // Claude draws its input box and status line at absolute row numbers, so a
  // device whose terminal has fewer rows than the pty simply never renders
  // them. Measured on a live install — pty 49x250, browser 45 rows, input box
  // addressed at row 46 and the status line at row 49, both invisible.
  //
  // The smallest attached client now defines the canvas, the way tmux does it.
  // Everyone can see everything; the cost is that a desktop sharing a session
  // with a phone gets phone-sized, which beats one of the two going blind.

  // A client's terminal size, remembered per connection. Rejects anything that
  // is not a usable pair, because a zero or a string would silently collapse
  // the canvas for every other device on the session.
  recordClientSize(wsId, cols, rows) {
    const wsInfo = this.webSocketConnections.get(wsId);
    if (!wsInfo) return false;
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) return false;
    wsInfo.cols = cols;
    wsInfo.rows = rows;
    return true;
  }

  // The largest canvas that fits inside every attached client. Connections that
  // have not reported a size yet are skipped rather than counted as zero — a
  // client exists from the moment it joins, but its size arrives a beat later.
  effectivePtySize(session) {
    if (!session || !session.connections) return null;
    let cols = Infinity, rows = Infinity;
    for (const wsId of session.connections) {
      const info = this.webSocketConnections.get(wsId);
      if (!info || !Number.isInteger(info.cols) || !Number.isInteger(info.rows)) continue;
      cols = Math.min(cols, info.cols);
      rows = Math.min(rows, info.rows);
    }
    if (!isFinite(cols) || !isFinite(rows)) return null;
    return { cols, rows };
  }

  // Apply the negotiated size. A no-op when nothing changed: Claude repaints its
  // entire UI on resize, so re-sending the same size on every join would make
  // one device's reconnect flicker every other device.
  async negotiatePtySize(session) {
    if (!session || !session.active) return null;
    const size = this.effectivePtySize(session);
    if (!size) return null;
    if (session.ptyCols === size.cols && session.ptyRows === size.rows) return size;
    session.ptyCols = size.cols;
    session.ptyRows = size.rows;
    try {
      await this.claudeBridge.resize(session.id, size.cols, size.rows);
    } catch (error) {
      if (this.dev) console.log(`Resize failed for ${session.id}: ${error.message}`);
    }
    return size;
  }

  // Forget a client's size and re-negotiate, so closing the phone gives the
  // desktop its full canvas back instead of leaving it stuck small.
  async detachClientSize(wsId) {
    const wsInfo = this.webSocketConnections.get(wsId);
    const sessionId = wsInfo && wsInfo.claudeSessionId;
    if (wsInfo) { delete wsInfo.cols; delete wsInfo.rows; }
    const session = sessionId ? this.claudeSessions.get(sessionId) : null;
    if (session) await this.negotiatePtySize(session);
  }

  // --- Claude Code version ---------------------------------------------------
  // Which Claude the sessions actually run, and what npm is publishing. Display
  // only: nothing here upgrades anything.
  //
  // The registry lookup measured ~5.8s from this machine against 0.036s for
  // `claude --version`, so the two are treated very differently — the local one
  // is cheap enough to run per request, the remote one is cached. Neither is
  // allowed to fail the response: "which Claude am I running" must survive an
  // offline box, and the version string must survive a CLI that will not run.
  static VERSION_CACHE_MS = 6 * 60 * 60 * 1000;

  // One heartbeat round: drop every client that never answered the previous
  // ping, ping the rest. terminate() fires 'close', so the usual cleanup runs.
  heartbeatTick(clients) {
    for (const ws of clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch (_) { /* closing anyway */ }
    }
  }

  // WebSocket heartbeat period; a client gets between one and two of these to
  // answer a ping before it is dropped.
  static HEARTBEAT_MS = 30 * 1000;
  static NPM_DIST_TAGS_URL = 'https://registry.npmjs.org/-/package/@anthropic-ai/claude-code/dist-tags';

  // "2.1.247 (Claude Code)" -> "2.1.247". Anything else is null rather than a
  // guess: a half-parsed version compared against the registry is worse than
  // admitting we do not know.
  static parseClaudeVersion(stdout) {
    const m = /(\d+\.\d+\.\d+)/.exec(String(stdout || ''));
    return m ? m[1] : null;
  }

  // Numeric, segment by segment. String comparison would put 2.1.9 above
  // 2.1.10 and quietly tell someone ten patches behind that they are current.
  // Returns null when either side is unknown — "not comparable" is a distinct
  // answer from "equal".
  static compareVersions(a, b) {
    const pa = ClaudeCodeWebServer.parseClaudeVersion(a);
    const pb = ClaudeCodeWebServer.parseClaudeVersion(b);
    if (!pa || !pb) return null;
    const xs = pa.split('.').map(Number);
    const ys = pb.split('.').map(Number);
    for (let i = 0; i < 3; i++) {
      if (xs[i] !== ys[i]) return xs[i] > ys[i] ? 1 : -1;
    }
    return 0;
  }

  // The version of the binary the sessions are spawned from — claudeBridge's
  // discovered path, not a bare `claude` off PATH, which could be a different
  // install than the one the terminal is running.
  claudeVersion() {
    return new Promise((resolve) => {
      const { execFile } = require('child_process');
      execFile(this.claudeBridge.claudeCommand, ['--version'],
        { timeout: 5000, windowsHide: true },
        (err, stdout) => resolve(err ? null : ClaudeCodeWebServer.parseClaudeVersion(stdout)));
    });
  }

  // One small GET, split out so the cache above it can be tested without a
  // network. Resolves null on any failure rather than rejecting.
  _fetchDistTags() {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      try {
        const req = https.get(ClaudeCodeWebServer.NPM_DIST_TAGS_URL, { timeout: 8000 }, (res) => {
          if (res.statusCode !== 200) { res.resume(); return finish(null); }
          let body = '';
          res.setEncoding('utf8');
          // Bounded: this endpoint answers in tens of bytes, so anything large
          // is not the response we asked for.
          res.on('data', (c) => { body += c; if (body.length > 64 * 1024) { req.destroy(); finish(null); } });
          res.on('end', () => {
            try {
              const tags = JSON.parse(body);
              finish(tags && tags.latest ? { latest: tags.latest, stable: tags.stable || null } : null);
            } catch (_) { finish(null); }
          });
        });
        req.on('timeout', () => { req.destroy(); finish(null); });
        req.on('error', () => finish(null));
      } catch (_) { finish(null); }
    });
  }

  // Cached for VERSION_CACHE_MS. A FAILURE IS NOT CACHED — caching it would make
  // one flaky moment look like a six-hour outage of the feature.
  async latestVersions() {
    const now = Date.now();
    if (this._versionCache && (now - this._versionCache.at) < ClaudeCodeWebServer.VERSION_CACHE_MS) {
      return this._versionCache.tags;
    }
    const tags = await this._fetchDistTags();
    if (tags) this._versionCache = { at: now, tags };
    return tags;
  }

  // GET /api/version — { current, latest, stable, updateAvailable, checkedAt }.
  // `updateAvailable` is null, not false, when either side is unknown: "we could
  // not check" and "you are current" are different things to show a user.
  async getVersionInfo(req, res) {
    const [current, tags] = await Promise.all([this.claudeVersion(), this.latestVersions()]);
    const latest = tags ? tags.latest : null;
    const cmp = ClaudeCodeWebServer.compareVersions(latest, current);
    res.json({
      current,
      latest,
      stable: tags ? tags.stable : null,
      updateAvailable: cmp === null ? null : cmp > 0,
      checkedAt: this._versionCache ? new Date(this._versionCache.at).toISOString() : null
    });
  }

  // --- Scrollback depth -----------------------------------------------------
  // How many PTY chunks of terminal history are kept. One number drives three
  // places, which is the whole point: persistence (session-store), replay on
  // reconnect, and the in-memory buffer. They were three separate constants
  // (100 / 200 / 1000), so raising the persist cap alone changed nothing a user
  // could see — replay is what reaches the browser.
  //
  // The ceiling is not timidity. Measured against real sessions a chunk's median
  // is 77-174 bytes, so 5000 chunks is roughly 0.3-0.9 MB of PTY bytes and a
  // session file near 1-2 MB, rewritten by the 30s autosave. Higher starts
  // costing the whole server, since that write is on the shared event loop.
  // Retention is counted in BYTES, not chunks. A chunk is whatever one read off
  // the pty returned, and most of them are Claude's redraw escapes: measured on
  // a live session, 500 chunks came to 50 KB, of which only 136 chunks were
  // distinct, and replaying the lot reconstructed 39 lines. Counted that way the
  // setting could not express "keep a few megabytes" at all — 2 MB would have
  // been twenty thousand chunks, four times the old maximum.
  // A SKILL.md is instructions for a model to read; the biggest on this box is
  // a few KB. The cap is what keeps the panel from trying to render a file that
  // only happens to be named SKILL.md.
  static SKILL_FILE_MAX = 256 * 1024;          // 256 KB

  static SCROLLBACK_MIN = 256 * 1024;          // 256 KB
  static SCROLLBACK_MAX = 16 * 1024 * 1024;    // 16 MB
  static SCROLLBACK_DEFAULT = 2 * 1024 * 1024; // 2 MB

  // What a chunk turned out to weigh, used only to carry an old chunk-counted
  // setting over to the new unit rather than silently resetting it.
  static LEGACY_BYTES_PER_CHUNK = 100;


  // Per user: <dataDir>/<uid>/scrollback.json; the unowned tenant's at the root.
  scrollbackFile(ownerId = null) {
    return ownerId ? path.join(this.sessionStore.storageDir, ownerId, 'scrollback.json')
      : this.dataDirFile('scrollback.json');
  }

  // The persisted value, or the default if there is no file, it is corrupt, or
  // it holds something that is not a usable number. A bad settings file must
  // never stop the server from starting.
  loadScrollbackChunks(ownerId = null) {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.scrollbackFile(ownerId), 'utf8'));
      if (parsed && Number.isInteger(parsed.bytes)) {
        return ClaudeCodeWebServer.clampScrollback(parsed.bytes);
      }
      // An older file counted chunks. Carry the intent across rather than drop
      // the user's setting.
      if (parsed && Number.isInteger(parsed.chunks)) {
        // Someone who never touched the setting had the old default (500). That
        // means "whatever you think is right", so give them the new default
        // rather than converting it to 50 KB and clamping that to the minimum —
        // which would quietly hand every existing install the SMALLEST history
        // on upgrade, the opposite of the point.
        if (parsed.chunks === LEGACY_DEFAULT_CHUNKS) return ClaudeCodeWebServer.SCROLLBACK_DEFAULT;
        return ClaudeCodeWebServer.clampScrollback(
          parsed.chunks * ClaudeCodeWebServer.LEGACY_BYTES_PER_CHUNK);
      }
    } catch (_) { /* missing / unreadable / not JSON → default */ }
    return ClaudeCodeWebServer.SCROLLBACK_DEFAULT;
  }

  static clampScrollback(n) {
    return Math.min(ClaudeCodeWebServer.SCROLLBACK_MAX,
                    Math.max(ClaudeCodeWebServer.SCROLLBACK_MIN, n));
  }

  // The tail of a session's buffer to replay on join: as many of the newest
  // chunks as fit in the configured retention size. This is what a browser gets
  // after F5, when it has no terminal of its own left to keep — a live tab keeps
  // its scrollback instead and never comes through here (see showSession).
  //
  // Counted in bytes because chunks are not a size: measured on a live session,
  // 500 of them were 50 KB and rebuilt 39 lines. At the 2 MB default xterm
  // absorbs the replay in about 270ms (measured: 2 MB / 19066 lines / 271ms;
  // 8 MB / 76261 lines / 998ms), so a single replay stays comfortable.
  replaySlice(buffer, ownerId = null) {
    if (!Array.isArray(buffer) || buffer.length === 0) return [];
    const limit = this.tenant(ownerId).sessionStore.maxOutputChunks;
    let bytes = 0;
    let start = buffer.length;
    while (start > 0) {
      const size = Buffer.byteLength(String(buffer[start - 1]));
      // `start < buffer.length` is the "unless it is the first one" clause: the
      // newest chunk is taken even if it alone busts the ceiling.
      if (bytes + size > limit && start < buffer.length) break;
      bytes += size;
      start--;
    }
    return buffer.slice(start);
  }

  // The in-memory cap. Never below the old 1000, and never below what we intend
  // to persist — memory that drops a chunk before the autosave runs would make
  // the setting a lie in the least visible way possible.
  maxBufferSize(ownerId = null) {
    // Still a chunk count — it is what the live buffer is trimmed by — but sized
    // from the byte budget so memory can actually hold what we intend to persist.
    // Dropping a chunk before the autosave runs would make the setting a lie in
    // the least visible way possible.
    const chunks = Math.ceil(this.tenant(ownerId).sessionStore.maxOutputChunks /
                             ClaudeCodeWebServer.LEGACY_BYTES_PER_CHUNK);
    return Math.max(1000, chunks);
  }

  // Apply a new depth everywhere it is already in play for that owner: their
  // store, and each of their live sessions' own cap (sessions created later read
  // maxBufferSize()). Other users' sessions keep their own setting.
  setScrollbackChunks(chunks, ownerId = null) {
    const value = ClaudeCodeWebServer.clampScrollback(chunks);
    this.tenant(ownerId).sessionStore.maxOutputChunks = value;
    const memory = this.maxBufferSize(ownerId);
    for (const session of this.ownedSessions(ownerId)) session.maxBufferSize = memory;
    return value;
  }

  // GET /api/settings/scrollback — current depth plus the bounds, so the UI can
  // label its own input instead of hard-coding numbers that could drift.
  getScrollback(req, res) {
    res.json({
      bytes: this.tenant(this.actorOf(req.user)).sessionStore.maxOutputChunks,
      min: ClaudeCodeWebServer.SCROLLBACK_MIN,
      max: ClaudeCodeWebServer.SCROLLBACK_MAX,
      default: ClaudeCodeWebServer.SCROLLBACK_DEFAULT
    });
  }

  // POST /api/settings/scrollback { chunks } — set the depth. Out of range is
  // clamped rather than refused (the answer to "1000000" is the largest value we
  // will actually honour, not an error), but a non-integer is a 400: it means the
  // caller sent something we cannot interpret, and guessing would be worse.
  setScrollback(req, res) {
    // `bytes` is the unit now; `chunks` is still accepted so an older page that
    // has not been reloaded does not start getting 400s mid-session.
    const body = req.body || {};
    const chunks = Number.isInteger(body.bytes)
      ? body.bytes
      : (Number.isInteger(body.chunks)
          ? body.chunks * ClaudeCodeWebServer.LEGACY_BYTES_PER_CHUNK
          : body.bytes);
    if (!Number.isInteger(chunks)) {
      return res.status(400).json({ error: 'bytes must be a whole number' });
    }
    const value = ClaudeCodeWebServer.clampScrollback(chunks);
    // Persist BEFORE applying. The other order left the running server on the
    // new value while the caller was told the save had failed — a disagreement
    // that stayed invisible until the next restart put the old value back.
    const ownerId = this.actorOf(req.user);
    const target = this.scrollbackFile(ownerId);
    // Temp name carries the pid so two writers cannot clobber each other's
    // partial write, then rename makes the swap atomic for readers — the same
    // reasoning, and the same shape, as SessionStore.writeOne.
    const tmp = `${target}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tmp, JSON.stringify({ bytes: value }, null, 2));
      fs.renameSync(tmp, target);
    } catch (error) {
      try { fs.unlinkSync(tmp); } catch (_) { /* nothing to clean up */ }
      if (this.dev) console.error('Failed to persist scrollback setting:', error.message);
      return res.status(500).json({ error: 'Could not save the setting', message: error.message });
    }
    this.setScrollbackChunks(value, ownerId);
    res.json({ bytes: value });
  }

  // GET /api/plan-dirs?sessionId= — that session's own plan dirs, plus the global
  // dirs (shared base, read-only in the UI) and the session's working dir (already
  // auto-covered). Per-session so each tab configures its own extra directories.
  // ── Skills ────────────────────────────────────────────────────────────────

  // The working directory the CLI should run in. A plugin's scope can be
  // "project", and which project that is depends entirely on cwd.
  // Only the caller's own session decides it; any other id falls back to the
  // base folder, as an unknown one always did.
  skillsContext(sessionId, ownerId = null) {
    const session = sessionId ? this.getOwnedSession(ownerId, sessionId) : null;
    return {
      claudeCommand: this.claudeBridge ? this.claudeBridge.claudeCommand : 'claude',
      workingDir: (session && session.workingDir) || this.baseFolder || process.cwd(),
      // The caller's own Claude: their plugins, marketplaces and skills.
      claudeConfigDir: this.claudeDirFor(ownerId)
    };
  }

  // GET /api/skills?sessionId= — installed plugins (with the skills each one
  // carries) plus the user and project skills directories.
  async getSkills(req, res) {
    const sid = ClaudeCodeWebServer.singleQueryValue(req.query.sessionId);
    if (!sid.ok) return res.status(400).json({ error: 'sessionId must be a single value' });
    const out = await skills.listInstalled(this.skillsContext(sid.value, this.actorOf(req.user)));
    res.json(out);
  }

  // GET /api/skills/catalog?q=&limit= — what could be installed.
  async getSkillsCatalog(req, res) {
    const sid = ClaudeCodeWebServer.singleQueryValue(req.query.sessionId);
    const q = ClaudeCodeWebServer.singleQueryValue(req.query.q);
    const limit = ClaudeCodeWebServer.singleQueryValue(req.query.limit);
    if (!sid.ok || !q.ok || !limit.ok) return res.status(400).json({ error: 'each query parameter takes a single value' });
    const ctx = this.skillsContext(sid.value, this.actorOf(req.user));
    const cat = await skills.catalog(ctx);
    const installed = new Set(cat.installed.map((p) => p.id));
    const rows = skills.filterCatalog(cat.available, q.value, limit.value || 200);
    res.json({
      rows: rows.map((r) => ({ ...r, installed: installed.has(r.id) })),
      total: cat.available.length,
      problem: cat.problem,
      marketplaces: await skills.listMarketplaces(ctx),
      recommended: skills.recommend(cat.available, { workingDir: ctx.workingDir, installed })
    });
  }

  // GET /api/skills/file?path= — one SKILL.md, so a person can read what they
  // are about to install (or already did).
  //
  // The path must realpath INTO one of the three roots skills live under. That
  // is the whole check: this is not a general file reader, and it is not the
  // explorer's "anything the user can read" scope, because the panel hands it
  // paths that came from a listing rather than from a person.
  async getSkillFile(req, res) {
    const p = ClaudeCodeWebServer.singleQueryValue(req.query.path);
    if (!p.ok || !p.value) return res.status(400).json({ error: 'path is required, once' });
    const sid = ClaudeCodeWebServer.singleQueryValue(req.query.sessionId);
    const ctx = this.skillsContext(sid.ok ? sid.value : undefined, this.actorOf(req.user));

    let real;
    try { real = fs.realpathSync(p.value); } catch (_) { return res.status(404).json({ error: 'no such file' }); }
    if (path.basename(real).toLowerCase() !== 'skill.md') return res.status(400).json({ error: 'not a SKILL.md' });

    const roots = [
      skills.userSkillsDir(ctx.claudeConfigDir),
      skills.projectSkillsDir(ctx.workingDir),
      skills.pluginsDir(ctx.claudeConfigDir)
    ].filter(Boolean).map((r) => { try { return fs.realpathSync(r); } catch (_) { return null; } }).filter(Boolean);
    if (!roots.some((root) => real === root || real.startsWith(root + path.sep))) {
      return res.status(403).json({ error: 'that file is not a skill' });
    }

    let stat;
    try { stat = fs.statSync(real); } catch (_) { return res.status(404).json({ error: 'no such file' }); }
    if (!stat.isFile()) return res.status(400).json({ error: 'not a file' });
    if (stat.size > ClaudeCodeWebServer.SKILL_FILE_MAX) return res.status(413).json({ error: 'that SKILL.md is too large to show' });

    res.json({ path: real, text: fs.readFileSync(real, 'utf8') });
  }

  // POST /api/skills/action { action, target, scope, acceptSha, sessionId }
  //
  // Install, uninstall, enable, disable, and the marketplace commands. Never
  // passes -y: when the CLI wants a marketplace-declared command confirmed, the
  // command and its sha come back to the browser and only a click sends them on
  // as --accept-command.
  async postSkillAction(req, res) {
    const body = req.body || {};
    const result = await skills.runAction(body.action, {
      target: body.target,
      scope: body.scope,
      acceptSha: body.acceptSha,
      ...this.skillsContext(body.sessionId, this.actorOf(req.user))
    });
    if (result.failureCode === 'busy') return res.status(409).json(result);
    if (result.failureCode && result.failureCode.startsWith('bad-')) return res.status(400).json(result);
    res.json(result);
  }

  getPlanDirs(req, res) {
    const session = this.getOwnedSession(this.actorOf(req.user), req.query.sessionId);
    if (!session) return res.status(400).json({ error: 'unknown or missing sessionId' });
    res.json({
      dirs: Array.isArray(session.planDirs) ? session.planDirs : [],
      globalDirs: this.planDirs,
      sessionRoots: session.workingDir ? [session.workingDir] : []
    });
  }

  // POST /api/plan-dirs { sessionId, dirs } — replace that session's plan dirs.
  // Each entry must resolve (realpath) to an existing directory; invalid ones are
  // reported in `rejected` and dropped. Deduped and persisted with the session.
  // Only registers directories to the allow-list; reads still go through
  // servePlanFile's realpath check, so no arbitrary-path read is introduced.
  setPlanDirs(req, res) {
    const body = req.body || {};
    const session = this.getOwnedSession(this.actorOf(req.user), body.sessionId);
    if (!session) return res.status(400).json({ error: 'unknown or missing sessionId' });
    if (!Array.isArray(body.dirs)) return res.status(400).json({ error: 'dirs must be an array' });
    const { accepted, rejected } = this._validatePlanDirs(body.dirs);
    session.planDirs = accepted;
    this.saveSessionsToDisk();
    res.json({ dirs: session.planDirs, globalDirs: this.planDirs, rejected });
  }

  // Validate a list of directory paths: each must realpath to an existing dir.
  // Returns { accepted: realpaths (deduped), rejected: [{dir, reason}] }.
  _validatePlanDirs(input) {
    const accepted = [];
    const rejected = [];
    const seen = new Set();
    for (const d of input) {
      if (typeof d !== 'string' || !d.trim()) { rejected.push({ dir: d, reason: 'empty' }); continue; }
      try {
        const real = fs.realpathSync(path.resolve(d.trim()));
        if (!fs.statSync(real).isDirectory()) { rejected.push({ dir: d, reason: 'not a directory' }); continue; }
        if (!seen.has(real)) { seen.add(real); accepted.push(real); }
      } catch (_) {
        rejected.push({ dir: d, reason: 'not found' });
      }
    }
    return { accepted, rejected };
  }

  broadcastToSession(claudeSessionId, data) {
    const session = this.claudeSessions.get(claudeSessionId);
    if (!session) return;

    session.connections.forEach(wsId => {
      const wsInfo = this.webSocketConnections.get(wsId);
      // Double-check that this WebSocket is actually part of this session
      if (wsInfo && 
          wsInfo.claudeSessionId === claudeSessionId && 
          wsInfo.ws.readyState === WebSocket.OPEN) {
        this.sendToWebSocket(wsInfo.ws, data);
      }
    });
  }

  cleanupWebSocketConnection(wsId) {
    const wsInfo = this.webSocketConnections.get(wsId);
    if (!wsInfo) return;

    // Remove from Claude session if joined
    if (wsInfo.claudeSessionId) {
      const session = this.claudeSessions.get(wsInfo.claudeSessionId);
      if (session) {
        session.connections.delete(wsId);
        this.clearConnectionFlowControl(session, wsId);
        session.lastActivity = new Date();
        // Same as leaving by hand: a device that dropped off should not keep
        // holding the canvas small for the ones still watching.
        delete wsInfo.cols; delete wsInfo.rows;
        this.negotiatePtySize(session);

        // Don't stop Claude if other connections exist
        if (session.connections.size === 0 && this.dev) {
          console.log(`No more connections to session ${wsInfo.claudeSessionId}`);
        }
      }
    }

    this.webSocketConnections.delete(wsId);
  }

  close() {
    // Save sessions before closing
    this.saveSessionsToDisk();
    
    // Clear auto-save interval
    if (this.autoSaveInterval) {
      clearInterval(this.autoSaveInterval);
    }
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);

    if (this.wss) {
      this.wss.close();
    }
    if (this.server) {
      this.server.close();
    }
    
    // Stop all sessions
    for (const [sessionId, session] of this.claudeSessions.entries()) {
      if (session.flowResumeTimer) { clearTimeout(session.flowResumeTimer); session.flowResumeTimer = null; }
      if (session.active) {
        this.claudeBridge.stopSession(sessionId);
      }
    }
    
    // Clear all data
    this.claudeSessions.clear();
    this.webSocketConnections.clear();
  }

}

async function startServer(options) {
  const server = new ClaudeCodeWebServer(options);
  const httpServer = await server.start();
  // start() resolves the raw http.Server (an inner variable shadows the web
  // server there); callers want the web server itself — claudeVersion(), the
  // bridge — so that rides on top and the http.Server stays reachable for
  // shutdown's close().
  server.httpServer = httpServer;
  return server;
}

module.exports = { startServer, ClaudeCodeWebServer, folderOpenCapability };
