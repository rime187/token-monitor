'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  BLOCKING_LOOPBACK_PROXY_URL,
  normalizeWindowsProxyBypass,
  parseWindowsProxyConfig,
  readWindowsSystemProxy,
  withWindowsSystemProxyEnv
} = require('../../src/shared/windowsSystemProxy');

test('parseWindowsProxyConfig parses single host:port and scheme-mapped proxies', () => {
  assert.deepEqual(
    parseWindowsProxyConfig({ proxy: '127.0.0.1:7890', bypass: 'localhost;127.*;*example.com;<local>' }),
    {
      httpProxy: 'http://127.0.0.1:7890',
      httpsProxy: 'http://127.0.0.1:7890',
      socksProxy: '',
      noProxy: 'localhost,127.0.0.1,example.com,::1',
      autoConfigUrl: '',
      autoDetect: false,
      unsupportedOnly: false
    }
  );

  assert.deepEqual(
    parseWindowsProxyConfig({ proxy: 'http=127.0.0.1:8080;https=https://127.0.0.1:8443;socks=127.0.0.1:1080', bypass: '' }),
    {
      httpProxy: 'http://127.0.0.1:8080',
      httpsProxy: 'https://127.0.0.1:8443',
      socksProxy: 'socks5h://127.0.0.1:1080',
      noProxy: 'localhost,127.0.0.1,::1',
      autoConfigUrl: '',
      autoDetect: false,
      unsupportedOnly: false
    }
  );

  assert.equal(parseWindowsProxyConfig({ proxy: '' }), null);
});

test('parseWindowsProxyConfig marks SOCKS-only system proxy as unsupportedOnly so callers fail closed', () => {
  const parsed = parseWindowsProxyConfig({ proxy: 'socks=127.0.0.1:1080', bypass: 'localhost' });
  assert.equal(parsed.unsupportedOnly, true);
  assert.equal(parsed.socksProxy, 'socks5h://127.0.0.1:1080');
  assert.equal(parsed.httpProxy, '');
  assert.equal(parsed.httpsProxy, '');
});

test('normalizeWindowsProxyBypass never widens bypass rules to * and always preserves loopback', () => {
  const normalized = normalizeWindowsProxyBypass('*;10.*;192.168.*;<local>;*.corp.local;*zhihu.com');
  assert.ok(!normalized.split(',').includes('*'));
  assert.ok(normalized.split(',').includes('corp.local'));
  assert.ok(normalized.split(',').includes('zhihu.com'));
  assert.ok(normalized.split(',').includes('localhost'));
  assert.ok(normalized.split(',').includes('127.0.0.1'));
  assert.ok(normalized.split(',').includes('::1'));
});

test('withWindowsSystemProxyEnv respects explicit env, injects system proxy, and fails closed on SOCKS-only', () => {
  const explicit = { HTTPS_PROXY: 'http://127.0.0.1:8888', PATH: '/usr/bin' };
  assert.equal(
    withWindowsSystemProxyEnv(explicit, {
      readSystemProxy: () => assert.fail('must not query OS proxy when env proxy is set')
    }),
    explicit
  );

  const injected = withWindowsSystemProxyEnv(
    { PATH: 'C:\\Windows' },
    {
      readSystemProxy: () => ({
        httpProxy: 'http://127.0.0.1:7890',
        httpsProxy: 'http://127.0.0.1:7890',
        noProxy: 'localhost,127.0.0.1,::1',
        unsupportedOnly: false
      })
    }
  );
  assert.equal(injected.http_proxy, 'http://127.0.0.1:7890');
  assert.equal(injected.https_proxy, 'http://127.0.0.1:7890');
  assert.equal(injected.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(injected.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(injected.NO_PROXY, 'localhost,127.0.0.1,::1');
  assert.equal(injected.PATH, 'C:\\Windows');

  const blocked = withWindowsSystemProxyEnv(
    { PATH: 'C:\\Windows' },
    {
      readSystemProxy: () => ({
        httpProxy: '',
        httpsProxy: '',
        socksProxy: 'socks5h://127.0.0.1:1080',
        noProxy: 'localhost,127.0.0.1,::1',
        unsupportedOnly: true
      })
    }
  );
  assert.equal(blocked.http_proxy, BLOCKING_LOOPBACK_PROXY_URL);
  assert.equal(blocked.HTTPS_PROXY, BLOCKING_LOOPBACK_PROXY_URL);
});

test('readWindowsSystemProxy returns null under NODE_TEST_CONTEXT unless readNative is injected', () => {
  assert.equal(readWindowsSystemProxy({ platform: 'win32', env: { NODE_TEST_CONTEXT: 'child-v8' } }), null);
  assert.equal(readWindowsSystemProxy({ platform: 'linux', readNative: () => ({ proxy: '127.0.0.1:7890' }) }), null);
  const custom = readWindowsSystemProxy({ platform: 'win32', readNative: () => ({ proxy: '127.0.0.1:7890' }) });
  assert.equal(custom.httpsProxy, 'http://127.0.0.1:7890');
});
