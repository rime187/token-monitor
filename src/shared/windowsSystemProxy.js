// @ts-check
'use strict';

/**
 * Native Windows system-proxy discovery via WinHTTP (`winhttp.dll`) + `koffi`.
 *
 * Node's `globalThis.fetch` / `undici` and child binaries such as `tokscale`
 * read `HTTP_PROXY` / `HTTPS_PROXY` environment variables, but do not query
 * Windows Internet Settings (`ProxyEnable` / `ProxyServer`). When a GUI app is
 * launched from Explorer or the Start Menu with a Windows system proxy active
 * (e.g. `127.0.0.1:7890`) and no shell proxy env vars, those paths would bypass
 * the system proxy and issue direct DNS + IP connections.
 *
 * Reading `WinHttpGetIEProxyConfigForCurrentUser` directly avoids spawning
 * PowerShell/reg.exe, runs in <1ms, and lets Node/subprocess callers follow the
 * active Windows proxy configuration consistently.
 */

const BLOCKING_LOOPBACK_PROXY_URL = 'http://127.0.0.1:9';
const PROXY_ENV_KEYS = [
  'http_proxy', 'HTTP_PROXY',
  'https_proxy', 'HTTPS_PROXY',
  'all_proxy', 'ALL_PROXY',
  'no_proxy', 'NO_PROXY'
];
const ACTIVE_PROXY_ENV_KEYS = [
  'http_proxy', 'HTTP_PROXY',
  'https_proxy', 'HTTPS_PROXY',
  'all_proxy', 'ALL_PROXY'
];

/** @type {{ getConfig: (out: Record<string, unknown>) => number, free: (ptr: unknown) => unknown, decode: (ptr: unknown) => string } | null | undefined} */
let nativeWinHttpBindings;

function loadNativeWinHttpBindings() {
  if (nativeWinHttpBindings !== undefined) return nativeWinHttpBindings;
  try {
    const koffi = require('koffi');
    const winhttp = koffi.load('winhttp.dll');
    const kernel32 = koffi.load('kernel32.dll');
    // Define uniquely named struct once per process so hot reloads never collide.
    koffi.struct('TM_WINHTTP_CURRENT_USER_IE_PROXY_CONFIG', {
      fAutoDetect: 'int32_t',
      lpszAutoConfigUrl: 'void*',
      lpszProxy: 'void*',
      lpszProxyBypass: 'void*'
    });
    const getConfig = winhttp.func(
      'int32_t __stdcall WinHttpGetIEProxyConfigForCurrentUser(_Out_ TM_WINHTTP_CURRENT_USER_IE_PROXY_CONFIG *pProxyConfig)'
    );
    const free = kernel32.func('void* __stdcall GlobalFree(void *hMem)');
    nativeWinHttpBindings = {
      getConfig,
      free,
      decode: (ptr) => koffi.decode(ptr, 'char16_t', -1)
    };
  } catch (_) {
    nativeWinHttpBindings = null;
  }
  return nativeWinHttpBindings;
}

/**
 * Normalize a single proxy host[:port] or URL entry to `http(s)://host[:port]`.
 * Rejects embedded credentials or non-http(s) schemes here so callers can
 * classify SOCKS-only configurations explicitly.
 *
 * @param {string} raw
 * @returns {{ scheme: 'http' | 'https' | 'socks' | 'invalid', url: string }}
 */
function parseProxyEndpoint(raw) {
  const value = String(raw || '').trim();
  if (!value) return { scheme: 'invalid', url: '' };
  const lower = value.toLowerCase();
  if (lower.startsWith('socks5h://') || lower.startsWith('socks5://') || lower.startsWith('socks4://') || lower.startsWith('socks://')) {
    return { scheme: 'socks', url: value };
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { scheme: 'invalid', url: '' };
    }
    if (!parsed.hostname || parsed.username || parsed.password) {
      return { scheme: 'invalid', url: '' };
    }
    if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
      return { scheme: 'invalid', url: '' };
    }
    const scheme = parsed.protocol === 'https:' ? 'https' : 'http';
    return { scheme, url: `${parsed.protocol}//${parsed.host}` };
  } catch (_) {
    return { scheme: 'invalid', url: '' };
  }
}

/**
 * Translate Windows semicolon-separated `ProxyOverride` entries into standard
 * `NO_PROXY` entries understood by undici and reqwest. Never widens an unknown
 * pattern to `*`; errs toward routing through the proxy.
 *
 * @param {string} rawBypass
 * @returns {string}
 */
