/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { MULDIV_CODE, MULDIV_LONG_CODE, createSystemFunctions, imageBits, mulDiv }
    from './system.js';
import { pagesBy } from './page-state.fixture.js';
import { createActivationContexts } from './actctx.js';
import { testProcessors } from '../kernel.fixture.js';
import { childThread } from './cross-process.js';
import { KEPT, random, runCode } from '../../../../scripts/guest-code/equivalence.mjs';
import { KEPT_64, argumentOf, runLongCode } from '../../../../scripts/guest-code/long.mjs';
import { argBytesOf } from '../../../system/signature.js';

const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;

const FILE_TYPE_UNKNOWN = 0x0000;
const FILE_TYPE_DISK = 0x0001;
const FILE_TYPE_CHAR = 0x0002;
const FILE_TYPE_PIPE = 0x0003;

const STILL_ACTIVE = 259;
const CURRENT_PROCESS = 0xffffffff;

/** What the bridge hands back for a call that does not return. */
const PARKED = Object.freeze({ parked: true });

/** 100ns units between 1601-01-01 and 1970-01-01. */
const FILETIME_AT_UNIX_EPOCH = 116_444_736_000_000_000n;

function fakeHost(size = 0x1000, pointerSize = /** @type {4 | 8} */ (4)){
    const bytes = new Uint8Array(size);
    /** @type {number[]} */
    const errors = [];
    /** @type {number[]} */
    const exits = [];
    /** @type {Map<number, any>} */
    const handles = new Map();
    const clock = { wallMs: 0 };

    return {
        processors: testProcessors(),
        bytes,
        errors,
        exits,
        handles,
        clock,
        view: new DataView(bytes.buffer),
        // Addresses at or above 0x100 are mapped; below it, nothing is.
        guest: guestOver(bytes, pointerSize, [], 0x100),
        /** @param {number} address @param {number} length */
        readMemory(address, length){
            if (address < 0x100 || address + length > bytes.length)
            {
                throw new Error(`unmapped ${address}`);
            }
            return bytes.slice(address, address + length);
        },
        /** @param {number} address @param {Uint8Array} data */
        writeMemory(address, data){
            bytes.set(data, address);
        },
        systemTimeMs: ()=>clock.wallMs,
        /** @param {number} code */
        setLastError: code=>errors.push(code),
        /** @param {number} handle @param {string} [type] */
        resolveHandle(handle, type){
            const held = handles.get(handle);
            // A child's thread is the one kind told apart by its type here; with
            // no type asked, any object is named, as the kernel's table does.
            if (!held || (type !== undefined
                && (type === 'process-thread') !== (held.handleType === 'process-thread')))
            {
                throw new Error(`bad handle ${handle}`);
            }
            return held;
        },
        /** @param {number} code */
        exit: code=>exits.push(code),
        park: ()=>PARKED,
        /** The caller's own thread record, which the pseudo-handle resolves to. */
        self: { kind: 'thread', priority: 0 },
        currentThread(){
            return this.self;
        },
        /** @param {any} thread @param {number} relative */
        setThreadPriority(thread, relative){
            thread.priority = relative;
        },
    };
}

test('the machine reported is one a program of the era knows what to do with', ()=>{
    // A thread pool sizes itself from the processor count and an allocator
    // rounds to the granularity, so these are branched on rather than displayed.
    const host = fakeHost();
    const fns = createSystemFunctions(host);

    fns.GetSystemInfo.handler([0x200]);
    assert.equal(host.view.getUint16(0x200, true), 0, 'x86');
    assert.equal(host.view.getUint32(0x204, true), 0x1000, 'page size');
    assert.equal(host.view.getUint32(0x210, true), 1, 'one processor in the mask');
    assert.equal(host.view.getUint32(0x214, true), 1, 'and one processor');
    assert.equal(host.view.getUint32(0x21c, true), 0x10000, 'allocation granularity');
    assert.equal(host.view.getUint16(0x220, true), 6, 'the level is CPUID\'s family');
    assert.equal(host.view.getUint16(0x222, true), 0x1a05,
        'the revision its model, the extended model above it, and stepping');
});

test('GetSystemInfo counts a processor for each the kernel has, and masks all of them', ()=>{
    // dwActiveProcessorMask is the machine's, not the process's: a process
    // narrowed to one processor still learns there are four.
    for (const [count, mask] of [[4, 0xf], [32, 0xffffffff]])
    {
        const host = fakeHost();
        const processors = testProcessors({ processors: ()=>count });
        processors.setProcessMask(1);
        const fns = createSystemFunctions({ ...host, processors });
        fns.GetSystemInfo.handler([0x200]);
        assert.deepEqual([host.view.getUint32(0x210, true), host.view.getUint32(0x214, true)],
            [mask, count], `${count} processors`);
    }
});

/**
 * SYSTEM_LOGICAL_PROCESSOR_INFORMATION entries read back: the mask, the
 * relationship, and the union's bytes as each relationship reads them.
 *
 * @param {DataView} view @param {number} at @param {number} length
 */
const logicalEntries = (view, at, length)=>Array.from({ length: length / 24 }, (_, index)=>{
    const entry = at + index * 24;
    return {
        mask: view.getUint32(entry, true),
        relationship: view.getUint32(entry + 4, true),
        word: view.getUint32(entry + 8, true),
        cache: [view.getUint8(entry + 8), view.getUint8(entry + 9),
            view.getUint16(entry + 10, true), view.getUint32(entry + 12, true),
            view.getUint32(entry + 16, true)],
    };
});

test('GetLogicalProcessorInformation lists a core and its caches for each processor, '
    + 'then the package and the node', ()=>{
    const LENGTH = 0x1fc;
    const BUFFER = 0x200;
    for (const count of [1, 4])
    {
        const host = fakeHost();
        const fns = createSystemFunctions({ ...host,
            processors: testProcessors({ processors: ()=>count }) });
        const needed = (count * 5 + 2) * 24;
        host.view.setUint32(LENGTH, 0x400, true);
        assert.equal(fns.GetLogicalProcessorInformation.handler([BUFFER, LENGTH]), 1);
        assert.equal(host.view.getUint32(LENGTH, true), needed, 'what was written');
        const entries = logicalEntries(host.view, BUFFER, needed);
        const all = 2 ** count - 1;
        for (let index = 0; index < count; index++)
        {
            const mask = 1 << index;
            assert.deepEqual(entries.slice(index * 5, index * 5 + 5).map(entry=>
                [entry.mask, entry.relationship, entry.relationship === 2 ? entry.cache
                    : entry.word]), [
                [mask, 0, 0],
                // Level, associativity, line, size, type: data 2, instruction 1, unified 0.
                [mask, 2, [1, 8, 64, 32 << 10, 2]],
                [mask, 2, [1, 4, 64, 32 << 10, 1]],
                [mask, 2, [2, 8, 64, 256 << 10, 0]],
                [mask, 2, [3, 16, 64, 8 << 20, 0]],
            ], `processor ${index} of ${count}`);
        }
        assert.deepEqual(entries.slice(count * 5).map(entry=>
            [entry.mask, entry.relationship, entry.word]), [[all, 3, 0], [all, 1, 0]],
        'one package and node 0, holding all of them');
    }
});

test('QueryIdleProcessorCycleTime: a ULONG64 a processor, without a buffer only a measure', ()=>{
    // time.c test_processor_idle_cycle_time.
    const LENGTH = 0x1fc;
    const host = fakeHost();
    const fns = createSystemFunctions({ ...host,
        processors: testProcessors({ processors: ()=>4 }) });
    host.view.setUint32(LENGTH, 0, true);
    assert.equal(fns.QueryIdleProcessorCycleTime.handler([LENGTH, 0]), 1);
    assert.equal(host.view.getUint32(LENGTH, true), 32);
    host.view.setUint32(LENGTH, 4, true);
    assert.equal(fns.QueryIdleProcessorCycleTime.handler([LENGTH, 0]), 1);
    assert.equal(host.view.getUint32(LENGTH, true), 4, 'a length given stays');
    host.view.setUint32(LENGTH, 64, true);
    host.bytes.fill(0xcc, 0x200, 0x240);
    assert.equal(fns.QueryIdleProcessorCycleTimeEx.handler([0, LENGTH, 0x200]), 1);
    assert.equal(host.view.getUint32(LENGTH, true), 32);
    assert.deepEqual([...host.bytes.subarray(0x200, 0x220)], new Array(32).fill(0));
    assert.equal(host.bytes[0x220], 0xcc);
    assert.deepEqual(host.errors, []);
});

test('SystemTimeToFileTime refuses a time that is none, FileTimeToSystemTime one past 2^63', ()=>{
    // time.c test_conversions, test_invalid_arg and test_FileTimeToSystemTime.
    const host = fakeHost();
    const fns = createSystemFunctions(host);
    const plant = (/** @type {number[]} */ words)=>words.forEach((word, at)=>
        host.view.setUint16(0x240 + at * 2, word, true));
    for (const words of [[1600, 12, 0, 31, 23, 59, 59, 999], [1980, 0, 0, 1, 0, 0, 0, 0],
        [1980, 1, 0, 1, 24, 0, 0, 0], [1980, 1, 0, 1, 0, 60, 0, 0], [2001, 2, 0, 29, 0, 0, 0, 0]])
    {
        plant(words);
        assert.equal(fns.SystemTimeToFileTime.handler([0x240, 0x260]), 0, words.join(' '));
    }
    plant([1601, 1, 0, 1, 0, 0, 0, 0]);
    assert.equal(fns.SystemTimeToFileTime.handler([0x240, 0x260]), 1);
    assert.equal(host.view.getBigUint64(0x260, true), 0n);
    host.view.setBigUint64(0x260, 0xffffffffffffffffn, true);
    assert.equal(fns.FileTimeToSystemTime.handler([0x260, 0x240]), 0);
    assert.deepEqual(host.errors, new Array(6).fill(ERROR_INVALID_PARAMETER));
});

