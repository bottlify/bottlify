/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Structures a 64-bit program fills or reads, past 4 GiB: each call is handed the structure at
 * the offsets the public header gives it on x86-64, written here as numbers, so that a layout
 * declared wrong and a field read at its 32-bit place both fail.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DATA, layerAt } from './check-wide-addresses.mjs';

const BASE = 0x1_4000_0000;
const layer = await layerAt(BASE);
const view = new DataView(layer.window.buffer);
let next = DATA;

/** Room for a structure, zeroed. @param {number} bytes */
const room = bytes=>{
    const at = next;
    next += bytes + 15 & ~15;
    layer.window.fill(0, at, at + bytes);
    return BASE + at;
};
const at = (/** @type {number} */ address)=>address - BASE;
const put32 = (/** @type {number} */ to, /** @type {number} */ value)=>
    view.setUint32(at(to), value >>> 0, true);
const putPtr = (/** @type {number} */ to, /** @type {number} */ value)=>
    view.setBigUint64(at(to), BigInt(value), true);
const u32 = (/** @type {number} */ from)=>view.getUint32(at(from), true);
const ptr = (/** @type {number} */ from)=>Number(view.getBigUint64(at(from), true));
const text = (/** @type {string} */ value)=>{
    const to = room(value.length + 1);
    layer.window.set([...value].map(c=>c.charCodeAt(0)), at(to));
    return to;
};
const wide = (/** @type {string} */ value)=>{
    const to = room(value.length * 2 + 2);
    [...value].forEach((c, i)=>view.setUint16(at(to) + i * 2, c.charCodeAt(0), true));
    return to;
};
const read = (/** @type {number} */ from)=>{
    const end = layer.window.indexOf(0, at(from));
    return String.fromCharCode(...layer.window.subarray(at(from), end));
};
/** @param {string} library @param {string} name @param {number[]} args */
const call = (library, name, ...args)=>layer.libraries[library][name].handler(args);

test('comdlg32 takes each dialog\'s structure by its x86-64 size', ()=>{
    const CDERR_STRUCTSIZE = 1;
    const PDERR_NODEFAULTPRN = 0x1008;
    const PDERR_RETDEFFAILURE = 0x1009;
    for (const [name, size, error] of /** @type {[string, number, number][]} */ ([
        ['ChooseColorA', 72, 0], ['ChooseFontW', 104, 0], ['PrintDlgA', 120, PDERR_NODEFAULTPRN],
        ['PageSetupDlgW', 128, PDERR_NODEFAULTPRN]]))
    {
        const block = room(size);
        put32(block, size);
        call('COMDLG32.dll', name, block);
        assert.equal(call('COMDLG32.dll', 'CommDlgExtendedError'), error, name);
        put32(block, size + 4);
        call('COMDLG32.dll', name, block);
        assert.equal(call('COMDLG32.dll', 'CommDlgExtendedError'), CDERR_STRUCTSIZE, name);
    }
    // PD_RETURNDEFAULT beside an hDevMode of the caller's: flags at 40, the handle at 16.
    const print = room(120);
    put32(print, 120);
    putPtr(print + 16, 0x5000);
    put32(print + 40, 0x400);
    call('COMDLG32.dll', 'PrintDlgA', print);
    assert.equal(call('COMDLG32.dll', 'CommDlgExtendedError'), PDERR_RETDEFFAILURE);
});

test('a credential is written and read back, its strings and blob whole', ()=>{
    const written = room(80);
    put32(written + 4, 1);
    putPtr(written + 8, text('host.example'));
    putPtr(written + 16, text('a comment'));
    put32(written + 32, 4);
    putPtr(written + 40, text('blob'));
    put32(written + 48, 1);
    putPtr(written + 64, text('an alias'));
    putPtr(written + 72, text('user'));
    assert.equal(call('ADVAPI32.dll', 'CredWriteA', written, 0), 1);
    const out = room(8);
    assert.equal(call('ADVAPI32.dll', 'CredReadA', text('host.example'), 1, 0, out), 1);
    const back = ptr(out);
    assert.ok(back > BASE);
    assert.deepEqual([8, 16, 64, 72].map(field=>read(ptr(back + field))),
        ['host.example', 'a comment', 'an alias', 'user']);
    assert.deepEqual([u32(back + 4), u32(back + 32), u32(back + 48)], [1, 4, 1]);
    assert.equal(read(ptr(back + 40)).slice(0, 4), 'blob');
});

