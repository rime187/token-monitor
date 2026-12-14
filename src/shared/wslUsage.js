'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');
const { createOutboundFetch } = require('./outboundFetch');
const { withWindowsSystemProxyEnv } = require('./windowsSystemProxy');
const { throwIfAborted } = require('./abortSignal');
const { emptyPeriod, extractUsageFromTokscale, mergePeriods } = require('./usage');
const { REASONIX_CLIENT } = require('./providers/reasonix/paths');
const { WSL_DATA_MARKERS, MARKER_CLIENTS } = require('./clientSourceRegistration');
const { isMcodeProfileDir } = require('./providers/mcode/paths');
const { tokscaleScanClientIds } = require('./tokscaleClientMapping');

const WSL_EXCLUDED_CLIENTS = new Set([REASONIX_CLIENT, 'catpaw']);

const LXSS_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss';
const WSL_BIN_CACHE_REL = '.cache/token-monitor/bin/tokscale';
const WSL_BIN_RETRY_COOLDOWN_MS = 5 * 60 * 1000;
const WSL_BIN_DOWNLOAD_TIMEOUT_MS = 45 * 1000;
const WSL_BIN_MAX_BYTES = 50 * 1024 * 1024;
const TOKSCALE_WORKSPACE_GROUP_BY = 'client,workspace,session,model';
const TOKSCALE_SESSION_GROUP_BY = 'client,session,model';

const wslTokscaleBinCache = new Map();

// Default command runner. Returns raw Buffer so UTF-16LE and UTF-8 (WSL_UTF8=1)
// output can be decoded accurately.
// stdin is NUL ('ignore') so a non-WSL wsl.exe stub cannot block on "press any
// key to install"; a timeout backstops any hang.
function defaultExec(cmd, args) {
  return childProcess.execFileSync(cmd, args, {
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5000,
    windowsHide: true,
    encoding: 'buffer'
  });
}

function defaultExecAsync(cmd, args, { timeout = 5000, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('Aborted'));
      return;
    }
    const child = childProcess.execFile(cmd, args, {
      timeout,
      windowsHide: true,
      encoding: 'buffer',
      maxBuffer: 4 * 1024 * 1024
    }, (error, stdout) => {
      signal?.removeEventListener?.('abort', onAbort);
      if (signal?.aborted) reject(signal.reason || new Error('Aborted'));
      else if (error) reject(error);
      else resolve(stdout);
    });
    const onAbort = () => { try { child.kill('SIGTERM'); } catch (_) {} };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    child.stdin?.end();
  });
}

function parseRunningWslDistros(output) {
  if (Buffer.isBuffer(output)) {
    // wsl.exe emits UTF-16LE by default and may emit UTF-8 with WSL_UTF8=1.
    // UTF-16LE line endings contain NUL bytes, which cannot occur in UTF-8 distro names.
    const utf16 = output.includes(0) || (output[0] === 0xff && output[1] === 0xfe);
    output = output.toString(utf16 ? 'utf16le' : 'utf8');
  }
  return String(output)
    .split(/\r?\n/)
    .map((line) => line.replace(/^\uFEFF/, '').replace(/\u0000/g, '').trim())
    .filter(Boolean);
}

function parseWslUncPath(uncPath) {
  const match = /^\\\\(?:wsl\$|wsl\.localhost)\\([^\\]+)(?:\\(.*))?$/i.exec(String(uncPath || ''));
  if (!match) return null;
  const distro = match[1];
  const rest = (match[2] || '').replace(/\\/g, '/').replace(/^\/+/, '');
  return {
    distro,
    posixPath: rest ? `/${rest}` : '/'
  };
}

function emptyWslBundle() {
  return { today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() };
}

// Only injected probes may run under node --test: even listing distros can
// open the Windows WSL installer when a stale Lxss key exists.
function hasWslRegistryEntry(deps, queryArgs) {
  const platform = deps.platform || process.platform;
  if (platform !== 'win32' || (process.env.NODE_TEST_CONTEXT && !deps.exec)) return false;
  const exec = deps.exec || defaultExec;
  try {
    exec('reg', ['query', LXSS_KEY, ...queryArgs]);
    return true;
  } catch (_) {
    return false;
  }
}

