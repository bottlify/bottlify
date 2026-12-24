/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import { longMachine, callLong } from '../../../../scripts/guest-code/long.mjs';
import assert from 'node:assert/strict';
import { openSeqlock, seqlockBytes } from '@bottlify/cellar';
import { guestOver } from '../common/guest.fixture.js';
import { TEB, TEB64 } from './teb.js';
import { testProcessors } from '../kernel.fixture.js';
import {
    CLOCK, TLS_SLOTS, createProcessFunctions, getCurrentThreadIdCode, getLastErrorCode,
    queryPerformanceCounterCode, queryPerformanceFrequencyCode, setLastErrorCode, tickCountCode,
    queryPerformanceCounterCode64, queryPerformanceFrequencyCode64, tickCountCode64,
    tlsGetValueCode, tlsSetValueCode,
} from './process.js';
import { VER, WINDOWS_VERSIONS, setCondition } from './versions.js';
import { argBytesOf } from '../../../system/signature.js';

const TLS_OUT_OF_INDEXES = 0xffffffff;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_MOD_NOT_FOUND = 126;
const ERROR_BAD_ARGUMENTS = 160;
const ERROR_OLD_WIN_VERSION = 1150;
const VER_PLATFORM_WIN32_NT = 2;
const OSVERSIONINFOA_SIZE = 148;
const OSVERSIONINFOEXA_SIZE = 156;
const OSVERSIONINFOW_SIZE = 276;
const OSVERSIONINFOEXW_SIZE = 284;
const IMAGE_BASE = 0x00400000;

/** 100ns units between 1601-01-01 and 1970-01-01, the FILETIME epoch shift. */
const FILETIME_AT_UNIX_EPOCH = 116444736000000000n;

/**
 * @param {Object} [options]
 * @param {number} [options.arena]  Guest memory for the fast paths and their
 *     blocks, past the first pages the tests write structures into. Without it
 *     the host has no allocator and nowhere to publish a clock, which is the
 *     build where every clock export stays a trap.
 */
function fakeHost({ arena = 0 } = {}){
    // Shared, as the RAM the memory layer hands words of (`wordsOver`) is.
    const bytes = new Uint8Array(new SharedArrayBuffer(0x2000 + arena));
    const view = new DataView(bytes.buffer);
    /** @type {{ first: { id: number, tebAddress?: number }, second: { id: number, tebAddress?: number } }} */
    const threads = {
        first: { id: 0x100 },
        second: { id: 0x104 },
    };
    /** @type {number[]} */
    const sleeps = [];
    /** What the engine was handed to keep the clock block current. */
    /** @type {((times?: ArrayLike<number>) => void)[]} */
    const refreshes = [];
    let free = 0x2000;
    const clock = { uptimeMs: 0, wallMs: 0 };
    /** @type {any} */
    let current = threads.first;

    const host = {
        processors: testProcessors(),
        bytes,
        view,
        threads,
        sleeps,
        refreshes,
        clock,
        /** @param {any} thread */
        run: thread=>{
            current = thread;
        },
        processId: 0x2a4,
        currentThread: ()=>current,
        now: ()=>clock.uptimeMs,
        systemTimeMs: ()=>clock.wallMs,
        /** @param {number} address @param {number} length */
        guest: guestOver(bytes),
        /** @param {string | null} name */
        moduleHandle: name=>(name === null || name.toLowerCase() === 'app.exe' ? IMAGE_BASE : 0),
        /** @param {number} milliseconds */
        sleep: milliseconds=>sleeps.push(milliseconds),
        park: ()=>PARKED,
        /** Sleep(0)'s: none other ready, unless a test says. @type {() => boolean} */
        yieldTurn: ()=>false,
        ...arena === 0 ? {} : {
            /** @param {number} size */
            allocate: size=>{
                const at = free;
                free += size;
                assert.ok(free <= bytes.length, 'the fixture arena is big enough');
                return at;
            },
            /** @param {(times?: ArrayLike<number>) => void} refresh */
            publishClock: refresh=>refreshes.push(refresh),
        },
    };
    return host;
}

/** The token a parked call answers with; identity is all that matters. */
const PARKED = Symbol('parked');

/**
 * @param {{ arena?: number,
 *           version?: import('./versions.js').WindowsVersion,
 *           performanceFrequency?: number,
 *           processors?: import('./processor.js').Processors }} [options]
 */
function setup(options = {}){
    const host = fakeHost(options);
    /** @type {Record<string, number>} */
    const registers = {};
    // Added to the host itself rather than to a copy: a test may change the
    // host after the table is built, and the table has to see it.
    Object.assign(host, {
        ...options.version ? { version: options.version } : {},
        ...options.processors ? { processors: options.processors } : {},
        ...'performanceFrequency' in options
            ? { performanceFrequency: options.performanceFrequency } : {},
        /** @param {Record<string, number>} values */
        setRegisters: values=>Object.assign(registers, values),
    });
    const fns = createProcessFunctions(host);

    /** @param {number} address @param {string} text */
    const put = (address, text)=>{
        for (let i = 0; i < text.length; i++)
        {
            host.bytes[address + i] = text.charCodeAt(i);
        }
        host.bytes[address + text.length] = 0;
        return address;
    };

    /** @param {number} address */
    const u64 = address=>host.view.getBigUint64(address, true);

    return { host, fns, put, u64, registers };
}

test('the last error belongs to the thread that set it', ()=>{
    const { host, fns } = setup();

    fns.SetLastError.handler([5]);
    assert.equal(fns.GetLastError.handler(), 5);

    host.run(host.threads.second);
    assert.equal(fns.GetLastError.handler(), 0,
        'a thread that has failed at nothing has no error to report');
    fns.SetLastError.handler([87]);

    host.run(host.threads.first);
    assert.equal(fns.GetLastError.handler(), 5,
        'one shared slot would hand a thread somebody else failure');
});

test('TLS values are per thread, in the same slot', ()=>{
    const { host, fns } = setup();

    const slot = fns.TlsAlloc.handler();
    assert.notEqual(slot, TLS_OUT_OF_INDEXES);
    assert.equal(fns.TlsSetValue.handler([slot, 0x1111]), 1);

    host.run(host.threads.second);
    assert.equal(fns.TlsGetValue.handler([slot]), 0,
        'the slot exists for every thread, its contents do not');
    fns.TlsSetValue.handler([slot, 0x2222]);

    host.run(host.threads.first);
    assert.equal(fns.TlsGetValue.handler([slot]), 0x1111);
});

test('a reallocated slot reads as zero rather than as its previous tenant', ()=>{
    const { host, fns } = setup();

    const slot = fns.TlsAlloc.handler();
    fns.TlsSetValue.handler([slot, 0xdead]);
    host.run(host.threads.second);
    fns.TlsSetValue.handler([slot, 0xbeef]);
    assert.equal(fns.TlsFree.handler([slot]), 1);

    const again = fns.TlsAlloc.handler();
    assert.equal(again, slot, 'a freed index is reused, which is what makes this a hazard');
    assert.equal(fns.TlsGetValue.handler([again]), 0);
    host.run(host.threads.first);
    assert.equal(fns.TlsGetValue.handler([again]), 0,
        'the other thread\'s stale value must not surface either');
});

test('TlsAlloc reports exhaustion instead of handing out an index it does not have', ()=>{
    const { fns } = setup();

    // Index 0 is the process's from the start.
    for (let i = 1; i < TLS_SLOTS; i++)
    {
        assert.notEqual(fns.TlsAlloc.handler(), TLS_OUT_OF_INDEXES);
    }

    assert.equal(fns.TlsAlloc.handler(), TLS_OUT_OF_INDEXES);
});

test('TLS index 0 is reserved: never handed out, and reads as zero', ()=>{
    const { fns } = setup();

    assert.equal(fns.TlsGetValue.handler([0]), 0);
    const slot = fns.TlsAlloc.handler();
    assert.notEqual(slot, 0);
    assert.notEqual(slot, TLS_OUT_OF_INDEXES);
    fns.TlsSetValue.handler([slot, 1]);
    assert.equal(fns.TlsGetValue.handler([0]), 0, 'another slot\'s value does not show through');
});

test('an index nobody allocated fails and says why', ()=>{
    const { fns } = setup();

    assert.equal(fns.TlsGetValue.handler([3]), 0);
    assert.equal(fns.GetLastError.handler(), ERROR_INVALID_PARAMETER);

    assert.equal(fns.TlsSetValue.handler([TLS_SLOTS]), 0);
    assert.equal(fns.GetLastError.handler(), ERROR_INVALID_PARAMETER);

    assert.equal(fns.TlsFree.handler([3]), 0);
    assert.equal(fns.GetLastError.handler(), ERROR_INVALID_PARAMETER);
});

test('a successful TlsGetValue clears the last error', ()=>{
    const { fns } = setup();
    const slot = fns.TlsAlloc.handler();
    fns.SetLastError.handler([87]);

    assert.equal(fns.TlsGetValue.handler([slot]), 0);
    assert.equal(fns.GetLastError.handler(), 0,
        'a zero slot is indistinguishable from failure unless the error is cleared');
});

