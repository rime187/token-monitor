'use strict';

const { abortError } = require('../../probeDeadline');

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');
const { appVersion } = require('../../appVersion');
const { hashKey } = require('../../hashKey');
const { errorWithStatus } = require('../../limits/providerHelpers');
const defaultWindowsTcpTable = require('../../windowsTcpTable');
const defaultWindowsProcessTable = require('../../windowsProcessTable');
const { listRunningWslDistrosAsync, wslDistroHomes } = require('../../wslUsage');

const DEFAULT_PROBE_TIMEOUT_MS = 12000;
const DEFAULT_RPC_TIMEOUT_MS = 12000;
const WIN32_ANTIGRAVITY_NAME_PREFIXES = Object.freeze([
  'language_server',
  'language-server',
  'agy',
  'antigravity'
]);
const QUOTA_GROUP_ORDER = Object.freeze(['gemini', 'gemini 4 argon', 'claude/gpt']);

function quotaGroupRank(name) {
  const rank = QUOTA_GROUP_ORDER.indexOf(String(name || '').toLowerCase());
  return rank < 0 ? QUOTA_GROUP_ORDER.length : rank;
}

function probeTimeoutError() {
  return errorWithStatus('unavailable', 'Antigravity probe timed out');
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}

function remainingMs(deadlineMs) {
  return Math.max(0, deadlineMs - Date.now());
}

function boundedTimeoutMs(deadlineMs, maximum = DEFAULT_RPC_TIMEOUT_MS) {
  const remaining = remainingMs(deadlineMs);
  if (remaining <= 0) throw probeTimeoutError();
  return Math.max(1, Math.min(maximum, remaining));
}

function promiseBeforeDeadline(factory, deadlineMs, maximum = DEFAULT_RPC_TIMEOUT_MS, signal = null) {
  const timeoutMs = boundedTimeoutMs(deadlineMs, maximum);
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      fn(value);
    };
    const onAbort = () => finish(reject, abortError(signal));
    const timer = setTimeout(() => finish(reject, probeTimeoutError()), timeoutMs);
    signal?.addEventListener?.('abort', onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    Promise.resolve()
      .then(() => factory(timeoutMs))
      .then((value) => finish(resolve, value), (error) => finish(reject, error));
  });
}

function callBeforeDeadline(call, args, deadlineMs, maximum = DEFAULT_RPC_TIMEOUT_MS) {
  return promiseBeforeDeadline(
    (timeoutMs) => call({ ...args, timeoutMs }),
    deadlineMs,
    maximum,
    args.signal
  );
}

function firstTrimmedString(...values) {
  for (const value of values) {
    const text = String(value || '').trim();
    if (text) return text;
  }
  return null;
}

function preferredPlanInfoName(planInfo) {
  return firstTrimmedString(
    planInfo?.planDisplayName,
    planInfo?.displayName,
    planInfo?.productName,
    planInfo?.planName,
    planInfo?.planShortName
  );
}

function isLanguageServerCommand(lowerCommand) {
  return /(?:^|[\s/\\])language(?:_|-)server(?:[_-][a-z0-9]+)*(?:\.exe)?(\s|$)/.test(lowerCommand);
}

function isAntigravityCommand(lowerCommand) {
  if (lowerCommand.includes('--app_data_dir') && lowerCommand.includes('antigravity')) return true;
  if (lowerCommand.includes('/antigravity/') || lowerCommand.includes('\\antigravity\\')) return true;
  if (lowerCommand.includes('/antigravity.app/') || lowerCommand.includes('\\antigravity\\')) return true;
  if (lowerCommand.includes('/.antigravity-server/') || lowerCommand.includes('\\.antigravity-server\\')) return true;
  return false;
}

// The Antigravity CLI (`agy` / `antigravity-cli`) hosts the same local language
// server as the IDE, but launches it without a `--csrf_token` flag and under a
// different process name. Path-anchor the match so unrelated binaries/arguments
// (e.g. `/opt/imagytool/...`, `legacy-agent`) do not match.
// `--hub` turns the CLI into a network-facing RPC service that does require a
// CSRF token, so the flag is matched once here and reused by the "we saw it but
// it had no token" diagnostic.
function isHubModeCommand(command) {
  return /(?:^|\s)--hub(?:\s|=|$)/.test(command);
}

function isAntigravityCliCommand(lowerCommand) {
  if (/(^|[/\\])(antigravity-cli|antigravity_cli)([\s/\\]|$)/.test(lowerCommand)) return true;
  if (/(^|[/\\])agy(\.exe)?(\s|$)/.test(lowerCommand)) {
    return isLanguageServerCommand(lowerCommand) || isHubModeCommand(lowerCommand);
  }
  return false;
}

function isAntigravityIdeCommand(lowerCommand) {
  return [
    'antigravity ide.app/',
    'antigravity ide.app\\',
    '--app_data_dir antigravity-ide',
    '--app_data_dir=antigravity-ide',
    '/extensions/antigravity/bin/language_server',
    '\\extensions\\antigravity\\bin\\language_server'
  ].some((marker) => lowerCommand.includes(marker));
}

// Classify a process command line as the Antigravity IDE language server, the
// Antigravity CLI language server, or neither. IDE takes precedence so its
// CSRF-token requirement is preserved.
function antigravityProcessKind(lowerCommand) {
  if (isLanguageServerCommand(lowerCommand) && isAntigravityCommand(lowerCommand)) {
    return isAntigravityIdeCommand(lowerCommand) ? 'ide' : 'app';
  }
  if (isAntigravityCliCommand(lowerCommand)) return 'cli';
  return null;
}

const PROCESS_KIND_ORDER = Object.freeze(['app', 'cli', 'ide']);

function sortProcessInfos(infos) {
  const rank = (kind) => {
    const index = PROCESS_KIND_ORDER.indexOf(kind);
    return index === -1 ? PROCESS_KIND_ORDER.length : index;
  };
  return [...infos].sort((a, b) => rank(a.kind) - rank(b.kind) || a.pid - b.pid);
}

function extractFlag(flag, command) {
  const escaped = flag.replace(/[-\\^$*+?.()|[\]{}]/g, '\\$&');
  const re = new RegExp(`${escaped}[=\\s]+([^\\s]+)`, 'i');
  const match = command.match(re);
  return match ? match[1] : null;
}

function extractPortFlag(flag, command) {
  const raw = extractFlag(flag, command);
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 && n < 65536 ? n : null;
}

// `Win32_Process.CommandLine` reports the command line a process was created
// with, verbatim: whoever launched it quotes the executable path when it
// contains spaces, and PowerShell quotes it even when it does not, so the
// closing quote reaches us as part of the line. Unwrap that one leading pair so
// the matchers above keep anchoring on path separators and whitespace alone;
// quoted flag values further along the line are left untouched.
function commandForMatching(command) {
  return command.replace(/^"([^"]+)"(?=\s|$)/, '$1').toLowerCase();
}

function isDesktopHubCommand(command) {
  return /(?:^|\s)--read_host_bridge_token_from_stdin(?:\s|$)/.test(command)
    && extractFlag('--app_data_dir', command) === 'antigravity';
}