async function hasWslRegistryEntryAsync(deps, queryArgs) {
  const platform = deps.platform || process.platform;
  if (platform !== 'win32' || (process.env.NODE_TEST_CONTEXT && !deps.execAsync && !deps.exec)) return false;
  if (deps.exec && !deps.execAsync) return hasWslRegistryEntry(deps, queryArgs);
  const execAsync = deps.execAsync || defaultExecAsync;
  try {
    await execAsync('reg', ['query', LXSS_KEY, ...queryArgs], { timeout: 3000, signal: deps.signal });
    return true;
  } catch (_) {
    return false;
  }
}

function isWslInstalled(deps = {}) {
  return hasWslRegistryEntry(deps, []);
}

function listRunningWslDistros(deps = {}) {
  if (!hasWslRegistryEntry(deps, ['/s', '/v', 'DistributionName'])) return [];
  const exec = deps.exec || defaultExec;
  let out;
  try {
    out = exec('wsl.exe', ['--list', '--quiet', '--running']);
  } catch (_) {
    return [];
  }
  return parseRunningWslDistros(out);
}

async function listRunningWslDistrosAsync(deps = {}) {
  if (!(await hasWslRegistryEntryAsync(deps, ['/s', '/v', 'DistributionName']))) return [];
  if (deps.exec && !deps.execAsync) {
    try {
      return parseRunningWslDistros(deps.exec('wsl.exe', ['--list', '--quiet', '--running']));
    } catch (_) {
      return [];
    }
  }
  const execAsync = deps.execAsync || defaultExecAsync;
  try {
    const out = await execAsync('wsl.exe', ['--list', '--quiet', '--running'], {
      timeout: Math.min(5000, Number(deps.timeoutMs) || 5000),
      signal: deps.signal
    });
    return parseRunningWslDistros(out);
  } catch (_) {
    return [];
  }
}

function wslDistroHomes(distro, deps = {}) {
  const readdirSync = deps.readdirSync || fs.readdirSync;
  const candidates = [];
  const homeRoot = `\\\\wsl$\\${distro}\\home`;
  try {
    for (const user of readdirSync(homeRoot)) {
      candidates.push(`${homeRoot}\\${user}`);
    }
  } catch (_) { /* distro has no /home or it is unreadable */ }
  candidates.push(`\\\\wsl$\\${distro}\\root`);
  return candidates;
}

// Returns the tracked-client ids whose marker is present in this home (deduped).
// Empty array = no tracked client stores data here.
function wslHomePath(home, relativePath) {
  return `${home}\\${relativePath.replace(/\//g, '\\')}`;
}

function homeHasData(home, existsSync, readdirSync = fs.readdirSync) {
  const ids = new Set();
  for (const rel of WSL_DATA_MARKERS) {
    if (existsSync(wslHomePath(home, rel))) {
      const client = MARKER_CLIENTS[rel];
      if (client) ids.add(client);
    }
  }
  // workspaceStorage is not Copilot-specific, so require the nested source
  // Tokscale 4.5.2 actually parses instead of marking every VS Code WSL home.
  const workspaceRoot = wslHomePath(home, '.config/Code/User/workspaceStorage');
  try {
    for (const workspace of readdirSync(workspaceRoot)) {
      if (existsSync(`${workspaceRoot}\\${workspace}\\chatSessions`)) {
        ids.add('copilot');
        break;
      }
    }
  } catch (_) { /* workspaceStorage missing or unreadable */ }
  // MiniMax Code profiles (`.minimax-<profile>`, `.mavis-<profile>`) have no
  // fixed name to mark, and the fork reads them under --home too.
  if (!ids.has('mcode')) {
    try {
      for (const name of readdirSync(home)) {
        if (isMcodeProfileDir(name) && existsSync(wslHomePath(home, `${name}/v2/sessions`))) {
          ids.add('mcode');
          break;
        }
      }
    } catch (_) { /* home unreadable */ }
  }
  return [...ids];
}

function wslUsageHomes(deps = {}) {
  const readdirSync = deps.readdirSync || fs.readdirSync;
  const existsSync = deps.existsSync || fs.existsSync;
  const homes = [];
  for (const distro of listRunningWslDistros(deps)) {
    for (const home of wslDistroHomes(distro, { readdirSync })) {
      if (homeHasData(home, existsSync, readdirSync).length > 0) homes.push(home);
    }
  }
  return homes;
}

// Cheap WSL readiness probe (no tokscale). Returns 'not-installed' (no Lxss),
// 'not-running' (installed but no running distro), or 'ok'.
function probeWslState(deps = {}) {
  if (!isWslInstalled(deps)) return 'not-installed';
  if (listRunningWslDistros(deps).length === 0) return 'not-running';
  return 'ok';
}