test('GetLogicalProcessorInformation says what it needs of a buffer too small, '
    + 'and needs a length', ()=>{
    // Wine's kernelbase, and the two calls every caller makes: ask with
    // nothing, allocate, ask again.
    const LENGTH = 0x1fc;
    const host = fakeHost();
    const fns = createSystemFunctions({ ...host,
        processors: testProcessors({ processors: ()=>4 }) });
    host.view.setUint32(LENGTH, 0, true);
    assert.equal(fns.GetLogicalProcessorInformation.handler([0, LENGTH]), 0);
    assert.equal(host.view.getUint32(LENGTH, true), 22 * 24);
    host.view.setUint32(LENGTH, 21 * 24, true);
    host.bytes.fill(0xcc, 0x200, 0x400);
    assert.equal(fns.GetLogicalProcessorInformation.handler([0x200, LENGTH]), 0);
    assert.equal(host.view.getUint32(LENGTH, true), 22 * 24);
    assert.ok(host.bytes.subarray(0x200, 0x400).every(byte=>byte === 0xcc), 'nothing written');
    assert.equal(fns.GetLogicalProcessorInformation.handler([0x200, 0]), 0);
    assert.deepEqual(host.errors, [ERROR_INSUFFICIENT_BUFFER, ERROR_INSUFFICIENT_BUFFER,
        ERROR_INVALID_PARAMETER]);
    assert.equal(argBytesOf(fns.GetLogicalProcessorInformation), 8);
});

test('GetCurrentProcessorNumber is the processor the kernel has the caller on', ()=>{
    const host = fakeHost();
    const fns = createSystemFunctions({ ...host, processors: testProcessors({
        processors: ()=>4,
        processorOf: (/** @type {any} */ thread)=>(thread === host.self ? 3 : 0),
    }) });
    assert.equal(fns.GetCurrentProcessorNumber.handler(), 3);
    assert.equal(argBytesOf(fns.GetCurrentProcessorNumber), 0);
    assert.equal(createSystemFunctions(fakeHost()).GetCurrentProcessorNumber.handler(), 0,
        'one processor, the first');
});

test('kernel32 exports none of the Windows 95 calls NT lacks', ()=>{
    const fns = /** @type {any} */ (createSystemFunctions(fakeHost()));
    for (const name of ['FT_Thunk', 'FT_Exit20', 'SMapLS_IP_EBP_8', 'MapLS', 'MapSL', 'SMapLS',
        'ThunkConnect32',
        'OpenVxDHandle', 'RegisterServiceProcess', 'ConvertToGlobalHandle'])
    {
        assert.equal(name in fns, false, name);
    }
    assert.ok(fns.CreateSocketHandle && fns.SetHandleContext, 'the two NT kept');
});

test('the lstr family answers NULL to a pointer that faults, as the real one does', ()=>{
    // Windows wraps these in an exception handler; a program of the era hands
    // lstrcpy a -1 and tests the NULL. Raised through, the fault stops a
    // program that was written to survive it.
    const host = fakeHost();
    const fns = createSystemFunctions(host);
    host.writeMemory(0x200, Uint8Array.from([0x41, 0]));

    assert.equal(fns.lstrcpyA.handler([0x300, 0xffffffff]), 0);
    assert.equal(fns.lstrlenA.handler([0xffffffff]), 0);
    assert.equal(fns.lstrcatA.handler([0x300, 0x10]), 0, 'below the mapped floor');
    assert.equal(fns.lstrcmpA.handler([0x200, 0xffffffff]), 0);
    assert.deepEqual(host.errors, [87, 87, 87, 87], 'ERROR_INVALID_PARAMETER each time');

    assert.equal(fns.lstrcpyA.handler([0x300, 0x200]), 0x300, 'and a good pointer still copies');
    assert.equal(fns.lstrlenA.handler([0x300]), 1);
});

test('the lstr family has no length of its own: a whole script is one string', ()=>{
    // Nothing in the signatures bounds a string, and a program hands lstrcpy
    // the text of a file it just read. A cap inside these copies the first
    // page and terminates it, and the program then reads a script that ends
    // mid-statement.
    const host = fakeHost(0x8000);
    const fns = createSystemFunctions(host);
    const long = 'x'.repeat(6000);
    host.writeMemory(0x200, Uint8Array.from([...long].map(c=>c.charCodeAt(0)).concat(0)));

    assert.equal(fns.lstrlenA.handler([0x200]), 6000);
    assert.equal(fns.lstrcpyA.handler([0x4000, 0x200]), 0x4000);
    assert.equal(host.bytes[0x4000 + 5999], 0x78);
    assert.equal(host.bytes[0x4000 + 6000], 0);
    assert.equal(fns.lstrcmpA.handler([0x4000, 0x200]), 0);
});

test('lstrcpynW copies at most the count less one and always terminates', ()=>{
    // The count is in characters, the terminator among them: MFC copies a
    // path into a MAX_PATH buffer this way.
    const host = fakeHost();
    const fns = createSystemFunctions(host);
    host.writeMemory(0x200, new Uint8Array(Uint16Array.from([...'abcdef', '\0']
        .map(c=>c.charCodeAt(0))).buffer));
    host.bytes.fill(0xee, 0x300, 0x320);

    assert.equal(fns.lstrcpynW.handler([0x300, 0x200, 4]), 0x300);
    assert.deepEqual([...new Uint16Array(host.bytes.slice(0x300, 0x308).buffer)],
        [0x61, 0x62, 0x63, 0], 'three characters and the terminator');
    assert.equal(host.bytes[0x308], 0xee, 'nothing past the count');

    assert.equal(fns.lstrcpynW.handler([0x300, 0x200, 100]), 0x300);
    assert.equal(host.view.getUint16(0x300 + 12, true), 0, 'a shorter source is copied whole');
    assert.equal(fns.lstrcpynW.handler([0x300, 0xffffffff, 4]), 0, 'NULL for a faulting pointer');
});

test('lstrcatW appends in place, after the characters already there', ()=>{
    const host = fakeHost();
    const fns = createSystemFunctions(host);
    /** @param {number} at @param {string} text */
    const wide = (at, text)=>host.writeMemory(at, new Uint8Array(Uint16Array.from(
        [...text, '\0'].map(c=>c.charCodeAt(0))).buffer));
    wide(0x300, 'C:\\App');
    wide(0x200, '\\Setup.exe');
    assert.equal(fns.lstrcatW.handler([0x300, 0x200]), 0x300);
    const joined = String.fromCharCode(...new Uint16Array(host.bytes.slice(0x300, 0x300 + 34)
        .buffer)).split('\0')[0];
    assert.equal(joined, 'C:\\App\\Setup.exe');
    assert.equal(fns.lstrcatW.handler([0x300, 0xffffffff]), 0, 'NULL for a faulting pointer');
});

test('MulDiv keeps the product a caller could not have kept itself', ()=>{
    // The whole point of the call: the intermediate does not fit in 32 bits.
    const host = fakeHost();
    const fns = createSystemFunctions(host);

    assert.equal(fns.MulDiv.handler([1000000, 3000, 2000]), 1500000);
    assert.equal(fns.MulDiv.handler([7, 3, 2]), 11, 'rounded, not truncated');
    assert.equal(fns.MulDiv.handler([1, 1, 0]) | 0, -1, 'a zero divisor is the error value');
    assert.equal(fns.MulDiv.handler([-7, 3, 2]) | 0, -11, 'and it rounds away from zero');
});

test('MulDiv\'s code: rounded half away from zero, -1 for no divisor and past 2^31 - 1', ()=>{
    const next = random(61);
    const edges = [0, 1, -1, 2, -2, 3, 7, -7, 0x7fffffff, -0x80000000, 0x40000000, -0x40000000,
        65536, 1000000, 46341, -46341];
    /** @type {[number, number, number][]} */
    const cases = [[1, 1, 2], [-1, 1, 2], [1, -1, 2], [3, 1, 2], [5, 1, 4], [-5, 1, 4],
        [0x7fffffff, 1, 1], [-0x7fffffff, 1, 1], [-0x80000000, 1, 1], [-0x80000000, -1, 1],
        [0x7fffffff, 0x7fffffff, 0x7fffffff], [-0x80000000, -0x80000000, -0x80000000],
        [0x7fffffff, 2, 1], [1, 1, 0], [0, 5, -3], [-0x80000000, 1, -4], [100, 100, 3]];
    for (const a of edges)
    {
        for (const b of edges)
        {
            cases.push([a, b, edges[next() % edges.length] || 3]);
        }
    }
    for (let i = 0; i < 3000; i++)
    {
        const scale = next() % 32;
        cases.push([next() | 0, (next() | 0) >> scale, ((next() | 0) >> (next() % 32)) || 1]);
    }
    for (const [a, b, c] of cases)
    {
        const run = runCode(MULDIV_CODE, { stack: [a, b, c] });
        const what = `MulDiv(${a}, ${b}, ${c})`;
        assert.ok(run.halted, what);
        assert.equal(run.popped, 12, `${what} pops its arguments`);
        assert.deepEqual([run.ebx, run.esi, run.edi, run.ebp], Object.values(KEPT), what);
        assert.equal(run.eax, mulDiv(a, b, c), what);
        const long = runLongCode(MULDIV_LONG_CODE, { args: [a, b, c].map(argumentOf) });
        assert.ok(long.halted, `${what} at 64 bits`);
        assert.equal(long.regs.rax, BigInt.asUintN(64, BigInt(mulDiv(a, b, c) | 0)),
            `${what} at 64 bits`);
        assert.equal(long.regs.rsp, long.entry.rsp + 8n);
        KEPT_64.forEach(name=>assert.equal(long.regs[name], long.entry[name], name));
    }
    // The answers themselves, as Windows rounds: a half away from zero.
    assert.equal(mulDiv(1, 1, 2), 1);
    assert.equal(mulDiv(-1, 1, 2) | 0, -1);
    assert.equal(mulDiv(1, -1, -2), 1);
    assert.equal(mulDiv(5, 1, 4), 1);
    assert.equal(mulDiv(0x7fffffff, 2, 2), 0x7fffffff);
    assert.equal(mulDiv(-0x80000000, 1, 1) | 0, -1, 'INT_MIN is past the magnitude it may have');
    assert.equal(mulDiv(0x7fffffff, 3, 2) | 0, -1, 'an overflow is the error value');
});

test('the two clocks answer the same thing, because there is one clock', ()=>{
    // A program that measures a duration with one and timestamps with the other
    // would otherwise see time move sideways.
    const host = fakeHost();
    const fns = createSystemFunctions(host);
    host.clock.wallMs = Date.UTC(2003, 6, 1, 12, 30, 45, 250);

    fns.GetSystemTime.handler([0x200]);
    fns.GetLocalTime.handler([0x220]);
    assert.deepEqual([...host.bytes.slice(0x200, 0x210)], [...host.bytes.slice(0x220, 0x230)]);

    assert.equal(host.view.getUint16(0x200, true), 2003);
    assert.equal(host.view.getUint16(0x202, true), 7, 'July, one-based');
    assert.equal(host.view.getUint16(0x206, true), 1, 'the day of the month');
    assert.equal(host.view.getUint16(0x208, true), 12);
    assert.equal(host.view.getUint16(0x20e, true), 250);
});