test('GetVersion packs the fields the way a program takes them apart', ()=>{
    const { fns } = setup();

    const packed = fns.GetVersion.handler() >>> 0;

    assert.equal(packed & 0xff, 5, 'major version in the low byte');
    assert.equal((packed >>> 8) & 0xff, 1, 'minor version in the next byte');
    assert.equal((packed >>> 16) & 0x7fff, 2600, 'build number in the high word');
    assert.equal(packed >>> 31, 0, 'the top bit clear is how NT is told from 9x');
});

test('GetVersionExA fills the structure it was handed', ()=>{
    const { host, fns } = setup();
    const address = 0x100;
    host.view.setUint32(address, OSVERSIONINFOA_SIZE, true);

    assert.equal(fns.GetVersionExA.handler([address]), 1);

    assert.equal(host.view.getUint32(address, true), OSVERSIONINFOA_SIZE,
        'the caller\'s own size field is left alone');
    assert.equal(host.view.getUint32(address + 4, true), 5);
    assert.equal(host.view.getUint32(address + 8, true), 1);
    assert.equal(host.view.getUint32(address + 12, true), 2600);
    assert.equal(host.view.getUint32(address + 16, true), VER_PLATFORM_WIN32_NT);
    assert.equal(host.guest.cstr(address + 20, 128), 'Service Pack 3',
        'XP is answered with its last service pack');
});

test('GetVersionExA refuses a size it does not recognise', ()=>{
    const { host, fns } = setup();
    const address = 0x200;
    host.view.setUint32(address, 64, true);
    host.bytes[address + 4] = 0x77;

    assert.equal(fns.GetVersionExA.handler([address]), 0);
    assert.equal(fns.GetLastError.handler(), ERROR_INSUFFICIENT_BUFFER);
    assert.equal(host.bytes[address + 4], 0x77, 'nothing is written into a structure we refused');
});

test('GetVersionExA fills the extended fields when the caller asks for them', ()=>{
    const { host, fns } = setup();
    const address = 0x300;
    host.bytes.fill(0xcd, address, address + OSVERSIONINFOEXA_SIZE);
    host.view.setUint32(address, OSVERSIONINFOEXA_SIZE, true);

    assert.equal(fns.GetVersionExA.handler([address]), 1);

    assert.equal(host.guest.cstr(address + 20, 128), 'Service Pack 3');
    assert.equal(host.bytes[address + 20 + 'Service Pack 3'.length + 1], 0,
        'the rest of the string is cleared, not left as it was');
    assert.equal(host.view.getUint16(address + 148, true), 3, 'wServicePackMajor');
    assert.equal(host.view.getUint16(address + 150, true), 0, 'wServicePackMinor');
    assert.equal(host.view.getUint16(address + 152, true), 0x100,
        'wSuiteMask is VER_SUITE_SINGLEUSERTS');
    assert.equal(host.bytes[address + 154], 1, 'wProductType is VER_NT_WORKSTATION');
    assert.equal(host.bytes[address + 155], 0, 'wReserved');
});

test('each Windows is answered by GetVersion and GetVersionExA alike', ()=>{
    for (const version of Object.values(WINDOWS_VERSIONS))
    {
        const { host, fns } = setup({ version });
        const packed = fns.GetVersion.handler() >>> 0;
        assert.equal(packed & 0xff, version.major, version.name);
        assert.equal(packed >>> 8 & 0xff, version.minor, version.name);
        assert.equal(packed >>> 16, version.build, version.name);

        const address = 0x300;
        host.view.setUint32(address, OSVERSIONINFOEXA_SIZE, true);
        assert.equal(fns.GetVersionExA.handler([address]), 1);
        assert.deepEqual([4, 8, 12].map(at=>host.view.getUint32(address + at, true)),
            [version.major, version.minor, version.build], version.name);
        assert.equal(host.guest.cstr(address + 20, 128), version.csdVersion, version.name);
        assert.equal(host.view.getUint16(address + 148, true), version.servicePackMajor);
        assert.equal(host.view.getUint16(address + 152, true), version.suiteMask, version.name);
    }
});

test('GetProductInfo answers the machine\'s edition for a system from Vista on', ()=>{
    // Wine's kernel32 version test_GetProductInfo: a version before 6.0 is
    // PRODUCT_UNDEFINED and FALSE; the Steam client asks with 10.0.
    const PRODUCT_PROFESSIONAL = 0x30;
    const { host, fns } = setup({ version: WINDOWS_VERSIONS.win10 });
    assert.equal(argBytesOf(fns.GetProductInfo), 20);
    host.view.setUint32(0x400, 0xcdcdcdcd, true);
    assert.equal(fns.GetProductInfo.handler([10, 0, 0, 0, 0x400]), 1);
    assert.equal(host.view.getUint32(0x400, true), PRODUCT_PROFESSIONAL, 'Windows 10 Pro');
    assert.equal(fns.GetProductInfo.handler([5, 1, 3, 0, 0x400]), 0);
    assert.equal(host.view.getUint32(0x400, true), 0, 'PRODUCT_UNDEFINED');
    assert.equal(fns.GetProductInfo.handler([10, 0, 0, 0, 0]), 0, 'nowhere to put it');

    const xp = setup({ version: WINDOWS_VERSIONS.winxp });
    assert.equal(xp.fns.GetProductInfo.handler([6, 0, 0, 0, 0x400]), 0, 'XP has no editions');
    assert.equal(xp.host.view.getUint32(0x400, true), 0);
});

test('GetVersionExW fills the wide structures and refuses any other size', ()=>{
    const { host, fns } = setup({ version: WINDOWS_VERSIONS.win7 });
    const address = 0x400;
    host.bytes.fill(0xcd, address, address + OSVERSIONINFOEXW_SIZE);
    host.view.setUint32(address, OSVERSIONINFOEXW_SIZE, true);

    assert.equal(fns.GetVersionExW.handler([address]), 1);
    assert.equal(host.view.getUint32(address, true), OSVERSIONINFOEXW_SIZE);
    assert.deepEqual([4, 8, 12, 16].map(at=>host.view.getUint32(address + at, true)),
        [6, 1, 7601, VER_PLATFORM_WIN32_NT]);
    assert.equal(host.guest.wstr(address + 20, 256), 'Service Pack 1');
    assert.equal(host.view.getUint16(address + 20 + 'Service Pack 1'.length * 2 + 2, true), 0);
    assert.equal(host.view.getUint16(address + 276, true), 1, 'wServicePackMajor');
    assert.equal(host.view.getUint16(address + 278, true), 0, 'wServicePackMinor');
    assert.equal(host.view.getUint16(address + 280, true), 0x100, 'wSuiteMask');
    assert.equal(host.bytes[address + 282], 1, 'wProductType');

    const plain = 0x600;
    host.bytes.fill(0xcd, plain, plain + OSVERSIONINFOEXW_SIZE);
    host.view.setUint32(plain, OSVERSIONINFOW_SIZE, true);
    assert.equal(fns.GetVersionExW.handler([plain]), 1);
    assert.equal(host.guest.wstr(plain + 20, 256), 'Service Pack 1');
    assert.equal(host.bytes[plain + OSVERSIONINFOW_SIZE], 0xcd,
        'nothing past the smaller structure is written');

    for (const size of [0, OSVERSIONINFOA_SIZE, OSVERSIONINFOEXA_SIZE, OSVERSIONINFOW_SIZE * 2])
    {
        host.view.setUint32(plain, size, true);
        fns.SetLastError.handler([0]);
        assert.equal(fns.GetVersionExW.handler([plain]), 0, `size ${size}`);
        assert.equal(fns.GetLastError.handler(), ERROR_INSUFFICIENT_BUFFER);
    }
});

test('VerifyVersionInfo compares against what GetVersionEx answers', ()=>{
    const { host, fns } = setup();
    const request = 0x300;
    const atLeast = [VER.MAJORVERSION, VER.MINORVERSION, VER.SERVICEPACKMAJOR]
        .reduce((mask, type)=>setCondition(mask, type, 3), 0n);
    const types = VER.MAJORVERSION | VER.MINORVERSION | VER.SERVICEPACKMAJOR
        | VER.SERVICEPACKMINOR;
    const low = Number(atLeast & 0xffffffffn);
    const high = Number(atLeast >> 32n);

    /** @param {number} major @param {number} minor @param {number} pack @param {boolean} wide */
    const ask = (major, minor, pack, wide)=>{
        host.bytes.fill(0, request, request + OSVERSIONINFOEXW_SIZE);
        // The size field is not looked at: Wine's kernel32 version tests pass
        // a structure whose size is zero and expect an answer.
        host.view.setUint32(request + 4, major, true);
        host.view.setUint32(request + 8, minor, true);
        host.view.setUint16(request + (wide ? 276 : 148), pack, true);
        fns.SetLastError.handler([0]);
        return (wide ? fns.VerifyVersionInfoW : fns.VerifyVersionInfoA)
            .handler([request, types, low, high]);
    };

    assert.equal(ask(5, 1, 2, false), 1, 'XP SP3 is at least XP SP2');
    assert.equal(ask(5, 1, 2, true), 1);
    assert.equal(ask(5, 1, 4, false), 0);
    assert.equal(fns.GetLastError.handler(), ERROR_OLD_WIN_VERSION);
    assert.equal(ask(6, 0, 0, true), 0);
    assert.equal(fns.GetLastError.handler(), ERROR_OLD_WIN_VERSION);

    assert.equal(fns.VerifyVersionInfoA.handler([request, 0, low, high]), 0);
    assert.equal(fns.GetLastError.handler(), ERROR_BAD_ARGUMENTS);
});