async function readDesktopHubs(homeDir) {
  const directory = path.join(homeDir, '.gemini', 'antigravity', 'daemon');
  const hubs = new Map();
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return hubs;
  }
  for (const entry of entries) {
    const port = Number(/^hub_(\d+)\.json$/.exec(entry.name)?.[1]);
    if (!entry.isFile() || !(port > 0 && port < 65536)) continue;
    const file = path.join(directory, entry.name);
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > 4096) continue;
      const { pid, httpPort, csrfToken } = JSON.parse(await fs.readFile(file, 'utf8'));
      if (!Number.isSafeInteger(pid) || pid <= 0 || httpPort !== port
          || typeof csrfToken !== 'string' || !/^[a-f0-9-]{32,}$/i.test(csrfToken)) continue;
      if (!hubs.has(pid) || stat.mtimeMs > hubs.get(pid).modifiedAt) {
        hubs.set(pid, { httpPort, csrfToken, modifiedAt: stat.mtimeMs });
      }
    } catch {
      // The service can replace or remove its descriptor during discovery.
    }
  }
  return hubs;
}

function parseProcessLine(line, desktopHubs) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;
  const split = trimmed.indexOf(' ');
  if (split <= 0) return null;
  const pid = Number(trimmed.slice(0, split));
  if (!Number.isFinite(pid) || pid <= 0) return null;
  const command = trimmed.slice(split + 1).trim();
  if (!command) return null;
  const lower = commandForMatching(command);
  const kind = antigravityProcessKind(lower);
  if (!kind) return null;
  const csrfToken = extractFlag('--csrf_token', command);
  const desktopHub = !csrfToken && kind === 'app' && isDesktopHubCommand(lower)
    ? desktopHubs?.get(pid)
    : null;
  const isHubMode = isHubModeCommand(command);
  const hubPort = extractPortFlag('--hub-port', command);
  // Desktop app/IDE language servers require a credential; newer desktop
  // builds supply it in their hub descriptor. The CLI generally needs none,
  // EXCEPT when running in hub mode (--hub flag), which acts as a network-facing
  // RPC service and requires CSRF protection like app/IDE.
  if ((kind !== 'cli' || isHubMode) && !csrfToken && !desktopHub) return null;
  return {
    pid,
    kind,
    csrfToken: csrfToken || desktopHub?.csrfToken || '',
    ...(desktopHub ? { desktopRpcPort: desktopHub.httpPort } : {}),
    extensionPort: extractPortFlag('--extension_server_port', command),
    extensionCsrfToken: extractFlag('--extension_server_csrf_token', command),
    hubPort: hubPort,
    commandLine: command
  };
}

async function readDesktopHubsFromHomes(homeDirs) {
  const merged = new Map();
  for (const homeDir of homeDirs) {
    const hubs = await readDesktopHubs(homeDir);
    for (const [pid, hub] of hubs) {
      if (!merged.has(pid) || hub.modifiedAt > merged.get(pid).modifiedAt) {
        merged.set(pid, hub);
      }
    }
  }
  return merged;
}

function runProcessText(cmd, args, { timeoutMs = 10000, deps = {}, emptyOnExitOne = false, stdinText = null } = {}) {
  const spawnFn = deps.spawn || spawn;
  return new Promise((resolve, reject) => {
    const child = spawnFn(cmd, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer;
    const signal = deps.signal;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => {
      try { child.kill('SIGTERM'); } catch (_) {}
      finish(reject, errorWithStatus('unavailable', `${cmd} timed out`));
    };
    timer = setTimeout(onAbort, timeoutMs);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (err) => finish(reject, err));
    child.on('close', (code) => {
      if (emptyOnExitOne && code === 1 && !stderr.trim()) {
        finish(resolve, '');
      } else if (code !== 0) {
        finish(reject, errorWithStatus('unavailable', stderr.trim() || `${cmd} exited ${code}`));
      } else {
        finish(resolve, stdout);
      }
    });
    if (stdinText !== null && stdinText !== undefined && child.stdin?.write) {
      child.stdin.write(stdinText);
    }
    child.stdin?.end();
  });
}

function processInfosFromText(stdout, desktopHubs) {
  const infos = [];
  let sawTokenlessCsrfClient = false;
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const info = parseProcessLine(trimmed, desktopHubs);
    if (info) {
      infos.push(info);
      continue;
    }
    const split = trimmed.indexOf(' ');
    const lower = split === -1 ? '' : commandForMatching(trimmed.slice(split + 1).trim());
    const kind = antigravityProcessKind(lower);
    if (!kind || extractFlag('--csrf_token', trimmed)) continue;
    // Desktop/IDE language servers and hub-mode CLI services both authenticate
    // with `--csrf_token`, so a tokenless one of either is a real
    // misconfiguration worth naming instead of reporting "not running". A plain
    // tokenless CLI is legitimately skippable and does not count here.
    if (kind !== 'cli' || isHubModeCommand(lower)) sawTokenlessCsrfClient = true;
  }
  return { infos: sortProcessInfos(infos), sawTokenlessCsrfClient };
}

async function requireDetectedProcessInfos(stdout, deps) {
  const desktopHubs = stdout.includes('--read_host_bridge_token_from_stdin')
    ? await readDesktopHubs(deps.homeDir || os.homedir())
    : undefined;
  const { infos, sawTokenlessCsrfClient } = processInfosFromText(stdout, desktopHubs);
  if (infos.length > 0) return infos;
  if (sawTokenlessCsrfClient) throw errorWithStatus('unavailable', 'Antigravity LS missing --csrf_token');
  throw errorWithStatus('notConfigured', 'Antigravity language server not running');
}

async function detectProcessInfosPosix(deps = {}) {
  const stdout = await runProcessText('ps', ['-ax', '-o', 'pid=,command='], {
    deps,
    timeoutMs: Math.min(8000, Number(deps.timeoutMs) || 8000)
  });
  return requireDetectedProcessInfos(stdout, deps);
}

async function detectProcessInfosWsl(deps = {}) {
  if (deps.includeWsl === false) return { infos: [], sawTokenlessCsrfClient: false };
  const distros = deps.listRunningWslDistrosAsync
    ? await deps.listRunningWslDistrosAsync(deps)
    : await listRunningWslDistrosAsync(deps);
  if (!Array.isArray(distros) || distros.length === 0) {
    return { infos: [], sawTokenlessCsrfClient: false };
  }
  const infos = [];
  let sawTokenlessCsrfClient = false;
  for (const distro of distros) {
    throwIfAborted(deps.signal);
    let stdout;
    try {
      stdout = await runProcessText('wsl.exe', ['-d', distro, '--', 'ps', '-ax', '-o', 'pid=,command='], {
        deps,
        timeoutMs: Math.min(5000, Number(deps.timeoutMs) || 5000)
      });
    } catch (_) {
      continue;
    }
    const homeDirs = deps.wslDistroHomes
      ? deps.wslDistroHomes(distro, deps)
      : wslDistroHomes(distro, deps);
    const desktopHubs = stdout.includes('--read_host_bridge_token_from_stdin')
      ? await readDesktopHubsFromHomes(homeDirs)
      : undefined;
    const parsed = processInfosFromText(stdout, desktopHubs);
    if (parsed.sawTokenlessCsrfClient) sawTokenlessCsrfClient = true;
    for (const info of parsed.infos) {
      infos.push({ ...info, wslDistro: distro });
    }
  }
  return { infos: sortProcessInfos(infos), sawTokenlessCsrfClient };
}

