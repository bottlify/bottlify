/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails when a guest routine the engine writes itself stores to a word it
 * takes with a locked instruction (`xchg` with memory, a `lock` prefix) with a
 * plain one: a lock let go, a count given back, as a `mov`.
 *
 * On several executors the locked instructions are wasm atomics and a plain
 * store is the host's plain store, which a host that reorders stores (arm64)
 * may show another executor before the stores made ahead of it: the thread
 * that takes the lock next finds it free and reads what the last holder wrote
 * under it as it was before. The device's lock let go with a `mov` drew models
 * of Call of Duty 4 from the frame before; the heap's handed two threads one
 * cell.
 *
 * A store is taken to reach the same word as a locked access when its operand
 * has the same base, index and displacement, or the same displacement far
 * into a block (a block's field reached through another register).
 *
 *     node tools/checks/check-lock-release.mjs
 */

import { MODE_64, decode } from '../../modules/cork/src/decode/decoder.js';
import { I386, X64 } from '../../modules/core/src/layers/graphics/seam/routines/assemble.js';
import { routinesFor }
    from '../../modules/core/src/layers/graphics/seam/routines/catalog.fixture.js';
import {
    callocCode, freeCode, globalAllocCode, globalFreeCode, heapAllocCode, heapFreeCode,
    heapReAllocCode, heapSizeCode, mallocCode, msizeCode, reallocCode,
} from '../../modules/core/src/layers/win32/kernel32/guest-heap.js';
import {
    callocLongCode, freeLongCode, globalAllocLongCode, globalFreeLongCode, heapAllocLongCode,
    heapFreeLongCode, heapReAllocLongCode, heapSizeLongCode, mallocLongCode, msizeLongCode,
    reallocLongCode,
} from '../../modules/core/src/layers/win32/kernel32/guest-heap-long.js';
import { sectionCode, srwCode } from '../../modules/core/src/layers/win32/kernel32/lock-code.js';
import { EVENT_TAG, MIRROR, MUTEX_TAG }
    from '../../modules/core/src/layers/kernel/internal/event-mirror.js';
import { eventStateCode, releaseMutexCode, waitOneCode }
    from '../../modules/core/src/layers/win32/kernel32/wait-one.js';
import {
    COMPARE_EXCHANGE_CODE, DECREMENT_CODE, EXCHANGE_ADD_CODE, EXCHANGE_CODE, INCREMENT_CODE,
    LONG_COMPARE_EXCHANGE_CODE, LONG_DECREMENT_CODE, LONG_EXCHANGE_ADD_CODE, LONG_EXCHANGE_CODE,
    LONG_INCREMENT_CODE,
} from '../../modules/core/src/layers/win32/kernel32/interlocked.js';
import { queryPerformanceCounterCode, sleepCode }
    from '../../modules/core/src/layers/win32/kernel32/process.js';
import { SLIST_LONG } from '../../modules/core/src/layers/win32/kernel32/slist-long.js';
import { executeOnceCode, sleepCsCode, sleepSrwCode }
    from '../../modules/core/src/layers/win32/kernel32/slimsync.js';

const AT = 0x20000;
/** The words the kernel keeps for its handles, as the routines are made with. */
const HANDLE_WORDS = { clear: MIRROR.CLEAR, set: MIRROR.SET, invalid: MIRROR.INVALID,
    mutexTag: MUTEX_TAG, eventTag: EVENT_TAG };
const TRAP = 0x105000;
/** A heap's routines' placement: where the directory and the class map lie. */
const PLACED = { dirBase: 0x400000, dirSpan: 0x1000000, directory: 0x30000, classMap: 0x31000 };

/**
 * The instructions of `code`, each with its memory operand, if any.
 *
 * @param {Uint8Array} code @param {typeof MODE_64} [mode]  MODE_64 for x86-64.
 * @returns {{ op: string, locked: boolean, writes: boolean, mem: any }[]}
 */
function instructionsOf(code, mode){
    /** The operations that only read their memory operand. */
    const reads = new Set(['cmp', 'test', 'bt', 'push', 'lea', 'jmp', 'call']);
    const found = [];
    for (let at = 0; at < code.length;)
    {
        const decoded = /** @type {any} */ (decode(address=>code[address - AT] ?? 0, AT + at,
            mode));
        if ('reason' in decoded)
        {
            // Data after a routine's last jump (a table, padding): the rest is not code.
            break;
        }
        const operands = decoded.operands ?? [];
        const mem = operands.find((/** @type {any} */ operand)=>operand?.kind === 'mem');
        const locked = mem !== undefined
            && (decoded.op === 'xchg' || decoded.prefixes?.lock === true);
        const writes = mem !== undefined && !reads.has(decoded.op)
            && (decoded.op === 'xchg' || operands[0] === mem || decoded.op.startsWith('cmpxchg'));
        found.push({ op: decoded.op, locked, writes, mem });
        at += decoded.length;
    }
    return found;
}

/** Displacements this far into a block name its field whatever register holds the block. */
const FAR = 0x100;

/** @param {any} a @param {any} b */
const sameWord = (a, b)=>(a.base ?? -1) === (b.base ?? -1) && (a.index ?? -1) === (b.index ?? -1)
    && (a.disp ?? 0) === (b.disp ?? 0)
    || ((a.disp ?? 0) >= FAR && (a.disp ?? 0) === (b.disp ?? 0) && (a.index ?? -1) < 0
        && (b.index ?? -1) < 0);

/** The sections' and SRW locks' routines at a width. @param {boolean} long */
const locks = long=>Object.entries({ ...sectionCode(long, 0x40000), ...srwCode(long) })
    .map(([name, { code }])=>/** @type {[string, Uint8Array]} */ ([name, code]));

/**
 * The graphics seam's routines (`routines/catalog.fixture.js`), then the
 * kernel's and the CRT's.
 *
 * @type {[string, Uint8Array][]}
 */
const routines = [
    ...routinesFor(I386).map(({ name, code })=>/** @type {[string, Uint8Array]} */ ([name, code])),
    ['HeapAlloc', heapAllocCode(PLACED, AT, TRAP)],
    ['malloc', mallocCode(PLACED, AT, TRAP, 0x500000)],
    ['calloc', callocCode(PLACED, AT, TRAP, 0x500000)],
    ['HeapFree', heapFreeCode(PLACED, AT, TRAP)],
    ['free', freeCode(PLACED, AT, TRAP)],
    ['HeapSize', heapSizeCode(PLACED, AT, TRAP)],
    ['_msize', msizeCode(PLACED, AT, TRAP)],
    ['HeapReAlloc', heapReAllocCode(PLACED, AT, TRAP)],
    ['realloc', reallocCode(PLACED, AT, TRAP)],
    ['GlobalAlloc', globalAllocCode(AT, TRAP, 0x500000, 0x21000)],
    ['GlobalFree', globalFreeCode(AT, TRAP, 0x500000, 0x22000)],
    ...locks(false),
    ['WaitForSingleObject', waitOneCode(AT, TRAP, 0x50000, HANDLE_WORDS, TRAP + 8)],
    ['ReleaseMutex', releaseMutexCode(AT, TRAP, 0x50000, HANDLE_WORDS)],
    ['SetEvent', eventStateCode(AT, TRAP, 0x50000, HANDLE_WORDS, true)],
    ['ResetEvent', eventStateCode(AT, TRAP, 0x50000, HANDLE_WORDS, false)],
    ['InterlockedCompareExchange', COMPARE_EXCHANGE_CODE],
    ['InterlockedDecrement', DECREMENT_CODE],
    ['InterlockedExchangeAdd', EXCHANGE_ADD_CODE],
    ['InterlockedExchange', EXCHANGE_CODE],
    ['InterlockedIncrement', INCREMENT_CODE],
    ['QueryPerformanceCounter', queryPerformanceCounterCode(AT, TRAP, 0x60000)],
    ['Sleep', sleepCode(AT, TRAP, 0x61000)],
    ['SleepConditionVariableSRW', sleepSrwCode(AT, { sleep: TRAP, timedOut: TRAP + 8,
        shared: TRAP + 16, exclusive: TRAP + 24 })],
    ['SleepConditionVariableCS', sleepCsCode(AT, { sleep: TRAP, timedOut: TRAP + 8,
        enter: TRAP + 16 })],
    ['InitOnceExecuteOnce', executeOnceCode(AT, { begin: TRAP, end: TRAP + 8 })],
];
/** The x86-64 a 64-bit process runs instead, decoded at 64 bits. @type {[string, Uint8Array][]} */
const longRoutines = [
    ...routinesFor(X64).map(({ name, code })=>/** @type {[string, Uint8Array]} */ ([name, code])),
    ['HeapAlloc', heapAllocLongCode(PLACED).code],
    ['malloc', mallocLongCode(PLACED, 0x500000).code],
    ['calloc', callocLongCode(PLACED, 0x500000).code],
    ['HeapFree', heapFreeLongCode(PLACED).code],
    ['free', freeLongCode(PLACED).code],
    ['HeapSize', heapSizeLongCode(PLACED).code],
    ['_msize', msizeLongCode(PLACED).code],
    ['HeapReAlloc', heapReAllocLongCode(PLACED).code],
    ['realloc', reallocLongCode(PLACED).code],
    ['GlobalAlloc', globalAllocLongCode(PLACED, 0x500000).code],
    ['GlobalFree', globalFreeLongCode(PLACED, 0x500000).code],
    ...locks(true),
    ...Object.entries(SLIST_LONG),
    ['InterlockedCompareExchange', LONG_COMPARE_EXCHANGE_CODE],
    ['InterlockedDecrement', LONG_DECREMENT_CODE],
    ['InterlockedExchangeAdd', LONG_EXCHANGE_ADD_CODE],
    ['InterlockedExchange', LONG_EXCHANGE_CODE],
    ['InterlockedIncrement', LONG_INCREMENT_CODE],
];
/** @type {string[]} */
const problems = [];
let locking = 0;
/** @type {[string, Uint8Array, typeof MODE_64 | undefined][]} */
const all = [...routines.map(([title, bytes])=>[title, bytes, undefined]),
    ...longRoutines.map(([title, bytes])=>[`${title} (x86-64)`, bytes, MODE_64])];
for (const [name, code, mode] of /** @type {[string, Uint8Array, any][]} */ (all))
{
    const instructions = instructionsOf(code, mode);
    const taken = instructions.filter(one=>one.locked).map(one=>one.mem);
    locking += taken.length > 0 ? 1 : 0;
    for (const one of instructions)
    {
        if (one.writes && !one.locked && taken.some(word=>sameWord(word, one.mem)))
        {
            problems.push(`${name}: a plain ${one.op} to a word it takes with a locked`
                + ` instruction (base ${one.mem.base}, displacement ${one.mem.disp ?? 0})`);
        }
    }
}
// The rule says nothing if the routines stop holding locked instructions.
if (locking < 150)
{
    problems.push(`only ${locking} of ${routines.length} routines take a word with a locked`
        + ' instruction: the routines were not read');
}
if (problems.length > 0)
{
    console.error(problems.join('\n'));
    process.exit(1);
}
console.log(`lock release: ${routines.length + longRoutines.length} routines, ${locking}`
    + ' with locked words,'
    + ' none let go plainly');
