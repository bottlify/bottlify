/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createDbghelpFunctions } from './functions.js';
import { guestOver, recordingGuest } from '../common/guest.fixture.js';
import { argBytesOf, shapeOf } from '../../../system/signature.js';

/**
 * A guest memory of one page at 0x1000 and a module at 0x400000.
 */
function machine(){
    const memory = new Uint8Array(0x2000);
    let lastError = 0;
    const fns = createDbghelpFunctions({
        guest: guestOver(memory, 4, [], 0x1000, 0x1000),
        modules: ()=>[{ base: 0x400000, size: 0x10000 }],
        /** @param {number} code */
        setLastError: code=>{ lastError = code; },
    });
    const view = new DataView(memory.buffer);
    return {
        fns,
        /** @param {number} address @param {number} value */
        put: (address, value)=>view.setUint32(address - 0x1000, value, true),
        /** @param {number} address */
        get: address=>view.getUint32(address - 0x1000, true),
        lastError: ()=>lastError,
    };
}

test('the options are what was last set, undecorated names before that', ()=>{
    const { fns } = machine();
    assert.equal(fns.SymGetOptions.handler([]), 0x2);
    assert.equal(fns.SymSetOptions.handler([0x216]), 0x216);
    assert.equal(fns.SymGetOptions.handler([]), 0x216);
    assert.equal(fns.SymInitialize.handler([-1, 0, 1]), 1);
    assert.equal(fns.SymCleanup.handler([-1]), 1);
});

test('the wide and 64-bit entry points a crash handler looks up: a session, its search path,'
    + ' modules by their base, no symbol', ()=>{
    const { fns, get, lastError } = machine();
    assert.equal(fns.SymInitializeW.handler([-1, 0, 1]), 1);
    assert.equal(fns.SymGetSearchPathW.handler([-1, 0x1800, 16]), 1);
    assert.equal(get(0x1800) & 0xffff, 0, 'an empty path before one is set');
    assert.equal(fns.SymSetSearchPathW.handler([-1, 0]), 1);
    assert.equal(fns.SymLoadModuleExW.handler([-1, 0, 0, 0, 0x400000, 0, 0x10000, 0, 0]),
        0x400000);
    assert.equal(shapeOf(fns.SymLoadModuleExW).quadwords?.[0], 4, 'BaseOfDll a DWORD64');
    assert.equal(fns.SymLoadModule64.handler([-1, 0, 0, 0, 0, 0, 0]), 0);
    assert.equal(lastError(), 126, 'no base: no module');
    assert.equal(fns.SymUnloadModule64.handler([-1, 0x400000, 0]), 1);
    assert.equal(fns.SymRefreshModuleList.handler([-1]), 1);
    assert.equal(fns.SymFromAddrW.handler([-1, 0x401234, 0, 0x1800, 0x1900]), 0);
    assert.equal(lastError(), 487);
    assert.equal(fns.SymGetLineFromAddrW64.handler([-1, 0x401234, 0, 0x1800, 0x1900]), 0);
});

test('a module is known by where it is mapped; a symbol or a line is not found', ()=>{
    const { fns, lastError } = machine();
    assert.equal(fns.SymLoadModule.handler([-1, 0, 0, 0, 0x400000, 0]), 0x400000);
    assert.equal(fns.SymGetModuleBase.handler([-1, 0x401234]), 0x400000);
    assert.equal(fns.SymGetModuleBase.handler([-1, 0x500000]), 0);
    assert.equal(lastError(), 126);
    assert.equal(fns.SymFunctionTableAccess.handler([-1, 0x400000]), 0);
    assert.equal(fns.SymGetSymFromAddr.handler([-1, 0x401234, 0x1800, 0x1900]), 0);
    assert.equal(lastError(), 487);
    assert.equal(fns.SymGetLineFromAddr.handler([-1, 0x401234, 0x1800, 0x1900]), 0);
});