async function detectProcessInfosWin32(deps = {}) {
  let stdout = null;
  if (deps.windowsProcessTable || !deps.spawn) {
    const processTable = deps.windowsProcessTable || defaultWindowsProcessTable;
    const nativeList = processTable?.listWindowsProcesses?.({
      namePrefixes: WIN32_ANTIGRAVITY_NAME_PREFIXES
    });
    if (Array.isArray(nativeList)) {
      stdout = nativeList.map((entry) => `${entry.pid} ${entry.commandLine}`).join('\n');
    }
  }
  if (stdout === null) {
    // Surface both the IDE language server and the CLI (`agy` / `antigravity-cli`)
    // hosts; the command-line classifier (antigravityProcessKind) re-filters for
    // precision, so a broad Name filter here is safe.
    const script = `Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'language_server*' -or $_.Name -like 'language-server*' -or $_.Name -like 'agy*' -or $_.Name -like 'antigravity*' } | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }`;
    stdout = await runProcessText('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      deps,
      timeoutMs: Math.min(10000, Number(deps.timeoutMs) || 10000)
    });
  }
  const desktopHubs = stdout.includes('--read_host_bridge_token_from_stdin')
    ? await readDesktopHubs(deps.homeDir || os.homedir())
    : undefined;
  const { infos, sawTokenlessCsrfClient } = processInfosFromText(stdout, desktopHubs);
  if (infos.length > 0) return infos;

  // When Antigravity is switched to WSL2, the language server runs inside the
  // active WSL distro instead of on the Windows host.
  const wslResult = await detectProcessInfosWsl(deps);
  if (wslResult.infos.length > 0) return wslResult.infos;

  if (sawTokenlessCsrfClient || wslResult.sawTokenlessCsrfClient) {
    throw errorWithStatus('unavailable', 'Antigravity LS missing --csrf_token');
  }
  throw errorWithStatus('notConfigured', 'Antigravity language server not running');
}

async function detectProcessInfos(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform === 'win32') return detectProcessInfosWin32(deps);
  return detectProcessInfosPosix(deps);
}

async function detectProcessInfo(deps = {}) {
  const infos = await detectProcessInfos(deps);
  return infos[0];
}

async function listeningPortsPosix(pid, deps = {}) {
  let stdout;
  try {
    const sockets = deps.ipv4LoopbackOnly ? '-i4TCP' : '-iTCP';
    stdout = await runProcessText('lsof', ['-nP', sockets, '-sTCP:LISTEN', '-a', '-p', String(pid)], {
      deps,
      timeoutMs: Math.min(6000, Number(deps.timeoutMs) || 6000)
    });
  } catch (err) {
    throw errorWithStatus('unavailable', `lsof failed: ${err.message}`);
  }
  const ports = new Set();
  const re = deps.ipv4LoopbackOnly ? /\s127\.0\.0\.1:(\d+)\s+\(LISTEN\)/g : /:(\d+)\s+\(LISTEN\)/g;
  let match;
  while ((match = re.exec(stdout)) !== null) {
    const n = Number(match[1]);
    if (Number.isFinite(n)) ports.add(n);
  }
  if (ports.size === 0) throw errorWithStatus('unavailable', 'no listening ports for antigravity LS');
  return [...ports].sort((a, b) => a - b);
}

const WSL_LISTENING_PORTS_SCRIPT = [
  'import os, sys',
  'pid = int(sys.argv[1])',
  'loopback_only = sys.argv[2] == "1"',
  'inodes = set()',
  'fd_dir = f"/proc/{pid}/fd"',
  'for entry in os.listdir(fd_dir):',
  '  try:',
  '    target = os.readlink(os.path.join(fd_dir, entry))',
  '    if target.startswith("socket:[") and target.endswith("]"):',
  '      inodes.add(target[8:-1])',
  '  except OSError:',
  '    pass',
  'ports = set()',
  'def scan(path, ipv4):',
  '  try:',
  '    with open(path, "r", encoding="utf-8") as fh:',
  '      next(fh, None)',
  '      for line in fh:',
  '        parts = line.split()',
  '        if len(parts) < 10 or parts[3] != "0A" or parts[9] not in inodes:',
  '          continue',
  '        addr, port_hex = parts[1].split(":")',
  '        if loopback_only and (not ipv4 or addr.upper() != "0100007F"):',
  '          continue',
  '        port = int(port_hex, 16)',
  '        if 0 < port < 65536:',
  '          ports.add(port)',
  '  except OSError:',
  '    pass',
  'scan("/proc/net/tcp", True)',
  'if not loopback_only:',
  '  scan("/proc/net/tcp6", False)',
  'for port in sorted(ports):',
  '  print(port)'
].join('\n');

const WSL_CALL_LS_SCRIPT = [
  'import http.client, json, os, socket, ssl, sys, time',
  'req = json.loads(sys.stdin.read())',
  'host = req.get("host") or "127.0.0.1"',
  'port = int(req["port"])',
  'scheme = req.get("scheme") or "http"',
  'desktop_pid = req.get("desktopPid")',
  'timeout_sec = max(0.1, float(req.get("timeoutMs") or 12000) / 1000.0)',
  'def socket_owned(pid, srv_port, cli_port):',
  '  inodes = set()',
  '  fd_dir = f"/proc/{pid}/fd"',
  '  try:',
  '    for entry in os.listdir(fd_dir):',
  '      try:',
  '        target = os.readlink(os.path.join(fd_dir, entry))',
  '        if target.startswith("socket:[") and target.endswith("]"):',
  '          inodes.add(target[8:-1])',
  '      except OSError:',
  '        pass',
  '  except OSError:',
  '    return False',
  '  if not inodes:',
  '    return False',
  '  want_local = f"0100007F:{srv_port:04X}"',
  '  want_remote = f"0100007F:{cli_port:04X}"',
  '  try:',
  '    with open("/proc/net/tcp", "r", encoding="utf-8") as fh:',
  '      next(fh, None)',
  '      for line in fh:',
  '        parts = line.split()',
  '        if len(parts) >= 10 and parts[3] == "01" and parts[1].upper() == want_local and parts[2].upper() == want_remote and parts[9] in inodes:',
  '          return True',
  '  except OSError:',
  '    return False',
  '  return False',
  'sock = socket.create_connection((host, port), timeout=timeout_sec)',
  'try:',
  '  if desktop_pid:',
  '    if scheme != "http" or host != "127.0.0.1":',
  '      print(json.dumps({"error": "Invalid Antigravity desktop RPC endpoint", "status": "unavailable"}))',
  '      sys.exit(0)',
  '    local_port = sock.getsockname()[1]',
  '    owned = socket_owned(int(desktop_pid), port, local_port)',
  '    if not owned:',
  '      time.sleep(0.02)',
  '      owned = socket_owned(int(desktop_pid), port, local_port)',
  '    if not owned:',
  '      print(json.dumps({"error": "Antigravity no longer owns the connected RPC socket", "status": "unavailable"}))',
  '      sys.exit(0)',
  '  if scheme == "https":',
  '    ctx = ssl._create_unverified_context()',
  '    conn = http.client.HTTPSConnection(host, port, timeout=timeout_sec, context=ctx)',
  '    conn.sock = ctx.wrap_socket(sock, server_hostname=host)',
  '  else:',
  '    conn = http.client.HTTPConnection(host, port, timeout=timeout_sec)',
  '    conn.sock = sock',
  '  payload = json.dumps(req.get("body") or {}).encode("utf-8")',
  '  headers = {',
  '    "content-type": "application/json",',
  '    "content-length": str(len(payload)),',
  '    "connect-protocol-version": "1",',
  '    "x-codeium-csrf-token": str(req.get("csrfToken") or ""),',
  '    "user-agent": str(req.get("userAgent") or ""),',
  '    "connection": "close"',
  '  }',
  '  conn.request("POST", req["path"], body=payload, headers=headers)',
  '  res = conn.getresponse()',
  '  body = res.read().decode("utf-8", errors="replace")',
  '  print(json.dumps({"statusCode": res.status, "body": body}))',
  'except Exception as exc:',
  '  print(json.dumps({"error": str(exc), "status": "unavailable"}))',
  'finally:',
  '  try:',
  '    sock.close()',
  '  except Exception:',
  '    pass'
].join('\n');