test('VerSetConditionMask answers a 64-bit mask in EDX:EAX', ()=>{
    const { fns, registers } = setup();
    // The product type's three bits sit at bit 21; whatever the caller's mask
    // already held, in either half, is kept.
    const eax = fns.VerSetConditionMask.handler([0x12, 0x80000000, VER.PRODUCT_TYPE, 1]);
    assert.equal(eax >>> 0, (0x12 | 1 << 21) >>> 0);
    assert.equal(registers.edx >>> 0, 0x80000000);
});

test('time comes from the injected clock, not from the host', ()=>{
    const { host, fns, u64 } = setup();
    const counter = 0x400;

    host.clock.uptimeMs = 1500;
    assert.equal(fns.GetTickCount.handler(), 1500);

    assert.equal(fns.QueryPerformanceFrequency.handler([counter]), 1);
    const frequency = u64(counter);
    assert.ok(frequency > 0n);

    assert.equal(fns.QueryPerformanceCounter.handler([counter]), 1);
    const first = u64(counter);
    host.clock.uptimeMs = 2500;
    fns.QueryPerformanceCounter.handler([counter]);
    const second = u64(counter);

    assert.equal(second - first, frequency,
        'one second of guest time is one frequency worth of ticks');
});

test('GetSystemTimeAsFileTime writes 100ns units since 1601', ()=>{
    const { host, fns, u64 } = setup();
    const filetime = 0x500;

    fns.GetSystemTimeAsFileTime.handler([filetime]);
    assert.equal(u64(filetime), FILETIME_AT_UNIX_EPOCH);

    host.clock.wallMs = 1000;
    fns.GetSystemTimeAsFileTime.handler([filetime]);
    assert.equal(u64(filetime), FILETIME_AT_UNIX_EPOCH + 10_000_000n);
});

test('GetSystemTimePreciseAsFileTime is the same clock below the millisecond',
    ()=>{
        // Wine's time.c test_GetSystemTimePreciseAsFileTime: spinning until
        // it changes, it changes by less than a millisecond.
        const { host, fns, u64 } = setup();
        host.clock.wallMs = 2500.25;
        fns.GetSystemTimePreciseAsFileTime.handler([0x500]);
        assert.equal(u64(0x500), FILETIME_AT_UNIX_EPOCH + 25_002_500n);
        fns.GetSystemTimeAsFileTime.handler([0x508]);
        assert.equal(u64(0x508), FILETIME_AT_UNIX_EPOCH + 25_000_000n, 'the coarse one: whole ms');
    });

test('GetSystemTimeAdjustment reports a millisecond clock nothing adjusts, a DWORD each', ()=>{
    // Three four-byte answers side by side: one written as eight would run
    // into the next, and past the last.
    const { host, fns } = setup();
    host.bytes.fill(0xaa, 0x600, 0x610);
    assert.equal(argBytesOf(fns.GetSystemTimeAdjustment), 12);
    assert.equal(fns.GetSystemTimeAdjustment.handler([0x600, 0x604, 0x608]), 1);
    assert.deepEqual([0x600, 0x604, 0x608].map(at=>host.view.getUint32(at, true)),
        [10000, 10000, 1]);
    assert.equal(host.view.getUint32(0x60c, true), 0xaaaaaaaa, 'nothing past the last');
});

test('Sleep stops the thread, and a zero sleep yields instead', ()=>{
    const { host, fns } = setup();

    // A real wait: the caller is parked, and the scheduler answers it once the
    // guest's clock has moved far enough.
    assert.equal(fns.Sleep.handler([250]), PARKED);

    // Zero is a program offering its turn, not asking for time: with no other
    // thread ready it returns at once.
    assert.equal(fns.Sleep.handler([0]), 0);

    assert.deepEqual(host.sleeps, [250], 'and only the real wait reached the scheduler');
});

test('a zero sleep gives the turn to another thread ready to run, and parks only then', ()=>{
    // A thread polling for another's work -- WaitForSingleObject(h, 0), then
    // Sleep(0) -- must let that thread run, or it spins its whole turn while
    // the work it waits for stands in the queue.
    const { host, fns } = setup();
    let others = true;
    /** @type {number[]} */
    const yielded = [];
    host.yieldTurn = ()=>{
        yielded.push(1);
        return others;
    };
    assert.equal(fns.Sleep.handler([0]), PARKED, 'behind the other thread');
    others = false;
    assert.equal(fns.Sleep.handler([0]), 0, 'none ready: at once');
    assert.equal(yielded.length, 2);
    assert.deepEqual(host.sleeps, [], 'no wait of any length');
});

test('the identity queries answer for the thread that is running', ()=>{
    const { host, fns } = setup();

    assert.equal(fns.GetCurrentThreadId.handler(), 0x100);
    host.run(host.threads.second);
    assert.equal(fns.GetCurrentThreadId.handler(), 0x104);

    assert.equal(fns.GetCurrentProcessId.handler(), 0x2a4);
    assert.equal(fns.GetCurrentProcess.handler() >>> 0, 0xffffffff,
        'the pseudo-handle, which is what every process-wide call is passed');
});

test('GetModuleHandleA answers for the image itself and fails for what is not loaded', ()=>{
    const { fns, put } = setup();

    assert.equal(fns.GetModuleHandleA.handler([0]), IMAGE_BASE, 'NULL means the running image');
    assert.equal(fns.GetModuleHandleA.handler([put(0x600, 'app.exe')]), IMAGE_BASE);

    assert.equal(fns.GetModuleHandleA.handler([put(0x700, 'nowhere.dll')]), 0);
    assert.equal(fns.GetLastError.handler(), ERROR_MOD_NOT_FOUND);
});

test('GetModuleHandleW is the same lookup through a wide name', ()=>{
    const { host, fns } = setup();
    /** @param {number} address @param {string} text */
    const putWide = (address, text)=>{
        [...text, '\0'].forEach((ch, i)=>
            host.view.setUint16(address + i * 2, ch.charCodeAt(0), true));
        return address;
    };

    assert.equal(argBytesOf(fns.GetModuleHandleW), 4);
    assert.equal(fns.GetModuleHandleW.handler([0]), IMAGE_BASE, 'NULL means the running image');
    assert.equal(fns.GetModuleHandleW.handler([putWide(0x600, 'APP.EXE')]), IMAGE_BASE);

    fns.SetLastError.handler([0]);
    assert.equal(fns.GetModuleHandleW.handler([putWide(0x700, 'nowhere.dll')]), 0);
    assert.equal(fns.GetLastError.handler(), ERROR_MOD_NOT_FOUND);
});

test('every function declares the stack it pops', ()=>{
    const { fns } = setup();
    // stdcall: the callee cleans up, so a wrong count corrupts the guest stack
    // silently. These are the documented signatures, in bytes.
    assert.equal(argBytesOf(fns.SetLastError), 4);
    assert.equal(argBytesOf(fns.GetLastError), 0);
    assert.equal(argBytesOf(fns.GetCurrentThreadId), 0);
    assert.equal(argBytesOf(fns.GetCurrentProcessId), 0);
    assert.equal(argBytesOf(fns.GetCurrentProcess), 0);
    assert.equal(argBytesOf(fns.GetModuleHandleA), 4);
    assert.equal(argBytesOf(fns.GetVersion), 0);
    assert.equal(argBytesOf(fns.GetVersionExA), 4);
    assert.equal(argBytesOf(fns.GetVersionExW), 4);
    assert.equal(argBytesOf(fns.VerifyVersionInfoA), 16);
    assert.equal(argBytesOf(fns.VerifyVersionInfoW), 16);
    assert.equal(argBytesOf(fns.VerSetConditionMask), 16);
    assert.equal(argBytesOf(fns.GetTickCount), 0);
    assert.equal(argBytesOf(fns.GetSystemTimeAsFileTime), 4);
    assert.equal(argBytesOf(fns.QueryPerformanceCounter), 4);
    assert.equal(argBytesOf(fns.QueryPerformanceFrequency), 4);
    assert.equal(argBytesOf(fns.Sleep), 4);
    assert.equal(argBytesOf(fns.TlsAlloc), 0);
    assert.equal(argBytesOf(fns.TlsFree), 4);
    assert.equal(argBytesOf(fns.TlsGetValue), 4);
    assert.equal(argBytesOf(fns.TlsSetValue), 8);
});

test('a decoded pointer is the pointer that was encoded', ()=>{
    // The pair is a contract with itself and nothing else. What a program
    // requires is that decoding what it encoded gives the pointer back; the
    // obfuscation in between protects a pointer sitting in memory from
    // something that finds it, and there is nothing here to hide it from.
    const { fns: table } = setup();

    for (const pointer of [0, 1, 0x00401000, 0xffffffff])
    {
        assert.equal(table.DecodePointer.handler([table.EncodePointer.handler([pointer])]),
            pointer >>> 0);
    }
});