function expandWslTokscaleClients(clientsCsv) {
  const ids = new Set();
  for (const raw of String(clientsCsv || '').split(',')) {
    const client = raw.trim().toLowerCase();
    if (!client) continue;
    for (const id of tokscaleScanClientIds(client)) ids.add(id);
  }
  return [...ids].join(',');
}

function toWslMountPath(winPath) {
  const resolved = path.win32.resolve(winPath);
  const match = /^([A-Za-z]):\\(.*)$/.exec(resolved);
  if (!match) return null;
  return `/mnt/${match[1].toLowerCase()}/${match[2].replace(/\\/g, '/')}`;
}

function loadTokscaleVendorManifest() {
  const candidates = [
    path.join(__dirname, '..', '..', 'scripts', 'vendor', 'tokscale.json')
  ];
  for (const candidate of candidates) {
    try {
      return JSON.parse(fs.readFileSync(candidate, 'utf8'));
    } catch (_) {}
  }
  return null;
}

function wslHostCacheDir() {
  const base = process.env.LOCALAPPDATA || process.env.APPDATA || os.tmpdir();
  return path.join(base, 'Token Monitor', 'wsl-bin');
}

function spawnWslProcess(args, { timeoutMs = 60000, signal = null, spawn = childProcess.spawn } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('WSL command aborted'));
      return;
    }
    const child = spawn('wsl.exe', args, { windowsHide: true });
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      fn(value);
    };
    const onAbort = () => {
      try { child.kill('SIGTERM'); } catch (_) {}
      finish(reject, signal?.reason || new Error('WSL command timed out'));
    };
    const timer = setTimeout(onAbort, Math.max(1000, Number(timeoutMs) || 60000));
    signal?.addEventListener?.('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.on('error', (err) => finish(reject, err));
    child.on('close', (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code !== 0) finish(reject, new Error(stderr.trim() || `wsl.exe exited ${code}`));
      else finish(resolve, stdout);
    });
    child.stdin?.end();
  });
}

async function ensureHostLinuxTokscaleAsset(archKey, manifest, deps = {}) {
  const entry = manifest?.platforms?.[archKey];
  if (!entry?.asset || !entry?.sha256 || !manifest?.releaseRepo || !manifest?.releaseTag) return null;
  const cacheDir = deps.wslHostCacheDir || wslHostCacheDir();
  const cachedFile = path.join(cacheDir, `${manifest.releaseTag}-${entry.asset}`);
  try {
    const existing = fs.readFileSync(cachedFile);
    if (crypto.createHash('sha256').update(existing).digest('hex') === entry.sha256) {
      return cachedFile;
    }
  } catch (_) {}
  const fetchFn = deps.fetch || createOutboundFetch(withWindowsSystemProxyEnv(deps.env || process.env), deps);
  if (typeof fetchFn !== 'function') return null;
  const url = `https://github.com/${manifest.releaseRepo}/releases/download/${manifest.releaseTag}/${entry.asset}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WSL_BIN_DOWNLOAD_TIMEOUT_MS);
  const onParentAbort = () => controller.abort();
  deps.signal?.addEventListener?.('abort', onParentAbort, { once: true });
  try {
    const response = await fetchFn(url, { signal: controller.signal, redirect: 'follow' });
    if (!response.ok) return null;
    const contentLength = Number(response.headers.get('content-length') || 0);
    if (contentLength > WSL_BIN_MAX_BYTES) return null;
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > WSL_BIN_MAX_BYTES) return null;
    if (crypto.createHash('sha256').update(buffer).digest('hex') !== entry.sha256) return null;
    fs.mkdirSync(cacheDir, { recursive: true });
    const tmpFile = `${cachedFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpFile, buffer);
    try { fs.renameSync(tmpFile, cachedFile); } catch (_) {
      try { fs.unlinkSync(tmpFile); } catch (__) {}
    }
    return fs.existsSync(cachedFile) ? cachedFile : null;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
    deps.signal?.removeEventListener?.('abort', onParentAbort);
  }
}

