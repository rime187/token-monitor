// @ts-check
'use strict';

const TH32CS_SNAPPROCESS = 0x00000002;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const PROCESS_COMMAND_LINE_INFORMATION = 60;
const STATUS_INFO_LENGTH_MISMATCH = -1073741820; // 0xC0000004
const STATUS_BUFFER_OVERFLOW = -2147483643; // 0x80000005
const STATUS_BUFFER_TOO_SMALL = -1073741789; // 0xC0000023
const INITIAL_CMDLINE_BYTES = 4096;
const MAX_CMDLINE_BYTES = 1024 * 1024;
const MAX_CMDLINE_ATTEMPTS = 4;

/**
 * @typedef {{
 *   createSnapshot: (flags: number, pid: number) => number | bigint,
 *   process32First: (snapshot: number | bigint, entry: Buffer) => number,
 *   process32Next: (snapshot: number | bigint, entry: Buffer) => number,
 *   openProcess: (access: number, inherit: number, pid: number) => number | bigint,
 *   closeHandle: (handle: number | bigint) => number,
 *   queryInformationProcess: (
 *     handle: number | bigint,
 *     infoClass: number,
 *     buffer: Buffer,
 *     length: number,
 *     returnLength: number[]
 *   ) => number
 * }} NativeProcessApi
 */

/** @type {NativeProcessApi | null | undefined} */
let cachedApi;

/**
 * Lazy-load Win32 process enumeration and command-line query functions via koffi.
 * @returns {NativeProcessApi | null}
 */
function processTableApi() {
  if (cachedApi !== undefined) return cachedApi;
  cachedApi = null;
  if (process.platform !== 'win32') return cachedApi;
  try {
    const koffi = require('koffi');
    const kernel32 = koffi.load('kernel32.dll');
    const ntdll = koffi.load('ntdll.dll');
    cachedApi = {
      createSnapshot: kernel32.func('intptr_t __stdcall CreateToolhelp32Snapshot(uint32_t dwFlags, uint32_t th32ProcessID)'),
      process32First: kernel32.func('int __stdcall Process32FirstW(intptr_t hSnapshot, void *lppe)'),
      process32Next: kernel32.func('int __stdcall Process32NextW(intptr_t hSnapshot, void *lppe)'),
      openProcess: kernel32.func('intptr_t __stdcall OpenProcess(uint32_t dwDesiredAccess, int bInheritHandle, uint32_t dwProcessId)'),
      closeHandle: kernel32.func('int __stdcall CloseHandle(intptr_t hObject)'),
      queryInformationProcess: ntdll.func(
        'int32_t __stdcall NtQueryInformationProcess(intptr_t ProcessHandle, uint32_t ProcessInformationClass, void *ProcessInformation, uint32_t ProcessInformationLength, _Out_ uint32_t *ReturnLength)'
      )
    };
  } catch (_) { /* No native binding: callers fall back to PowerShell. */ }
  return cachedApi;
}

/**
 * @param {string} [arch]
 * @returns {{ entrySize: number, nameOffset: number, unicodeStringHeaderSize: number }}
 */
function structLayout(arch = process.arch) {
  const is32Bit = arch === 'ia32';
  return {
    entrySize: is32Bit ? 556 : 568,
    nameOffset: is32Bit ? 36 : 44,
    unicodeStringHeaderSize: is32Bit ? 8 : 16
  };
}

/**
 * @param {number | bigint} handle
 * @returns {boolean}
 */
function isInvalidHandle(handle) {
  return !handle || handle === -1 || handle === -1n;
}

/**
 * Parse PID and executable name from a Win32 PROCESSENTRY32W buffer.
 * @param {Buffer} buffer
 * @param {string} [arch]
 * @returns {{ pid: number, name: string } | null}
 */
function parseProcessEntryW(buffer, arch = process.arch) {
  const { entrySize, nameOffset } = structLayout(arch);
  if (!Buffer.isBuffer(buffer) || buffer.length < entrySize) return null;
  const pid = buffer.readUInt32LE(8);
  let end = nameOffset;
  while (end + 1 < entrySize && (buffer[end] !== 0 || buffer[end + 1] !== 0)) {
    end += 2;
  }
  const name = buffer.toString('utf16le', nameOffset, end);
  return { pid, name };
}

/**
 * Parse a UTF-16LE command line from a UNICODE_STRING buffer returned by
 * NtQueryInformationProcess(ProcessCommandLineInformation).
 * @param {Buffer} buffer
 * @param {string} [arch]
 * @returns {string | null}
 */