test('a system time and a file time convert into each other', ()=>{
    const host = fakeHost();
    const fns = createSystemFunctions(host);
    host.clock.wallMs = Date.UTC(1999, 11, 31, 23, 59, 59, 0);

    fns.GetSystemTime.handler([0x200]);
    fns.SystemTimeToFileTime.handler([0x200, 0x240]);
    fns.FileTimeToSystemTime.handler([0x240, 0x260]);

    assert.deepEqual([...host.bytes.slice(0x200, 0x210)], [...host.bytes.slice(0x260, 0x270)]);
    assert.equal(host.view.getBigUint64(0x240, true),
        BigInt(host.clock.wallMs) * 10_000n + FILETIME_AT_UNIX_EPOCH);
});

test('file times compare as an ordering, not as a difference', ()=>{
    const host = fakeHost();
    const fns = createSystemFunctions(host);
    host.view.setBigUint64(0x200, 1000n, true);
    host.view.setBigUint64(0x210, 2000n, true);

    assert.equal(fns.CompareFileTime.handler([0x200, 0x210]) | 0, -1);
    assert.equal(fns.CompareFileTime.handler([0x210, 0x200]), 1);
    assert.equal(fns.CompareFileTime.handler([0x200, 0x200]), 0);
});

test('a console is a character device and a file is not', ()=>{
    // A runtime buffers by line or by block on the strength of this answer, so
    // getting it wrong makes output appear at exit or not at all.
    const host = fakeHost();
    const fns = createSystemFunctions(host);
    host.handles.set(0x10, { kind: 'console' });
    host.handles.set(0x14, { kind: 'file' });

    assert.equal(fns.GetFileType.handler([0x10]), FILE_TYPE_CHAR);
    assert.equal(fns.GetFileType.handler([0x14]), FILE_TYPE_DISK);
});

test('the console\'s standard handles are characters', ()=>{
    // A runtime that finds its stdout of no type writes it nowhere: Mono's
    // Console did, and a .NET program printed nothing. A file handed as a
    // standard handle is an inherited file handle, a disk's.
    const host = /** @type {any} */ (fakeHost());
    const fns = createSystemFunctions(host);
    assert.deepEqual([1, 2, 3].map(handle=>fns.GetFileType.handler([handle])),
        [FILE_TYPE_CHAR, FILE_TYPE_CHAR, FILE_TYPE_CHAR]);
    assert.deepEqual(host.errors, []);
});

test('a pipe is a pipe, a mailslot unknown, and an object that is no file a bad handle', ()=>{
    const host = /** @type {any} */ (fakeHost());
    const fns = createSystemFunctions(host);
    /** @type {Record<number, string>} */
    const types = { 0x10: 'pipe-read', 0x14: 'pipe-write', 0x18: 'mailslot', 0x1c: 'event',
        0x20: 'mapping', 0x24: 'file' };
    for (const handle of Object.keys(types))
    {
        host.handles.set(Number(handle), {});
    }
    host.handleType = (/** @type {number} */ handle)=>types[handle] ?? null;
    assert.deepEqual([0x10, 0x14, 0x24].map(handle=>fns.GetFileType.handler([handle])),
        [FILE_TYPE_PIPE, FILE_TYPE_PIPE, FILE_TYPE_DISK]);
    assert.equal(fns.GetFileType.handler([0x18]), FILE_TYPE_UNKNOWN);
    assert.equal(host.errors.at(-1), 0, 'no error: a file object of no type here');
    for (const handle of [0x1c, 0x20])
    {
        assert.equal(fns.GetFileType.handler([handle]), FILE_TYPE_UNKNOWN);
        assert.equal(host.errors.at(-1), ERROR_INVALID_HANDLE);
    }
});

test('an unknown handle is a reported failure, not a guess', ()=>{
    const host = fakeHost();
    const fns = createSystemFunctions(host);

    assert.equal(fns.GetFileType.handler([0x99]), FILE_TYPE_UNKNOWN);
    assert.deepEqual(host.errors, [ERROR_INVALID_HANDLE]);
});

test('a request for a bigger handle table is answered with the number asked for', ()=>{
    const fns = createSystemFunctions(fakeHost());
    assert.equal(fns.SetHandleCount.handler([512]), 512);
});

test('an unmapped pointer is bad and a mapped one is not', ()=>{
    const host = fakeHost();
    const fns = createSystemFunctions(host);

    assert.equal(fns.IsBadReadPtr.handler([0x200, 16]), 0);
    assert.equal(fns.IsBadReadPtr.handler([0x10, 16]), 1, 'below the mapped range');
    assert.equal(fns.IsBadReadPtr.handler([0, 16]), 1, 'null is bad');
    // Nothing to read or write is never bad (Wine's virtual.c test_IsBadReadPtr).
    assert.equal(fns.IsBadReadPtr.handler([0, 0]), 0);
    assert.equal(fns.IsBadReadPtr.handler([0xdeadbeef, 0]), 0);
    assert.equal(fns.IsBadWritePtr.handler([0, 0]), 0);
    assert.equal(fns.IsBadWritePtr.handler([0xdeadbeef, 0]), 0);
    assert.equal(fns.IsBadWritePtr.handler([0x200, 16]), 0);
    assert.equal(fns.IsBadCodePtr.handler([0x200]), 0);
    assert.equal(fns.IsBadCodePtr.handler([0]), 1);
});

test('a write pointer is bad where a region without write access covers any of it', ()=>{
    // Windows maps code read-only -- the return address a program's entry
    // point finds on its stack is kernel32's code -- and a program may check
    // that IsBadWritePtr says so before it trusts the process it runs in.
    const host = fakeHost();
    /** @type {{ base: number, size: number, access: string }[]} */
    const regions = [
        { base: 0x000, size: 0x400, access: 'rwx' },
        { base: 0x400, size: 0x400, access: 'rx' },
        { base: 0x800, size: 0x800, access: 'rw' },
    ];
    const fns = createSystemFunctions({
        ...host,
        regionAt: (/** @type {number} */ address)=>regions.find(region=>
            address >= region.base && address < region.base + region.size) ?? null,
    });

    assert.equal(fns.IsBadWritePtr.handler([0x200, 16]), 0, 'read-write-execute');
    assert.equal(fns.IsBadWritePtr.handler([0x402, 1]), 1, 'read-execute');
    assert.equal(fns.IsBadWritePtr.handler([0x3f0, 0x20]), 1, 'runs into read-execute');
    assert.equal(fns.IsBadWritePtr.handler([0x900, 0]), 0, 'an empty range on writable memory');
    assert.equal(fns.IsBadReadPtr.handler([0x402, 1]), 0, 'readable all the same');
});

test('a write pointer is bad on a page VirtualQuery answers without write access', ()=>{
    // Wine's concrt140, msvcp110 and msvcp120 tests: a runtime's read-only
    // data export (byte_reverse_table, in .rdata) is not writable.
    const host = fakeHost(0x5000);
    /** @type {Record<number, { state: number, protect: number }>} */
    const pages = {
        0x0000: { state: 0x1000, protect: 0x04 }, // committed, PAGE_READWRITE
        0x1000: { state: 0x1000, protect: 0x02 }, // PAGE_READONLY: an image's .rdata
        0x2000: { state: 0x1000, protect: 0x80 }, // PAGE_EXECUTE_WRITECOPY
        0x3000: { state: 0x1000, protect: 0x104 }, // a guard page
        0x4000: { state: 0x2000, protect: 0 }, // reserved
    };
    const fns = createSystemFunctions({ ...host,
        pageState: pagesBy(page=>pages[page]) });
    assert.equal(fns.IsBadWritePtr.handler([0x100, 16]), 0, 'read-write');
    assert.equal(fns.IsBadWritePtr.handler([0x1010, 256]), 1, 'read-only');
    assert.equal(fns.IsBadWritePtr.handler([0x0ff0, 0x20]), 1, 'runs into read-only');
    assert.equal(fns.IsBadWritePtr.handler([0x2000, 16]), 0, 'write-copy');
    assert.equal(fns.IsBadWritePtr.handler([0x3000, 16]), 1, 'a guard page trips');
    assert.equal(fns.IsBadWritePtr.handler([0x4000, 16]), 1, 'reserved, not committed');
    // A read goes by the same pages: a stack's reserved page, a guard page.
    assert.equal(fns.IsBadReadPtr.handler([0x1010, 256]), 0, 'read-only is readable');
    assert.equal(fns.IsBadReadPtr.handler([0x4000, 4]), 1, 'reserved, not committed');
    assert.equal(fns.IsBadReadPtr.handler([0x3000, 4]), 1, 'a guard page trips');
});

test('a string pointer is bad when its terminator is not in mapped memory', ()=>{
    const host = fakeHost();
    const fns = createSystemFunctions(host);
    host.bytes.set([0x61, 0x62, 0], 0x200);
    host.bytes.set([0x61, 0, 0x62, 0, 0, 0], 0x300);
    // Terminated within mapped memory, whatever the count says.
    assert.equal(fns.IsBadStringPtrA.handler([0x200, 0xffffffff]), 0);
    assert.equal(fns.IsBadStringPtrW.handler([0x300, 0xffffffff]), 0);
    // A count that stops before the terminator is enough on its own.
    host.bytes.fill(0x61, 0xf00, 0x1000);
    assert.equal(fns.IsBadStringPtrA.handler([0xf00, 16]), 0);
    // Unterminated to the end of mapped memory, and null, and unmapped.
    assert.equal(fns.IsBadStringPtrA.handler([0xf00, 0xffffffff]), 1);
    assert.equal(fns.IsBadStringPtrA.handler([0, 0xffffffff]), 1);
    assert.equal(fns.IsBadStringPtrW.handler([0x10, 4]), 1);
    assert.deepEqual([argBytesOf(fns.IsBadStringPtrA), argBytesOf(fns.IsBadStringPtrW)], [8, 8]);
});