test('StackWalk reports the given frame, then steps along the EBP chain to its end', ()=>{
    const { fns, put, get } = machine();
    // Two frames: 0x2000 -> 0x2100 -> 0 (the outermost).
    put(0x2000, 0x2100);
    put(0x2004, 0x401111);
    put(0x2008, 7);
    put(0x2100, 0);
    put(0x2104, 0x402222);
    const frame = 0x1100;
    put(frame + 0, 0x400500);
    put(frame + 24, 0x2000);
    put(frame + 36, 0x1ff0);
    const walk = ()=>fns.StackWalk.handler([0x14c, -1, -2, frame, 0x1300, 0, 0, 0, 0]);
    assert.equal(argBytesOf(fns.StackWalk), 36);

    assert.equal(walk(), 1);
    assert.deepEqual([get(frame), get(frame + 12), get(frame + 24), get(frame + 36)],
        [0x400500, 0x401111, 0x2000, 0x1ff0]);
    assert.equal(get(frame + 8), 3, 'AddrModeFlat');
    assert.equal(get(frame + 52), 7, 'the first parameter');

    assert.equal(walk(), 1);
    assert.deepEqual([get(frame), get(frame + 12), get(frame + 24), get(frame + 36)],
        [0x401111, 0x402222, 0x2100, 0x2008]);

    assert.equal(walk(), 0, 'a zero frame ends the walk');
});

test('StackWalk ends where the chain leaves mapped memory, and refuses another machine', ()=>{
    const { fns, put, lastError } = machine();
    const frame = 0x1100;
    put(frame + 0, 0x400500);
    put(frame + 24, 0x9000);
    assert.equal(fns.StackWalk.handler([0x14c, -1, -2, frame, 0, 0, 0, 0, 0]), 0);
    assert.equal(fns.StackWalk.handler([0x8664, -1, -2, frame, 0, 0, 0, 0, 0]), 0);
    assert.equal(lastError(), 87);
});

test('MakeSureDirectoryPathExists makes every missing directory up to the last backslash', ()=>{
    /** @type {Set<string>} */
    const directories = new Set(['C:', 'C:\\Game']);
    const files = new Set(['C:\\Game\\file.txt']);
    /** @type {Map<number, string>} */
    const strings = new Map([[0x100, 'C:\\Game\\Profiles\\Player\\'],
        [0x200, 'C:\\Game\\Logs\\run.log'], [0x300, 'C:\\Game\\file.txt\\sub\\'],
        [0x400, 'C:\\Game\\Profiles\\']]);
    const textAt = guestOver(new Uint8Array(0x500));
    strings.forEach((text, at)=>textAt.writeAnsi(at, text));
    let lastError = 0;
    const { MakeSureDirectoryPathExists: make } = createDbghelpFunctions({
        guest: textAt,
        modules: ()=>[],
        setLastError: code=>{ lastError = code; },
        files: {
            stat: path=>(directories.has(path) ? { exists: true, isDirectory: true }
                : files.has(path) ? { exists: true, isDirectory: false } : null),
            mkdir: path=>{
                if (!directories.has(path.slice(0, path.lastIndexOf('\\'))))
                {
                    return false;
                }
                directories.add(path);
                return true;
            },
        },
    });
    assert.equal(make.handler([0x100]), 1);
    assert.ok(directories.has('C:\\Game\\Profiles'));
    assert.ok(directories.has('C:\\Game\\Profiles\\Player'));
    assert.equal(make.handler([0x200]), 1, 'the last part is a file\'s name');
    assert.ok(directories.has('C:\\Game\\Logs'));
    assert.equal(directories.has('C:\\Game\\Logs\\run.log'), false);
    assert.equal(make.handler([0x400]), 1, 'already there');
    assert.equal(make.handler([0x300]), 0, 'a file where a directory is wanted');
    assert.equal(lastError, 183);
    assert.equal(make.handler([0]), 0);
});