test('a thread with a block keeps its last error in the block', ()=>{
    // GetLastError and SetLastError run as guest code reading the block
    // through FS, so what the host writes has to be there, and what the
    // guest writes has to be what the host reads back.
    const host = fakeHost();
    const teb = 0x1000;
    host.threads.first.tebAddress = teb;
    const fns = createProcessFunctions(host);
    assert.equal(fns.SetLastError.handler([0x57]), 0);
    assert.equal(host.view.getUint32(teb + TEB.LAST_ERROR, true), 0x57, 'written to the block');
    host.view.setUint32(teb + TEB.LAST_ERROR, 0x7e, true);
    assert.equal(fns.GetLastError.handler(), 0x7e, 'read from the block');
    host.run(host.threads.second);
    assert.equal(fns.GetLastError.handler(), 0, 'a thread without a block keeps its own');
});

test('GetCurrentThreadStackLimits answers the reservation\'s bottom and the stack\'s base', ()=>{
    // Low is DeallocationStack, not the committed StackLimit, at either width.
    const host = fakeHost();
    host.threads.first.tebAddress = 0x100;
    host.view.setUint32(0x100 + TEB.STACK_BASE, 0x00300000, true);
    host.view.setUint32(0x100 + TEB.STACK_LIMIT, 0x002ff000, true);
    host.view.setUint32(0x100 + TEB.DEALLOCATION_STACK, 0x00200000, true);
    const fns = createProcessFunctions(host);
    assert.equal(fns.GetCurrentThreadStackLimits.handler([0x40, 0x44]), 0);
    assert.equal(host.view.getUint32(0x40, true), 0x00200000);
    assert.equal(host.view.getUint32(0x44, true), 0x00300000);
    assert.equal(argBytesOf(fns.GetCurrentThreadStackLimits), 8);

    const long = createProcessFunctions({ ...host, pointerSize: 8,
        guest: guestOver(host.bytes, 8) });
    host.view.setBigUint64(0x100 + TEB64.STACK_BASE, 0x7ff00300000n, true);
    host.view.setBigUint64(0x100 + TEB64.DEALLOCATION_STACK, 0x7ff00200000n, true);
    long.GetCurrentThreadStackLimits.handler([0x40, 0x48]);
    assert.equal(host.view.getBigUint64(0x40, true), 0x7ff00200000n);
    assert.equal(host.view.getBigUint64(0x48, true), 0x7ff00300000n);
});

test('freeing a slot zeroes it in the block of every thread', ()=>{
    // The guest-side TlsGetValue reads the block and has no generation to
    // compare against, so a freed slot has to read as zero everywhere at once.
    const host = fakeHost();
    const blocks = { first: 0x100 + TEB.TLS_SLOTS, second: 0x300 + TEB.TLS_SLOTS };
    host.threads.first.tebAddress = 0x100;
    host.threads.second.tebAddress = 0x300;
    const fns = createProcessFunctions({
        ...host,
        allThreads: ()=>[host.threads.first, host.threads.second],
        tlsBlock: ()=>host.currentThread().tebAddress + TEB.TLS_SLOTS,
    });
    const slot = fns.TlsAlloc.handler();
    assert.equal(fns.TlsSetValue.handler([slot, 0x11]), 1);
    host.run(host.threads.second);
    assert.equal(fns.TlsSetValue.handler([slot, 0x22]), 1);
    assert.equal(host.view.getUint32(blocks.first + slot * 4, true), 0x11);
    assert.equal(host.view.getUint32(blocks.second + slot * 4, true), 0x22);
    assert.equal(fns.TlsFree.handler([slot]), 1);
    assert.equal(host.view.getUint32(blocks.first + slot * 4, true), 0, 'cleared for the first');
    assert.equal(host.view.getUint32(blocks.second + slot * 4, true), 0, 'and for the second');
});

test('a 64-bit thread\'s slots are quadwords, at 0x1480 in its block, its last error at 0x68', ()=>{
    // The guest-side routines read `gs:[0x1480+rcx*8]`: a slot four bytes wide
    // puts every value but the first in another's high half.
    const host = fakeHost();
    const blocks = { first: 0x100 + TEB64.TLS_SLOTS, second: 0x300 + TEB64.TLS_SLOTS };
    host.threads.first.tebAddress = 0x100;
    host.threads.second.tebAddress = 0x300;
    host.bytes.fill(0xcc, blocks.first, blocks.first + 0x100);
    const fns = createProcessFunctions({
        ...host,
        pointerSize: 8,
        guest: guestOver(host.bytes, 8),
        allThreads: ()=>[host.threads.first, host.threads.second],
        tlsBlock: ()=>host.currentThread().tebAddress + TEB64.TLS_SLOTS,
    });
    const slot = fns.TlsAlloc.handler();
    assert.equal(host.view.getBigUint64(blocks.first + slot * 8, true), 0n,
        'a slot handed out is zero, all eight bytes');
    assert.equal(fns.TlsSetValue.handler([slot, 0x0c001230]), 1);
    assert.equal(host.view.getBigUint64(blocks.first + slot * 8, true), 0x0c001230n);
    assert.equal(fns.TlsGetValue.handler([slot]), 0x0c001230);
    assert.equal(host.view.getUint32(0x100 + TEB64.LAST_ERROR, true), 0,
        'success clears the error, at the 64-bit block\'s offset');
    assert.equal(fns.TlsGetValue.handler([TLS_SLOTS]), 0);
    assert.equal(host.view.getUint32(0x100 + TEB64.LAST_ERROR, true), 87,
        'ERROR_INVALID_PARAMETER where GetLastError reads it');
    assert.equal(fns.TlsFree.handler([slot]), 1);
    assert.equal(host.view.getBigUint64(blocks.first + slot * 8, true), 0n);
});

test('each clock a program asks by a call answers the time now, not as last credited', ()=>{
    const { host, u64 } = setup();
    const fns = createProcessFunctions({ ...host, now: ()=>1000, systemTimeMs: ()=>0,
        timeNow: ()=>1012, wallNow: ()=>12 });
    /** @param {string} name */
    const written = name=>{
        fns[name].handler([0x500]);
        return u64(0x500);
    };
    assert.equal(fns.GetTickCount.handler([]), 1012);
    assert.equal(fns.GetTickCount64.handler([]), 1012);
    assert.equal(written('GetSystemTimeAsFileTime'), FILETIME_AT_UNIX_EPOCH + 120_000n);
    assert.equal(written('GetSystemTimePreciseAsFileTime'), FILETIME_AT_UNIX_EPOCH + 120_000n);
    assert.equal(written('QueryUnbiasedInterruptTime'), 10_120_000n);
    assert.equal(written('QueryUnbiasedInterruptTimePrecise'), 10_120_000n);
    assert.equal(written('QueryPerformanceCounter'), 1_012_000_000n);
});

test('a restart registered is read back until it is taken away', ()=>{
    const { host, fns } = setup();
    const [LINE, OUT, SIZE, FLAGS] = [0x300, 0x500, 0x200, 0x204];
    const settings = ()=>fns.GetApplicationRestartSettings.handler([0xffffffff, OUT, SIZE, FLAGS])
        >>> 0;
    host.guest.set32(SIZE, 32);
    assert.equal(settings(), 0x80070490, 'HRESULT_FROM_WIN32(ERROR_NOT_FOUND)');
    host.guest.writeWide(LINE, '/restored');
    assert.equal(fns.RegisterApplicationRestart.handler([LINE, 0x10]) >>> 0, 0x80070057);
    assert.equal(fns.RegisterApplicationRestart.handler([LINE, 9]), 0);
    assert.equal(settings(), 0);
    assert.deepEqual([host.guest.wstr(OUT, 64), host.guest.u32(SIZE), host.guest.u32(FLAGS)],
        ['/restored', 10, 9]);
    host.guest.set32(SIZE, 4);
    assert.equal(settings(), 0x8007007a, 'HRESULT_FROM_WIN32(ERROR_INSUFFICIENT_BUFFER)');
    assert.equal(host.guest.u32(SIZE), 10, 'the room it needs');
    assert.equal(fns.UnregisterApplicationRestart.handler([]), 0);
    assert.equal(settings(), 0x80070490);
});

test('GetTickCount64 answers the milliseconds whole, past the dword GetTickCount wraps at', ()=>{
    const { host, fns, registers } = setup();
    host.clock.uptimeMs = 0x1_2345_6789 + 0.5;
    assert.equal(fns.GetTickCount64.handler([]), 0x2345_6789);
    assert.equal(registers.edx, 1, 'the high half, where a 32-bit caller reads it');
    assert.equal(fns.GetTickCount.handler([]), 0x2345_6789, 'the same count, wrapped');
});