test('a running process reports that it is still running', ()=>{
    const host = fakeHost();
    const fns = createSystemFunctions(host);

    assert.equal(fns.GetExitCodeProcess.handler([CURRENT_PROCESS, 0x200]), 1);
    assert.equal(host.view.getUint32(0x200, true), STILL_ACTIVE);

    assert.equal(fns.GetExitCodeProcess.handler([0x10, 0x200]), 0, 'and no such process exists');
    assert.deepEqual(host.errors, [ERROR_INVALID_HANDLE]);

    // Its own process by a real handle, as DuplicateHandle of (HANDLE)-1 makes
    // one, and a child that has not ended: still running, as .NET's Process
    // asks before it answers anything of itself.
    host.handles.set(0x14, { kind: 'process', current: true });
    host.handles.set(0x18, { kind: 'process', exitCode: null });
    host.handles.set(0x1c, { kind: 'process', exitCode: 3 });
    assert.deepEqual([0x14, 0x18, 0x1c].map(handle=>{
        fns.GetExitCodeProcess.handler([handle, 0x200]);
        return host.view.getUint32(0x200, true);
    }), [STILL_ACTIVE, STILL_ACTIVE, 3]);
});

test('the native machine is the one GetSystemInfo reports, with no 64-bit system beneath',
    ()=>{
        // Wine's kernel32 test_SystemInfo: a process that is not under WOW64
        // sees no difference between the two.
        const host = fakeHost();
        const fns = createSystemFunctions(host);
        host.bytes.fill(0xcc, 0x200, 0x300);
        fns.GetSystemInfo.handler([0x200]);
        fns.GetNativeSystemInfo.handler([0x280]);
        assert.deepEqual(host.bytes.slice(0x280, 0x2a4), host.bytes.slice(0x200, 0x224));
        assert.equal(argBytesOf(fns.GetNativeSystemInfo), 4);
    });

test('IsWow64Process answers FALSE for this process and a child, and fails a stranger', ()=>{
    const host = fakeHost();
    host.handles.set(0x40, { exitCode: STILL_ACTIVE });
    const fns = createSystemFunctions(host);
    host.view.setUint32(0x200, 0xdeadbeef, true);
    assert.equal(fns.IsWow64Process.handler([CURRENT_PROCESS, 0x200]), 1);
    assert.equal(host.view.getUint32(0x200, true), 0, 'a 32-bit system has no WOW64');
    host.view.setUint32(0x200, 0xdeadbeef, true);
    assert.equal(fns.IsWow64Process.handler([0x40, 0x200]), 1);
    assert.equal(host.view.getUint32(0x200, true), 0);
    assert.equal(fns.IsWow64Process.handler([0x10, 0x200]), 0);
    assert.deepEqual(host.errors, [ERROR_INVALID_HANDLE]);
    assert.equal(argBytesOf(fns.IsWow64Process), 8);
});

test('IsWow64Process2: no process is a WOW64 one, on an i386 machine', ()=>{
    const host = fakeHost();
    host.handles.set(0x40, { exitCode: STILL_ACTIVE });
    const fns = createSystemFunctions(host);
    for (const handle of [CURRENT_PROCESS, 0x40])
    {
        host.view.setUint32(0x200, 0xdeaddead, true);
        assert.equal(fns.IsWow64Process2.handler([handle, 0x200, 0x202]), 1);
        assert.equal(host.view.getUint16(0x200, true), 0, 'IMAGE_FILE_MACHINE_UNKNOWN');
        assert.equal(host.view.getUint16(0x202, true), 0x14c, 'IMAGE_FILE_MACHINE_I386');
    }
    host.view.setUint32(0x200, 0xdeaddead, true);
    assert.equal(fns.IsWow64Process2.handler([CURRENT_PROCESS, 0x200, 0]), 1,
        'the native machine need not be asked for');
    assert.equal(host.view.getUint16(0x200, true), 0);
    assert.equal(host.view.getUint16(0x202, true), 0xdead);
    assert.equal(fns.IsWow64Process2.handler([0x10, 0x200, 0x202]), 0);
    assert.deepEqual(host.errors, [ERROR_INVALID_HANDLE]);
    assert.equal(argBytesOf(fns.IsWow64Process2), 12);
});

test('a 32-bit system has no WOW64 directory, and says the call is not implemented', ()=>{
    const host = fakeHost();
    const fns = createSystemFunctions(host);
    host.bytes.fill(0x55, 0x200, 0x300);
    for (const call of [fns.GetSystemWow64DirectoryA, fns.GetSystemWow64DirectoryW])
    {
        assert.equal(call.handler([0x200, 0x80]), 0);
        assert.equal(call.handler([0, 0]), 0, 'sized or not');
        assert.equal(argBytesOf(call), 8);
    }
    assert.deepEqual(host.errors, [120, 120, 120, 120], 'ERROR_CALL_NOT_IMPLEMENTED');
    assert.ok(host.bytes.subarray(0x200, 0x300).every(byte=>byte === 0x55), 'nothing written');
});

test('on a 64-bit machine a 32-bit process runs under WOW64 and sees the x64 machine beneath',
    async()=>{
        // Wine's kernel32 test_IsWow64Process and test_GetNativeSystemInfo: a
        // WOW64 process's GetSystemInfo names x86 and its native one x64, in
        // the 32-bit layout; another process is judged by its own image.
        const host = Object.assign(fakeHost(), { machine64: true,
            imageBitsOf: (/** @type {any} */ process)=>Promise.resolve(process.bits) });
        host.handles.set(0x40, { exitCode: STILL_ACTIVE, bits: 32 });
        host.handles.set(0x44, { exitCode: STILL_ACTIVE, bits: 64 });
        const fns = createSystemFunctions(host);
        assert.equal(fns.IsWow64Process.handler([CURRENT_PROCESS, 0x200]), 1);
        assert.equal(host.view.getUint32(0x200, true), 1, 'this process is under WOW64');
        assert.equal(await fns.IsWow64Process.handler([0x40, 0x200]), 1);
        assert.equal(host.view.getUint32(0x200, true), 1, 'and so is a 32-bit child');
        assert.equal(await fns.IsWow64Process.handler([0x44, 0x200]), 1);
        assert.equal(host.view.getUint32(0x200, true), 0, 'a 64-bit child is not');

        fns.GetSystemInfo.handler([0x200]);
        fns.GetNativeSystemInfo.handler([0x280]);
        assert.equal(host.view.getUint16(0x200, true), 0, 'PROCESSOR_ARCHITECTURE_INTEL');
        assert.equal(host.view.getUint16(0x280, true), 9, 'PROCESSOR_ARCHITECTURE_AMD64');
        assert.equal(host.view.getUint32(0x280 + 24, true), 8664, 'PROCESSOR_AMD_X8664');
        assert.deepEqual(host.bytes.slice(0x284, 0x298), host.bytes.slice(0x204, 0x218),
            'the rest the same, in the 32-bit layout');
    });

test('redirection is not implemented on a 32-bit system, and under WOW64 the calling thread'
    + ' turns it off, back as it was, and on', ()=>{
    const plain = fakeHost();
    const none = createSystemFunctions(plain);
    assert.equal(none.Wow64DisableWow64FsRedirection.handler([0x200]), 0);
    assert.deepEqual(plain.errors, [120], 'ERROR_CALL_NOT_IMPLEMENTED');
    let off = 0;
    const host = Object.assign(fakeHost(), { machine64: true, pointerSize: 4,
        fsRedirection: { disabled: ()=>off, set: (/** @type {number} */ to)=>{
            off = to;
        } } });
    const fns = createSystemFunctions(host);
    assert.equal(fns.Wow64DisableWow64FsRedirection.handler([0x200]), 1);
    assert.equal(host.view.getUint32(0x200, true), 0, 'the old value: it was on');
    assert.equal(off, 1, 'and now it is off');
    assert.equal(fns.Wow64DisableWow64FsRedirection.handler([0x204]), 1);
    assert.equal(host.view.getUint32(0x204, true), 1, 'off already');
    assert.equal(fns.Wow64RevertWow64FsRedirection.handler([0]), 1);
    assert.equal(off, 0, 'the first old value put back');
    assert.equal(fns.Wow64EnableWow64FsRedirection.handler([0]), 1);
    assert.equal(off, 1, 'Enable(FALSE) turns it off');
    assert.equal(fns.Wow64EnableWow64FsRedirection.handler([1]), 1);
    assert.equal(off, 0);
    // The native form keeps the word it is given (Wine's ntdll directory test).
    const { handler: enableEx } = fns.Wow64DisableWow64FsRedirection
        .natives.RtlWow64EnableFsRedirectionEx;
    const words = [1, 123, 0xdeadbeef, 0].map(word=>[enableEx([word, 0x200]),
        host.view.getUint32(0x200, true)]);
    assert.deepEqual(words, [[0, 0], [0, 1], [0, 123], [0, 0xdeadbeef]]);
    const reached = host.guest.set32;
    host.guest.set32 = ()=>{
        throw Object.assign(new Error('no page'), { code: 'GUEST_ACCESS' });
    };
    assert.equal(enableEx([1, 0xdeadbeef]), 0xc0000005, 'STATUS_ACCESS_VIOLATION, not a fault');
    assert.equal(off, 0, 'and nothing changed');
    host.guest.set32 = reached;
    assert.deepEqual(host.errors, []);
});

test('a 64-bit machine\'s WOW64 directory, to a process of either width', ()=>{
    for (const pointerSize of [4, 8])
    {
        const host = Object.assign(fakeHost(), { machine64: true, pointerSize });
        const fns = createSystemFunctions(host);
        assert.equal(fns.GetSystemWow64DirectoryA.handler([0x200, 4]), 20,
            'too small: the room it needs, its terminator counted');
        assert.equal(fns.GetSystemWow64DirectoryA.handler([0x200, 0x40]), 19);
        assert.equal(new TextDecoder().decode(host.bytes.subarray(0x200, 0x214)),
            'C:\\WINDOWS\\SysWOW64\0');
        assert.equal(fns.GetSystemWow64DirectoryW.handler([0x300, 0x40]), 19);
        assert.equal(new TextDecoder('utf-16le').decode(host.bytes.subarray(0x300, 0x328)),
            'C:\\WINDOWS\\SysWOW64\0');
        assert.deepEqual(host.errors, []);
    }
});