test('StackWalk64 walks the same chain in STACKFRAME64\'s wider layout', ()=>{
    const { fns, put, get } = machine();
    put(0x2000, 0);
    put(0x2004, 0x401111);
    put(0x2008, 7);
    const frame = 0x1100;
    put(frame + 0, 0x400500);
    put(frame + 32, 0x2000);
    put(frame + 48, 0x1ff0);
    assert.equal(fns.StackWalk64.handler([0x14c, -1, -2, frame, 0x1300, 0, 0, 0, 0]), 1);
    assert.deepEqual([get(frame), get(frame + 16), get(frame + 32), get(frame + 48)],
        [0x400500, 0x401111, 0x2000, 0x1ff0]);
    assert.equal(get(frame + 12), 3, 'AddrModeFlat, after the DWORD64 offset and the segment');
    assert.equal(get(frame + 88), 7, 'the first parameter, a DWORD64');
    assert.equal(fns.SymGetModuleBase64.handler([-1, 0x400123, 0]), 0x400000);
});

test('ImageNtHeader is where the DOS header points, NULL for what is no image', ()=>{
    const { fns, put } = machine();
    assert.equal(fns.ImageNtHeader.handler([0x1000]), 0, 'no DOS header');
    put(0x1000, 0x5a4d);
    put(0x103c, 0x80);
    assert.equal(fns.ImageNtHeader.handler([0x1000]), 0, 'no signature where it points');
    put(0x1080, 0x4550);
    assert.equal(fns.ImageNtHeader.handler([0x1000]), 0x1080);
    assert.equal(fns.ImageNtHeader.handler([0]), 0);
});

test('ImageDirectoryEntryToData finds a directory as the image is mapped or as its file is '
    + 'laid out',
()=>{
    const m = machine();
    // An image at 0x1000: MZ, its headers at +0x80, one section, the
    // import directory (1) at RVA 0x2000, 0x50 bytes, raw at file offset 0x600.
    m.put(0x1000, 0x5a4d);
    m.put(0x103c, 0x80);
    m.put(0x1080, 0x4550);
    m.put(0x1084, 1 << 16);
    m.put(0x1094, 0xe0);
    m.put(0x1098, 0x10b);
    m.put(0x1098 + 60, 0x400);
    m.put(0x1098 + 92, 16);
    m.put(0x1098 + 96 + 8, 0x2000);
    m.put(0x1098 + 96 + 12, 0x50);
    m.put(0x1178 + 12, 0x2000);
    m.put(0x1178 + 16, 0x200);
    m.put(0x1178 + 20, 0x600);
    const { ImageDirectoryEntryToData: find, ImageDirectoryEntryToDataEx: findEx } = m.fns;
    assert.equal(argBytesOf(find), 16);
    assert.equal(argBytesOf(findEx), 20);

    assert.equal(find.handler([0x1000, 1, 1, 0x1800]), 0x3000, 'mapped: base plus its RVA');
    assert.equal(m.get(0x1800), 0x50, 'and its size');
    assert.equal(findEx.handler([0x1000, 0, 1, 0x1800, 0x1804]), 0x1600,
        'as a file: through the section it falls in');
    assert.equal(m.get(0x1804), 0x1178, 'whose header is handed back');

    assert.equal(find.handler([0x1000, 1, 14, 0x1800]), 0, 'a directory it leaves empty');
    assert.equal(find.handler([0x1000, 1, 16, 0x1800]), 0, 'one past those it has');
    assert.equal(find.handler([0x1200, 1, 1, 0x1800]), 0, 'and what is not an image');
});

test('a 64-bit image past 4 GiB has its directory answered whole, its section header out cleared',
    ()=>{
        const base = 0x140000000;
        const bytes = new Uint8Array(0x400);
        const view = new DataView(bytes.buffer);
        view.setUint16(0, 0x5a4d, true);
        view.setUint32(0x3c, 0x80, true);
        view.setUint32(0x80, 0x4550, true);
        const optional = 0x80 + 24;
        view.setUint16(optional, 0x20b, true);
        view.setUint32(optional + 60, 0x400, true);
        view.setUint32(optional + 108, 16, true);
        view.setUint32(optional + 112 + 8, 0x2000, true);
        view.setUint32(optional + 112 + 12, 0x40, true);
        bytes.fill(0xff, 0x300, 0x310);
        const fns = createDbghelpFunctions({ guest: guestOver(bytes, 8, [], 0, base),
            modules: ()=>[], setLastError: ()=>{} });
        const found = fns.ImageDirectoryEntryToDataEx.handler([base, 1, 1, base + 0x300,
            base + 0x308]);
        assert.equal(found, base + 0x2000, 'the import directory, whole');
        assert.deepEqual([...bytes.subarray(0x300, 0x310)],
            [0x40, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0],
            'its size, and PIMAGE_SECTION_HEADER cleared at eight bytes');
    });