async function listeningPortsWsl(distro, pid, deps = {}) {
  let stdout;
  try {
    stdout = await runProcessText(
      'wsl.exe',
      ['-d', distro, '--', 'python3', '-c', WSL_LISTENING_PORTS_SCRIPT, String(pid), deps.ipv4LoopbackOnly ? '1' : '0'],
      {
        deps,
        timeoutMs: Math.min(6000, Number(deps.timeoutMs) || 6000)
      }
    );
  } catch (err) {
    throw errorWithStatus('unavailable', `WSL listening port discovery failed: ${err.message}`);
  }
  const ports = new Set();
  for (const line of stdout.split(/\r?\n/)) {
    const n = Number(line.trim());
    if (Number.isFinite(n) && n > 0 && n < 65536) ports.add(n);
  }
  if (ports.size === 0) throw errorWithStatus('unavailable', 'no listening ports for antigravity LS');
  return [...ports].sort((a, b) => a - b);
}

async function listeningPortsWin32(pid, deps = {}) {
  if (deps.windowsTcpTable || !deps.spawn) {
    const tcpTable = deps.windowsTcpTable || defaultWindowsTcpTable;
    const nativePorts = tcpTable?.readWindowsListeningPorts?.(pid, {
      ipv4LoopbackOnly: Boolean(deps.ipv4LoopbackOnly)
    });
    if (Array.isArray(nativePorts)) {
      if (nativePorts.length === 0) throw errorWithStatus('unavailable', 'no listening ports for antigravity LS');
      return nativePorts;
    }
  }
  const loopbackFilter = deps.ipv4LoopbackOnly ? " | Where-Object LocalAddress -eq '127.0.0.1'" : '';
  const script = `Get-NetTCPConnection -OwningProcess ${pid} -State Listen -ErrorAction SilentlyContinue${loopbackFilter} | Select-Object -ExpandProperty LocalPort`;
  const stdout = await runProcessText('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    deps,
    timeoutMs: Math.min(6000, Number(deps.timeoutMs) || 6000)
  });
  const ports = new Set();
  for (const line of stdout.split(/\r?\n/)) {
    const n = Number(line.trim());
    if (Number.isFinite(n) && n > 0 && n < 65536) ports.add(n);
  }
  if (ports.size === 0) throw errorWithStatus('unavailable', 'no listening ports for antigravity LS');
  return [...ports].sort((a, b) => a - b);
}

async function listeningPorts(pid, deps = {}) {
  if (deps.wslDistro) return listeningPortsWsl(deps.wslDistro, pid, deps);
  const platform = deps.platform || process.platform;
  if (platform === 'win32') return listeningPortsWin32(pid, deps);
  return listeningPortsPosix(pid, deps);
}

const LS_SERVICE = 'exa.language_server_pb.LanguageServerService';
const USER_AGENT = `token-monitor/${appVersion()} (+https://github.com/Javis603/token-monitor)`;

function statusFromHttpCode(code) {
  if (code === 401 || code === 403) return 'unauthorized';
  if (code === 429) return 'sourceRateLimited';
  if (code >= 500) return 'unavailable';
  return 'unavailable';
}

async function desktopSocketOwned(port, pid, localPort, timeoutMs, deps) {
  if ((deps.platform || process.platform) === 'win32') {
    if (deps.windowsTcpTable || !deps.spawn) {
      const tcpTable = deps.windowsTcpTable || defaultWindowsTcpTable;
      const nativeOwned = tcpTable?.isWindowsLoopbackTcpSocketOwned?.({
        localPort: port,
        remotePort: localPort,
        owningPid: pid
      });
      if (typeof nativeOwned === 'boolean') return nativeOwned;
    }
    // Starting PowerShell for each RPC can consume the entire probe deadline.
    const netstat = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'netstat.exe');
    const table = await runProcessText(netstat, ['-no', '-p', 'tcp'], { timeoutMs, deps });
    const peer = table.split(/\r?\n/).map((line) => line.trim().split(/\s+/)).find(
      ([protocol, local, remote, , owner]) => protocol === 'TCP' && owner === String(pid)
        && local === `127.0.0.1:${port}` && remote === `127.0.0.1:${localPort}`
    );
    if (!peer) return false;
    if (peer[3] === 'ESTABLISHED') return true;
    // State names may be localized. Ask for the numeric state via the cmdlet.
    const script = `Get-NetTCPConnection -OwningProcess ${pid} -State Established -LocalAddress 127.0.0.1 -LocalPort ${port} -RemoteAddress 127.0.0.1 -RemotePort ${localPort} -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess`;
    const output = await runProcessText('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs, deps });
    return output.split(/\r?\n/).some((line) => line.trim() === String(pid));
  }
  const output = await runProcessText('lsof', ['-nP', '-a', '-p', String(pid), '-i4TCP', '-sTCP:ESTABLISHED', '-Fn'], { timeoutMs, deps, emptyOnExitOne: true });
  return output.split(/\r?\n/).includes(`n127.0.0.1:${port}->127.0.0.1:${localPort}`);
}