test('a slot handed out again reads zero in every block, whatever was set in it while free', ()=>{
    // The guest-side TlsSetValue writes a slot of the block without asking
    // whether it is allocated, as Windows does, so between TlsFree and the
    // next TlsAlloc a thread can put a value back into the freed slot; the
    // slot's next owner must not find it.
    const host = fakeHost();
    const blocks = { first: 0x100 + TEB.TLS_SLOTS, second: 0x300 + TEB.TLS_SLOTS };
    host.threads.first.tebAddress = 0x100;
    host.threads.second.tebAddress = 0x300;
    const fns = createProcessFunctions({
        ...host,
        allThreads: ()=>[host.threads.first, host.threads.second],
        tlsBlock: ()=>host.currentThread().tebAddress + TEB.TLS_SLOTS,
    });
    const slot = fns.TlsAlloc.handler();
    assert.equal(fns.TlsFree.handler([slot]), 1);
    // As the guest-side routine writes them, in each thread's block.
    host.view.setUint32(blocks.first + slot * 4, 0x1234, true);
    host.view.setUint32(blocks.second + slot * 4, 0x5678, true);
    assert.equal(fns.TlsAlloc.handler(), slot, 'the freed index is the one handed out');
    assert.equal(host.view.getUint32(blocks.first + slot * 4, true), 0, 'the caller\'s is zero');
    assert.equal(host.view.getUint32(blocks.second + slot * 4, true), 0, 'and every other');
    assert.equal(fns.TlsGetValue.handler([slot]), 0);
    host.run(host.threads.second);
    assert.equal(fns.TlsGetValue.handler([slot]), 0);
});

test('without a list of threads, a slot handed out again is zero in the caller\'s block', ()=>{
    const host = fakeHost();
    const block = 0x100 + TEB.TLS_SLOTS;
    host.threads.first.tebAddress = 0x100;
    const fns = createProcessFunctions({
        ...host,
        tlsBlock: ()=>host.currentThread().tebAddress + TEB.TLS_SLOTS,
    });
    const slot = fns.TlsAlloc.handler();
    assert.equal(fns.TlsFree.handler([slot]), 1);
    host.view.setUint32(block + slot * 4, 0x1234, true);
    assert.equal(fns.TlsAlloc.handler(), slot);
    assert.equal(fns.TlsGetValue.handler([slot]), 0);
});

test('the guest-side paths read the block and fall back to the host past it', ()=>{
    // The bytes are checked where they carry an address: the jump the slow
    // path takes to the host's trap, and the offset the fast path skips to it.
    assert.deepEqual([...getLastErrorCode()], [0x64, 0xa1, 0x34, 0, 0, 0, 0xc3]);
    assert.deepEqual([...setLastErrorCode()],
        [0x8b, 0x44, 0x24, 0x04, 0x64, 0xa3, 0x34, 0, 0, 0, 0xc2, 0x04, 0x00]);
    const at = 0x20000;
    const trap = 0x7f000010;
    const code = tlsGetValueCode(at, trap);
    assert.equal(code[7], 0x73, 'jae');
    const slow = 9 + code[8];
    assert.equal(code[slow], 0xe9, 'the slow path is the jump to the trap');
    const rel = new DataView(code.buffer).getInt32(slow + 1, true);
    assert.equal((at + slow + 5 + rel) >>> 0, trap, 'which lands on the trap');
    assert.equal(code[slow - 3], 0xc2, 'the fast path returns just before it');
    assert.equal(code.length, slow + 5);
});

test('TlsSetValue in the guest writes the block and leaves the host the rest', ()=>{
    const at = 0x20000;
    const trap = 0x7f000020;
    const code = tlsSetValueCode(at, trap);
    const view = new DataView(code.buffer);
    assert.deepEqual([...code.slice(4, 7)], [0x83, 0xf8, 64], 'cmp eax, 64');
    assert.equal(code[7], 0x73, 'jae');
    const slow = 9 + code[8];
    assert.deepEqual([...code.slice(9, 13)], [0x8b, 0x54, 0x24, 0x08], 'mov edx, [esp+8]');
    assert.deepEqual([...code.slice(13, 21)], [0x64, 0x89, 0x14, 0x85, 0x10, 0x0e, 0, 0],
        'mov fs:[0xe10+eax*4], edx: TlsSlots, not the array behind fs:[0x2c]');
    assert.deepEqual([...code.slice(slow - 8, slow)], [0xb8, 1, 0, 0, 0, 0xc2, 0x08, 0x00],
        'TRUE, and both arguments popped');
    assert.equal(code[slow], 0xe9);
    assert.equal((at + slow + 5 + view.getInt32(slow + 1, true)) >>> 0, trap,
        'past the block\'s slots, the host');
    assert.equal(code.length, slow + 5);
    // Windows leaves the last error alone on a successful set; the get is
    // the one that clears it.
    assert.equal(code.join(',').includes([0x64, 0xc7, 0x05, TEB.LAST_ERROR].join(',')), false);
});

test('a slot in a thread\'s block has one record, which the guest and the host share', ()=>{
    // The guest-side TlsSetValue writes the block and nothing else, so the
    // host reads a slot there too; a value the host sets is the one the
    // guest-side TlsGetValue reads.
    const host = fakeHost();
    const blocks = { first: 0x100 + TEB.TLS_SLOTS, second: 0x300 + TEB.TLS_SLOTS };
    host.threads.first.tebAddress = 0x100;
    host.threads.second.tebAddress = 0x300;
    const fns = createProcessFunctions({
        ...host,
        tlsBlock: ()=>host.currentThread().tebAddress + TEB.TLS_SLOTS,
    });
    const slot = fns.TlsAlloc.handler();
    host.view.setUint32(blocks.first + slot * 4, 0xabcd, true);   // as the guest writes it
    assert.equal(fns.TlsGetValue.handler([slot]), 0xabcd, 'what the guest set');
    assert.equal(fns.TlsSetValue.handler([slot, 0x5150]), 1);
    assert.equal(host.view.getUint32(blocks.first + slot * 4, true), 0x5150,
        'what the host sets is in the block');
    host.run(host.threads.second);
    assert.equal(fns.TlsGetValue.handler([slot]), 0, 'and in no other thread\'s');
});

test('TlsSetValue is a routine in the guest, over the host\'s own', ()=>{
    const { fns } = setup({ arena: 0x4000 });
    /** @type {{ label: string, trap: any }[]} */
    const registered = [];
    const builder = {
        /** @param {string} label @param {any} trap */
        register: (label, trap)=>{
            registered.push({ label, trap });
            return 0x105000 + registered.length * 0x10;
        },
    };
    boundTo(fns.TlsSetValue, builder);
    const trap = registered.find(one=>one.label === '<tls-set>');
    assert.ok(trap, 'the slow path has a trap of its own');
    assert.equal(argBytesOf(trap.trap), 8);
    const slot = fns.TlsAlloc.handler();
    assert.equal(trap.trap.handler([slot, 0x77]), 1, 'which is the host\'s TlsSetValue');
    assert.equal(fns.TlsGetValue.handler([slot]), 0x77);
});

test('the process priority boost is set on every thread and read back on its own', ()=>{
    const { fns, host } = setup();
    /** @type {any} */ (host).allThreads = ()=>[host.threads.first, host.threads.second];
    const thread = /** @type {any} */ (host.threads.first);

    assert.equal(fns.GetProcessPriorityBoost.handler([0xffffffff, 0x200]), 1);
    assert.equal(host.view.getUint32(0x200, true), 0, 'boost is enabled until disabled');

    assert.equal(fns.SetProcessPriorityBoost.handler([0xffffffff, 1]), 1);
    assert.equal(thread.priorityBoostDisabled, true, 'and so is each thread\'s');
    assert.equal(/** @type {any} */ (host.threads.second).priorityBoostDisabled, true);

    // A thread setting its own back leaves the process's as it was.
    thread.priorityBoostDisabled = false;
    assert.equal(fns.GetProcessPriorityBoost.handler([0xffffffff, 0x200]), 1);
    assert.equal(host.view.getUint32(0x200, true), 1);

    assert.equal(fns.SetProcessPriorityBoost.handler([0xffffffff, 0]), 1);
    assert.equal(fns.GetProcessPriorityBoost.handler([0xffffffff, 0x200]), 1);
    assert.equal(host.view.getUint32(0x200, true), 0);
    assert.equal(fns.GetProcessPriorityBoost.handler([0xffffffff, 0]), 0, 'no place to answer');
    assert.equal(argBytesOf(fns.SetProcessPriorityBoost), 8);
    assert.equal(argBytesOf(fns.GetProcessPriorityBoost), 8);
});

test('the processors are counted in one group', ()=>{
    const { fns, host } = setup();
    for (const name of ['GetActiveProcessorCount', 'GetMaximumProcessorCount'])
    {
        assert.equal(fns[name].handler([0xffff]), 1, `${name}: ALL_PROCESSOR_GROUPS`);
        assert.equal(fns[name].handler([0]), 1, 'group 0');
        assert.equal(fns[name].handler([0x10000]), 1, 'a WORD');
        assert.equal(fns[name].handler([1]), 0, 'no group 1');
        assert.equal(fns.GetLastError.handler(), ERROR_INVALID_PARAMETER);
        assert.equal(argBytesOf(fns[name]), 4);
    }
    assert.equal(fns.GetActiveProcessorGroupCount.handler(), 1);
    assert.equal(fns.GetMaximumProcessorGroupCount.handler(), 1);
    void host;
});