test('an image\'s width is read off its optional header\'s magic', ()=>{
    /** @param {number} magic */
    const head = magic=>{
        const bytes = new Uint8Array(0x200);
        const view = new DataView(bytes.buffer);
        bytes.set([0x4d, 0x5a]);
        view.setUint32(0x3c, 0x80, true);
        view.setUint32(0x80, 0x4550, true);
        view.setUint16(0x80 + 24, magic, true);
        return bytes;
    };
    assert.equal(imageBits(head(0x10b)), 32);
    assert.equal(imageBits(head(0x20b)), 64);
    assert.equal(imageBits(head(0x107)), null, 'a ROM image is neither');
    assert.equal(imageBits(new Uint8Array(0x200)), null, 'nor is what is not an image');
});

test('a child process reports its own exit code, not this process\'s', ()=>{
    // The engine only ever answers STILL_ACTIVE for a child -- a child takes
    // this process's place rather than running beside it -- but the value has
    // to come off the record, or a record that ever says otherwise is ignored.
    const host = fakeHost();
    host.handles.set(0x40, { exitCode: 7 });
    const fns = createSystemFunctions(host);

    assert.equal(fns.GetExitCodeProcess.handler([0x40, 0x200]), 1);
    assert.equal(host.view.getUint32(0x200, true), 7);
});

test('terminating this process does not return', ()=>{
    const host = fakeHost();
    const fns = createSystemFunctions(host);

    assert.equal(fns.TerminateProcess.handler([CURRENT_PROCESS, 3]), PARKED);
    assert.deepEqual(host.exits, [3]);
});

test('terminating some other process fails instead of exiting this one', ()=>{
    const host = fakeHost();
    const fns = createSystemFunctions(host);

    assert.equal(fns.TerminateProcess.handler([0x10, 3]), 0);
    assert.deepEqual(host.exits, [], 'nothing was exited');
});

test('argument sizes match what the guest compiled against', ()=>{
    const fns = createSystemFunctions(fakeHost());

    assert.equal(argBytesOf(fns.GetSystemInfo), 4);
    assert.equal(argBytesOf(fns.MulDiv), 12);
    assert.equal(argBytesOf(fns.SystemTimeToFileTime), 8);
    assert.equal(argBytesOf(fns.GetFileType), 4);
    assert.equal(argBytesOf(fns.IsBadReadPtr), 8);
    assert.equal(argBytesOf(fns.IsBadCodePtr), 4);
    assert.equal(argBytesOf(fns.TerminateProcess), 8);
    assert.equal(argBytesOf(fns.GetExitCodeProcess), 8);
});

test('the processor features answered are the ones a 32-bit x86 with SSE2 has', ()=>{
    // A runtime picks its memcpy and floating-point paths from these; a yes for
    // an instruction the emulated processor lacks is a fault much later.
    const host = fakeHost();
    const fns = createSystemFunctions(host);

    assert.equal(fns.IsProcessorFeaturePresent.handler([1]), 0, 'floating point is not emulated');
    assert.equal(fns.IsProcessorFeaturePresent.handler([2]), 1, 'cmpxchg8b');
    assert.equal(fns.IsProcessorFeaturePresent.handler([6]), 1, 'SSE');
    assert.equal(fns.IsProcessorFeaturePresent.handler([10]), 1, 'SSE2');
    assert.equal(fns.IsProcessorFeaturePresent.handler([12]), 0, 'no execute-disable');
    assert.equal(fns.IsProcessorFeaturePresent.handler([13]), 1, 'SSE3, as CPUID says');
    assert.equal(fns.IsProcessorFeaturePresent.handler([99]), 0, 'and nothing unknown');
});


test('a child\'s thread reports the exit code the child gives, until its end is known here',
    async()=>{
        const host = /** @type {any} */ (fakeHost());
        /** @type {any[]} */
        const asked = [];
        host.askChild = (/** @type {any} */ record, /** @type {any} */ call)=>{
            asked.push([record, call]);
            return Promise.resolve({ result: 1, error: null,
                outs: [null, new Uint8Array([42, 0, 0, 0])] });
        };
        host.setLastErrorFor = ()=>{};
        const fns = createSystemFunctions(host);
        const child = { exitCode: STILL_ACTIVE };
        /** @type {any} */
        const remote = Object.assign(childThread(child, 0x30, 0x84),
            { handleType: 'process-thread' });
        host.handles.set(0x44, remote);

        assert.equal(await fns.GetExitCodeThread.handler([0x44, 0x200]), 1);
        assert.deepEqual(asked, [[child, { call: 'GetExitCodeThread', args: [0x84, { out: 4 }] }]]);
        assert.equal(host.view.getUint32(0x200, true), 42);

        remote.exitCode = 7;
        assert.equal(fns.GetExitCodeThread.handler([0x44, 0x200]), 1);
        assert.equal(host.view.getUint32(0x200, true), 7, 'known here, not asked');
        assert.equal(asked.length, 1);
    });

test('a thread reports STILL_ACTIVE until it has exited, then the code it left with', ()=>{
    const host = fakeHost();
    const fns = createSystemFunctions(host);
    /** @type {{ kind: string, priority: number, exitCode: number | null }} */
    const worker = { kind: 'thread', priority: 0, exitCode: null };
    host.handles.set(0x40, worker);

    assert.equal(argBytesOf(fns.GetExitCodeThread), 8);
    assert.equal(fns.GetExitCodeThread.handler([0x40, 0x200]), 1);
    assert.equal(host.view.getUint32(0x200, true), STILL_ACTIVE);

    worker.exitCode = 0;
    assert.equal(fns.GetExitCodeThread.handler([0x40, 0x200]), 1);
    assert.equal(host.view.getUint32(0x200, true), 0,
        'an exit code of zero is not "still running"');

    assert.equal(fns.GetExitCodeThread.handler([0x10, 0x200]), 0, 'no such thread');
    assert.deepEqual(host.errors, [ERROR_INVALID_HANDLE]);
});

test('a thread priority set is the one read back, for every value a normal process may set', ()=>{
    const host = fakeHost();
    const fns = createSystemFunctions(host);
    const worker = { kind: 'thread', priority: 0 };
    host.handles.set(0x40, worker);

    for (const priority of [-15, -2, -1, 0, 1, 2, 15])
    {
        assert.equal(fns.SetThreadPriority.handler([0x40, priority >>> 0]), 1, `set ${priority}`);
        assert.equal(worker.priority, priority, 'the kernel record is where it lives');
        assert.equal(fns.GetThreadPriority.handler([0x40]), priority, `read back ${priority}`);
    }
    assert.deepEqual(host.errors, [], 'none of them was an error');
});

test('the pseudo-handle for the current thread names the caller', ()=>{
    const host = fakeHost();
    const fns = createSystemFunctions(host);

    assert.equal(fns.SetThreadPriority.handler([0xfffffffe, 2]), 1);
    assert.equal(host.self.priority, 2);
    assert.equal(fns.GetThreadPriority.handler([0xfffffffe]), 2);
});

test('a priority outside the normal class is refused as a parameter', ()=>{
    const host = fakeHost();
    const fns = createSystemFunctions(host);
    const worker = { kind: 'thread', priority: 1 };
    host.handles.set(0x40, worker);

    for (const priority of [3, -3, 6, -7, 14, 0x10000])
    {
        assert.equal(fns.SetThreadPriority.handler([0x40, priority >>> 0]), 0,
            `refused ${priority}`);
    }
    assert.equal(worker.priority, 1, 'and the thread keeps the priority it had');
    assert.deepEqual(host.errors, [87, 87, 87, 87, 87, 87], 'ERROR_INVALID_PARAMETER each time');
});

test('a priority on a handle that is not a thread is a reported failure', ()=>{
    const host = fakeHost();
    const fns = createSystemFunctions(host);

    assert.equal(fns.GetThreadPriority.handler([0x99]), 0x7fffffff, 'THREAD_PRIORITY_ERROR_RETURN');
    assert.equal(fns.SetThreadPriority.handler([0x99, 0]), 0);
    assert.deepEqual(host.errors, [6, 6], 'ERROR_INVALID_HANDLE each time');
});

test('lstrcmpW compares wide strings in the word sort, by sign, folded or not', ()=>{
    const host = fakeHost();
    const fns = createSystemFunctions(host);
    /** @param {number} at @param {string} text */
    const wide = (at, text)=>{
        const bytes = new Uint8Array((text.length + 1) * 2);
        for (let i = 0; i < text.length; i++)
        {
            bytes[i * 2] = text.charCodeAt(i) & 0xff;
            bytes[i * 2 + 1] = text.charCodeAt(i) >> 8;
        }
        host.writeMemory(at, bytes);
    };
    wide(0x200, 'abc');
    wide(0x300, 'ABD');
    assert.equal(fns.lstrcmpW.handler([0x200, 0x300]), -1, 'the letters first, case after');
    assert.equal(fns.lstrcmpiW.handler([0x200, 0x300]), -1, 'folded, "abc" is before "abd"');
    wide(0x300, 'ABC');
    assert.equal(fns.lstrcmpW.handler([0x200, 0x300]), -1, '"a" before "A" when all else is equal');
    assert.equal(fns.lstrcmpiW.handler([0x200, 0x300]), 0);
    assert.equal(fns.lstrcmpW.handler([0x200, 0x200]), 0);
    assert.equal(fns.lstrcmpW.handler([0, 0x200]), -1, 'NULL first');
    assert.equal(fns.lstrcmpW.handler([0x200, 0]), 1);
    assert.equal(fns.lstrcmpW.handler([0, 0]), 0);
    assert.equal(argBytesOf(fns.lstrcmpW), 8);
});

test('the lstr family keeps both halves of a 64-bit address', ()=>{
    const host = fakeHost(0x1000, 8);
    const base = 0x100000000;
    host.guest = guestOver(host.bytes, 8, [], base, base);
    const fns = createSystemFunctions(host);
    const suffix = base + 0x100;
    host.guest.writeAnsi(base, 'a');
    host.guest.writeAnsi(suffix, 'bc');
    assert.equal(fns.lstrlenA.handler([base]), 1);
    assert.equal(fns.lstrcatA.handler([base, suffix]), base);
    assert.equal(host.guest.cstr(base), 'abc');
    host.guest.writeWide(base, 'a');
    host.guest.writeWide(suffix, 'bc');
    assert.equal(fns.lstrlenW.handler([base]), 1);
    assert.equal(fns.lstrcatW.handler([base, suffix]), base);
    assert.equal(host.guest.wstr(base), 'abc');
});