test('an application bar is its window\'s at 8, its rectangle at 24', ()=>{
    const bar = room(48);
    put32(bar, 48);
    putPtr(bar + 8, 0x10);
    put32(bar + 20, 3);
    [0, 465, 640, 480].forEach((value, i)=>put32(bar + 24 + i * 4, value));
    assert.equal(call('SHELL32.dll', 'SHAppBarMessage', 0, bar), 1);
    assert.equal(call('SHELL32.dll', 'SHAppBarMessage', 3, bar), 1);
    assert.deepEqual([0, 1, 2, 3].map(i=>u32(bar + 24 + i * 4)), [0, 465, 640, 480]);
    assert.equal(call('SHELL32.dll', 'SHAppBarMessage', 1, bar), 1);
});

call('WS2_32.dll', 'WSAStartup', 0x202, room(0x200));

test('getaddrinfo\'s node holds its address and name whole, and is freed as one', async()=>{
    const out = room(8);
    const hints = room(48);
    put32(hints, 0x4);
    put32(hints + 8, 1);
    assert.equal(await call('WS2_32.dll', 'getaddrinfo', text('127.0.0.1'), text('80'), hints,
        out), 0);
    const node = ptr(out);
    assert.deepEqual([u32(node + 4), u32(node + 8), ptr(node + 16), ptr(node + 40)],
        [2, 1, 16, 0]);
    const address = ptr(node + 32);
    assert.ok(address > BASE);
    assert.deepEqual([...layer.window.subarray(at(address), at(address) + 8)],
        [2, 0, 0, 80, 127, 0, 0, 1]);
    // A hint's pointers are to be zero, the last of them at 40.
    putPtr(hints + 40, BASE);
    assert.notEqual(await call('WS2_32.dll', 'getaddrinfo', text('127.0.0.1'), 0, hints, out), 0);
    assert.equal(call('WS2_32.dll', 'freeaddrinfo', node), 0);
});

test('a socket\'s overlapped result is the status at 0 and the count at 8', ()=>{
    const overlapped = room(32);
    putPtr(overlapped, 0);
    putPtr(overlapped + 8, 77);
    const [count, flags] = [room(4), room(4)];
    const socket = call('WS2_32.dll', 'socket', 2, 2, 17);
    assert.equal(call('WS2_32.dll', 'WSAGetOverlappedResult', socket, overlapped, count, 0,
        flags), 1);
    assert.equal(u32(count), 77);
});

test('DispGetParam reads the arguments of a DISPPARAMS and the count at 16', ()=>{
    const VT_I4 = 3;
    const args = room(48);
    view.setUint16(at(args), VT_I4, true);
    put32(args + 8, 5);
    view.setUint16(at(args) + 24, VT_I4, true);
    put32(args + 32, 6);
    const params = room(24);
    putPtr(params, args);
    put32(params + 16, 2);
    const result = room(24);
    assert.equal(call('OLEAUT32.dll', 'DispGetParam', params, 0, VT_I4, result, 0), 0);
    assert.equal(u32(result + 8), 6, 'the first argument is the last of them');
});

test('RtlGetOwner- and GroupSecurityDescriptor read an absolute descriptor\'s pointers', ()=>{
    const descriptor = room(40);
    layer.window[at(descriptor)] = 1;
    putPtr(descriptor + 8, BASE + 0x100);
    putPtr(descriptor + 16, BASE + 0x200);
    const [out, defaulted] = [room(8), room(4)];
    assert.equal(call('ntdll.dll', 'RtlGetOwnerSecurityDescriptor', descriptor, out, defaulted), 0);
    assert.equal(ptr(out), BASE + 0x100);
    assert.equal(call('ntdll.dll', 'RtlGetGroupSecurityDescriptor', descriptor, out, defaulted), 0);
    assert.equal(ptr(out), BASE + 0x200);
    // Self-relative: dword offsets at 4 and 8, whatever the width.
    view.setUint16(at(descriptor) + 2, 0x8000, true);
    put32(descriptor + 4, 0x14);
    assert.equal(call('ntdll.dll', 'RtlGetOwnerSecurityDescriptor', descriptor, out, defaulted), 0);
    assert.equal(ptr(out), descriptor + 0x14);
});

test('SHRegisterClass finds the class its name at 64 names', ()=>{
    const wndclass = room(72);
    putPtr(wndclass + 8, BASE + 0x10);
    putPtr(wndclass + 64, text('WideStructuresClass'));
    assert.notEqual(call('SHLWAPI.dll', 'SHRegisterClassA', wndclass), 0);
    assert.equal(call('SHLWAPI.dll', 'SHRegisterClassA', wndclass), 1, 'there already');
});