test('the priority and affinity calls pop their own stdcall bytes', ()=>{
    const { fns, host } = setup();
    assert.equal(fns.GetPriorityClass.handler([0xffffffff]), 0x20);
    assert.equal(fns.SetPriorityClass.handler([0xffffffff, 0x80]), 1);
    assert.equal(fns.SetProcessAffinityMask.handler([0xffffffff, 1]), 1);
    assert.equal(fns.GetProcessAffinityMask.handler([0xffffffff, 0x200, 0x204]), 1);
    assert.equal(host.view.getUint32(0x200, true), 1, 'one processor in the process mask');
    assert.equal(host.view.getUint32(0x204, true), 1, 'and in the system mask');

    assert.equal(argBytesOf(fns.GetPriorityClass), 4);
    assert.equal(argBytesOf(fns.SetPriorityClass), 8);
    assert.equal(argBytesOf(fns.GetProcessAffinityMask), 12);
    assert.equal(argBytesOf(fns.SetProcessAffinityMask), 8);
});

test('a process is put on the processors its mask names, and on none the machine lacks', ()=>{
    // Wine's ntdll test_affinity: a mask past the processors, or of none, is
    // refused; one that is taken becomes every thread's.
    const threads = [{}, { affinityMask: 8 }];
    const processors = testProcessors({ processors: ()=>4, threads: ()=>threads });
    const { fns, host } = setup({ processors });
    assert.equal(fns.GetProcessAffinityMask.handler([0xffffffff, 0x200, 0x204]), 1);
    assert.deepEqual([host.view.getUint32(0x200, true), host.view.getUint32(0x204, true)],
        [0xf, 0xf], 'every processor, of four');

    assert.equal(fns.SetProcessAffinityMask.handler([0xffffffff, 0x10]), 0);
    assert.equal(fns.GetLastError.handler([]), 87, 'ERROR_INVALID_PARAMETER');
    assert.equal(fns.SetProcessAffinityMask.handler([0xffffffff, 0]), 0);
    assert.equal(fns.SetProcessAffinityMask.handler([0xffffffff, 6]), 1);
    assert.deepEqual(threads.map(thread=>thread.affinityMask), [6, 6]);
    fns.GetProcessAffinityMask.handler([0xffffffff, 0x200, 0]);
    assert.equal(host.view.getUint32(0x200, true), 6, 'the process\'s, and no system mask asked');
});

test('a process starts at shutdown level 0x280 and reads back the place it moved to', ()=>{
    const { fns, host } = setup();
    const LEVEL = 0x200;
    const FLAGS = 0x204;
    host.view.setUint32(FLAGS, 0xdeadbeef, true);
    assert.equal(fns.GetProcessShutdownParameters.handler([LEVEL, FLAGS]), 1);
    assert.deepEqual([host.view.getUint32(LEVEL, true), host.view.getUint32(FLAGS, true)],
        [0x280, 0], 'every process starts in the middle, with no flags');

    assert.equal(fns.SetProcessShutdownParameters.handler([0x100, 1]), 1,
        'the last application range, SHUTDOWN_NORETRY');
    fns.GetProcessShutdownParameters.handler([LEVEL, FLAGS]);
    assert.deepEqual([host.view.getUint32(LEVEL, true), host.view.getUint32(FLAGS, true)],
        [0x100, 1]);
    assert.equal(fns.SetProcessShutdownParameters.handler([0x4ff, 0]), 1, 'the highest level');

    fns.SetLastError.handler([0]);
    assert.equal(fns.SetProcessShutdownParameters.handler([0x500, 0]), 0, 'past every range');
    assert.equal(fns.GetLastError.handler(), 87, 'ERROR_INVALID_PARAMETER');
    assert.equal(fns.SetProcessShutdownParameters.handler([0x300, 2]), 0, 'no such flag');
    fns.GetProcessShutdownParameters.handler([LEVEL, FLAGS]);
    assert.deepEqual([host.view.getUint32(LEVEL, true), host.view.getUint32(FLAGS, true)],
        [0x4ff, 0], 'a refused setting leaves the last one');

    assert.equal(fns.GetProcessShutdownParameters.handler([0, FLAGS]), 0);
    assert.equal(fns.GetLastError.handler(), 998, 'ERROR_NOACCESS');
    assert.equal(argBytesOf(fns.SetProcessShutdownParameters), 8);
    assert.equal(argBytesOf(fns.GetProcessShutdownParameters), 8);
});

test('a working-set request is accepted and pops its three arguments', ()=>{
    const { fns } = setup();
    assert.equal(fns.SetProcessWorkingSetSize.handler([0xffffffff, 0x100000, 0x800000]), 1);
    assert.equal(argBytesOf(fns.SetProcessWorkingSetSize), 12);
});

test('the process version is the subsystem version its image was built for', ()=>{
    const { fns, host } = setup();
    // The running image's headers, planted where the module handle points.
    const base = 0x800;
    /** @type {any} */ (host).moduleHandle = ()=>base;
    host.view.setUint32(base + 0x3c, 0x80, true);
    host.view.setUint16(base + 0x80 + 24 + 48, 4, true);
    host.view.setUint16(base + 0x80 + 24 + 50, 10, true);
    assert.equal(fns.GetProcessVersion.handler([0]), 0x0004000a, 'major in the high word');
    assert.equal(fns.GetProcessVersion.handler([fns.GetCurrentProcessId.handler([])]), 0x0004000a,
        'its own id names it too');
    assert.equal(argBytesOf(fns.GetProcessVersion), 4);
});

test('the working set a process is asked for is the default a fresh one has', ()=>{
    const { fns, host } = setup();
    assert.equal(fns.GetProcessWorkingSetSize.handler([0xffffffff, 0x200, 0x204]), 1);
    assert.equal(host.view.getUint32(0x200, true), 204800);
    assert.equal(host.view.getUint32(0x204, true), 1413120);
    assert.equal(argBytesOf(fns.GetProcessWorkingSetSize), 12);
});

test('the clock routines read one block, and what they read is what a trap would answer', ()=>{
    const at = 0x20000;
    const trap = 0x7f000010;
    const block = 0x31000;

    // The counter is two words of the block read between two looks at its
    // sequence, copied into the caller's LARGE_INTEGER and kept as the last
    // answer by lock cmpxchg8b; the pointer is the only case left to the host.
    const counter = queryPerformanceCounterCode(at, trap, block);
    const view = new DataView(counter.buffer);
    assert.deepEqual([...counter.slice(0, 6)], [0x8b, 0x4c, 0x24, 0x04, 0x85, 0xc9],
        'the out-pointer, tested');
    assert.deepEqual([...counter.slice(6, 8)], [0x0f, 0x84], 'jz to the slow path');
    const slow = 12 + view.getInt32(8, true);
    assert.deepEqual([...counter.slice(12, 16)], [0x53, 0x56, 0x57, 0x55], 'four saved');
    const read = 18;
    assert.equal(counter[read], 0xa1, 'mov eax, [sequence]');
    assert.equal(view.getUint32(read + 1, true), block + CLOCK.SEQUENCE);
    assert.deepEqual([...counter.slice(23, 25)], [0xa8, 0x01], 'test al, 1: being written');
    const spin = 27 + counter[26];
    assert.deepEqual([...counter.slice(spin, spin + 2)], [0xf3, 0x90], 'pause');
    assert.equal(spin + 4 + (counter[spin + 3] << 24 >> 24), read, 'and look again');
    assert.equal(view.getUint32(29, true), block + CLOCK.COUNTER, 'mov edi, [counter]');
    assert.equal(view.getUint32(35, true), block + CLOCK.COUNTER + 4, 'mov esi, [counter+4]');
    assert.equal(view.getUint32(41, true), block + CLOCK.SEQUENCE, 'cmp eax, [sequence]');
    assert.equal(47 + (counter[46] << 24 >> 24), read, 'read again when it moved');
    assert.equal(view.getUint32(48, true), block + CLOCK.LAST);
    assert.equal(view.getUint32(54, true), block + CLOCK.LAST + 4);
    assert.deepEqual([...counter.slice(76, 82)], [0x83, 0xc3, 0x01, 0x83, 0xd1, 0x00],
        'one tick more than the last answer');
    assert.deepEqual([...counter.slice(82, 86)], [0xf0, 0x0f, 0xc7, 0x0d],
        'lock cmpxchg8b [last]');
    assert.equal(view.getUint32(86, true), block + CLOCK.LAST, 'kept as the last answer');
    assert.equal(92 + (counter[91] << 24 >> 24), 58, 'and another\'s taken meanwhile: again');
    assert.deepEqual([...counter.slice(spin - 3, spin)], [0xc2, 0x04, 0x00],
        'the fast path pops its one argument');
    assert.equal(counter[slow], 0xe9);
    assert.equal((at + slow + 5 + view.getInt32(slow + 1, true)) >>> 0, trap,
        'and the slow path lands on the trap');
    assert.equal(counter.length, slow + 5);
    assert.equal((block + CLOCK.LAST) % 8, 0, 'the last answer 8-aligned, as cmpxchg8b takes it');

    // The frequency is a constant of this machine, so it is an immediate.
    const frequency = queryPerformanceFrequencyCode(at, trap);
    const constant = new DataView(frequency.buffer);
    assert.deepEqual([...frequency.slice(8, 10)], [0xc7, 0x01]);
    assert.equal(constant.getUint32(10, true), 1_000_000_000, 'one gigahertz');
    assert.deepEqual([...frequency.slice(14, 17)], [0xc7, 0x41, 0x04]);
    assert.equal(constant.getUint32(17, true), 0, 'and nothing in the high word');
    const frequencySlow = 8 + frequency[7];
    assert.equal(frequency[frequencySlow], 0xe9);
    assert.equal((at + frequencySlow + 5 + constant.getInt32(frequencySlow + 1, true)) >>> 0,
        trap);

    // The tick count cannot fail and takes no argument, so it is a read and a
    // return with no case left for the host at all.
    const ticks = tickCountCode(block);
    assert.deepEqual([...ticks], [0xa1,
        ...[0, 8, 16, 24].map(shift=>(block + CLOCK.TICKS) >>> shift & 0xff), 0xc3]);
});