async function connectVerifiedDesktopSocket(port, pid, timeoutMs, parentSignal, deps) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = parentSignal ? AbortSignal.any([timeout, parentSignal]) : timeout;
  const socket = net.createConnection({ host: '127.0.0.1', port, signal });
  // The HTTP client has not attached its socket listeners yet.
  const ignoreSocketError = () => {};
  socket.on('error', ignoreSocketError);
  try {
    await once(socket, 'connect', { signal });
    const localPort = socket.localPort;
    const ownershipDeps = { ...deps, signal };
    let owned = await desktopSocketOwned(port, pid, localPort, timeoutMs, ownershipDeps);
    throwIfAborted(signal);
    if (!owned && !socket.destroyed) {
      // The handshake can finish before the server accepts the connection.
      await delay(20, undefined, { signal });
      if (!socket.destroyed) {
        owned = await desktopSocketOwned(port, pid, localPort, timeoutMs, ownershipDeps);
      }
    }
    throwIfAborted(signal);
    if (!owned || socket.destroyed) throw errorWithStatus('unavailable', 'Antigravity no longer owns the connected RPC socket');
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function callLsWsl({
  wslDistro,
  scheme,
  port,
  csrfToken,
  desktopPid,
  method,
  body,
  host = '127.0.0.1',
  timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  signal
}, deps = {}) {
  if (desktopPid && (scheme !== 'http' || host !== '127.0.0.1' || !Number.isSafeInteger(desktopPid) || desktopPid <= 0)) {
    throw errorWithStatus('unavailable', 'Invalid Antigravity desktop RPC endpoint');
  }
  const stdout = await runProcessText('wsl.exe', ['-d', wslDistro, '--', 'python3', '-c', WSL_CALL_LS_SCRIPT], {
    timeoutMs,
    deps: { ...deps, signal },
    stdinText: JSON.stringify({
      scheme,
      port,
      host,
      desktopPid: desktopPid || null,
      path: `/${LS_SERVICE}/${method}`,
      csrfToken,
      body: body || {},
      userAgent: USER_AGENT,
      timeoutMs
    })
  });
  let envelope;
  try {
    envelope = JSON.parse(String(stdout || '').trim());
  } catch (err) {
    throw errorWithStatus('unavailable', `parse error: ${err.message}`);
  }
  if (envelope?.error) {
    throw errorWithStatus(envelope.status || 'unavailable', envelope.error);
  }
  const statusCode = Number(envelope?.statusCode);
  const text = String(envelope?.body || '');
  if (statusCode === 200) {
    try { return JSON.parse(text); }
    catch (err) { throw errorWithStatus('unavailable', `parse error: ${err.message}`); }
  }
  let status = statusFromHttpCode(statusCode);
  try {
    const parsed = JSON.parse(text);
    const message = String(parsed?.message || parsed?.error || '').toLowerCase();
    if (message.includes('csrf')) status = 'unauthorized';
  } catch (_) {}
  const error = errorWithStatus(status, `${method} returned ${statusCode}`);
  if (Number.isInteger(statusCode)) error.httpStatus = statusCode;
  throw error;
}

function callLs({
  wslDistro,
  scheme,
  port,
  csrfToken,
  desktopPid,
  method,
  body,
  host = '127.0.0.1',
  timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  signal
}, deps = {}) {
  if (wslDistro) {
    return callLsWsl({
      wslDistro, scheme, port, csrfToken, desktopPid, method, body, host, timeoutMs, signal
    }, deps);
  }
  if (desktopPid && (scheme !== 'http' || host !== '127.0.0.1' || !Number.isSafeInteger(desktopPid) || desktopPid <= 0)) {
    return Promise.reject(errorWithStatus('unavailable', 'Invalid Antigravity desktop RPC endpoint'));
  }
  const transport = scheme === 'https' ? https : http;
  const payload = Buffer.from(JSON.stringify(body || {}));
  return new Promise((resolve, reject) => {
    const req = transport.request({
      host,
      port,
      ...(desktopPid ? {
        // Supplying createConnection without an agent keeps the request buffered
        // until the callback hands it the verified socket.
        createConnection: (_options, done) => {
          void connectVerifiedDesktopSocket(port, desktopPid, timeoutMs, signal, deps)
            .then((socket) => done(null, socket), done);
        }
      } : {}),
      method: 'POST',
      path: `/${LS_SERVICE}/${method}`,
      headers: {
        'content-type': 'application/json',
        'content-length': payload.length,
        'connect-protocol-version': '1',
        'x-codeium-csrf-token': csrfToken,
        'user-agent': USER_AGENT
      },
      timeout: timeoutMs,
      signal,
      ...(scheme === 'https' ? { rejectUnauthorized: false } : {})
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode === 200) {
          try { resolve(JSON.parse(text)); }
          catch (err) { reject(errorWithStatus('unavailable', `parse error: ${err.message}`)); }
          return;
        }
        let status = statusFromHttpCode(res.statusCode);
        // Check if the error response body mentions CSRF (e.g., Connect-RPC style
        // "invalid_argument" for "missing CSRF token"). If so, classify as
        // unauthorized regardless of HTTP status code.
        try {
          const parsed = JSON.parse(text);
          const message = String(parsed?.message || parsed?.error || '').toLowerCase();
          if (message.includes('csrf')) {
            status = 'unauthorized';
          }
        } catch (_) {
          // If body is not JSON or parse fails, fall back to status from HTTP code.
        }
        const error = errorWithStatus(status, `${method} returned ${res.statusCode}`);
        error.httpStatus = res.statusCode;
        reject(error);
      });
    });
    req.on('timeout', () => { req.destroy(errorWithStatus('unavailable', `${method} timed out`)); });
    req.on('error', (err) => {
      if (err.status) reject(err); else reject(errorWithStatus('unavailable', err.message));
    });
    req.write(payload);
    req.end();
  });
}

// Copied verbatim from openusage/codexbar: placeholder / internal model IDs that
// must be ignored when reading clientModelConfigs.
const CC_MODEL_BLACKLIST = new Set([
  'MODEL_CHAT_20706',
  'MODEL_CHAT_23310',
  'MODEL_GOOGLE_GEMINI_2_5_FLASH',
  'MODEL_GOOGLE_GEMINI_2_5_FLASH_THINKING',
  'MODEL_GOOGLE_GEMINI_2_5_FLASH_LITE',
  'MODEL_GOOGLE_GEMINI_2_5_PRO',
  'MODEL_PLACEHOLDER_M19',
  'MODEL_PLACEHOLDER_M9',
  'MODEL_PLACEHOLDER_M12'
]);

function poolForModel(label, modelId) {
  const lc = `${label || ''} ${modelId || ''}`.toLowerCase();
  if (lc.includes('argon')) return 'Gemini 4 Argon';
  if (lc.includes('neon')) return 'Gemini 4 Neon';
  if (lc.includes('gemini') && lc.includes('pro')) return 'Gemini Pro';
  if (lc.includes('gemini') && lc.includes('flash')) return 'Gemini Flash';
  if (lc.includes('gemini')) return 'Gemini Pro';
  return 'Claude';
}

