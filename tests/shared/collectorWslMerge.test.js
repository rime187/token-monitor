'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { collectUsageOnce: collectUsage, localTodayKey } = require('../../src/shared/collector');
const { emptyPeriod } = require('../../src/shared/usage');

// These cases exercise the optional WSL path; callers must opt in explicitly.
const collectUsageOnce = (options) => collectUsage({ wslScanEnabled: true, ...options });

test('omitting the WSL setting skips discovery and ignores a saved WSL anchor', async () => {
  const summary = await collectUsage({
    clients: 'claude,gemini', platform: 'win32', limitsEnabled: false,
    runTokscale: windowsTokscale, wslAnchor: bundleWith(9), refreshWsl: true,
    collectWslUsage: () => { assert.fail('must not scan WSL without opt-in'); },
    probeWslState: () => { assert.fail('must not probe WSL without opt-in'); }
  });
  assert.equal(summary.today.totalTokens, 20);
  assert.deepEqual(summary.wslStatus, { state: 'disabled', detected: [], withData: [] });
});

function bundleWith(clientTokens) {
  const mk = () => { const p = emptyPeriod(); p.totalTokens = clientTokens; p.clients = { gemini: clientTokens }; return p; };
  return { today: mk(), month: mk(), allTime: mk() };
}

// Stub tokscale so the Windows scan reports only claude usage.
async function windowsTokscale() {
  return { entries: [{ client: 'claude', sessionId: 's1', model: 'claude-opus-4-8', input: 20, output: 0, cost: 0 }] };
}

test('full tick merges WSL bundle and marks WSL-only client active', async () => {
  let anchorCaptured = null;
  const summary = await collectUsageOnce({
    clients: 'claude,gemini',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    runTokscale: windowsTokscale,
    collectWslUsage: async () => ({ bundle: bundleWith(9), detected: ['gemini'] }),
    onAnchorComputed: (x) => { anchorCaptured = x; }
  });
  // merged totals: windows 20 + wsl 9
  assert.equal(summary.today.totalTokens, 29);
  assert.deepEqual(summary.today.clients, { claude: 20, gemini: 9 });
  // gemini has no Windows data dir but has WSL usage -> active
  assert.equal(summary.clientStatus.gemini, 'active');
  // anchor basis is Windows-only
  assert.equal(anchorCaptured.windowsPeriods.today.totalTokens, 20);
  assert.equal(anchorCaptured.wslBundle.today.totalTokens, 9);
});

test('WSL scans receive fork-only Proma like any other tokscale client', async () => {
  let wslOptions = null;
  await collectUsageOnce({
    clients: 'claude,proma',
    env: {},
    allTimeSince: '2025-01-01',
    now: '2026-07-10T08:00:00.000Z',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    runTokscale: windowsTokscale,
    collectWslUsage: async (options) => {
      wslOptions = options;
      return { bundle: { today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() }, detected: [] };
    }
  });
  assert.equal(wslOptions.commandTimeoutMs, 1000);
  assert.equal(wslOptions.allTimeTimeoutMs, 300000);
  assert.equal(wslOptions.clients, 'claude,proma');
  assert.equal(wslOptions.trackedClients, 'claude,proma');
});

test('watch tick reuses wslAnchor and does not rescan WSL', async () => {
  let wslCalls = 0;
  const anchor = { dateKey: localTodayKey(), today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() };
  const summary = await collectUsageOnce({
    clients: 'claude,gemini',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    runTokscale: windowsTokscale,
    todayOnlyAnchor: anchor,
    wslAnchor: bundleWith(9),
    collectWslUsage: async () => { wslCalls += 1; return { bundle: bundleWith(0), detected: [] }; }
  });
  assert.equal(wslCalls, 0); // reused, not rescanned
  assert.equal(summary.today.clients.gemini, 9); // frozen WSL contribution present
});