/**
 * The address an export binds to: the guest routine it offers, or the trap
 * that routine would have fallen back to.
 *
 * @param {{ guest?: (builder: import('./sync.js').GuestBuilder) => number }} entry
 * @param {import('./sync.js').GuestBuilder} builder
 */
const boundTo = (entry, builder)=>{
    assert.ok(entry.guest, 'the export offers guest code');
    return entry.guest(builder);
};

for (const words of [false, true])
{
    test(`the clock the guest reads is the one the engine credits${words
        ? ', written through the words of the RAM itself' : ''}`, ()=>{
        const { host, fns, u64 } = setup({ arena: 0x4000 });
        if (words)
        {
        // As the memory layer hands them out where the RAM is shared.
            Object.assign(host, { wordsOver: (/** @type {number} */ address,
            /** @type {number} */ length)=>new Int32Array(host.bytes.buffer, address,
                Math.ceil(length / 4)) });
        }
        const out = 0x400;
        host.clock.uptimeMs = 1500;

        // Binding a clock export is what takes the block and hands the engine the
        // means to keep it current.
        const trap = 0x7f000010;
        /** @type {import('./sync.js').GuestBuilder} */
        const builder = { register: ()=>trap };
        const counter = boundTo(fns.QueryPerformanceCounter, builder);
        assert.notEqual(counter, trap, 'the routine was placed');
        assert.equal(host.refreshes.length, 1, 'and the engine knows how to keep it current');
        assert.notEqual(boundTo(fns.QueryPerformanceFrequency, builder), trap);
        const tickCount = boundTo(fns.GetTickCount, builder);
        assert.equal(host.refreshes.length, 1, 'one block for all of them');

        // One block, and a page of its own: the engine writes it whenever the
        // clock moves, and a write near translated code drops what the
        // translator made of it -- these routines included.
        const block = host.view.getUint32(counter + 19, true) - CLOCK.SEQUENCE;
        assert.equal(host.view.getUint32(tickCount + 1, true) - CLOCK.TICKS, block,
            'the tick count reads the same block');
        assert.equal(block & 0xfff, 0, 'on a page boundary');
        assert.ok(block >= 0x2000, 'out of the arena, not over the program');

        // What the guest reads is what the host would have answered, to the word.
        assert.equal(fns.QueryPerformanceCounter.handler([out]), 1);
        assert.equal(host.view.getBigUint64(block + CLOCK.COUNTER, true), u64(out));
        assert.equal(host.view.getUint32(block + CLOCK.TICKS, true), fns.GetTickCount.handler());

        // The block moves only when the engine says the clock did, which is what
        // makes the two answers agree: guest time does not pass while the guest is
        // the one running.
        assert.equal(host.view.getUint32(block + CLOCK.TICKS, true), 1500);
        host.refreshes[0]([2500, 100000]);
        assert.equal(host.view.getUint32(block + CLOCK.TICKS, true), 2500);
        host.clock.uptimeMs = 2500;
        assert.equal(host.view.getBigUint64(block + CLOCK.COUNTER, true), 2_500_000_000n,
            'a gigahertz of ticks: a million for every millisecond credited');
        fns.QueryPerformanceCounter.handler([out]);
        assert.equal(host.view.getBigUint64(block + CLOCK.COUNTER, true), u64(out),
            'and still what a trap would have answered');

        // A clock that is asked again before anything credits it answers the same
        // thing rather than something smaller: a program timing a frame with it
        // must never see time run backwards.
        let last = 0n;
        for (const uptime of [2500, 2500, 2501, 4000, 4000, 9999])
        {
            host.clock.uptimeMs = uptime;
            host.refreshes[0]();
            const now = host.view.getBigUint64(block + CLOCK.COUNTER, true);
            assert.ok(now >= last, `${uptime} did not take the counter backwards`);
            last = now;
        }
        // Even between writes: a reader on another executor takes the words only
        // between two looks that find the same even sequence. RAM of the process's
        // own has no other executor, and its sequence stays even.
        const sequence = host.view.getUint32(block + CLOCK.SEQUENCE, true);
        assert.equal(sequence % 2, 0, 'the sequence even once the engine has written');
        host.refreshes[0]();
        assert.equal(host.view.getUint32(block + CLOCK.SEQUENCE, true), sequence + (words ? 2 : 0),
            'moved twice by a write over shared RAM: odd while it wrote');
    });
}

test('the clock block is a seqlock of Cellar\'s: its reader copies what the engine wrote, and the'
    + ' guest reads its generation and words where Cellar lays them', ()=>{
    const { host, fns } = setup({ arena: 0x4000 });
    Object.assign(host, { wordsOver: (/** @type {number} */ address,
        /** @type {number} */ length)=>new Int32Array(host.bytes.buffer, address,
        Math.ceil(length / 4)) });
    // Garbage where the block will be: the seqlock and the last answer begin at none.
    host.bytes.fill(0xff, 0x2000);
    host.clock.uptimeMs = 0x1_2345_6789 / 1e6 * 1e3;
    const counter = boundTo(fns.QueryPerformanceCounter, { register: ()=>0x7f000010 });
    const block = host.view.getUint32(counter + 19, true) - CLOCK.SEQUENCE;
    assert.ok(seqlockBytes({ words: CLOCK.WORDS }) <= CLOCK.LAST,
        'the last answer past the seqlock, which the engine never writes');
    assert.equal(host.view.getBigUint64(block + CLOCK.LAST, true), 0n);
    const lock = openSeqlock({ buffer: /** @type {SharedArrayBuffer} */ (host.bytes.buffer),
        at: block });
    assert.equal(lock.words, CLOCK.WORDS);
    for (const uptime of [1500, 0x1_0000_0000 / 1e6, 4_294_968, 9999.5])
    {
        host.clock.uptimeMs = uptime;
        host.refreshes[0]();
        const copy = new Int32Array(CLOCK.WORDS);
        const generation = lock.tryRead(copy);
        assert.ok(generation > 0 && generation % 2 === 0, `${uptime}: a whole copy`);
        assert.equal(host.view.getUint32(block + CLOCK.SEQUENCE, true), generation,
            'the guest\'s sequence is the seqlock\'s generation');
        const ticks = BigInt(Math.round(uptime * 1e6));
        assert.deepEqual([...copy], [Number(ticks & 0xffffffffn) | 0, Number(ticks >> 32n) | 0,
            Math.floor(uptime) | 0], `${uptime}: the counter's two words and the ticks`);
        assert.equal(host.view.getBigUint64(block + CLOCK.COUNTER, true), ticks,
            'where the guest reads the counter');
        assert.equal(host.view.getUint32(block + CLOCK.TICKS, true), Math.floor(uptime) >>> 0,
            'and the ticks');
    }
});

test('the counter answers later each time it is asked, whether the clock moved or not', ()=>{
    // The guest's clock is credited between slices, so two reads inside one
    // slice found the same counter; a program timing a stretch of its own code
    // by two reads took a zero for time that had passed.
    const { host, fns, u64 } = setup();
    const out = 0x400;
    host.clock.uptimeMs = 1500;
    assert.equal(fns.QueryPerformanceCounter.handler([out]), 1);
    const first = u64(out);
    assert.equal(first, 1_500_000_000n, 'the clock, when it is later than any answer');
    fns.QueryPerformanceCounter.handler([out]);
    assert.equal(u64(out), first + 1n, 'asked again before it moved: one tick later');
    fns.QueryPerformanceCounter.handler([out]);
    assert.equal(u64(out), first + 2n);
    host.clock.uptimeMs = 1501;
    fns.QueryPerformanceCounter.handler([out]);
    assert.equal(u64(out), 1_501_000_000n, 'and the clock again once it is past them');
});

test('the trap and the guest routine keep one last answer, in the block', ()=>{
    const { host, fns, u64 } = setup({ arena: 0x4000 });
    const out = 0x400;
    host.clock.uptimeMs = 1500;
    const counter = boundTo(fns.QueryPerformanceCounter, { register: ()=>0x7f000010 });
    const block = host.view.getUint32(counter + 19, true) - CLOCK.SEQUENCE;
    fns.QueryPerformanceCounter.handler([out]);
    fns.QueryPerformanceCounter.handler([out]);
    assert.equal(host.view.getBigUint64(block + CLOCK.LAST, true), u64(out),
        'what the routine compares with next');
    host.clock.uptimeMs = 2500;
    host.refreshes[0]();
    assert.equal(host.view.getBigUint64(block + CLOCK.LAST, true), u64(out),
        'and the clock moving does not write over it');
});