function parseResetTime(value) {
  if (value === null || value === undefined || value === '') return null;
  const d = typeof value === 'number' ? new Date(value > 20_000_000_000 ? value : value * 1000) : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function quotaRemainingFraction(bucket) {
  const direct = bucket?.remainingFraction;
  if (typeof direct === 'number' && Number.isFinite(direct)) return direct;
  const remaining = bucket?.remaining;
  if (typeof remaining?.remainingFraction === 'number' && Number.isFinite(remaining.remainingFraction)) {
    return remaining.remainingFraction;
  }
  if (remaining?.case === 'remainingFraction' && typeof remaining.value === 'number' && Number.isFinite(remaining.value)) {
    return remaining.value;
  }
  return null;
}

function quotaGroupName(displayName) {
  const name = typeof displayName === 'string' ? displayName.trim().replace(/\s+/g, ' ') : '';
  const lower = name.toLowerCase();
  if (/^gemini(?:\s+models)?$/.test(lower)) return 'Gemini';
  if (/^claude\s*(?:and|&|\/)\s*gpt(?:\s+models)?$/.test(lower)) return 'Claude/GPT';
  if (lower === 'gemini 4 argon') return 'Gemini 4 Argon';
  if (!name) return 'Quota';
  // RPC and OAuth can report different subsets. Derive the same shortened
  // name from the full name, with room for the period within the Hub limit.
  const maxNameLength = 32 - ' 5-hour'.length;
  const clean = name.replace(/[^a-z0-9 +._/-]/gi, '').replace(/ +/g, ' ').trim();
  if (clean === name && clean.length <= maxNameLength) return clean;
  const suffix = `-${hashKey('antigravity-quota-group', lower).slice(-8)}`;
  return `${(clean || 'Quota').slice(0, maxNameLength - suffix.length).trimEnd()}${suffix}`;
}

function quotaBucketKind(bucket) {
  const aliases = new Set(['session', '5h', '5-hour', 'five hour', 'five-hour']);
  const candidates = [];
  for (const value of [bucket?.window, bucket?.bucketId, bucket?.displayName]) {
    const normalized = String(value || '').trim().toLowerCase().replaceAll('_', '-');
    if (!normalized) continue;
    candidates.push(normalized);
    if (normalized.endsWith(' limit')) candidates.push(normalized.slice(0, -' limit'.length));
  }
  for (const candidate of candidates) {
    if (candidate === 'weekly' || candidate.endsWith('-weekly')) return 'weekly';
    if (aliases.has(candidate) || [...aliases].some((alias) => candidate.endsWith(`-${alias}`))) return 'session';
  }
  return null;
}

function quotaSummaryWindows(payload) {
  const summary = payload?.response || payload?.summary || payload;
  const groups = Array.isArray(summary?.groups) ? summary.groups : [];
  const namedGroups = groups
    .map((group) => ({ name: quotaGroupName(group?.displayName), buckets: group?.buckets }))
    .sort((a, b) => quotaGroupRank(a.name) - quotaGroupRank(b.name));
  const windows = [];
  for (const { name, buckets } of namedGroups) {
    const session = [];
    const weekly = [];
    for (const bucket of Array.isArray(buckets) ? buckets : []) {
      const kind = quotaBucketKind(bucket);
      if (!kind) continue;
      const remainingFraction = quotaRemainingFraction(bucket);
      const disabled = bucket?.disabled === true;
      (kind === 'session' ? session : weekly).push({
        kind,
        name: `${name} ${kind === 'session' ? '5-hour' : 'weekly'}`,
        remainingFraction: disabled ? null : remainingFraction,
        resetTime: parseResetTime(bucket?.resetTime),
        resetDescription: typeof bucket?.description === 'string' ? bucket.description : '',
        showMeter: !disabled && remainingFraction !== null
      });
    }
    windows.push(...session, ...weekly);
  }
  return windows;
}

function modelsFromConfigs(configs) {
  return (Array.isArray(configs) ? configs : [])
    .map((cfg) => {
      const modelId = cfg?.modelOrAlias?.model;
      if (!modelId || CC_MODEL_BLACKLIST.has(modelId)) return null;
      const quota = cfg?.quotaInfo;
      if (!quota || typeof quota.remainingFraction !== 'number') return null;
      const label = (typeof cfg?.label === 'string' && cfg.label.trim()) || modelId;
      return {
        label,
        modelId,
        remainingFraction: quota.remainingFraction,
        resetTime: parseResetTime(quota.resetTime)
      };
    })
    .filter(Boolean);
}

function collapsePools(models) {
  const pools = new Map();
  for (const m of models) {
    const name = poolForModel(m.label, m.modelId);
    const existing = pools.get(name);
    const mFinite = typeof m.remainingFraction === 'number' && Number.isFinite(m.remainingFraction);
    const existingFinite = typeof existing?.remainingFraction === 'number' && Number.isFinite(existing.remainingFraction);
    if (!existing || (mFinite && (!existingFinite || m.remainingFraction < existing.remainingFraction))) {
      pools.set(name, { name, remainingFraction: m.remainingFraction, resetTime: m.resetTime });
    } else if (m.remainingFraction === existing.remainingFraction && m.resetTime && existing.resetTime && m.resetTime < existing.resetTime) {
      // tie-break: earlier reset wins
      pools.set(name, { name, remainingFraction: m.remainingFraction, resetTime: m.resetTime });
    }
  }
  const order = ['Gemini Pro', 'Gemini Flash', 'Claude', 'Gemini 4 Argon', 'Gemini 4 Neon'];
  return order.flatMap((name) => (pools.has(name) ? [pools.get(name)] : []));
}

function endpointCandidates(processInfo, listenPorts) {
  const wslMeta = processInfo.wslDistro ? { wslDistro: processInfo.wslDistro } : {};
  if (processInfo.desktopRpcPort) {
    const port = processInfo.desktopRpcPort;
    // Require the port to still belong to the matching process before sending its token.
    return listenPorts.includes(port)
      ? [{ scheme: 'http', port, csrfToken: processInfo.csrfToken, desktopPid: processInfo.pid, ...wslMeta }]
      : [];
  }
  const candidates = [];
  // Try explicit hub port first if available (most authoritative and fastest).
  if (processInfo.hubPort) {
    candidates.push({
      scheme: 'https',
      port: processInfo.hubPort,
      csrfToken: processInfo.csrfToken,
      ...wslMeta
    });
    candidates.push({
      scheme: 'http',
      port: processInfo.hubPort,
      csrfToken: processInfo.csrfToken,
      ...wslMeta
    });
  }
  for (const port of listenPorts) {
    candidates.push({ scheme: 'https', port, csrfToken: processInfo.csrfToken, ...wslMeta });
    candidates.push({ scheme: 'http',  port, csrfToken: processInfo.csrfToken, ...wslMeta });
  }
  if (processInfo.extensionPort) {
    candidates.push({
      scheme: 'http',
      port: processInfo.extensionPort,
      csrfToken: processInfo.extensionCsrfToken || processInfo.csrfToken,
      ...wslMeta
    });
  }
  return candidates;
}

const PROBE_METADATA = {
  ideName: 'antigravity',
  extensionName: 'antigravity',
  ideVersion: 'unknown',
  locale: 'en'
};

const UNLEASH_BODY = {
  context: {
    properties: {
      devMode: 'false',
      extensionVersion: 'unknown',
      hasAnthropicModelAccess: 'true',
      ide: 'antigravity',
      ideVersion: 'unknown',
      installationId: 'token-monitor',
      language: 'UNSPECIFIED',
      os: process.platform,
      requestedModelId: 'MODEL_UNSPECIFIED'
    }
  }
};

function prioritizeCandidate(resolved, candidates) {
  return [resolved, ...candidates.filter((candidate) => (
    candidate.scheme !== resolved.scheme
    || candidate.port !== resolved.port
    || candidate.csrfToken !== resolved.csrfToken
    || candidate.desktopPid !== resolved.desktopPid
    || candidate.wslDistro !== resolved.wslDistro
  ))];
}

function sameEndpoint(left, right) {
  return left.scheme === right.scheme
    && left.port === right.port
    && left.csrfToken === right.csrfToken
    && left.desktopPid === right.desktopPid
    && left.wslDistro === right.wslDistro;
}

function dedupeCandidates(candidates) {
  return candidates.filter((candidate, index) => (
    !candidates.slice(0, index).some((existing) => sameEndpoint(existing, candidate))
  ));
}

function firstSnapshotOrAll(tasks) {
  if (tasks.length === 0) return Promise.resolve({ snapshot: null, results: [] });
  return new Promise((resolve, reject) => {
    const results = new Array(tasks.length);
    let remaining = tasks.length;
    let settled = false;
    tasks.forEach((task, index) => {
      Promise.resolve(task).then((result) => {
        results[index] = result;
        if (settled) return;
        if (result.snapshot) {
          settled = true;
          resolve({ snapshot: result.snapshot, results });
          return;
        }
        remaining -= 1;
        if (remaining === 0) {
          settled = true;
          resolve({ snapshot: null, results });
        }
      }, (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      });
    });
  });
}

async function resolveWorkingEndpoint(candidates, call, deadlineMs, signal) {
  let lastError = errorWithStatus('unavailable', 'no endpoint candidates');
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const attemptsLeft = candidates.length - index;
    const attemptTimeoutMs = Math.max(1, Math.floor(remainingMs(deadlineMs) / attemptsLeft));
    try {
      await callBeforeDeadline(call, {
        ...candidate,
        method: 'GetUnleashData',
        body: UNLEASH_BODY,
        signal
      }, deadlineMs, attemptTimeoutMs);
      return { candidates: prioritizeCandidate(candidate, candidates), lastError: null };
    } catch (error) {
      throwIfAborted(signal);
      lastError = error;
      // Any HTTP response proves that the port, scheme, and CSRF routing are
      // reachable even when this lightweight endpoint itself is unsupported.
      if (Number.isInteger(error?.httpStatus)) {
        return { candidates: prioritizeCandidate(candidate, candidates), lastError: null };
      }
      if (remainingMs(deadlineMs) <= 0) throw probeTimeoutError();
    }
  }
  // Match CodexBar's best-effort fallback: older servers may not implement the
  // lightweight endpoint even though their quota RPCs are available.
  return { candidates, lastError };
}