async function resolveWslTokscaleBin(distro, deps = {}) {
  const now = (deps.now || Date.now)();
  const cached = wslTokscaleBinCache.get(distro);
  if (cached) {
    if (cached.bin) return cached.bin;
    if (now - cached.checkedAt < WSL_BIN_RETRY_COOLDOWN_MS) return null;
  }
  const spawnWsl = deps.spawnWsl || ((args, opts) => spawnWslProcess(args, { ...opts, spawn: deps.spawn }));
  try {
    const probeOut = await spawnWsl(
      ['-d', distro, '--', 'sh', '-lc', `if [ -x "$HOME/${WSL_BIN_CACHE_REL}" ]; then echo "$HOME/${WSL_BIN_CACHE_REL}"; elif command -v tokscale >/dev/null 2>&1; then command -v tokscale; else echo "__MISSING__:$(uname -m)"; fi`],
      { timeoutMs: 5000, signal: deps.signal }
    );
    const line = probeOut.trim().split(/\r?\n/).pop()?.trim() || '';
    if (line && !line.startsWith('__MISSING__:')) {
      wslTokscaleBinCache.set(distro, { bin: line, checkedAt: now });
      return line;
    }
    const machine = line.startsWith('__MISSING__:') ? line.slice('__MISSING__:'.length).trim() : '';
    const archKey = machine === 'x86_64' ? 'linux-x64' : machine === 'aarch64' ? 'linux-arm64' : null;
    if (archKey) {
      const manifest = deps.manifest || loadTokscaleVendorManifest();
      const hostAsset = await ensureHostLinuxTokscaleAsset(archKey, manifest, deps);
      const mountPath = hostAsset ? toWslMountPath(hostAsset) : null;
      if (mountPath) {
        const installedPath = await spawnWsl(
          ['-d', distro, '--', 'sh', '-lc', `mkdir -p "$HOME/.cache/token-monitor/bin" && cp "$1" "$HOME/${WSL_BIN_CACHE_REL}.tmp" && chmod 755 "$HOME/${WSL_BIN_CACHE_REL}.tmp" && mv -f "$HOME/${WSL_BIN_CACHE_REL}.tmp" "$HOME/${WSL_BIN_CACHE_REL}" && echo "$HOME/${WSL_BIN_CACHE_REL}"`, '--', mountPath],
          { timeoutMs: 15000, signal: deps.signal }
        );
        const bin = installedPath.trim().split(/\r?\n/).pop()?.trim() || '';
        if (bin) {
          wslTokscaleBinCache.set(distro, { bin, checkedAt: now });
          return bin;
        }
      }
    }
  } catch (_) {}
  wslTokscaleBinCache.set(distro, { bin: null, checkedAt: now });
  return null;
}

async function runNativeWslTokscale({
  distro,
  posixHome,
  bin,
  clients,
  flags,
  commandTimeoutMs,
  signal,
  offline = true,
  workspaces = true,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
}, deps = {}) {
  const expanded = expandWslTokscaleClients(clients);
  if (!expanded) return { entries: [] };
  const spawnWsl = deps.spawnWsl || ((args, opts) => spawnWslProcess(args, { ...opts, spawn: deps.spawn }));
  const buildArgs = (groupBy) => [
    '-d', distro, '--',
    'env', 'TOKSCALE_PRICING_CACHE_ONLY=1',
    bin,
    ...(offline ? ['--offline'] : []),
    '--bucket-timezone', timeZone,
    '--json',
    '--client', expanded,
    '--group-by', groupBy,
    ...flags,
    '--home', posixHome
  ];
  let stdout;
  try {
    stdout = await spawnWsl(
      buildArgs(workspaces ? TOKSCALE_WORKSPACE_GROUP_BY : TOKSCALE_SESSION_GROUP_BY),
      { timeoutMs: commandTimeoutMs, signal }
    );
  } catch (error) {
    if (!workspaces || !/group[- ]by|invalid value/i.test(String(error?.message || ''))) throw error;
    stdout = await spawnWsl(buildArgs(TOKSCALE_SESSION_GROUP_BY), { timeoutMs: commandTimeoutMs, signal });
  }
  return JSON.parse(stdout);
}

async function runNativeWslTokscaleGraph({
  distro,
  posixHome,
  bin,
  clients,
  commandTimeoutMs,
  signal,
  offline = true,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
}, deps = {}) {
  const expanded = expandWslTokscaleClients(clients);
  if (!expanded) return { contributions: [] };
  const spawnWsl = deps.spawnWsl || ((args, opts) => spawnWslProcess(args, { ...opts, spawn: deps.spawn }));
  const args = [
    '-d', distro, '--',
    'env', 'TOKSCALE_PRICING_CACHE_ONLY=1',
    bin,
    ...(offline ? ['--offline'] : []),
    'graph',
    '--bucket-timezone', timeZone,
    '--client', expanded,
    '--no-spinner',
    '--home', posixHome
  ];
  const stdout = await spawnWsl(args, { timeoutMs: commandTimeoutMs, signal });
  return JSON.parse(stdout);
}

