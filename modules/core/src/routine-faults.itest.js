/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The faults a routine of ours answers itself (`kernel32/routine-faults.js`), in whole programs
 * of both widths: the lstr calls answer 0 for memory that cannot be read or written, whatever
 * part of them met it, and the program's registers and its next calls are as if nothing had
 * been; a vectored handler hears of each once; a guard page, and a C runtime's strlen, are the
 * program's; and a list's pop starts again when its entry was let go under it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { FRAME, at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */
/** @typedef {import('../../../tools/fixtures/width-program.mjs').Argument} Argument */

const WIDTHS = /** @type {const} */ ([32, 64]);
const PAGE = 4096;
const [NOACCESS, READWRITE, GUARD] = [1, 4, 0x104];
const ERROR_INVALID_PARAMETER = 87;
const EXCEPTION_CONTINUE_EXECUTION = -1;
/** EFLAGS with CF, beside IF and the bit always set. */
const CARRY = 0x203;
const COMMIT = 0x3000;
/** An address no program here has, below 2 GiB and past it. */
const NOWHERE = [0x100, 0x30000000, 0xdeadbeef];
/** Three pages whose last is closed or guarded as a case asks, at an address of our own. */
const AREA = 0x20000000;
const CLOSED = AREA + 2 * PAGE;

const KERNEL = ['VirtualAlloc', 'VirtualProtect', 'lstrlenA', 'lstrlenW',
    'lstrcpyA', 'lstrcpyW', 'AddVectoredExceptionHandler', 'CreateThread',
    'InitializeSListHead', 'InterlockedPopEntrySList', 'SetLastError', 'GetLastError',
    'lstrcatA', 'lstrcatW', 'lstrcpynA', 'lstrcpynW', 'lstrcmpA', 'lstrcmpW', 'FormatMessageA',
    'FormatMessageW', 'HeapAlloc', 'GetProcessHeap', 'ExitProcess'];
const what = { imports: { 'KERNEL32.dll': KERNEL, 'msvcrt.dll': ['strlen', 'memset'] },
    data: { old: 8, heard: 8, buffer: 64, head: 32, page: 8, thread: 8, ready: 8, go: 8,
        rounds: 8 },
    text: { word: 'a word' } };

/**
 * The exit code, or the address of the fault that ended the program.
 *
 * @param {Uint8Array} executable @param {number} [cores]
 */
async function run(executable, cores = 1){
    const app = await createApp({ executable, cpu: { cores } });
    try
    {
        return (await app.run({ timeoutMs: 100_000 })) >>> 0;
    }
    catch (e){
        const { fault } = /** @type {any} */ (e);
        assert.ok(fault, /** @type {Error} */ (e).message);
        return { faulted: fault.address };
    }
    finally
    {
        await app.dispose();
    }
}

/** What the program folds into its exit code. @param {number[]} answers */
const folded = answers=>answers.reduce((sum, one)=>(Math.imul(sum, 31) + one) >>> 0, 0);

/**
 * The area, full of 'A' but for its last byte, its last page as `protection` has it.
 *
 * @param {Writer} w @param {number} protection
 */
const area = (w, protection)=>{
    w.call('VirtualAlloc', [AREA, 3 * PAGE, COMMIT, READWRITE]);
    w.call('memset', [AREA, 0x41, 3 * PAGE - 1]);
    w.call('VirtualProtect', [CLOSED, PAGE, protection, at('old')]);
};

for (const bits of WIDTHS)
{
    /**
     * A program whose handler counts each exception it hears, in `heard`.
     *
     * @param {(w: Writer) => void} body
     */
    const listening = body=>widthProgram(bits, { ...what, routines: {
        listener: { args: 1, body: w=>w.add('heard', 1) },
        // An entry in the head's place, a moment after it is asked for.
        mender: { args: 1, body: w=>{
            w.store('ready', 0, 1);
            w.label('wait');
            w.compare('go', 0, 0);
            w.jump('jz', 'wait');
            w.store('rounds', 0, 20_000);
            w.label('while');
            w.add('rounds', -1);
            w.jump('jnz', 'while');
            w.address('buffer');
            w.keep('head', 8);
        } },
    } }, w=>{
        w.call('AddVectoredExceptionHandler', [1, at('listener')]);
        body(w);
        w.exit();
    });

    test(`the lstr calls answer 0 for memory that is not there to read, and are heard of once`
        + ` each, at ${bits} bits`, { timeout: 60_000 }, async()=>{
        /** @type {number[]} */
        const expected = [];
        const program = listening(w=>{
            area(w, NOACCESS);
            // An odd distance and an even one, of the last byte before the closed page.
            const strings = [...NOWHERE, CLOSED, CLOSED - 1, CLOSED - 6];
            for (const from of strings)
            {
                for (const call of ['lstrlenA', 'lstrlenW'])
                {
                    w.call(call, [from]);
                    w.fold();
                    expected.push(0);
                }
                for (const call of ['lstrcpyA', 'lstrcpyW'])
                {
                    w.call(call, [at('buffer'), from]);
                    w.fold();
                    expected.push(0);
                }
                // The next call is whole: its stack, its registers and the direction of a copy.
                w.call('lstrlenA', [at('word')]);
                w.fold();
                expected.push(6);
            }
            // Below 64 KiB and, in an i386 process, past the top of its memory the host is
            // asked at once, and what it catches itself no handler hears.
            w.foldWord('heard', 0);
            expected.push(4 * strings.filter(from=>from >= 0x10000
                && !(bits === 32 && from === 0xdeadbeef)).length);
        });
        assert.equal(await run(program), folded(expected));
    });

    test(`their kin, which the host answers, answer 0 for the same memory, at ${bits} bits`,
        { timeout: 60_000 }, async()=>{
            /** @type {number[]} */
            const expected = [];
            const FROM_STRING = 0x600;
            const program = listening(w=>{
                area(w, NOACCESS);
                w.store('buffer', 0, 0);
                /** @type {[string, (from: number) => Argument[]][]} */
                const reads = ['A', 'W'].flatMap(letter=>/** @type {any} */ ([
                    [`lstrcat${letter}`, (/** @type {number} */ from)=>[at('buffer'), from]],
                    [`lstrcpyn${letter}`, (/** @type {number} */ from)=>[at('buffer'), from, 20]],
                    [`lstrcmp${letter}`, (/** @type {number} */ from)=>[from, at('word')]],
                    [`FormatMessage${letter}`, (/** @type {number} */ from)=>
                        [FROM_STRING, from, 0, 0, at('buffer'), 20, 0]]]));
                for (const from of [0x30000000, CLOSED, CLOSED - 6])
                {
                    for (const [call, args] of reads)
                    {
                        w.call('SetLastError', [0]);
                        w.call(call, args(from));
                        w.fold();
                        w.call('GetLastError');
                        w.fold();
                        expected.push(0, ERROR_INVALID_PARAMETER);
                    }
                }
                w.call('lstrcatA', [CLOSED, at('word')]);
                w.fold();
                w.call('lstrcpynA', [CLOSED - 2, at('word'), 20]);
                w.fold();
                w.foldWord('heard', 0);
                expected.push(0, 0, 0);
            });
            assert.equal(await run(program), folded(expected));
        });

    test(`and they read and write what the program may: the image, the heap, the stack, and as`
        + ` far as a bounded copy goes, at ${bits} bits`, { timeout: 60_000 }, async()=>{
        const program = listening(w=>{
            area(w, NOACCESS);
            // Six bytes before the closed page, five of them copied, and no terminator there.
            w.call('lstrcpynA', [at('buffer'), CLOSED - 6, 6]);
            w.call('lstrlenA', [at('buffer')]);
            w.fold();
            w.call('GetProcessHeap');
            w.keep('page');
            w.call('HeapAlloc', [held('page'), 0, 64]);
            w.keep('page');
            w.call('lstrcpynA', [held('page'), at('word'), 20]);
            w.call('lstrcatA', [held('page'), at('word')]);
            w.call('lstrlenA', [held('page')]);
            w.fold();
            w.call('lstrcpynA', [at(FRAME), at('word'), 5]);
            w.call('lstrlenA', [at(FRAME)]);
            w.fold();
            w.call('lstrcmpA', [at('word'), at('word')]);
            w.fold();
        });
        assert.equal(await run(program), folded([5, 12, 4, 0]));
    });

    test(`a vectored handler that opens the page has lstrlen go on and count it, at ${bits} bits`,
        { timeout: 60_000 }, async()=>{
            const program = widthProgram(bits, { ...what, routines: {
                opener: { args: 1, answers: EXCEPTION_CONTINUE_EXECUTION, body: w=>{
                    w.add('heard', 1);
                    w.call('VirtualProtect', [CLOSED, PAGE, READWRITE, at('old')]);
                } },
            } }, w=>{
                area(w, NOACCESS);
                w.call('AddVectoredExceptionHandler', [1, at('opener')]);
                w.call('lstrlenA', [CLOSED - 3]);
                w.fold();
                w.foldWord('heard', 0);
                w.exit();
            });
            // Three bytes and the page's, whose last is the zero that ends the string.
            assert.equal(await run(program), folded([3 + PAGE - 1, 1]));
        });

    test(`a thread goes on from an exception with the flags its handler left, at ${bits} bits`,
        { timeout: 60_000 }, async()=>{
            const program = widthProgram(bits, { ...what, routines: {
            // Opens the page, and has the thread go on with CF set.
                setter: { args: 1, answers: EXCEPTION_CONTINUE_EXECUTION, body: w=>{
                // The EXCEPTION_POINTERS' ContextRecord: mov rax, [rcx+8] | mov eax, [esp+4];
                // mov eax, [eax+4].
                    w.put(...w.long ? [0x48, 0x8b, 0x41, 0x08]
                        : [0x8b, 0x44, 0x24, 0x04, 0x8b, 0x40, 0x04]);
                    w.keep('page');
                    w.add('heard', 1);
                    w.call('VirtualProtect', [CLOSED, PAGE, READWRITE, at('old')]);
                    w.storeThrough('page', w.long ? 0x44 : 0xc0, CARRY);
                } },
            } }, w=>{
                area(w, NOACCESS);
                w.call('AddVectoredExceptionHandler', [1, at('setter')]);
                w.store('page', 0, CLOSED);
                w.load('page');
                // clc; mov eax, [eax]; sbb eax, eax: all ones if CF was set.
                w.put(0xf8, 0x8b, 0x00, 0x19, 0xc0);
                w.fold();
                w.foldWord('heard', 0);
                w.exit();
            });
            assert.equal(await run(program), folded([0xffffffff, 1]));
        });

    // A page made read-only is not refused a write (decision A248), so a closed one stands here.
    test(`lstrcpy answers 0 for memory it cannot write, wherever its copy meets it, at ${bits}`
        + ' bits', { timeout: 60_000 }, async()=>{
        /** @type {number[]} */
        const expected = [];
        const program = listening(w=>{
            area(w, NOACCESS);
            for (const call of ['lstrcpyA', 'lstrcpyW'])
            {
                for (const to of [CLOSED, CLOSED - 2, 0x30000000])
                {
                    w.call('SetLastError', [0]);
                    w.call(call, [to, at('word')]);
                    w.fold();
                    w.call('GetLastError');
                    w.fold();
                    expected.push(0, ERROR_INVALID_PARAMETER);
                }
            }
            // A copy onto its own tail goes downwards, and meets the page at its first byte.
            w.call('lstrcpyA', [CLOSED - 9, at('word')]);
            w.call('lstrcpyA', [CLOSED - 5, CLOSED - 9]);
            w.fold();
            expected.push(0);
            w.call('lstrcpyA', [at('buffer'), at('word')]);
            w.call('lstrlenA', [at('buffer')]);
            w.fold();
            expected.push(6);
        });
        assert.equal(await run(program), folded(expected));
    });

    test(`a guard page in the string, and strlen of a closed one, are the program's at ${bits}`
        + ' bits', { timeout: 60_000 }, async()=>{
        for (const [call, protection] of /** @type {[string, number][]} */ ([
            ['lstrlenA', GUARD], ['strlen', NOACCESS]]))
        {
            const program = listening(w=>{
                area(w, protection);
                w.call(call, [CLOSED - 3]);
            });
            assert.deepEqual(await run(program), { faulted: CLOSED }, call);
        }
    });

    if (bits === 32)
    {
        // Its pop is the host's, which reads memory that is not there as zeros: not Windows'.
        continue;
    }
    /** The list's head, naming an entry whose memory is not there. @param {Writer} w */
    const lost = w=>{
        w.store('head', 8, 0x30000000);
        w.store('head', 0, 1);
    };
    // As when another thread took the entry and let it go after this one read the head.
    test('a pop that meets an entry gone from memory starts again, until the list says otherwise',
        { timeout: 60_000 }, async()=>{
            const program = listening(w=>{
                w.call('InitializeSListHead', [at('head')]);
                w.call('CreateThread', [0, 0, at('mender'), 0, 0, 0]);
                w.keep('thread');
                // The mender runs before the head is lost, so that it comes in time.
                w.label('started');
                w.compare('ready', 0, 0);
                w.jump('jz', 'started');
                lost(w);
                w.store('go', 0, 1);
                w.call('InterlockedPopEntrySList', [at('head')]);
                w.keep('page');
                w.address('buffer');
                w.keep('old');
                w.foldSame('page', 'old');
                w.foldWord('heard', 0);
            });
            assert.equal(await run(program, 3), folded([1, 0]), 'its entry, and no handler heard');
        });

    test('a pop from a list whose head points at nothing is the program\'s fault in the end',
        { timeout: 60_000 }, async()=>{
            const program = listening(w=>{
                w.call('InitializeSListHead', [at('head')]);
                lost(w);
                w.call('InterlockedPopEntrySList', [at('head')]);
            });
            const { faulted } = /** @type {any} */ (await run(program));
            assert.equal(Math.floor(faulted / PAGE) * PAGE, 0x30000000);
        });
}