test('the lstr family reads a string to the edge of mapped memory', ()=>{
    const host = fakeHost();
    const fns = createSystemFunctions(host);
    host.writeMemory(0x200, new Uint8Array(100).fill(0x41));
    host.writeMemory(0x264, Uint8Array.from([0]));
    assert.equal(fns.lstrlenA.handler([0x200]), 100);

    // The last bytes of mapped memory: the span there cannot be read whole,
    // and the string still reads as it did a character at a time.
    host.writeMemory(0xff0, Uint8Array.from([0x42, 0x43, 0]));
    assert.equal(fns.lstrlenA.handler([0xff0]), 2);
    host.writeMemory(0xffa, Uint8Array.from([0x44, 0, 0x45, 0, 0, 0]));
    assert.equal(fns.lstrlenW.handler([0xffa]), 2);
    // One running into unmapped memory faults, NULL as before.
    host.writeMemory(0xffc, Uint8Array.from([0x46, 0x46, 0x46, 0x46]));
    assert.equal(fns.lstrlenA.handler([0xffc]), 0);
    assert.equal(host.errors.at(-1), 87);
});

test('terminating a child that has not run ends it with the code, and it never runs', ()=>{
    // Wine's kernel32 sync test starts a child that sleeps for ever and
    // terminates it; a child still recorded as to run would be handed the
    // machine once the parent exits.
    const host = fakeHost();
    const child = { imagePath: 'C:\\child.exe', exitCode: 259, completed: false };
    host.handles.set(0x40, child);
    const fns = createSystemFunctions(host);

    assert.equal(fns.TerminateProcess.handler([0x40, 5]), 1);
    assert.equal(child.exitCode, 5);
    assert.equal(child.completed, true, 'no longer one to hand over to');
    assert.deepEqual(host.exits, [], 'and this process goes on');
    assert.equal(fns.GetExitCodeProcess.handler([0x40, 0x200]), 1);
    assert.equal(host.view.getUint32(0x200, true), 5);
});

test('terminating a child wakes whoever waits on it, with its wait\'s answer', ()=>{
    const host = fakeHost();
    const waiter = { name: 'waiter' };
    const child = { imagePath: 'C:\\child.exe', exitCode: 259, completed: false,
        waiters: [{ thread: waiter, result: 0 }] };
    host.handles.set(0x40, child);
    /** @type {{ thread: any, result: number }[]} */
    const woken = [];
    const fns = createSystemFunctions({ ...host,
        wake: (thread, result)=>woken.push({ thread, result }) });

    assert.equal(fns.TerminateProcess.handler([0x40, 1]), 1);
    assert.deepEqual(woken, [{ thread: waiter, result: 0 }]);
    assert.deepEqual(child.waiters, []);
});

test('a child that has ended already is not ended twice', ()=>{
    const host = fakeHost();
    const child = { imagePath: 'C:\\child.exe', exitCode: 0, completed: true };
    host.handles.set(0x40, child);
    const fns = createSystemFunctions(host);
    assert.equal(fns.TerminateProcess.handler([0x40, 9]), 0);
    assert.equal(child.exitCode, 0);
    assert.deepEqual(host.errors, [5], 'ERROR_ACCESS_DENIED, as Windows answers');
});

test('FormatMessageA formats a caller\'s own string, not only the system table', ()=>{
    // A caller loads a resource string, clears its output buffer, and puts the
    // string through this call to have inserts expanded. Answering NULL for
    // FROM_STRING leaves the buffer it cleared, so every name reads as absent.
    const host = fakeHost();
    const fns = createSystemFunctions(host);
    host.writeMemory(0x200, Uint8Array.from([...'Forward', '\0'].map(c=>c.charCodeAt(0))));

    assert.equal(fns.FormatMessageA.handler([0x400, 0x200, 0, 0, 0x300, 0x40, 0]), 7);
    assert.equal(host.bytes[0x300 + 7], 0, 'terminated');
    assert.equal(String.fromCharCode(...host.bytes.slice(0x300, 0x307)), 'Forward');
});

test('FormatMessage reads a module own message table, then the system table', ()=>{
    // An installer logs through its image's RT_MESSAGETABLE: a NULL source
    // is the process's own image. Without the table every line it logs is lost.
    const host = fakeHost();
    /** @type {number[][]} */
    const asked = [];
    const fns = createSystemFunctions({ ...host, findMessage: (module, language, id)=>{
        asked.push([module, language, id]);
        return id === 101 ? 'Detect begin, %1!u! packages' : null;
    } });
    host.view.setUint32(0x260, 3, true);
    // FROM_HMODULE | ARGUMENT_ARRAY
    assert.equal(fns.FormatMessageW.handler([0x2800, 0, 101, 0, 0x300, 0x80, 0x260]), 24);
    const message = new Uint16Array(host.bytes.slice(0x300, 0x300 + 48).buffer);
    assert.equal(String.fromCharCode(...message), 'Detect begin, 3 packages');
    assert.deepEqual(asked, [[0, 0, 101]]);
    assert.equal(fns.FormatMessageW.handler([0x2800, 0, 102, 0, 0x300, 0x80, 0x260]), 0,
        'an id the table has not');
    // FROM_HMODULE | FROM_SYSTEM: the module has no such message, the system has.
    assert.equal(fns.FormatMessageW.handler([0x1a00, 0x400000, 2, 0, 0x300, 0x80, 0]) > 0, true);
});

test('FormatMessageA expands inserts from the arguments it is handed', ()=>{
    const host = fakeHost();
    const fns = createSystemFunctions(host);
    host.writeMemory(0x200, Uint8Array.from([...'%1 = %2', '\0'].map(c=>c.charCodeAt(0))));
    host.writeMemory(0x220, Uint8Array.from([...'Forward', '\0'].map(c=>c.charCodeAt(0))));
    host.writeMemory(0x240, Uint8Array.from([...'W', '\0'].map(c=>c.charCodeAt(0))));
    // A va_list: lpArguments points at the pointer to the first value, not at
    // the values themselves.
    host.writeMemory(0x280, new Uint8Array(Uint32Array.from([0x220, 0x240]).buffer));
    host.writeMemory(0x260, new Uint8Array(Uint32Array.from([0x280]).buffer));

    assert.equal(fns.FormatMessageA.handler([0x400, 0x200, 0, 0, 0x300, 0x40, 0x260]), 11);
    assert.equal(String.fromCharCode(...host.bytes.slice(0x300, 0x30b)), 'Forward = W');
});

test('FormatMessageA reads two-digit inserts and printf widths and precisions', ()=>{
    // A crash report's format: "%10" is the tenth argument, not the first
    // followed by a zero, and ".8X" is eight hexadecimal digits. Read as "%1"
    // and a string, the exception code is taken for a pointer, the call faults
    // and answers 0, and the report's box comes up empty.
    const host = fakeHost();
    const fns = createSystemFunctions(host);
    const format = 'C=%1!.8X! J=%10!.8X! S=[%2!-4s!] D=%3!05d! P=%4!.2s!';
    host.writeMemory(0x200, Uint8Array.from([...format, ' '].map(c=>c.charCodeAt(0))));
    host.writeMemory(0x240, Uint8Array.from([...'ab', ' '].map(c=>c.charCodeAt(0))));
    host.writeMemory(0x250, Uint8Array.from([...'xyz', ' '].map(c=>c.charCodeAt(0))));
    // FORMAT_MESSAGE_ARGUMENT_ARRAY: the pointer is the array itself.
    host.writeMemory(0x280, new Uint8Array(Uint32Array.from(
        [0xc0000005, 0x240, -42, 0x250, 0, 0, 0, 0, 0, 0xff]).buffer));

    const expected = 'C=C0000005 J=000000FF S=[ab  ] D=-0042 P=xy';
    assert.equal(fns.FormatMessageA.handler([0x2400, 0x200, 0, 0, 0x300, 0x80, 0x280]),
        expected.length);
    assert.equal(String.fromCharCode(...host.bytes.slice(0x300, 0x300 + expected.length)),
        expected);
});

test('FormatMessageA formats the numeric inserts a resolution is named with', ()=>{
    // "%1!d!x%2!d!x%3!d!" is the format cshell paints a display mode with; a
    // handler that reads every insert as a string pointer finds a stack
    // address where an integer should be, faults, and answers NULL, leaving
    // the mode list blank.
    const host = fakeHost();
    const fns = createSystemFunctions(host);
    const format = '%1!d!x%2!d!x%3!d!';
    host.writeMemory(0x200, Uint8Array.from([...format, '\0'].map(c=>c.charCodeAt(0))));
    host.writeMemory(0x280, new Uint8Array(Uint32Array.from([1024, 768, 32]).buffer));
    host.writeMemory(0x260, new Uint8Array(Uint32Array.from([0x280]).buffer));

    assert.equal(fns.FormatMessageA.handler([0x400, 0x200, 0, 0, 0x300, 0x40, 0x260]), 11);
    assert.equal(String.fromCharCode(...host.bytes.slice(0x300, 0x30b)), '1024x768x32');
});

test('FormatMessageA reads an ARGUMENT_ARRAY directly, and a typed insert by its specifier', ()=>{
    const host = fakeHost();
    const fns = createSystemFunctions(host);
    const format = '%1!s! %2!u! %3!X!';
    host.writeMemory(0x200, Uint8Array.from([...format, '\0'].map(c=>c.charCodeAt(0))));
    host.writeMemory(0x240, Uint8Array.from([...'W', '\0'].map(c=>c.charCodeAt(0))));
    // With FORMAT_MESSAGE_ARGUMENT_ARRAY the pointer is the array of values;
    // 0x240 is a string pointer, 300 an unsigned decimal, 48879 a hex one.
    host.writeMemory(0x280, new Uint8Array(Uint32Array.from([0x240, 300, 48879]).buffer));

    assert.equal(fns.FormatMessageA.handler([0x400 | 0x2000, 0x200, 0, 0, 0x300, 0x40, 0x280]), 10);
    assert.equal(String.fromCharCode(...host.bytes.slice(0x300, 0x30a)), 'W 300 BEEF');
});

test('FormatMessageA allocates the buffer when asked, for a caller\'s string too', ()=>{
    const host = { ...fakeHost(), allocate: ()=>0x400 };
    const fns = createSystemFunctions(host);
    host.writeMemory(0x200, Uint8Array.from([...'unassigned', '\0'].map(c=>c.charCodeAt(0))));

    // FROM_STRING with ALLOCATE_BUFFER: lpBuffer is where the address goes and
    // nSize is ignored.
    assert.equal(fns.FormatMessageA.handler([0x500, 0x200, 0, 0, 0x300, 1, 0]), 10);
    assert.equal(host.view.getUint32(0x300, true), 0x400);
    assert.equal(host.bytes[0x400 + 10], 0, 'terminated');
});