async function collectWslHistory(options = {}, deps = {}) {
  const {
    clients,
    commandTimeoutMs,
    runGraph,
    logger,
    offline = false,
    offlinePricing = true,
    proxyEnv,
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  } = options;
  const graphs = [];
  throwIfAborted(options.signal, 'WSL history scan aborted');
  const clientsCsv = String(clients || '').split(',').map((c) => c.trim()).filter(Boolean)
    .filter((client) => !WSL_EXCLUDED_CLIENTS.has(client))
    .join(',');
  if (clientsCsv.length === 0) return { graphs };
  const canUseNativeWsl = Boolean(
    deps.runWslTokscaleGraph
    || deps.resolveWslTokscaleBin
    || (!process.env.NODE_TEST_CONTEXT && options.preferNativeWslTokscale !== false)
  );
  if (typeof runGraph !== 'function' && !canUseNativeWsl) return { graphs };
  for (const home of wslUsageHomes(deps)) {
    throwIfAborted(options.signal, 'WSL history scan aborted');
    const parsedHome = parseWslUncPath(home);
    let nativeBin = null;
    if (canUseNativeWsl && parsedHome && !deps.runWslTokscaleGraph) {
      nativeBin = await (deps.resolveWslTokscaleBin || resolveWslTokscaleBin)(
        parsedHome.distro,
        { ...deps, env: proxyEnv || deps.env, signal: options.signal }
      );
    }
    try {
      let graph = null;
      if (canUseNativeWsl && parsedHome && (deps.runWslTokscaleGraph || nativeBin)) {
        try {
          const runner = deps.runWslTokscaleGraph || runNativeWslTokscaleGraph;
          graph = await runner({
            distro: parsedHome.distro,
            posixHome: parsedHome.posixPath,
            bin: nativeBin,
            clients: clientsCsv,
            commandTimeoutMs,
            signal: options.signal,
            offline: offline || offlinePricing,
            timeZone
          }, deps);
        } catch (nativeError) {
          throwIfAborted(options.signal, 'WSL history scan aborted');
          if (typeof runGraph !== 'function') throw nativeError;
          if (typeof logger === 'function') {
            logger(`native wsl tokscale graph failed for ${home}, falling back to host tokscale: ${nativeError.message}`);
          }
        }
      }
      if (!graph && typeof runGraph === 'function') {
        graph = await runGraph({
          clients: clientsCsv,
          flags: ['--home', home],
          timeZone,
          commandTimeoutMs,
          signal: options.signal
        });
      }
      throwIfAborted(options.signal, 'WSL history scan aborted');
      if (graph && typeof graph === 'object') graphs.push(graph);
    } catch (error) {
      throwIfAborted(options.signal, 'WSL history scan aborted');
      if (typeof logger === 'function') logger(`wsl history scan failed for ${home}: ${error.message}`);
    }
  }
  return { graphs };
}