test('interval anchored tick with refreshWsl rescans WSL and updates anchor', async () => {
  let wslCalls = 0;
  let capturedWsl = null;
  const anchor = { dateKey: localTodayKey(), today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() };
  const firstBundle = bundleWith(9);
  const secondBundle = bundleWith(15);
  let useSecond = false;

  const summary = await collectUsageOnce({
    clients: 'claude,gemini',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    runTokscale: windowsTokscale,
    todayOnlyAnchor: anchor,
    wslAnchor: bundleWith(3),     // frozen snapshot that would be used by a watch tick
    refreshWsl: true,             // interval tick: refresh WSL independently
    collectWslUsage: async () => {
      wslCalls += 1;
      const b = useSecond ? secondBundle : firstBundle;
      useSecond = true;
      return { bundle: b, detected: ['gemini'] };
    },
    onAnchorComputed: (x) => { capturedWsl = x.wslBundle; }
  });

  // WSL was rescanned (not reused from wslAnchor)
  assert.equal(wslCalls, 1, 'interval anchored tick must rescan WSL');

  // The frozen anchor had gemini=3, but fresh scan returned gemini=9
  assert.equal(summary.today.clients.gemini, 9, 'fresh WSL data must be used');

  // onAnchorComputed must reflect the freshly scanned WSL data
  assert.equal(capturedWsl.today.clients.gemini, 9, 'anchor callback must have fresh WSL');

  // Second call: verify refreshWsl=false (watch mode) reuses wslAnchor instead
  wslCalls = 0;
  await collectUsageOnce({
    clients: 'claude,gemini',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    runTokscale: windowsTokscale,
    todayOnlyAnchor: anchor,
    wslAnchor: capturedWsl,        // updated anchor from the interval refresh
    collectWslUsage: async () => { wslCalls += 1; return { bundle: bundleWith(0), detected: [] }; }
  });
  assert.equal(wslCalls, 0, 'watch tick must reuse wslAnchor, not rescan');
});

test('wslScanEnabled:false skips the WSL scan entirely', async () => {
  let wslCalls = 0;
  const summary = await collectUsageOnce({
    clients: 'claude,gemini',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    wslScanEnabled: false,
    runTokscale: windowsTokscale,
    collectWslUsage: async () => { wslCalls += 1; return { bundle: bundleWith(9), detected: ['gemini'] }; }
  });
  assert.equal(wslCalls, 0); // WSL scan never invoked
  assert.equal(summary.today.totalTokens, 20); // windows-only, no WSL contribution
  assert.deepEqual(summary.today.clients, { claude: 20 }); // gemini (WSL-only) absent
  assert.notEqual(summary.clientStatus.gemini, 'active'); // not active without WSL usage
});

test('wslStatus active lists detected and withData when WSL has usage', async () => {
  const summary = await collectUsageOnce({
    clients: 'claude,gemini',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    platform: 'win32',
    runTokscale: windowsTokscale,
    collectWslUsage: async () => ({ bundle: bundleWith(9), detected: ['gemini'] }),
    probeWslState: () => 'ok'
  });
  assert.equal(summary.wslStatus.state, 'active');
  assert.deepEqual(summary.wslStatus.detected, ['gemini']);
  assert.deepEqual(summary.wslStatus.withData, ['gemini']);
});

test('wslStatus is null on non-Windows platforms', async () => {
  const summary = await collectUsageOnce({
    clients: 'claude,gemini',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    platform: 'darwin',
    runTokscale: windowsTokscale,
    collectWslUsage: async () => ({ bundle: bundleWith(9), detected: ['gemini'] }),
    probeWslState: () => 'ok'
  });
  assert.equal(summary.wslStatus, null);
});

test('wslStatus is not-installed when WSL is absent (still a non-null panel state)', async () => {
  const summary = await collectUsageOnce({
    clients: 'claude',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    platform: 'win32',
    runTokscale: windowsTokscale,
    collectWslUsage: async () => ({ bundle: bundleWith(0), detected: [] }),
    probeWslState: () => 'not-installed'
  });
  assert.deepEqual(summary.wslStatus, { state: 'not-installed', detected: [], withData: [] });
});