test('FormatMessageW formats in UTF-16, a bare insert wide and a capital S narrow', ()=>{
    const host = { ...fakeHost(), allocate: ()=>0x400 };
    const fns = createSystemFunctions(host);
    /** @param {number} at @param {string} text */
    const wide = (at, text)=>host.writeMemory(at,
        new Uint8Array(Uint16Array.from([...text, '\0'].map(c=>c.charCodeAt(0))).buffer));
    /** @param {number} at @param {number} units */
    const readBack = (at, units)=>String.fromCharCode(
        ...new Uint16Array(host.bytes.slice(at, at + units * 2).buffer));
    wide(0x200, '%1 %2!S! %3!d!');
    wide(0x240, 'W\u00e9');
    host.writeMemory(0x250, Uint8Array.from([...'narrow', '\0'].map(c=>c.charCodeAt(0))));
    host.writeMemory(0x280, new Uint8Array(Uint32Array.from([0x240, 0x250, -7]).buffer));

    assert.equal(argBytesOf(fns.FormatMessageW), 28);
    assert.equal(fns.FormatMessageW.handler([0x400 | 0x2000, 0x200, 0, 0, 0x300, 0x40, 0x280]), 12);
    assert.equal(readBack(0x300, 13), 'W\u00e9 narrow -7\0');
    assert.equal(fns.FormatMessageW.handler([0x400 | 0x2000, 0x200, 0, 0, 0x300, 12, 0x280]), 0,
        'nSize counts characters, the terminator among them');

    const length = fns.FormatMessageA.handler([0x1000, 0, 2, 0, 0x500, 0x80, 0]);
    assert.ok(length > 0);
    assert.equal(fns.FormatMessageW.handler([0x1000 | 0x100, 0, 2, 0, 0x2f0, 0, 0]), length);
    assert.equal(host.view.getUint32(0x2f0, true), 0x400, 'the allocated buffer');
    assert.equal(readBack(0x400, length),
        String.fromCharCode(...host.bytes.slice(0x500, 0x500 + length)), 'the same system text');
});

test('FormatMessage leaves its buffers as Windows does, and a va_list past what it read', ()=>{
    // Wine's format_msg.c: the insufficient, empty and allocating cases, A and W.
    const ERROR_NO_WORK_DONE = 235;
    const ERROR_MR_MID_NOT_FOUND = 317;
    const host = { ...fakeHost(), allocate: ()=>0x400 };
    const fns = createSystemFunctions(host);
    /** @param {number} at @param {string} text */
    const wide = (at, text)=>host.writeMemory(at,
        new Uint8Array(Uint16Array.from([...text, '\0'].map(c=>c.charCodeAt(0))).buffer));
    /** @param {number} at @param {number} units */
    const readBack = (at, units)=>String.fromCharCode(
        ...new Uint16Array(host.bytes.slice(at, at + units * 2).buffer));
    /** @param {number} at @param {number} count */
    const ansi = (at, count)=>
        String.fromCharCode(...host.bytes.subarray(at, at + count));

    wide(0x200, 'test');
    wide(0x300, 'xxxxxx');
    assert.equal(fns.FormatMessageW.handler([0x400, 0x200, 0, 0, 0x300, 4, 0]), 0);
    assert.equal(readBack(0x300, 6), 'tes\0xx', 'cut to the buffer, terminated');
    host.writeMemory(0x220, Uint8Array.from([...'test', '\0'].map(c=>c.charCodeAt(0))));
    host.writeMemory(0x340, Uint8Array.from([...'xxxxx'].map(c=>c.charCodeAt(0))));
    assert.equal(fns.FormatMessageA.handler([0x400, 0x220, 0, 0, 0x340, 4, 0]), 0);
    assert.equal(ansi(0x340, 5), 'xxxxx', 'FormatMessageA writes no part of a message');

    wide(0x200, 'test%');
    wide(0x300, 'xxxxxx');
    assert.equal(fns.FormatMessageW.handler([0x400, 0x200, 0, 0, 0x300, 16, 0]), 0);
    assert.equal(readBack(0x300, 6), 'testxx', 'formatted until the error, unterminated');

    host.errors.length = 0;
    wide(0x200, '');
    host.view.setUint32(0x2f0, 0xdeadbeef, true);
    assert.equal(fns.FormatMessageW.handler([0x500, 0x200, 0, 0, 0x2f0, 0, 0]), 0);
    assert.equal(host.view.getUint32(0x2f0, true), 0, 'no message, no buffer');
    assert.equal(fns.FormatMessageW.handler([0x1000, 0, 3044, 0, 0x300, 16, 0]), 0);
    assert.deepEqual(host.errors, [ERROR_NO_WORK_DONE, ERROR_MR_MID_NOT_FOUND]);

    assert.equal(fns.FormatMessageA.handler([0x1000, 0, 2, 0, 0x340, 0x80, 0]), 44);
    assert.equal(ansi(0x340, 44), 'The system cannot find the file specified.\r\n');
    assert.equal(fns.FormatMessageA.handler([0x1000 | 0xff, 0, 0x80070002, 0, 0x340, 0x80, 0]),
        43, 'an HRESULT of FACILITY_WIN32, and a width turning the line break into a space');

    wide(0x200, '%1!s! %2!s!');
    wide(0x240, 'eaten');
    host.view.setUint32(0x280, 0x240, true);
    host.view.setUint32(0x284, 0x240, true);
    host.view.setUint32(0x290, 0x280, true);
    assert.equal(fns.FormatMessageW.handler([0x400, 0x200, 0, 0, 0x300, 1, 0x290]), 0);
    assert.equal(host.view.getUint32(0x290, true), 0x284, 'the va_list past the one read');
});

test('the undecorated lstr names are the ANSI entries themselves', ()=>{
    const fns = /** @type {any} */ (createSystemFunctions(fakeHost()));
    for (const name of ['lstrcat', 'lstrcmp', 'lstrcmpi', 'lstrcpy', 'lstrcpyn', 'lstrlen'])
    {
        assert.equal(fns[name], fns[`${name}A`], name);
    }
    const host = fakeHost();
    const own = /** @type {any} */ (createSystemFunctions(host));
    host.bytes.set([0x61, 0x62, 0x63, 0], 0x200);
    assert.equal(own.lstrlen.handler([0x200]), 3);
    assert.equal(own.lstrcpy.handler([0x300, 0x200]), 0x300);
    assert.equal(own.lstrcmp.handler([0x300, 0x200]), 0);
});

test('the priority boost a thread disables is the one it reads back', ()=>{
    const host = fakeHost();
    const fns = /** @type {any} */ (createSystemFunctions(host));
    const CURRENT_THREAD = 0xfffffffe;
    assert.equal(argBytesOf(fns.SetThreadPriorityBoost), 8);
    assert.equal(fns.GetThreadPriorityBoost.handler([CURRENT_THREAD, 0x200]), 1);
    assert.equal(host.view.getUint32(0x200, true), 0, 'boosted until asked otherwise');
    assert.equal(fns.SetThreadPriorityBoost.handler([CURRENT_THREAD, 1]), 1);
    assert.equal(fns.GetThreadPriorityBoost.handler([CURRENT_THREAD, 0x200]), 1);
    assert.equal(host.view.getUint32(0x200, true), 1);

    assert.equal(fns.SetThreadPriorityBoost.handler([0x55, 1]), 0);
    assert.equal(host.errors.at(-1), ERROR_INVALID_HANDLE);
    assert.equal(fns.GetThreadPriorityBoost.handler([CURRENT_THREAD, 0]), 0);
    assert.equal(host.errors.at(-1), 998, 'ERROR_NOACCESS for no place to write');
});

test('SetThreadExecutionState answers the lasting request before the call', ()=>{
    const host = fakeHost();
    const fns = /** @type {any} */ (createSystemFunctions(host));
    const ES_SYSTEM_REQUIRED = 1;
    const ES_DISPLAY_REQUIRED = 2;
    const ES_CONTINUOUS = 0x80000000;
    const call = (/** @type {number} */ flags)=>fns.SetThreadExecutionState.handler([flags]);
    assert.equal(call(ES_CONTINUOUS | ES_DISPLAY_REQUIRED), ES_CONTINUOUS >>> 0,
        'a thread that never asked holds ES_CONTINUOUS alone');
    assert.equal(call(ES_SYSTEM_REQUIRED), (ES_CONTINUOUS | ES_DISPLAY_REQUIRED) >>> 0);
    assert.equal(call(ES_CONTINUOUS), (ES_CONTINUOUS | ES_DISPLAY_REQUIRED) >>> 0,
        'a nudge without ES_CONTINUOUS left the lasting request alone');
    assert.equal(call(ES_CONTINUOUS), ES_CONTINUOUS >>> 0);

    assert.equal(call(0x40), 0, 'away mode is not Windows XP\'s');
    assert.equal(host.errors.at(-1), 87);
});

/**
 * The load check of a Visual C++ 2005 or 2008 runtime's DllMain, as msvcr80.dll
 * (8.0.50727.6195) and vcomp.dll make it: with FindActCtxSectionStringW present,
 * a runtime loaded from the system directory, or one the active context does
 * not redirect, stops with R6034; found, it runs from WinSxS or beside its
 * assembly's manifest, and stops anywhere else.
 *
 * @param {any} functions  the activation context table
 * @param {(path: string) => boolean} exists
 * @param {{ dll: string, assembly: string }} runtime @param {string} loadedFrom
 */
function runtimeCheck(functions, exists, runtime, loadedFrom){
    if (!functions.FindActCtxSectionStringW)
    {
        return 'runs';
    }
    const directory = loadedFrom.slice(0, loadedFrom.lastIndexOf('\\') + 1).toLowerCase();
    if (directory === 'c:\\windows\\system32\\')
    {
        return 'R6034';
    }
    const found = functions.FindActCtxSectionStringW.lookup(runtime.dll);
    if (!found)
    {
        return 'R6034';
    }
    if (directory.startsWith('c:\\windows\\winsxs\\'))
    {
        return 'runs';
    }
    return exists(`${directory}${runtime.assembly}.manifest`) ? 'runs' : 'R6034';
}