async function groupedQuotaFromCandidates(candidates, call, {
  summaryDeadlineMs,
  probeDeadlineMs,
  signal
}) {
  let lastError = errorWithStatus('unavailable', 'no endpoint candidates');
  for (const candidate of candidates) {
    try {
      const summary = await callBeforeDeadline(call, {
        ...candidate,
        method: 'RetrieveUserQuotaSummary',
        body: { forceRefresh: true },
        signal
      }, summaryDeadlineMs);
      const windows = quotaSummaryWindows(summary);
      if (windows.some((window) => window.remainingFraction !== null)) {
        let accountPlan = null;
        let accountEmail = null;
        try {
          const identity = await callBeforeDeadline(call, {
            ...candidate,
            method: 'GetUserStatus',
            body: { metadata: PROBE_METADATA },
            signal
          }, probeDeadlineMs, candidate.wslDistro ? 2500 : 1000);
          accountPlan =
            firstTrimmedString(identity?.userStatus?.userTier?.name)
            || preferredPlanInfoName(identity?.userStatus?.planStatus?.planInfo)
            || null;
          accountEmail = identity?.userStatus?.email?.trim?.() || null;
        } catch (_) {
          throwIfAborted(signal);
        }
        throwIfAborted(signal);
        return { snapshot: { accountPlan, accountEmail, windows }, lastError };
      }
      lastError = errorWithStatus('unavailable', 'empty quota summary');
    } catch (err) {
      throwIfAborted(signal);
      lastError = err;
      if (remainingMs(summaryDeadlineMs) <= 0) break;
    }
  }
  return { snapshot: null, lastError };
}

async function legacyQuotaFromCandidates(candidates, call, { probeDeadlineMs, signal }) {
  let lastError = errorWithStatus('unavailable', 'no endpoint candidates');
  const userStatusDeadlineMs = Date.now() + Math.max(1, Math.floor(remainingMs(probeDeadlineMs) / 2));
  for (const candidate of candidates) {
    try {
      const data = await callBeforeDeadline(call, {
        ...candidate,
        method: 'GetUserStatus',
        body: { metadata: PROBE_METADATA },
        signal
      }, userStatusDeadlineMs);
      if (data?.userStatus) {
        const configs = data.userStatus.cascadeModelConfigData?.clientModelConfigs;
        const accountPlan =
          firstTrimmedString(data.userStatus.userTier?.name)
          || preferredPlanInfoName(data.userStatus.planStatus?.planInfo)
          || null;
        const accountEmail = data.userStatus.email?.trim?.() || null;
        const models = modelsFromConfigs(configs);
        if (models.length > 0) {
          throwIfAborted(signal);
          return { snapshot: { accountPlan, accountEmail, pools: collapsePools(models) }, lastError };
        }
      }
      lastError = errorWithStatus('unavailable', 'empty user status');
    } catch (err) {
      throwIfAborted(signal);
      lastError = err;
      if (remainingMs(userStatusDeadlineMs) <= 0) break;
    }
  }
  for (const candidate of candidates) {
    try {
      const fallback = await callBeforeDeadline(call, {
        ...candidate,
        method: 'GetCommandModelConfigs',
        body: { metadata: PROBE_METADATA },
        signal
      }, probeDeadlineMs);
      const models = modelsFromConfigs(fallback?.clientModelConfigs);
      if (models.length > 0) {
        throwIfAborted(signal);
        return { snapshot: { accountPlan: null, accountEmail: null, pools: collapsePools(models) }, lastError };
      }
      lastError = errorWithStatus('unavailable', 'empty model configs');
    } catch (err) {
      throwIfAborted(signal);
      lastError = err;
      if (remainingMs(probeDeadlineMs) <= 0) break;
    }
  }
  return { snapshot: null, lastError };
}

function normalizeProcessInfos(infos) {
  return sortProcessInfos((Array.isArray(infos) ? infos : [infos])
    .filter(Boolean)
    .map((info) => ({ ...info, kind: PROCESS_KIND_ORDER.includes(info.kind) ? info.kind : 'app' })));
}

async function detectedProcessInfos(deps) {
  if (deps.detectProcessInfos) return normalizeProcessInfos(await deps.detectProcessInfos(deps));
  // Preserve the existing dependency seam for callers/tests that inject a
  // single process, while production always enumerates every local source.
  if (deps.detectProcessInfo) return normalizeProcessInfos(await deps.detectProcessInfo(deps));
  return normalizeProcessInfos(await detectProcessInfos(deps));
}