test('mciSendCommand\'s open reads its type at 12 and its element at 20, packed', ()=>{
    const [MCI_OPEN, MCI_OPEN_TYPE, MCI_OPEN_ELEMENT] = [0x803, 0x2000, 0x200];
    const [MCIERR_CANNOT_LOAD_DRIVER, MCIERR_EXTENSION_NOT_FOUND] = [266, 281];
    const open = room(36);
    putPtr(open + 12, text('cdaudio'));
    putPtr(open + 20, text('C:\\thing.xyz'));
    assert.equal(call('WINMM.dll', 'mciSendCommandA', 0, MCI_OPEN, MCI_OPEN_TYPE, open),
        MCIERR_CANNOT_LOAD_DRIVER);
    assert.equal(call('WINMM.dll', 'mciSendCommandA', 0, MCI_OPEN, MCI_OPEN_ELEMENT, open),
        MCIERR_EXTENSION_NOT_FOUND);
});

test('WinVerifyTrust reads the file and the path from their own slots', async()=>{
    const ERROR_FILE_NOT_FOUND = 2;
    const CRYPT_E_FILE_ERROR = 0x80092003;
    const action = room(16);
    layer.window.set([0x6b, 0xc5, 0xaa, 0x00, 0x44, 0xcd, 0xd0, 0x11, 0x8c, 0xc2, 0x00, 0xc0, 0x4f,
        0xc2, 0x95, 0xee], at(action));
    const file = room(32);
    putPtr(file + 8, wide('C:\\none.cab'));
    const data = room(80);
    put32(data, 80);
    put32(data + 32, 1);
    putPtr(data + 40, file);
    const answer = (await call('WINTRUST.dll', 'WinVerifyTrust', 0, action, data)) >>> 0;
    assert.ok([ERROR_FILE_NOT_FOUND, CRYPT_E_FILE_ERROR].includes(answer),
        `the file is looked for: 0x${answer.toString(16)}`);
});

test('an absolute security descriptor is set and read by pointers, 40 bytes long', ()=>{
    const descriptor = room(48);
    view.setUint8(at(descriptor) + 40, 0x5a);
    assert.equal(call('ADVAPI32.dll', 'InitializeSecurityDescriptor', descriptor, 1), 1);
    assert.equal(view.getUint8(at(descriptor) + 40), 0x5a, 'nothing past it');
    const [owner, dacl] = [room(16), room(8)];
    layer.window.set([1, 1, 0, 0, 0, 0, 0, 5, 18], at(owner));
    layer.window.set([2, 0, 8, 0, 0, 0, 0, 0], at(dacl));
    assert.equal(call('ADVAPI32.dll', 'SetSecurityDescriptorOwner', descriptor, owner, 0), 1);
    assert.equal(call('ADVAPI32.dll', 'SetSecurityDescriptorDacl', descriptor, 1, dacl, 0), 1);
    assert.deepEqual([ptr(descriptor + 8), ptr(descriptor + 32)], [owner, dacl]);
    const [out, flag, present] = [room(8), room(4), room(4)];
    assert.equal(call('ADVAPI32.dll', 'GetSecurityDescriptorOwner', descriptor, out, flag), 1);
    assert.equal(ptr(out), owner);
    assert.equal(call('ADVAPI32.dll', 'GetSecurityDescriptorDacl', descriptor, present, out,
        flag), 1);
    assert.deepEqual([u32(present), ptr(out)], [1, dacl]);
    assert.equal(call('ADVAPI32.dll', 'GetSecurityDescriptorLength', descriptor), 40 + 12 + 8);
    // Made self-relative: dword offsets at 4 and 16, and absolute again.
    const [relative, size] = [room(128), room(4)];
    put32(size, 128);
    assert.equal(call('ADVAPI32.dll', 'MakeSelfRelativeSD', descriptor, relative, size), 1);
    assert.ok(u32(relative + 4) >= 20 && u32(relative + 16) >= 20);
    assert.equal(call('ADVAPI32.dll', 'GetSecurityDescriptorOwner', relative, out, flag), 1);
    assert.equal(ptr(out), relative + u32(relative + 4));
});