for (const width of /** @type {(4 | 8)[]} */ ([4, 8]))
{
    test(`a session's modules are told by name, and one described, in a ${width * 8}-bit process`,
        async()=>{
            const BASE = width === 8 ? 0x1_4000_0000 : 0x40_0000;
            const { guest } = recordingGuest({ pointerSize: width });
            let lastError = 0;
            /** @type {unknown[][]} */
            const told = [];
            const fns = createDbghelpFunctions({ guest,
                modules: ()=>[
                    { base: BASE, size: 0x1000, name: 'Game.exe', path: 'C:\\g\\Game.exe' },
                    { base: 0x7000_0000, size: 0x2000, name: 'kernel32.dll' }],
                setLastError: code=>{ lastError = code; },
                allocate: ()=>0x5000_0000,
                call: (entry, [name, ...rest])=>{
                    told.push([entry, guest.cstr(Number(name), 64), ...rest.map(Number)]);
                    return told.length === 3 ? 0 : 1;
                },
            });
            const [CALLBACK, CONTEXT, INFO] = [0x401000, 7, 0x2000_0000];
            // A DWORD64 is two arguments of a 32-bit call.
            const high = width === 8 ? [] : [0];
            fns.SymInitialize.handler([-1, 0, 0]);
            await fns.SymEnumerateModules.handler([-1, CALLBACK, CONTEXT]);
            assert.deepEqual(told, [], 'a session that took none in');
            fns.SymInitialize.handler([-1, 0, 1]);
            assert.equal(await fns.SymEnumerateModules.handler([-1, CALLBACK, CONTEXT]), 1);
            assert.equal(await fns.SymEnumerateModules64.handler([-1, CALLBACK, CONTEXT]), 1);
            assert.deepEqual(told, [[CALLBACK, 'Game', BASE, CONTEXT],
                [CALLBACK, 'kernel32', 0x7000_0000, CONTEXT],
                [CALLBACK, 'Game', BASE, ...high, CONTEXT]], 'until the routine says no');
            // IMAGEHLP_MODULE64: BaseOfImage at 8, ImageSize at 16, ModuleName at 36, ImageName 68.
            guest.set32(INFO, 324);
            assert.equal(fns.SymGetModuleInfo64.handler([-1, 0x123, 0, INFO]), 0);
            assert.equal(lastError, 126);
            assert.equal(fns.SymGetModuleInfo64.handler([-1, (BASE + 0x123) % 2 ** 32,
                Math.floor(BASE / 2 ** 32), INFO]), 1);
            assert.deepEqual([guest.u64(INFO + 8), guest.u32(INFO + 16), guest.cstr(INFO + 36, 32),
                guest.cstr(INFO + 68, 256), guest.u8(INFO + 324)],
            [BigInt(BASE), 0x1000, 'Game', 'C:\\g\\Game.exe', 0]);
            // IMAGEHLP_MODULE: BaseOfImage at 4, ImageSize at 8, ModuleName at 28.
            guest.set32(INFO, 572);
            assert.equal(fns.SymGetModuleInfo.handler([-1, 0x7000_1000, INFO]), 1);
            assert.deepEqual([guest.u32(INFO + 4), guest.u32(INFO + 8), guest.cstr(INFO + 28, 32)],
                [0x7000_0000, 0x2000, 'kernel32']);
            guest.set32(INFO, 8);
            assert.equal(fns.SymGetModuleInfo.handler([-1, 0x7000_1000, INFO]), 0);
            assert.equal(lastError, 87, 'too small a structure');
            assert.equal(fns.SymEnumerateSymbols.handler([-1, 0x7000_0000, CALLBACK, 0]), 1);
            assert.equal(fns.SymEnumerateSymbols.handler([-1, 0x1000, CALLBACK, 0]), 0);
        });
}
