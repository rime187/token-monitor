'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
  ELECTRON_PRIVACY_SWITCHES,
  HOST_RESOLVER_PRIVACY_OPTIONS,
  applyElectronPrivacySwitches,
  applyElectronRuntimePrivacyHardening
} = require('../../src/electron/privacyHardening');

test('applyElectronPrivacySwitches appends WebRTC, DNS, and background-networking switches', () => {
  const switches = [];
  applyElectronPrivacySwitches({
    appendSwitch(name, value) {
      switches.push(value === undefined ? [name] : [name, value]);
    }
  });
  assert.deepEqual(switches, ELECTRON_PRIVACY_SWITCHES);
  assert.ok(switches.some(([k, v]) => k === 'force-webrtc-ip-handling-policy' && v === 'disable_non_proxied_udp'));
  assert.ok(switches.some(([k]) => k === 'dns-prefetch-disable'));
  assert.ok(switches.some(([k]) => k === 'disable-background-networking'));
  const disabledFeatures = switches.find(([k]) => k === 'disable-features')?.[1] || '';
  assert.match(disabledFeatures, /\bAsyncDns\b/);
  assert.match(disabledFeatures, /\bDnsOverHttps\b/);
  assert.match(disabledFeatures, /\bMediaRouter\b/);
});

test('applyElectronRuntimePrivacyHardening locks down host resolver, sessions, and webContents', () => {
  const app = new EventEmitter();
  let hostResolverConfig = null;
  app.configureHostResolver = (opts) => { hostResolverConfig = opts; };

  function makeSession() {
    const state = { spellcheck: true, permissionRequest: null, permissionCheck: null };
    return {
      state,
      setSpellCheckerEnabled(val) { state.spellcheck = val; },
      setPermissionRequestHandler(fn) { state.permissionRequest = fn; },
      setPermissionCheckHandler(fn) { state.permissionCheck = fn; }
    };
  }

  const defaultSession = makeSession();
  applyElectronRuntimePrivacyHardening(app, { defaultSession });

  assert.deepEqual(hostResolverConfig, HOST_RESOLVER_PRIVACY_OPTIONS);
  assert.equal(defaultSession.state.spellcheck, false);
  let granted = true;
  defaultSession.state.permissionRequest({}, 'media', (allowed) => { granted = allowed; });
  assert.equal(granted, false);
  assert.equal(defaultSession.state.permissionCheck(), false);

  const partitionSession = makeSession();
  app.emit('session-created', partitionSession);
  assert.equal(partitionSession.state.spellcheck, false);
  assert.equal(partitionSession.state.permissionCheck(), false);

  let webrtcPolicy = '';
  app.emit('web-contents-created', {}, {
    setWebRTCIPHandlingPolicy(policy) { webrtcPolicy = policy; }
  });
  assert.equal(webrtcPolicy, 'disable_non_proxied_udp');
});

test('Electron main and plugin runtime route all outbound requests through proxy-aware transports with privacy hardening', () => {
  const root = path.join(__dirname, '..', '..');
  const main = fs.readFileSync(path.join(root, 'src', 'electron', 'main.js'), 'utf8');
  const pluginRuntime = fs.readFileSync(path.join(root, 'src', 'electron', 'plugins', 'runtime.js'), 'utf8');
  const limitsCollector = fs.readFileSync(path.join(root, 'src', 'shared', 'limits', 'collector.js'), 'utf8');
  const agent = fs.readFileSync(path.join(root, 'src', 'agent', 'agent.js'), 'utf8');

  assert.match(main, /applyElectronPrivacySwitches\(app\.commandLine\)/);
  assert.match(main, /applyElectronRuntimePrivacyHardening\(app, session\)/);
  assert.match(main, /fetchRates\(\{ fetchImpl: .*electronLimitsFetch\(\)/);
  assert.match(main, /probeHubBuild\(hubUrl, \{ fetchImpl: .*electronLimitsFetch\(\)/);
  assert.match(main, /cursorProbe\.probe\(account\.sessionToken, electronProviderDeps\(\)\)/);
  assert.match(main, /cursorProbe\.probe\(token, electronProviderDeps\(\)\)/);
  assert.doesNotMatch(main, /await fetch\(/);
  assert.doesNotMatch(main, /\(\s*target,\s*options\s*\)\s*=>\s*fetch\(/);
  assert.match(pluginRuntime, /const catalogFetch = fetchImpl \|\| netFetch;/);
  assert.match(pluginRuntime, /createPluginCatalog\(\{[^}]*fetchImpl: catalogFetch/);
  assert.doesNotMatch(limitsCollector, /return fetch;/);
  assert.match(agent, /withWindowsSystemProxyEnv\(process\.env\)/);
  assert.match(agent, /createOutboundFetch\(agentProxyEnv\)/);
});