async function probe(deps = {}) {
  const probeTimeoutMs = Math.max(1, Number(deps.probeTimeoutMs) || DEFAULT_PROBE_TIMEOUT_MS);
  const probeDeadlineMs = Date.now() + probeTimeoutMs;
  throwIfAborted(deps.signal);
  const abortController = new AbortController();
  const abortTimer = setTimeout(() => abortController.abort(probeTimeoutError()), probeTimeoutMs);
  const signal = deps.signal
    ? AbortSignal.any([abortController.signal, deps.signal])
    : abortController.signal;
  const runtimeDeps = { ...deps, signal };
  const listPorts = deps.listeningPorts || listeningPorts;
  const call = deps.callLs || callLs;
  let lastError = errorWithStatus('notConfigured', 'Antigravity language server not running');

  const probeProcessInfos = async (candidateInfos) => {
    // Probe scheduling contract:
    // - source priority is independent of ps/PID order;
    // - same-source processes run concurrently, with grouped quota before legacy;
    // - each endpoint is preflighted at most once;
    // - a reachable explicit hub starts quota without awaiting discovery;
    // - preflight failure lowers priority but never drops a quota candidate; and
    // - discovery keeps the full provider deadline when no explicit hub competes.
    for (const kind of PROCESS_KIND_ORDER) {
      const sourceInfos = candidateInfos.filter((info) => info.kind === kind);
      if (sourceInfos.length === 0) continue;
      const halfDeadlineMs = () => (
        Date.now() + Math.max(1, Math.floor(remainingMs(probeDeadlineMs) / 2))
      );
      const candidateStates = sourceInfos.map(async (info) => {
        try {
          // An explicit `--hub-port` is authoritative, and discovery must not be
          // able to starve it. Start discovery concurrently, but expose it as a
          // lazy fallback so a reachable hub can begin quota retrieval without
          // waiting for lsof/Get-NetTCPConnection to settle.
          const explicitHub = info.hubPort ? endpointCandidates(info, []) : [];
          const discoveryBudgetMs = explicitHub.length > 0 ? halfDeadlineMs() : probeDeadlineMs;
          const discovery = (async () => {
            try {
              const ports = await promiseBeforeDeadline(
                (timeoutMs) => listPorts(info.pid, {
                  ...runtimeDeps,
                  timeoutMs,
                  ipv4LoopbackOnly: Boolean(info.desktopRpcPort),
                  ...(info.wslDistro ? { wslDistro: info.wslDistro } : {})
                }),
                discoveryBudgetMs,
                DEFAULT_RPC_TIMEOUT_MS,
                signal
              );
              return { ports, error: null };
            } catch (error) {
              return { ports: [], error };
            }
          })();

          const resolveDiscoveredCandidates = async (failedHub = []) => {
            const { ports, error: discoveryError } = await discovery;
            if (discoveryError && explicitHub.length === 0) throw discoveryError;
            // `endpointCandidates()` always re-prepends the hub port, so remove
            // it here. A hub already failed or passed preflight and must not be
            // resolved a second time through the discovered set.
            const discovered = endpointCandidates(info, ports).filter((candidate) => (
              candidate.port !== info.hubPort
            ));
            let resolved;
            try {
              resolved = await resolveWorkingEndpoint(
                discovered,
                call,
                probeDeadlineMs,
                signal
              );
            } catch (error) {
              if (signal?.aborted) throw error;
              resolved = { candidates: discovered, lastError: error };
            }
            return {
              info,
              candidates: dedupeCandidates([...resolved.candidates, ...failedHub]),
              error: resolved.lastError || discoveryError
            };
          };

          if (explicitHub.length > 0) {
            let resolvedHub;
            try {
              resolvedHub = await resolveWorkingEndpoint(
                explicitHub,
                call,
                halfDeadlineMs(),
                signal
              );
            } catch (error) {
              if (signal?.aborted) throw error;
              resolvedHub = { candidates: explicitHub, lastError: error };
            }
            // `GetUnleashData` only proves the endpoint responds (an HTTP error is
            // deliberately accepted for servers that do not implement it). Once
            // the hub is reachable, hand it to the quota stage immediately and
            // await discovery only if those quota calls fail.
            if (resolvedHub.lastError === null) {
              return {
                info,
                candidates: resolvedHub.candidates,
                fallbackCandidates: resolveDiscoveredCandidates,
                error: null
              };
            }
            // A failed lightweight preflight lowers the hub's priority but does
            // not remove it: older servers can still implement the quota RPCs.
            return resolveDiscoveredCandidates(explicitHub);
          }

          return resolveDiscoveredCandidates();
        } catch (error) {
          return { info, candidates: [], error };
        }
      });

      const groupedTasks = candidateStates.map(async (state) => {
        const entry = await state;
        if (entry.candidates.length === 0) {
          return { ...entry, snapshot: null, lastError: entry.error };
        }

        let candidates = entry.candidates;
        // Modern desktop hub builds (2.34+) always serve grouped quota and must
        // not split their deadline or downgrade into legacy pools on transient
        // latency; older builds keep the split budget for legacy fallback.
        const summaryDeadlineMs = entry.info?.desktopRpcPort && !entry.fallbackCandidates
          ? probeDeadlineMs
          : halfDeadlineMs();
        let grouped = await groupedQuotaFromCandidates(candidates, call, {
          summaryDeadlineMs,
          probeDeadlineMs,
          signal
        });
        let groupedError = grouped.lastError || entry.error;

        if (!grouped.snapshot && entry.fallbackCandidates) {
          let fallback;
          try {
            fallback = await entry.fallbackCandidates();
          } catch (error) {
            fallback = { candidates: [], error };
          }
          groupedError = fallback.error || groupedError;
          if (fallback.candidates.length > 0) {
            candidates = dedupeCandidates([...candidates, ...fallback.candidates]);
            grouped = await groupedQuotaFromCandidates(fallback.candidates, call, {
              summaryDeadlineMs: halfDeadlineMs(),
              probeDeadlineMs,
              signal
            });
            groupedError = grouped.lastError || groupedError;
          }
        }

        return {
          info: entry.info,
          candidates,
          snapshot: grouped.snapshot,
          lastError: groupedError
        };
      });
      // Kind ordering is semantic; PID ordering within one kind is only stable
      // enumeration. A valid grouped snapshot can therefore finish the kind
      // immediately, while every grouped task must fail before legacy begins.
      const groupedOutcome = await firstSnapshotOrAll(groupedTasks);
      throwIfAborted(signal);
      if (groupedOutcome.snapshot) return { ...groupedOutcome.snapshot, sourceDetail: kind };
      const groupedResults = groupedOutcome.results;
      for (const result of groupedResults) lastError = result.lastError || lastError;

      const candidatesByProcess = groupedResults.filter((entry) => (
        entry.candidates.length > 0 && !entry.info?.desktopRpcPort
      ));
      if (candidatesByProcess.length === 0) continue;

      const legacyResults = await Promise.all(candidatesByProcess.map((entry) => (
        legacyQuotaFromCandidates(entry.candidates, call, {
          probeDeadlineMs,
          signal
        })
      )));
      throwIfAborted(signal);
      const legacy = legacyResults.find((result) => result.snapshot);
      if (legacy?.snapshot) return { ...legacy.snapshot, sourceDetail: kind };
      for (const result of legacyResults) lastError = result.lastError || lastError;
    }
    return null;
  };

  try {
    const infos = await promiseBeforeDeadline(
      (timeoutMs) => detectedProcessInfos({ ...runtimeDeps, timeoutMs }),
      probeDeadlineMs,
      DEFAULT_RPC_TIMEOUT_MS,
      signal
    );

    const primary = await probeProcessInfos(infos);
    if (primary) return primary;

    if (
      (deps.platform || process.platform) === 'win32'
      && !deps.detectProcessInfos
      && !deps.detectProcessInfo
      && !infos.some((info) => info.wslDistro)
      && remainingMs(probeDeadlineMs) > 500
    ) {
      const wslResult = await promiseBeforeDeadline(
        (timeoutMs) => detectProcessInfosWsl({ ...runtimeDeps, timeoutMs }),
        probeDeadlineMs,
        4000,
        signal
      ).catch(() => ({ infos: [] }));
      throwIfAborted(signal);
      if (wslResult.infos.length > 0) {
        const wslSnapshot = await probeProcessInfos(normalizeProcessInfos(wslResult.infos));
        if (wslSnapshot) return wslSnapshot;
      }
    }
    throw lastError;
  } finally {
    clearTimeout(abortTimer);
    abortController.abort();
  }
}

module.exports = {
  probe,
  detectProcessInfo,
  detectProcessInfos,
  listeningPorts,
  callLs,
  _parseProcessLine: parseProcessLine,
  _antigravityProcessKind: antigravityProcessKind,
  _isAntigravityIdeCommand: isAntigravityIdeCommand,
  _isAntigravityCliCommand: isAntigravityCliCommand,
  _sortProcessInfos: sortProcessInfos,
  _extractFlag: extractFlag,
  _errorWithStatus: errorWithStatus,
  _modelsFromConfigs: modelsFromConfigs,
  _collapsePools: collapsePools,
  _poolForModel: poolForModel,
  _quotaSummaryWindows: quotaSummaryWindows,
  _quotaBucketKind: quotaBucketKind,
  _endpointCandidates: endpointCandidates,
  _detectProcessInfosWsl: detectProcessInfosWsl
};