function parseUnicodeStringCommandLine(buffer, arch = process.arch) {
  const { unicodeStringHeaderSize } = structLayout(arch);
  if (!Buffer.isBuffer(buffer) || buffer.length < unicodeStringHeaderSize) return null;
  const byteLength = buffer.readUInt16LE(0);
  if (byteLength === 0) return '';
  const end = unicodeStringHeaderSize + byteLength;
  if (end > buffer.length) return null;
  return buffer.toString('utf16le', unicodeStringHeaderSize, end);
}

/**
 * @param {string} name
 * @param {string[] | null | undefined} namePrefixes
 * @returns {boolean}
 */
function matchesNamePrefix(name, namePrefixes) {
  if (!Array.isArray(namePrefixes) || namePrefixes.length === 0) return true;
  const lower = String(name || '').toLowerCase();
  return namePrefixes.some((prefix) => lower.startsWith(String(prefix || '').toLowerCase()));
}

/**
 * Query a single process's full command line using NtQueryInformationProcess.
 * @param {number} pid
 * @param {NativeProcessApi} native
 * @param {string} [arch]
 * @returns {string | null}
 */
function readProcessCommandLine(pid, native, arch = process.arch) {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff) return null;
  const handle = native.openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (isInvalidHandle(handle)) return null;
  try {
    let size = INITIAL_CMDLINE_BYTES;
    for (let attempt = 0; attempt < MAX_CMDLINE_ATTEMPTS; attempt += 1) {
      const buffer = Buffer.alloc(size);
      const returnLength = [0];
      const status = native.queryInformationProcess(
        handle,
        PROCESS_COMMAND_LINE_INFORMATION,
        buffer,
        size,
        returnLength
      );
      if (status === 0) {
        return parseUnicodeStringCommandLine(buffer, arch);
      }
      const needsGrow = status === STATUS_INFO_LENGTH_MISMATCH
        || status === STATUS_BUFFER_OVERFLOW
        || status === STATUS_BUFFER_TOO_SMALL;
      if (needsGrow && returnLength[0] > size && returnLength[0] <= MAX_CMDLINE_BYTES) {
        size = returnLength[0] + 64;
        continue;
      }
      return null;
    }
    return null;
  } finally {
    try { native.closeHandle(handle); } catch (_) {}
  }
}

/**
 * Enumerate Windows processes (optionally filtered by executable name prefix)
 * and return `{ pid, name, commandLine }` entries, or `null` if native access
 * is unavailable so callers can fall back to PowerShell.
 * @param {{ namePrefixes?: string[], native?: NativeProcessApi | null, arch?: string }} [options]
 * @returns {Array<{ pid: number, name: string, commandLine: string }> | null}
 */
function listWindowsProcesses(options = {}) {
  const native = options.native !== undefined ? options.native : processTableApi();
  if (!native) return null;
  const arch = options.arch || process.arch;
  const { entrySize } = structLayout(arch);
  let snapshot;
  try {
    snapshot = native.createSnapshot(TH32CS_SNAPPROCESS, 0);
  } catch (_) {
    return null;
  }
  if (isInvalidHandle(snapshot)) return null;
  try {
    /** @type {Array<{ pid: number, name: string, commandLine: string }>} */
    const results = [];
    const entry = Buffer.alloc(entrySize);
    entry.writeUInt32LE(entrySize, 0);
    if (!native.process32First(snapshot, entry)) return results;
    do {
      const parsed = parseProcessEntryW(entry, arch);
      if (parsed && parsed.pid > 0 && matchesNamePrefix(parsed.name, options.namePrefixes)) {
        const commandLine = readProcessCommandLine(parsed.pid, native, arch);
        if (commandLine) {
          results.push({ pid: parsed.pid, name: parsed.name, commandLine });
        }
      }
      entry.fill(0);
      entry.writeUInt32LE(entrySize, 0);
    } while (native.process32Next(snapshot, entry));
    return results;
  } catch (_) {
    return null;
  } finally {
    try { native.closeHandle(snapshot); } catch (_) {}
  }
}

module.exports = {
  PROCESS_COMMAND_LINE_INFORMATION,
  PROCESS_QUERY_LIMITED_INFORMATION,
  STATUS_BUFFER_OVERFLOW,
  STATUS_BUFFER_TOO_SMALL,
  STATUS_INFO_LENGTH_MISMATCH,
  TH32CS_SNAPPROCESS,
  listWindowsProcesses,
  parseProcessEntryW,
  parseUnicodeStringCommandLine,
  readProcessCommandLine
};