test('watch tick preserves wslStatus.detected from the frozen anchor', async () => {
  const summary = await collectUsageOnce({
    clients: 'claude,gemini',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    runTokscale: windowsTokscale,
    platform: 'win32',
    todayOnlyAnchor: { dateKey: localTodayKey(), today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() },
    wslAnchor: bundleWith(9),
    wslStatus: { state: 'active', detected: ['gemini'], withData: ['gemini'] }, // frozen from the last full scan
    collectWslUsage: async () => ({ bundle: bundleWith(0), detected: [] }),
    probeWslState: () => 'ok'
  });
  assert.deepEqual(summary.wslStatus.detected, ['gemini']); // not [] despite frozen tick
});

test('anchored watch tick reuses frozen wslStatus without re-probing', async () => {
  let probes = 0;
  const frozen = { state: 'no-data', detected: ['hermes'], withData: [] };
  const summary = await collectUsageOnce({
    clients: 'claude,gemini',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    runTokscale: windowsTokscale,
    platform: 'win32',
    todayOnlyAnchor: { dateKey: localTodayKey(), today: emptyPeriod(), month: emptyPeriod(), allTime: emptyPeriod() },
    wslAnchor: bundleWith(9),
    wslStatus: frozen,                // frozen snapshot from the last full scan
    collectWslUsage: async () => ({ bundle: bundleWith(0), detected: [] }),
    probeWslState: () => { probes += 1; return 'ok'; }
  });
  assert.equal(probes, 0, 'anchored watch tick must NOT spawn the WSL readiness probe');
  assert.deepEqual(summary.wslStatus, frozen); // reused verbatim, not recomputed
});

test('wslStatus disabled when wslScanEnabled is false (no scan run)', async () => {
  let called = 0;
  const summary = await collectUsageOnce({
    clients: 'claude',
    allTimeSince: '2025-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev1',
    limitsEnabled: false,
    wslScanEnabled: false,
    platform: 'win32',
    runTokscale: windowsTokscale,
    collectWslUsage: async () => { called += 1; return { bundle: bundleWith(9), detected: ['gemini'] }; }
  });
  assert.equal(called, 0);
  assert.deepEqual(summary.wslStatus, { state: 'disabled', detected: [], withData: [] });
});