test('ShellExecuteEx and SHFileOperation read their strings at 24 and at 16', async()=>{
    const info = room(112);
    put32(info, 112);
    putPtr(info + 24, text('C:\\none.exe'));
    assert.equal(call('SHELL32.dll', 'ShellExecuteExA', info), 0);
    assert.equal(ptr(info + 56), 2, 'SE_ERR_FNF, the file looked for');
    const operation = room(56);
    put32(operation + 8, 3);
    putPtr(operation + 16, text('C:\\none.txt\0'));
    view.setUint16(at(operation) + 32, 0x414, true);
    put32(operation + 36, 7);
    assert.notEqual(await call('SHELL32.dll', 'SHFileOperationA', operation), 87,
        'a list was handed');
    assert.ok([0, 1].includes(u32(operation + 36)), 'fAnyOperationsAborted written at 36');
});

test('an FDSA grows into a block whose address it keeps whole', async()=>{
    const [info, item] = [room(24), room(4)];
    assert.equal(call('SHLWAPI.dll', 'FDSA_Initialize', 4, 2, info, 0, 0), 1);
    put32(item, 0x1234);
    assert.equal(await call('SHLWAPI.dll', 'FDSA_InsertItem', info, 0, item), 0);
    assert.ok(ptr(info + 8) > BASE);
    assert.deepEqual([u32(info), u32(info + 16), u32(ptr(info + 8))], [1, 2, 0x1234]);
    assert.equal(await call('SHLWAPI.dll', 'FDSA_Destroy', info), 0, 'its own block');
});

test('a STRRET\'s text is at 8', ()=>{
    const [strret, out] = [room(272), room(16)];
    put32(strret, 2);
    layer.window.set([...'in place'].map(c=>c.charCodeAt(0)), at(strret) + 8);
    assert.equal(call('SHLWAPI.dll', 'StrRetToBufA', strret, 0, out, 16), 0);
    assert.equal(read(out), 'in place');
});

test('a registry key and a provider are answered as a whole handle', ()=>{
    const out = room(8);
    view.setBigUint64(at(out), ~0n, true);
    assert.equal(call('ADVAPI32.dll', 'RegCreateKeyA', 0x80000001, text('Software\\Wide'), out), 0);
    assert.ok(ptr(out) < 2 ** 32, 'no garbage above it');
    assert.equal(call('ADVAPI32.dll', 'RegCloseKey', ptr(out)), 0);
    assert.equal(call('ADVAPI32.dll', 'CryptAcquireContextA', out, 0, 0, 1, 0xf0000000), 1);
    assert.equal(call('ADVAPI32.dll', 'CryptReleaseContext', ptr(out), 0), 1);
});

test('an MMIOINFO is packed: its size at 28, its buffer at 32, its handle at 92', ()=>{
    const [MMIO_CREATE, MMIO_READWRITE, FOURCC_MEM] = [0x1000, 2, 0x204d454d];
    const [info, buffer] = [room(100), room(64)];
    put32(info + 4, FOURCC_MEM);
    put32(info + 28, 64);
    putPtr(info + 32, buffer);
    const file = call('WINMM.dll', 'mmioOpenA', 0, info, MMIO_CREATE | MMIO_READWRITE);
    assert.notEqual(file, 0);
    assert.equal(call('WINMM.dll', 'mmioWrite', file, text('wave'), 4), 4);
    const told = room(104);
    view.setUint8(at(told) + 100, 0x5a);
    assert.equal(call('WINMM.dll', 'mmioGetInfo', file, told, 0), 0);
    assert.deepEqual([ptr(told + 32), ptr(told + 40), ptr(told + 92)],
        [buffer, buffer + 4, file]);
    assert.equal(view.getUint8(at(told) + 100), 0x5a, 'nothing past it');
    assert.equal(read(buffer), 'wave');
});

test('GetCharacterPlacement fills the arrays its GCP_RESULTS points at', ()=>{
    const [results, order, glyphs] = [room(64), room(16), room(16)];
    put32(results, 64);
    putPtr(results + 16, order);
    putPtr(results + 48, glyphs);
    put32(results + 56, 3);
    const dc = call('GDI32.dll', 'CreateCompatibleDC', 0);
    assert.notEqual(call('GDI32.dll', 'GetCharacterPlacementA', dc, text('abc'), 3, 0, results, 0),
        0);
    assert.deepEqual([0, 1, 2].map(i=>u32(order + i * 4)), [0, 1, 2]);
    assert.deepEqual([0, 1, 2].map(i=>view.getUint16(at(glyphs) + i * 2, true)),
        [...'abc'].map(c=>c.charCodeAt(0)));
    assert.deepEqual([u32(results + 56), u32(results + 60)], [3, 3]);
});
