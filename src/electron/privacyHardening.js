// @ts-check
'use strict';

/**
 * Electron / Chromium IP and DNS leak hardening.
 *
 * Applied before `app.whenReady()` (command-line switches) and immediately on
 * startup (host resolver + every session + every WebContents) so neither the
 * local UI nor embedded web views (such as Cursor dashboard sign-in) can emit:
 *   - WebRTC direct UDP/STUN/ICE or mDNS packets bypassing HTTP/SOCKS proxies
 *   - Chromium built-in async DNS, automatic DoH upgrade probes, or TYPE 65 queries
 *   - Speculative DNS prefetching, Cast/MediaRouter mDNS multicast, or pings
 *   - Background Chromium CDN downloads (spellcheck `.bdic`, component updater,
 *     Safe Browsing, Domain Reliability, autofill server communication)
 */

/** @type {ReadonlyArray<ReadonlyArray<string>>} */
const ELECTRON_PRIVACY_SWITCHES = Object.freeze([
  Object.freeze(['force-webrtc-ip-handling-policy', 'disable_non_proxied_udp']),
  Object.freeze(['disable-background-networking']),
  Object.freeze(['dns-prefetch-disable']),
  Object.freeze(['disable-component-update']),
  Object.freeze(['disable-domain-reliability']),
  Object.freeze(['no-pings']),
  Object.freeze([
    'disable-features',
    'AsyncDns,DnsOverHttps,MediaRouter,DialMediaRouteProvider,AutofillServerCommunication'
  ])
]);

const HOST_RESOLVER_PRIVACY_OPTIONS = Object.freeze({
  enableBuiltInResolver: false,
  secureDnsMode: /** @type {'off'} */ ('off'),
  enableAdditionalDnsQueryTypes: false
});

/**
 * Append Chromium privacy/anti-leak command-line switches before `app.whenReady()`.
 *
 * @param {{ appendSwitch: (name: string, value?: string) => void } | null | undefined} commandLine
 */
function applyElectronPrivacySwitches(commandLine) {
  if (!commandLine || typeof commandLine.appendSwitch !== 'function') return;
  for (const entry of ELECTRON_PRIVACY_SWITCHES) {
    if (entry.length > 1 && entry[1] !== undefined) {
      commandLine.appendSwitch(entry[0], entry[1]);
    } else {
      commandLine.appendSwitch(entry[0]);
    }
  }
}

/**
 * Disable spellcheck CDN downloads and default-deny all web permissions on a
 * Chromium session (including custom partitions like `persist:cursor-dashboard`).
 *
 * @param {{ setSpellCheckerEnabled?: (enabled: boolean) => void, setPermissionRequestHandler?: (handler: (wc: unknown, permission: string, callback: (allowed: boolean) => void) => void) => void, setPermissionCheckHandler?: (handler: () => boolean) => void } | null | undefined} sess
 */
function hardenElectronSession(sess) {
  if (!sess || typeof sess !== 'object') return;
  try {
    if (typeof sess.setSpellCheckerEnabled === 'function') {
      sess.setSpellCheckerEnabled(false);
    }
  } catch (_) {}
  try {
    if (typeof sess.setPermissionRequestHandler === 'function') {
      sess.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    }
  } catch (_) {}
  try {
    if (typeof sess.setPermissionCheckHandler === 'function') {
      sess.setPermissionCheckHandler(() => false);
    }
  } catch (_) {}
}

/**
 * Enforce non-proxied UDP restriction for WebRTC on every created WebContents.
 *
 * @param {{ setWebRTCIPHandlingPolicy?: (policy: 'disable_non_proxied_udp') => void } | null | undefined} contents
 */
function hardenElectronWebContents(contents) {
  if (!contents || typeof contents !== 'object') return;
  try {
    if (typeof contents.setWebRTCIPHandlingPolicy === 'function') {
      contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    }
  } catch (_) {}
}

/**
 * Apply runtime DNS, session, and WebContents hardening inside `app.whenReady()`.
 *
 * @param {{ configureHostResolver?: (opts: typeof HOST_RESOLVER_PRIVACY_OPTIONS) => void, on?: (event: string, listener: (...args: any[]) => void) => void }} app
 * @param {{ defaultSession?: Parameters<typeof hardenElectronSession>[0] }} session
 */
function applyElectronRuntimePrivacyHardening(app, session) {
  if (app && typeof app.configureHostResolver === 'function') {
    try {
      app.configureHostResolver(HOST_RESOLVER_PRIVACY_OPTIONS);
    } catch (_) {}
  }
  if (session?.defaultSession) {
    hardenElectronSession(session.defaultSession);
  }
  if (app && typeof app.on === 'function') {
    app.on('session-created', (createdSession) => {
      hardenElectronSession(createdSession);
    });
    app.on('web-contents-created', (_event, contents) => {
      hardenElectronWebContents(contents);
    });
  }
}

module.exports = {
  ELECTRON_PRIVACY_SWITCHES,
  HOST_RESOLVER_PRIVACY_OPTIONS,
  applyElectronPrivacySwitches,
  applyElectronRuntimePrivacyHardening,
  hardenElectronSession,
  hardenElectronWebContents
};