test('a build with nowhere to publish a clock keeps every clock export a trap', ()=>{
    // The block is the engine's to keep current. Without one, a routine
    // reading it would hand a program a clock that never moves -- so the
    // exports offer no guest code at all and are bound the way they always
    // were, under their own names.
    const { fns } = setup();

    assert.equal(fns.QueryPerformanceCounter.guest, undefined);
    assert.equal(fns.QueryPerformanceFrequency.guest, undefined);
    assert.equal(fns.GetTickCount.guest, undefined);
});

test('the thread-state and clock routines are placed where the host keeps code', ()=>{
    // Code beside data a program writes is code a translator keeps finding
    // stored into; the heap hands out both, the code pages only code.
    const { host, fns } = setup({ arena: 0x4000 });
    /** @type {number[]} */
    const placed = [];
    /** @type {any} */ (host).allocateCode = (/** @type {number} */ size)=>{
        const at = 0x3000 + placed.length * 0x80;
        placed.push(at);
        assert.ok(size <= 0x80);
        return at;
    };
    const builder = { register: ()=>0x105000 };
    const lastError = boundTo(fns.GetLastError, builder);
    const ticks = boundTo(fns.GetTickCount, builder);
    assert.ok(placed.includes(lastError), 'GetLastError from the code pages');
    assert.ok(placed.includes(ticks), 'GetTickCount from the code pages');
});

test('GetModuleHandleEx takes a reference unless told not to, and finds a module by an address',
    ()=>{
        const { host, fns } = setup();
        /** @type {[number, boolean][]} */
        const held = [];
        Object.assign(host, {
            /** @param {number} address */
            moduleContaining: address=>(address >= IMAGE_BASE && address < IMAGE_BASE + 0x10000
                ? IMAGE_BASE : 0),
            /** @param {number} base @param {boolean} pin */
            holdModule: (base, pin)=>held.push([base, pin]),
        });
        const OUT = 0x800;
        assert.equal(fns.GetModuleHandleExW.handler([0, 0, OUT]), 1);
        assert.equal(host.view.getUint32(OUT, true), IMAGE_BASE);
        assert.deepEqual(held, [[IMAGE_BASE, false]], 'a reference, as LoadLibrary takes');
        assert.equal(fns.GetModuleHandleExW.handler([4 | 2, IMAGE_BASE + 0x1234, OUT]), 1,
            'FROM_ADDRESS with UNCHANGED_REFCOUNT');
        assert.equal(host.view.getUint32(OUT, true), IMAGE_BASE);
        assert.equal(held.length, 1, 'and no reference taken');
        assert.equal(fns.GetModuleHandleExW.handler([4 | 1, IMAGE_BASE + 4, OUT]), 1);
        assert.deepEqual(held[1], [IMAGE_BASE, true], 'pinned');
        for (const flags of [8, 3])
        {
            host.view.setUint32(OUT, 0xdeadbeef, true);
            assert.equal(fns.GetModuleHandleExA.handler([flags, 0, OUT]), 0);
            assert.equal(fns.GetLastError.handler(), 87, `flags ${flags}`);
            assert.equal(host.view.getUint32(OUT, true), 0, 'and says no module');
        }
        assert.equal(fns.GetModuleHandleExA.handler([4, 0x123, OUT]), 0, 'an address in no module');
        assert.equal(host.view.getUint32(OUT, true), 0);
        assert.equal(fns.GetLastError.handler(), ERROR_MOD_NOT_FOUND);
        assert.equal(fns.GetModuleHandleExW.handler([3, 0, OUT]), 0, 'PIN with UNCHANGED_REFCOUNT');
        assert.equal(fns.GetModuleHandleExW.handler([0, 0, 0]), 0, 'nowhere to answer');
        assert.equal(argBytesOf(fns.GetModuleHandleExW), 12);
    });

test('the unbiased interrupt time is the uptime in 100-nanosecond units', ()=>{
    const { host, fns, u64 } = setup();
    host.clock.uptimeMs = 1500;
    assert.equal(fns.QueryUnbiasedInterruptTime.handler([0x400]), 1);
    assert.equal(u64(0x400), 15_000_000n);
    assert.equal(fns.QueryUnbiasedInterruptTime.handler([0]), 0);
    assert.equal(fns.GetLastError.handler(), 87, 'ERROR_INVALID_PARAMETER: nowhere to write');
    fns.QueryUnbiasedInterruptTimePrecise.handler([0x408]);
    assert.equal(u64(0x408), 15_000_000n);
});

test('the unbiased interrupt time moves by the shared page\'s milliseconds, its Precise form finer',
    ()=>{
        // Wine's ntdll time.c reads the page's InterruptTime between two of these calls: it is
        // never behind the first, as it was by the fraction the page does not carry.
        const { host, u64 } = setup();
        const fns = createProcessFunctions({ ...host, timeNow: ()=>1012.75 });
        assert.equal(fns.QueryUnbiasedInterruptTime.handler([0x400]), 1);
        assert.equal(u64(0x400), 10_120_000n);
        fns.QueryUnbiasedInterruptTimePrecise.handler([0x400]);
        assert.equal(u64(0x400), 10_127_500n);
    });

test('the power status is a desktop on mains power, with no battery', ()=>{
    const { host, fns } = setup();
    assert.equal(fns.GetSystemPowerStatus.handler([0x800]), 1);
    assert.deepEqual([0, 1, 2, 3].map(at=>host.view.getUint8(0x800 + at)), [1, 128, 255, 0]);
    assert.equal(host.view.getUint32(0x804, true), 0xffffffff, 'lifetime unknown');
    assert.equal(host.view.getUint32(0x808, true), 0xffffffff);
    assert.equal(argBytesOf(fns.GetSystemPowerStatus), 4);
});

test('the performance frequency is the host\'s to choose, and a bad one is refused', ()=>{
    const { fns, u64 } = setup({ performanceFrequency: 10_000_000 });
    fns.QueryPerformanceFrequency.handler([0x400]);
    assert.equal(u64(0x400), 10_000_000n);
    for (const bad of [0, 1.5, 2 ** 32])
    {
        assert.throws(()=>setup({ performanceFrequency: bad }), /performance frequency/);
    }
});

test('GetCurrentThreadId is the field of the block the host fills with the id', ()=>{
    // fs:[0x24]: teb.test.js holds the block to carry the id the thread was made with, and
    // the export offers this routine rather than its trap.
    assert.deepEqual([...getCurrentThreadIdCode()], [0x64, 0xa1, 0x24, 0, 0, 0, 0xc3]);
    assert.ok(createProcessFunctions(fakeHost()).GetCurrentThreadId.guest,
        'offered as guest code');
});

test('the clock routines\' x86-64 answers what the i386 ones do, a null left for the trap', ()=>{
    const m = longMachine();
    const at = 0x100000;
    const trap = 0x1f0000;
    const back = 0xf00;
    const block = 0x31000;
    const out = 0x32000;
    m.write(back, [0xf4]);
    m.write(trap, [0xf4]);
    // Each routine at an address of its own: a write does not take back what
    // the translator made of the bytes there before.
    /** @param {Uint8Array} code @param {bigint} pointer */
    const call = (code, pointer)=>{
        const place = placed.get(code) ?? at + placed.size * 0x1000;
        if (!placed.has(code))
        {
            placed.set(code, place);
            m.write(place, code);
        }
        callLong(m, place, { args: [pointer], returnTo: back });
        return m.rip() - 1;
    };
    /** @type {Map<Uint8Array, number>} */
    const placed = new Map();
    const counter = queryPerformanceCounterCode64(at, trap, block);
    m.setQuad(block + CLOCK.COUNTER, 100n);
    m.setQuad(block + CLOCK.LAST, 7n);
    assert.equal(call(counter, BigInt(out)), back);
    assert.equal(m.reg('rax') & 0xffffffffn, 1n);
    assert.deepEqual([m.quad(out), m.quad(block + CLOCK.LAST)], [100n, 100n],
        'the counter, later than the last answer, kept as it');
    assert.equal(call(counter, BigInt(out)), back);
    assert.deepEqual([m.quad(out), m.quad(block + CLOCK.LAST)], [101n, 101n],
        'the counter standing still: the last answer and one tick more');
    m.setQuad(block + CLOCK.COUNTER, 0x1_0000_0005n);
    call(counter, BigInt(out));
    assert.equal(m.quad(out), 0x1_0000_0005n, 'the whole quadword');
    assert.equal(call(counter, 0n), trap, 'a null pointer is the host\'s');
    assert.equal(m.reg('rcx'), 0n, 'with RCX as the program passed it');

    const frequency = queryPerformanceFrequencyCode64(at + 0x1000, trap, 0xfedcba98);
    assert.equal(call(frequency, BigInt(out)), back);
    assert.equal(m.quad(out), 0xfedcba98n, 'zero-extended, not sign-extended');
    assert.equal(call(frequency, 0n), trap);

    m.write(block + CLOCK.TICKS, [0x78, 0x56, 0x34, 0x12]);
    assert.equal(call(tickCountCode64(block), 0n), back);
    assert.equal(m.reg('rax') & 0xffffffffn, 0x12345678n);
});