test('a C runtime checking its own load runs where Windows runs it, and stops where it stops',
    async()=>{
        const runtime = { dll: 'msvcr90.dll', assembly: 'Microsoft.VC90.CRT' };
        const asked = '<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">'
            + '<dependency><dependentAssembly><assemblyIdentity type="win32" '
            + 'name="Microsoft.VC90.CRT" version="9.0.30729.6161" processorArchitecture="x86" '
            + 'publicKeyToken="1fc8b3b9a1e18e3b"/></dependentAssembly></dependency></assembly>';
        const own = '<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">'
            + '<noInheritable/><assemblyIdentity type="win32" name="Microsoft.VC90.CRT" '
            + 'version="9.0.30729.6161" processorArchitecture="x86" '
            + 'publicKeyToken="1fc8b3b9a1e18e3b"/><file name="msvcr90.dll"/></assembly>';
        /**
         * One layout: the files on the volume, the program's own manifest,
         * and what the loader and the runtime then do.
         *
         * @param {Record<string, string>} volume @param {string | null} embedded
         */
        const run = async(volume, embedded)=>{
            const files = new Map(Object.entries(volume).map(([path, text])=>[
                path.toLowerCase(), new TextEncoder().encode(text)]));
            const exists = (/** @type {string} */ path)=>files.has(path.toLowerCase());
            const bytes = new Uint8Array(0x10000);
            let next = 0x4000;
            const { functions, loaderApi } = createActivationContexts({
                guest: guestOver(bytes),
                setLastError: ()=>{},
                allocate: size=>{
                    const at = next;
                    next += (size + 15) & ~15;
                    return at;
                },
                teb: ()=>0x100,
                withFile: (path, use)=>{
                    const held = files.get(path.toLowerCase());
                    return held ? use(held) : null;
                },
                stat: path=>(exists(path) ? { exists: true, isDirectory: false } : null),
                fullPath: path=>path,
                imagePath: ()=>'C:\\app\\game.exe',
                encodeAnsi: text=>new TextEncoder().encode(text),
                decodeAnsi: data=>new TextDecoder().decode(data),
            });
            const failed = await loaderApi.processDefaultFrom(
                embedded === null ? null : new TextEncoder().encode(embedded), 'C:\\app\\game.exe');
            if (failed !== null)
            {
                return 'does not start';
            }
            // Where the loader takes it from: the context's assembly, else the
            // search, beside the program first.
            const redirected = loaderApi.redirect(runtime.dll);
            const loadedFrom = redirected?.path ?? (['C:\\app\\', 'C:\\WINDOWS\\system32\\']
                .map(place=>`${place}${runtime.dll}`).find(exists) ?? null);
            if (loadedFrom === null)
            {
                return 'not found';
            }
            const table = /** @type {any} */ ({ ...functions });
            table.FindActCtxSectionStringW = { lookup: (/** @type {string} */ name)=>{
                const key = 0x8000;
                [...`${name}\0`].forEach((unit, at)=>{
                    bytes[key + at * 2] = unit.charCodeAt(0);
                    bytes[key + at * 2 + 1] = 0;
                });
                new DataView(bytes.buffer).setUint32(0x9000, 0x40, true);
                return functions.FindActCtxSectionStringW.handler([0, 0, 2, key, 0x9000]) === 1;
            } };
            return runtimeCheck(table, exists, runtime, loadedFrom);
        };
        const dll = 'MZ';
        assert.equal(await run({ 'C:\\app\\msvcr90.dll': dll,
            'C:\\app\\Microsoft.VC90.CRT.manifest': own }, asked), 'runs',
        'its manifest named by the program\'s, the runtime and its manifest beside it');
        assert.equal(await run({ 'C:\\app\\Microsoft.VC90.CRT\\msvcr90.dll': dll,
            'C:\\app\\Microsoft.VC90.CRT\\Microsoft.VC90.CRT.manifest': own }, asked), 'runs',
        'in its assembly\'s folder');
        assert.equal(await run({ 'C:\\app\\msvcr90.dll': dll,
            'C:\\app\\Microsoft.VC90.CRT.manifest': own, 'C:\\app\\game.exe.manifest': asked },
        null), 'runs', 'an external manifest');
        assert.equal(await run({ 'C:\\WINDOWS\\system32\\msvcr90.dll': dll }, asked), 'runs',
            'installed: seen in the store, as the redistributable puts it');
        assert.equal(await run({ 'C:\\app\\msvcr90.dll': dll,
            'C:\\app\\Microsoft.VC90.CRT.manifest': own }, null), 'R6034',
        'no manifest of the program\'s names it');
        assert.equal(await run({ 'C:\\WINDOWS\\system32\\msvcr90.dll': dll }, null), 'R6034',
            'in the system directory, named by nothing');
        assert.equal(await run({}, asked), 'does not start',
            'an assembly found nowhere: the side-by-side configuration is incorrect');
    });

test('win.ini is not kernel32\'s table to answer', ()=>{
    const fns = /** @type {any} */ (createSystemFunctions(fakeHost()));
    assert.equal(fns.GetProfileStringA, undefined,
        'win.ini is the profile functions\' to answer, not a fixed default here');
});

test('GetLogicalProcessorInformationEx answers records of their own sizes, one kind or all', ()=>{
    // Wine's kernel32 process.c test_GetLogicalProcessorInformationEx.
    const host = fakeHost(0x4000);
    const fns = createSystemFunctions(host);
    assert.equal(fns.GetLogicalProcessorInformationEx.handler([0xffff, 0, 0]), 0);
    assert.equal(host.errors.at(-1), 87, 'no length to read');
    host.view.setUint32(0x200, 0, true);
    assert.equal(fns.GetLogicalProcessorInformationEx.handler([0, 0, 0x200]), 0);
    assert.equal(host.errors.at(-1), 122);
    const cores = host.view.getUint32(0x200, true);
    assert.ok(cores > 0 && cores % 44 === 0, 'whole core records');
    host.view.setUint32(0x200, 0, true);
    fns.GetLogicalProcessorInformationEx.handler([0xffff, 0, 0x200]);
    const length = host.view.getUint32(0x200, true);
    assert.ok(length > cores);
    assert.equal(fns.GetLogicalProcessorInformationEx.handler([0xffff, 0x400, 0x200]), 1);
    /** @type {number[]} */
    const kinds = [];
    for (let at = 0x400; at < 0x400 + length; at += host.view.getUint32(at + 4, true))
    {
        kinds.push(host.view.getUint32(at, true));
        assert.ok(host.view.getUint32(at + 4, true) > 0);
    }
    assert.deepEqual([...new Set(kinds)].sort(), [0, 1, 2, 3, 4], 'every kind, one group');
    assert.equal(kinds.at(-1), 4);
    assert.equal(fns.GetLogicalProcessorInformationEx.handler([9, 0x400, 0x200]), 0);
});

test('a 64-bit process reads the machine\'s processors in records of its own width', ()=>{
    const host = { ...fakeHost(0x4000, 8), pointerSize: 8 };
    const fns = createSystemFunctions({ ...host,
        processors: testProcessors({ processors: ()=>4 }) });
    const { view } = host;
    view.setUint32(0x200, 0, true);
    fns.GetLogicalProcessorInformation.handler([0, 0x200]);
    assert.equal(view.getUint32(0x200, true), 22 * 32);
    assert.equal(fns.GetLogicalProcessorInformation.handler([0x400, 0x200]), 1);
    const records = Array.from({ length: 22 }, (_, index)=>0x400 + index * 32);
    assert.deepEqual(records.filter(at=>view.getUint32(at + 8, true) === 0)
        .map(at=>view.getBigUint64(at, true)), [1n, 2n, 4n, 8n], 'a core each');
    // The union lies on eight bytes: level, ways, line, size and type of the first cache.
    const cache = 0x400 + 32 + 16;
    assert.deepEqual([view.getUint8(cache), view.getUint8(cache + 1),
        view.getUint16(cache + 2, true), view.getUint32(cache + 4, true),
        view.getUint32(cache + 8, true)], [1, 8, 64, 32 << 10, 2]);

    // The extended form: core, cache, package, node and group, by winnt.h's sizes.
    const SIZES = [48, 48, 56, 48, 80];
    const MASK_AT = [32, 32, 40, 32, 72];
    view.setUint32(0x200, 0x2000, true);
    assert.equal(fns.GetLogicalProcessorInformationEx.handler([0xffff, 0x400, 0x200]), 1);
    const end = 0x400 + view.getUint32(0x200, true);
    const seen = new Set();
    let cores = 0n;
    for (let at = 0x400; at < end; at += view.getUint32(at + 4, true))
    {
        const kind = view.getUint32(at, true);
        seen.add(kind);
        assert.equal(view.getUint32(at + 4, true), SIZES[kind], `kind ${kind}`);
        const mask = view.getBigUint64(at + MASK_AT[kind], true);
        cores += kind === 0 ? mask : 0n;
        assert.ok(kind === 0 || kind === 2 || mask === 15n, `kind ${kind} holds them all`);
    }
    assert.equal(cores, 15n);
    assert.deepEqual([...seen].sort(), [0, 1, 2, 3, 4]);
});

test('GetSystemInfo bounds a 64-bit process\'s addresses by its memory, in quadwords', ()=>{
    // A 64-bit program on 4 GiB is large-address aware: Windows answers
    // 0xFFFEFFFF there, the last byte below the 64 KiB kept off the top.
    const host = { ...fakeHost(0x1000, 8), pointerSize: 8, ramTop: 2 ** 32 };
    const fns = createSystemFunctions(host);
    fns.GetSystemInfo.handler([0x200]);
    assert.equal(host.view.getBigUint64(0x208, true), 0x10000n, 'lpMinimumApplicationAddress');
    assert.equal(host.view.getBigUint64(0x210, true), 0xfffeffffn, 'lpMaximumApplicationAddress');
    // Past 4 GiB, in a wider window, the quadword holds it whole.
    const wide = { ...fakeHost(0x1000, 8), pointerSize: 8, ramTop: 2 ** 33 };
    createSystemFunctions(wide).GetSystemInfo.handler([0x200]);
    assert.equal(wide.view.getBigUint64(0x210, true), 0x1fffeffffn);
    // A 32-bit process on 2 GiB keeps the 32-bit top.
    const narrow = { ...fakeHost(), ramTop: 2 ** 31 };
    createSystemFunctions(narrow).GetSystemInfo.handler([0x200]);
    assert.equal(narrow.view.getUint32(0x20c, true), 0x7ffeffff);
});
