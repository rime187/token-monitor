'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const windowsProcessTable = require('../../src/shared/windowsProcessTable');

function makeProcessEntryW(pid, name, arch = 'x64') {
  const is32Bit = arch === 'ia32';
  const entrySize = is32Bit ? 556 : 568;
  const nameOffset = is32Bit ? 36 : 44;
  const buf = Buffer.alloc(entrySize);
  buf.writeUInt32LE(entrySize, 0);
  buf.writeUInt32LE(pid, 8);
  buf.write(`${name}\0`, nameOffset, 'utf16le');
  return buf;
}

function makeUnicodeCommandLine(text, arch = 'x64') {
  const headerSize = arch === 'ia32' ? 8 : 16;
  const encoded = Buffer.from(text, 'utf16le');
  const buf = Buffer.alloc(headerSize + encoded.length + 2);
  buf.writeUInt16LE(encoded.length, 0);
  buf.writeUInt16LE(encoded.length + 2, 2);
  encoded.copy(buf, headerSize);
  return buf;
}

test('parseProcessEntryW extracts pid and UTF-16LE process name on x64 and ia32', () => {
  assert.deepEqual(
    windowsProcessTable.parseProcessEntryW(makeProcessEntryW(34980, 'language_server.exe', 'x64'), 'x64'),
    { pid: 34980, name: 'language_server.exe' }
  );
  assert.deepEqual(
    windowsProcessTable.parseProcessEntryW(makeProcessEntryW(1234, 'agy.exe', 'ia32'), 'ia32'),
    { pid: 1234, name: 'agy.exe' }
  );
  assert.equal(windowsProcessTable.parseProcessEntryW(Buffer.alloc(16), 'x64'), null);
});

test('parseUnicodeStringCommandLine decodes UNICODE_STRING inline buffer and guards bounds', () => {
  const cmd = '"C:\\Program Files\\Antigravity\\language_server.exe" --app_data_dir antigravity';
  assert.equal(
    windowsProcessTable.parseUnicodeStringCommandLine(makeUnicodeCommandLine(cmd, 'x64'), 'x64'),
    cmd
  );
  assert.equal(
    windowsProcessTable.parseUnicodeStringCommandLine(makeUnicodeCommandLine(cmd, 'ia32'), 'ia32'),
    cmd
  );
  const truncated = Buffer.alloc(16);
  truncated.writeUInt16LE(100, 0);
  assert.equal(windowsProcessTable.parseUnicodeStringCommandLine(truncated, 'x64'), null);
});

test('listWindowsProcesses filters by prefix, retries oversized command lines, and closes all handles', () => {
  const entries = [
    makeProcessEntryW(100, 'explorer.exe', 'x64'),
    makeProcessEntryW(200, 'language_server.exe', 'x64'),
    makeProcessEntryW(300, 'AGY.EXE', 'x64')
  ];
  const longCmd = `C:\\bin\\language_server.exe --app_data_dir antigravity --pad ${'x'.repeat(5000)}`;
  const shortCmd = 'C:\\bin\\agy.exe language-server --stdio';
  let cursor = 0;
  const closedHandles = [];
  const openedPids = [];

  const native = {
    createSnapshot: () => 999,
    process32First: (_snap, buf) => {
      entries[0].copy(buf);
      cursor = 1;
      return 1;
    },
    process32Next: (_snap, buf) => {
      if (cursor >= entries.length) return 0;
      entries[cursor].copy(buf);
      cursor += 1;
      return 1;
    },
    openProcess: (_access, _inherit, pid) => {
      openedPids.push(pid);
      return pid * 10;
    },
    closeHandle: (handle) => {
      closedHandles.push(handle);
      return 1;
    },
    queryInformationProcess: (handle, _infoClass, buffer, length, retLen) => {
      const text = handle === 2000 ? longCmd : shortCmd;
      const encoded = makeUnicodeCommandLine(text, 'x64');
      retLen[0] = encoded.length;
      if (length < encoded.length) return windowsProcessTable.STATUS_INFO_LENGTH_MISMATCH;
      encoded.copy(buffer);
      return 0;
    }
  };

  const result = windowsProcessTable.listWindowsProcesses({
    namePrefixes: ['language_server', 'agy'],
    native,
    arch: 'x64'
  });

  assert.deepEqual(openedPids, [200, 300]);
  assert.deepEqual(result, [
    { pid: 200, name: 'language_server.exe', commandLine: longCmd },
    { pid: 300, name: 'AGY.EXE', commandLine: shortCmd }
  ]);
  assert.deepEqual(closedHandles, [2000, 3000, 999]);
});

test('listWindowsProcesses returns null when native binding is unavailable or snapshot fails', () => {
  assert.equal(windowsProcessTable.listWindowsProcesses({ native: null }), null);
  assert.equal(windowsProcessTable.listWindowsProcesses({
    native: {
      createSnapshot: () => -1,
      process32First: () => 0,
      process32Next: () => 0,
      openProcess: () => 0,
      closeHandle: () => 0,
      queryInformationProcess: () => -1
    }
  }), null);
});

test('live Win32 native enumeration finds current node process command line', { skip: process.platform !== 'win32' }, () => {
  const processes = windowsProcessTable.listWindowsProcesses({ namePrefixes: ['node'] });
  assert.ok(Array.isArray(processes), 'expected native Win32 process list');
  const self = processes.find((proc) => proc.pid === process.pid);
  assert.ok(self, 'expected current node.exe process to be enumerated');
  assert.ok(self.commandLine.length > 0);
});