function normalizeWindowsProxyBypass(rawBypass) {
  const seen = new Set();
  /** @type {string[]} */
  const out = [];
  /** @param {string} entry */
  const add = (entry) => {
    const clean = entry.trim().toLowerCase();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  for (const part of String(rawBypass || '').split(/[;,\s]+/)) {
    const raw = part.trim().toLowerCase();
    if (!raw || raw === '<local>' || raw === '*') continue;
    if (raw === 'localhost' || raw === '127.0.0.1' || raw === '::1' || raw === '[::1]') {
      add(raw === '[::1]' ? '::1' : raw);
      continue;
    }
    if (raw === '127.*' || raw === '127.0.*' || raw === '127.0.0.*') {
      add('127.0.0.1');
      continue;
    }
    // Skip other partial IP wildcards (e.g. `10.*`, `192.168.*`) that undici
    // cannot evaluate reliably — loopback is already covered directly.
    if (/^\d+(?:\.\d+){0,2}\.\*$/.test(raw)) continue;
    // Windows clients often write `*example.com` or `*.example.com` for suffix rules.
    const stripped = raw.replace(/^\*+\.?/, '');
    if (!stripped || stripped.includes('*')) continue;
    if (/^[a-z0-9_.-]+(?::\d{1,5})?$/.test(stripped)) {
      add(stripped);
    }
  }
  // Always keep loopback direct so local Antigravity/Hub endpoints never go through the proxy.
  add('localhost');
  add('127.0.0.1');
  add('::1');
  return out.join(',');
}

/**
 * Parse raw Windows WinHTTP IE proxy config fields into structured proxy URLs.
 *
 * @param {{ proxy?: string, bypass?: string, autoConfigUrl?: string, autoDetect?: boolean }} raw
 * @returns {{ httpProxy: string, httpsProxy: string, socksProxy: string, noProxy: string, autoConfigUrl: string, autoDetect: boolean, unsupportedOnly: boolean } | null}
 */
function parseWindowsProxyConfig(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const proxyRaw = String(raw.proxy || '').trim();
  const autoConfigUrl = String(raw.autoConfigUrl || '').trim();
  const autoDetect = Boolean(raw.autoDetect);
  if (!proxyRaw) return null;

  let httpProxy = '';
  let httpsProxy = '';
  let socksProxy = '';

  const segments = proxyRaw.split(';').map((s) => s.trim()).filter(Boolean);
  const hasSchemeMap = segments.some((segment) => segment.includes('='));
  if (!hasSchemeMap) {
    const parsed = parseProxyEndpoint(segments[0]);
    if (parsed.scheme === 'http' || parsed.scheme === 'https') {
      httpProxy = parsed.url;
      httpsProxy = parsed.url;
    } else if (parsed.scheme === 'socks') {
      socksProxy = parsed.url;
    }
  } else {
    for (const segment of segments) {
      const eq = segment.indexOf('=');
      if (eq <= 0) continue;
      const key = segment.slice(0, eq).trim().toLowerCase();
      const target = segment.slice(eq + 1).trim();
      if (key === 'socks' || key === 'socks5' || key === 'socks4') {
        if (target && !socksProxy) {
          socksProxy = /^[a-z]+:\/\//i.test(target) ? target : `socks5h://${target}`;
        }
        continue;
      }
      if (key !== 'http' && key !== 'https') continue;
      const parsed = parseProxyEndpoint(target);
      if (parsed.scheme === 'http' || parsed.scheme === 'https') {
        if (key === 'http' && !httpProxy) httpProxy = parsed.url;
        if (key === 'https' && !httpsProxy) httpsProxy = parsed.url;
      }
    }
    if (!httpsProxy && httpProxy) httpsProxy = httpProxy;
    if (!httpProxy && httpsProxy) httpProxy = httpsProxy;
  }

  const unsupportedOnly = !httpProxy && !httpsProxy && Boolean(socksProxy);
  if (!httpProxy && !httpsProxy && !unsupportedOnly) return null;
  return {
    httpProxy,
    httpsProxy,
    socksProxy,
    noProxy: normalizeWindowsProxyBypass(raw.bypass || ''),
    autoConfigUrl,
    autoDetect,
    unsupportedOnly
  };
}

/**
 * Query the current Windows user's IE / system proxy configuration natively.
 * Returns `null` on non-Windows platforms, when disabled, or on read errors.
 *
 * @param {{ platform?: string, env?: NodeJS.ProcessEnv, readNative?: () => ({ proxy?: string, bypass?: string, autoConfigUrl?: string, autoDetect?: boolean } | null) }} [deps]
 */
function readWindowsSystemProxy(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'win32') return null;
  const env = deps.env || process.env;
  if (!deps.readNative && (env?.NODE_TEST_CONTEXT || process.env.NODE_TEST_CONTEXT)) return null;

  if (typeof deps.readNative === 'function') {
    try {
      return parseWindowsProxyConfig(deps.readNative() || {});
    } catch (_) {
      return null;
    }
  }

  const bindings = loadNativeWinHttpBindings();
  if (!bindings) return null;
  /** @type {{ fAutoDetect?: number, lpszAutoConfigUrl?: unknown, lpszProxy?: unknown, lpszProxyBypass?: unknown }} */
  const out = {};
  let ok;
  try {
    ok = bindings.getConfig(out);
  } catch (_) {
    return null;
  }
  /** @param {unknown} ptr */
  const takeWide = (ptr) => {
    if (!ptr) return '';
    try {
      return String(bindings.decode(ptr) || '');
    } catch (_) {
      return '';
    } finally {
      try { bindings.free(ptr); } catch (_) {}
    }
  };
  const autoConfigUrl = takeWide(out.lpszAutoConfigUrl);
  const proxy = takeWide(out.lpszProxy);
  const bypass = takeWide(out.lpszProxyBypass);
  if (!ok) return null;
  return parseWindowsProxyConfig({
    proxy,
    bypass,
    autoConfigUrl,
    autoDetect: Boolean(out.fAutoDetect)
  });
}