async function collectWslUsage(options = {}, deps = {}) {
  const {
    clients,
    trackedClients = clients,
    allTimeSince,
    commandTimeoutMs,
    allTimeTimeoutMs = commandTimeoutMs,
    runTokscale,
    logger,
    decoratePeriods,
    offline = false,
    offlinePricing = true,
    workspaces = true,
    proxyEnv,
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  } = options;
  const existsSync = deps.existsSync || fs.existsSync;
  const readdirSync = deps.readdirSync || fs.readdirSync;
  const bundle = emptyWslBundle();
  const detected = new Set();
  throwIfAborted(options.signal, 'WSL usage scan aborted');
  if (!trackedClients) return { bundle, detected: [] };
  // Only attribute markers for clients the user is actually tracking — a marker
  // for an untracked client must not surface in the panel.
  // Reasonix aggregate usage is supported on the host, but remains excluded
  // from WSL scans: Tokscale's Windows PathRoot::ReasonixHome conflicts with
  // the Linux-default `.reasonix/stats` path inside WSL. Native session files
  // are local-only as well.
  const tracked = new Set(String(trackedClients).split(',').map((c) => c.trim()).filter(Boolean));
  const clientsCsv = String(clients || '').split(',').map((c) => c.trim()).filter(Boolean)
    .filter((client) => !WSL_EXCLUDED_CLIENTS.has(client))
    .join(',');
  // Native-in-WSL Linux tokscale avoids 9P SQLite WAL locking failures for
  // SQLite-backed clients (Antigravity, OpenCode, Hermes, ZCode, etc.).
  // Under node --test without an explicit native hook, keep using the injected
  // runTokscale stub so unit tests remain isolated from host wsl.exe.
  const canUseNativeWsl = Boolean(
    deps.runWslTokscale
    || deps.resolveWslTokscaleBin
    || (!process.env.NODE_TEST_CONTEXT && options.preferNativeWslTokscale !== false)
  );
  for (const home of wslUsageHomes(deps)) {
    throwIfAborted(options.signal, 'WSL usage scan aborted');
    // Attribution is marker-based, independent of whether a parser returns data.
    const homeDataClients = homeHasData(home, existsSync, readdirSync);
    for (const id of homeDataClients) {
      if (tracked.has(id)) detected.add(id);
    }
    // Tokscale 4.6+ keeps explicit --home scans isolated from host-native roots,
    // so every requested client can be passed through for each discovered home.
    // Keep the empty guard because an empty --client expands to all clients.
    if (clientsCsv.length === 0 || (typeof runTokscale !== 'function' && !canUseNativeWsl)) continue;
    const parsedHome = parseWslUncPath(home);
    let nativeBin = null;
    if (canUseNativeWsl && parsedHome && !deps.runWslTokscale) {
      nativeBin = await (deps.resolveWslTokscaleBin || resolveWslTokscaleBin)(
        parsedHome.distro,
        { ...deps, env: proxyEnv || deps.env, signal: options.signal }
      );
    }
    const scanPeriod = async (periodFlags, timeoutMs) => {
      if (canUseNativeWsl && parsedHome && (deps.runWslTokscale || nativeBin)) {
        try {
          const runner = deps.runWslTokscale || runNativeWslTokscale;
          return await runner({
            distro: parsedHome.distro,
            posixHome: parsedHome.posixPath,
            bin: nativeBin,
            clients: clientsCsv,
            flags: periodFlags,
            commandTimeoutMs: timeoutMs,
            signal: options.signal,
            offline: offline || offlinePricing,
            workspaces,
            timeZone
          }, deps);
        } catch (nativeError) {
          throwIfAborted(options.signal, 'WSL usage scan aborted');
          if (typeof runTokscale !== 'function') throw nativeError;
          if (typeof logger === 'function') {
            logger(`native wsl tokscale failed for ${home}, falling back to host tokscale: ${nativeError.message}`);
          }
        }
      }
      return runTokscale({
        clients: clientsCsv,
        flags: [...periodFlags, '--home', home],
        commandTimeoutMs: timeoutMs,
        signal: options.signal
      });
    };
    try {
      // Serial on purpose (issue #15): never run these concurrently.
      const todayJson = await scanPeriod(['--today'], commandTimeoutMs);
      throwIfAborted(options.signal, 'WSL usage scan aborted');
      const monthJson = await scanPeriod(['--month'], commandTimeoutMs);
      throwIfAborted(options.signal, 'WSL usage scan aborted');
      const allTimeJson = await scanPeriod(['--since', allTimeSince], allTimeTimeoutMs);
      throwIfAborted(options.signal, 'WSL usage scan aborted');
      const periods = {
        today: extractUsageFromTokscale(todayJson),
        month: extractUsageFromTokscale(monthJson),
        allTime: extractUsageFromTokscale(allTimeJson)
      };
      if (typeof decoratePeriods === 'function') decoratePeriods(periods, home);
      bundle.today = mergePeriods(bundle.today, periods.today);
      bundle.month = mergePeriods(bundle.month, periods.month);
      bundle.allTime = mergePeriods(bundle.allTime, periods.allTime);
    } catch (error) {
      throwIfAborted(options.signal, 'WSL usage scan aborted');
      if (typeof logger === 'function') logger(`wsl usage scan failed for ${home}: ${error.message}`);
    }
  }
  return { bundle, detected: [...detected] };
}

module.exports = {
  WSL_DATA_MARKERS,
  MARKER_CLIENTS,
  collectWslHistory,
  collectWslUsage,
  emptyWslBundle,
  expandWslTokscaleClients,
  homeHasData,
  isWslInstalled,
  listRunningWslDistros,
  listRunningWslDistrosAsync,
  parseRunningWslDistros,
  parseWslUncPath,
  probeWslState,
  resolveWslTokscaleBin,
  runNativeWslTokscale,
  runNativeWslTokscaleGraph,
  wslDistroHomes,
  wslUsageHomes,
  _clearWslTokscaleBinCache: () => wslTokscaleBinCache.clear()
};