test('collectUsageOnce merges WSL2 history graphs into daily archive, totals, and streaks without double-counting today', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-wsl-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archivePath = path.join(dir, 'daily-history-calendars.json');

  const now = new Date(2026, 11, 13, 21, 0, 0);
  const wslToday = emptyPeriod();
  wslToday.totalTokens = 250;
  wslToday.clients = { antigravity: 250 };
  wslToday.models = { 'gemini-4-neon': 250 };
  wslToday.clientModels = { antigravity: { 'gemini-4-neon': 250 } };
  const wslAll = emptyPeriod();
  wslAll.totalTokens = 1050;
  wslAll.clients = { antigravity: 1050 };
  wslAll.models = { 'gemini-4-neon': 1050 };
  wslAll.clientModels = { antigravity: { 'gemini-4-neon': 1050 } };

  const hostGraph = {
    contributions: [
      {
        date: '2026-12-08',
        activeTimeMs: 1000,
        clients: [{
          client: 'antigravity-extension',
          modelId: 'gemini-4-neon',
          tokens: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
          cost: 0.1,
          messages: 1
        }]
      },
      {
        date: '2026-12-13',
        activeTimeMs: 2000,
        clients: [{
          client: 'antigravity-extension',
          modelId: 'gemini-4-neon',
          tokens: { input: 90, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
          cost: 0.09,
          messages: 1
        }]
      }
    ],
    timeMetrics: { totalActiveTimeMs: 3000, longestContinuousMs: 1500, maxConcurrentSessions: 1, sessionCount: 2 }
  };

  const wslGraph = {
    contributions: [
      {
        date: '2026-12-08',
        activeTimeMs: 4000,
        clients: [{
          client: 'antigravity-extension',
          modelId: 'gemini-4-neon',
          tokens: { input: 350, output: 30, cacheRead: 0, cacheWrite: 0, reasoning: 20 },
          cost: 0.4,
          messages: 3
        }]
      },
      {
        date: '2026-12-09',
        activeTimeMs: 5000,
        clients: [{
          client: 'antigravity-extension',
          modelId: 'gemini-4-neon',
          tokens: { input: 400, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
          cost: 0.4,
          messages: 2
        }]
      },
      {
        date: '2026-12-13',
        activeTimeMs: 6000,
        clients: [{
          client: 'antigravity-extension',
          modelId: 'gemini-4-neon',
          tokens: { input: 200, output: 30, cacheRead: 0, cacheWrite: 0, reasoning: 20 },
          cost: 0.25,
          messages: 2
        }]
      }
    ],
    timeMetrics: { totalActiveTimeMs: 15000, longestContinuousMs: 5000, maxConcurrentSessions: 2, sessionCount: 7 }
  };

  const summary = await collectUsageOnce({
    clients: 'antigravity',
    allTimeSince: '2024-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev-wsl-hist',
    limitsEnabled: false,
    projectsEnabled: false,
    now,
    historyEnabled: true,
    includeHistory: true,
    dailyHistoryArchiveEnabled: true,
    dailyHistoryArchiveWriteEnabled: true,
    dailyHistoryArchiveOptions: { path: archivePath },
    runTokscale: async () => ({
      entries: [{ client: 'antigravity-extension', sessionId: 'win-1', model: 'gemini-4-neon', input: 90, output: 0, cost: 0.09 }]
    }),
    runGraph: async () => hostGraph,
    collectWslUsage: async () => ({
      bundle: { today: wslToday, month: wslAll, allTime: wslAll },
      detected: ['antigravity']
    }),
    collectWslHistory: async () => ({ graphs: [wslGraph] })
  });

  const byDate = Object.fromEntries(summary.history.daily.map((d) => [d.date, d]));
  // Same-day host (100) + WSL2 (400) must SUM, never MAX
  assert.equal(byDate['2026-12-08'].tokens, 500);
  assert.equal(byDate['2026-12-08'].perClient.antigravity.tokens, 500);
  // WSL2-only day (2026-12-09) must be retained in history
  assert.equal(byDate['2026-12-09'].tokens, 400);
  assert.equal(byDate['2026-12-09'].perClient.antigravity.tokens, 400);
  // Today host (90) + WSL2 (250) = 340, NOT double-counted with liveDays
  assert.equal(byDate['2026-12-13'].tokens, 340);
  assert.equal(summary.today.totalTokens, 340);
  assert.equal(summary.history.summary.totalTokens, 1240);
  assert.equal(summary.history.summary.activeDays, 3);
  assert.equal(summary.history.summary.activeTimeMs, 18000);
});

test('collectUsageOnce merges WSL2 history when archive is disabled and skips WSL history when wslScanEnabled is false', async () => {
  const now = new Date(2026, 11, 13, 21, 0, 0);
  const hostGraph = {
    contributions: [{
      date: '2026-12-08',
      activeTimeMs: 1000,
      clients: [{ client: 'antigravity', modelId: 'm1', tokens: { input: 100 }, cost: 0.1, messages: 1 }]
    }]
  };
  const wslGraph = {
    contributions: [{
      date: '2026-12-08',
      activeTimeMs: 2500,
      clients: [{ client: 'antigravity-extension', modelId: 'm1', tokens: { input: 200 }, cost: 0.2, messages: 2 }]
    }]
  };

  const withWsl = await collectUsageOnce({
    clients: 'antigravity',
    allTimeSince: '2024-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev-no-archive',
    limitsEnabled: false,
    projectsEnabled: false,
    now,
    historyEnabled: true,
    includeHistory: true,
    dailyHistoryArchiveEnabled: false,
    runTokscale: async () => ({ entries: [] }),
    runGraph: async () => hostGraph,
    collectWslUsage: async () => ({ bundle: bundleWith(0), detected: [] }),
    collectWslHistory: async () => ({ graphs: [wslGraph] })
  });
  assert.equal(withWsl.history.summary.totalTokens, 300);
  assert.equal(withWsl.history.daily[0].perClient.antigravity.tokens, 300);

  let wslHistoryCalls = 0;
  const withoutWsl = await collectUsage({
    clients: 'antigravity',
    allTimeSince: '2024-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev-no-wsl',
    limitsEnabled: false,
    projectsEnabled: false,
    wslScanEnabled: false,
    now,
    historyEnabled: true,
    includeHistory: true,
    dailyHistoryArchiveEnabled: false,
    runTokscale: async () => ({ entries: [] }),
    runGraph: async () => hostGraph,
    collectWslHistory: async () => { wslHistoryCalls += 1; return { graphs: [wslGraph] }; }
  });
  assert.equal(wslHistoryCalls, 0);
  assert.equal(withoutWsl.history.summary.totalTokens, 100);
});

test('startCollector persists refreshed WSL anchor on refreshWsl and refreshClient updates WSL', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tmpShared = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-wsl-anchor-persist-'));
  const originalSharedDir = process.env.TOKEN_MONITOR_SHARED_DIR;
  process.env.TOKEN_MONITOR_SHARED_DIR = tmpShared;
  t.after(() => {
    if (originalSharedDir === undefined) delete process.env.TOKEN_MONITOR_SHARED_DIR;
    else process.env.TOKEN_MONITOR_SHARED_DIR = originalSharedDir;
    fs.rmSync(tmpShared, { recursive: true, force: true });
  });

  const { startCollector } = require('../../src/shared/collector');
  let wslTokens = 10;
  let wslCalls = 0;
  const updates = [];
  const handle = startCollector({
    clients: 'claude,gemini',
    allTimeSince: '2024-01-01',
    commandTimeoutMs: 1000,
    deviceId: 'dev-wsl-persist',
    agentVersion: 'test',
    limitsEnabled: false,
    historyEnabled: false,
    projectsEnabled: false,
    watchEnabled: false,
    wslScanEnabled: true,
    intervalMs: 60 * 60 * 1000,
    homeDir: tmpShared,
    pricingCatalogTimers: { setTimeout: () => 1, clearTimeout() {} },
    runTokscale: windowsTokscale,
    collectWslUsage: async () => {
      wslCalls += 1;
      return { bundle: bundleWith(wslTokens), detected: ['gemini'] };
    },
    probeWslState: () => 'ok',
    onUpdate: (summary) => updates.push(summary)
  });
  t.after(() => handle.stop());

  const waitUntil = (pred) => new Promise((resolve, reject) => {
    const deadline = Date.now() + 2000;
    const timer = setInterval(() => {
      if (pred()) { clearInterval(timer); resolve(); }
      else if (Date.now() > deadline) { clearInterval(timer); reject(new Error('timeout')); }
    }, 5);
  });

  await waitUntil(() => updates.length >= 1);
  assert.equal(wslCalls, 1);
  const anchorFile = path.join(tmpShared, 'collector-anchor.json');
  assert.equal(JSON.parse(fs.readFileSync(anchorFile, 'utf8')).wslBundle.today.totalTokens, 10);

  // refreshClient should rescan WSL when wslScanEnabled is true and persist the updated wslBundle
  wslTokens = 45;
  await handle.refreshClient('gemini');
  assert.equal(wslCalls, 2);
  assert.equal(updates.at(-1).today.clients.gemini, 45);
  assert.equal(JSON.parse(fs.readFileSync(anchorFile, 'utf8')).wslBundle.today.totalTokens, 45);
});