/**
 * Check whether an env object already defines an explicit proxy URL.
 *
 * @param {NodeJS.ProcessEnv | undefined} env
 * @returns {boolean}
 */
function hasExplicitProxyEnv(env) {
  if (!env || typeof env !== 'object') return false;
  return ACTIVE_PROXY_ENV_KEYS.some((key) => {
    const value = env[key];
    return typeof value === 'string' && value.trim().length > 0;
  });
}

/**
 * Return an env object that inherits the Windows system proxy when no explicit
 * proxy env var is already present. If the OS configures a SOCKS-only proxy
 * that undici/tokscale cannot speak, fail closed to the loopback discard port
 * rather than leaking traffic directly.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ platform?: string, readSystemProxy?: () => ReturnType<typeof readWindowsSystemProxy> }} [deps]
 * @returns {NodeJS.ProcessEnv}
 */
function withWindowsSystemProxyEnv(env = process.env, deps = {}) {
  if (hasExplicitProxyEnv(env)) return env;
  const systemProxy = typeof deps.readSystemProxy === 'function'
    ? deps.readSystemProxy()
    : readWindowsSystemProxy({ platform: deps.platform, env });
  if (!systemProxy) return env;

  /** @type {NodeJS.ProcessEnv} */
  const next = { ...env };
  for (const key of PROXY_ENV_KEYS) delete next[key];

  if (systemProxy.unsupportedOnly) {
    next.http_proxy = BLOCKING_LOOPBACK_PROXY_URL;
    next.https_proxy = BLOCKING_LOOPBACK_PROXY_URL;
    next.HTTP_PROXY = BLOCKING_LOOPBACK_PROXY_URL;
    next.HTTPS_PROXY = BLOCKING_LOOPBACK_PROXY_URL;
    next.no_proxy = systemProxy.noProxy || 'localhost,127.0.0.1,::1';
    next.NO_PROXY = next.no_proxy;
    return next;
  }

  next.http_proxy = systemProxy.httpProxy;
  next.https_proxy = systemProxy.httpsProxy;
  next.HTTP_PROXY = systemProxy.httpProxy;
  next.HTTPS_PROXY = systemProxy.httpsProxy;
  if (systemProxy.noProxy) {
    next.no_proxy = systemProxy.noProxy;
    next.NO_PROXY = systemProxy.noProxy;
  }
  return next;
}

module.exports = {
  BLOCKING_LOOPBACK_PROXY_URL,
  hasExplicitProxyEnv,
  normalizeWindowsProxyBypass,
  parseWindowsProxyConfig,
  readWindowsSystemProxy,
  withWindowsSystemProxyEnv
};
