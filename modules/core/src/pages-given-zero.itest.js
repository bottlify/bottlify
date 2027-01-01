/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Memory the system gives a 64-bit program reads zero, whoever had its pages before: committed,
 * written, taken back by MEM_DECOMMIT or MEM_RELEASE or by a heap, and given again, on one
 * executor and on two, in a RAM that holds less than the program writes, so that frames go to the
 * disk and come back meanwhile. What stays committed reads as it was written.
 *
 * Each seed is a program of its own: two threads, each round and round its own calls, which end
 * with nothing held.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';
import { at, held, random, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const MiB = 1 << 20;
const RAM = 128 * MiB;
const BIG = 104 * MiB;
const STEP = 4 * MiB;
const PAGE = 0x1000;
const ROUNDS = 52;
const [COMMIT, RESERVE, DECOMMIT, RELEASE] = [0x1000, 0x2000, 0x4000, 0x8000];
const READWRITE = 4;
const ZERO_MEMORY = 8;
/** Where the reservations of a thread lie, 1 MiB each. */
const PLACES = [0x50000000, 0x60000000];
const PAGES = 64;

const RIGHT = 0x77;
/** What the program ends with by what was wrong, the call's number in it and the thread's. */
const DIRTY = 0x10000;
const LOST = 0x20000;
const REFUSED = 0x30000;

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */
/**
 * @typedef {{ place: number, from: number, count: number, fresh: [number, number][],
 *     kept: [number, number][] }} Pages
 * @typedef {{ kind: 'commit' } & Pages | { kind: 'decommit' } & Pages
 *     | { kind: 'release', place: number } | { kind: 'reserve', place: number }
 *     | { kind: 'whole', size: number } | { kind: 'heap', size: number }} Call
 */

/** Runs of a list of pages. @param {number[]} pages @returns {[number, number][]} */
const runsOf = pages=>pages.reduce((runs, page)=>{
    const last = runs.at(-1);
    last && last[0] + last[1] === page ? last[1]++ : runs.push([page, 1]);
    return runs;
}, /** @type {[number, number][]} */ ([]));

/**
 * The calls of one round: of `places` reservations, all released at its end.
 *
 * @param {(n: number) => number} next @param {number} count @param {number} places
 */
function roundOf(next, count, places){
    /** @type {Call[]} */
    const calls = [];
    /** The pages committed of each, null where it is not reserved. @type {(Set<number> | null)[]} */
    const state = Array.from({ length: places }, ()=>null);
    while (calls.length < count)
    {
        const place = next(places);
        const pages = state[place];
        const what = next(8);
        if (what === 0)
        {
            calls.push({ kind: 'whole', size: (1 + next(40)) * PAGE });
        }
        else if (what === 1)
        {
            calls.push({ kind: 'heap',
                size: (1 + next(next(3) === 0 ? 0x40000 : 0x1200) >>> 3) * 8 + 8 });
        }
        else if (pages === null)
        {
            state[place] = new Set();
            calls.push({ kind: 'reserve', place });
        }
        else if (what === 2)
        {
            state[place] = null;
            calls.push({ kind: 'release', place });
        }
        else
        {
            const from = next(PAGES);
            const wanted = Array.from({ length: 1 + next(Math.min(PAGES - from, 24)) },
                (_, k)=>from + k);
            const kind = what < 5 ? 'decommit' : 'commit';
            calls.push({ kind, place, from, count: wanted.length,
                fresh: runsOf(wanted.filter(page=>!pages.has(page))),
                kept: runsOf(wanted.filter(page=>pages.has(page))) });
            wanted.forEach(page=>(kind === 'commit' ? pages.add(page) : pages.delete(page)));
        }
    }
    state.forEach((pages, place)=>pages !== null && calls.push({ kind: 'release', place }));
    return calls;
}

/**
 * RAX on: each word of `length` bytes compared with zero, or with its own address; then, where
 * it was zero, its own address written.
 *
 * @param {Writer} w @param {string} name @param {number} length @param {string} wrong
 * @param {boolean} zero
 */
const walk = (w, name, length, wrong, zero)=>{
    w.put(0x31, 0xc9); //                                xor ecx, ecx
    w.label(name);
    w.put(0x8d, 0x14, 0x08); //                          lea edx, [rax + rcx]
    zero ? w.put(0x48, 0x83, 0x3c, 0x08, 0) //           cmp qword [rax + rcx], 0
        : w.put(0x48, 0x39, 0x14, 0x08); //              cmp [rax + rcx], rdx
    w.jump('jnz', wrong);
    zero && w.put(0x48, 0x89, 0x14, 0x08); //            mov [rax + rcx], rdx
    w.put(0x83, 0xc1, 8); //                             add ecx, 8
    w.put(0x81, 0xf9, ...u32(length)); //                cmp ecx, length
    w.jump('jnz', name);
};

/**
 * @param {Writer} w @param {Call[]} calls @param {number} thread
 * @returns {() => void}  writes how it ends where something is wrong, past the thread's code
 */
function emit(w, calls, thread){
    /** @type {[string, number][]} */
    const ends = [];
    const wrong = (/** @type {number} */ kind, /** @type {number} */ index)=>{
        const label = `end${thread}-${kind}-${index}`;
        ends.some(([name])=>name === label) || ends.push([label, kind + thread * 0x1000 + index]);
        return label;
    };
    calls.forEach((call, index)=>{
        const name = `walk${thread}-${index}`;
        if (call.kind === 'whole' || call.kind === 'heap')
        {
            const block = `block${thread}`;
            call.kind === 'whole'
                ? w.call('VirtualAlloc', [0, call.size, RESERVE | COMMIT, READWRITE])
                : w.call('HeapAlloc', [held('heap'), ZERO_MEMORY, call.size]);
            w.keep(block);
            w.test();
            w.jump('jz', wrong(REFUSED, index));
            walk(w, name, call.size, wrong(DIRTY, index), true);
            call.kind === 'whole' ? w.call('VirtualFree', [held(block), 0, RELEASE])
                : w.call('HeapFree', [held('heap'), 0, held(block)]);
            return;
        }
        const base = PLACES[thread] + call.place * MiB;
        if (call.kind === 'reserve')
        {
            // The other thread's block may lie here a moment: the system places one where it fits.
            w.label(name);
            w.call('Sleep', [0]);
            w.call('VirtualAlloc', [base, PAGES * PAGE, RESERVE, READWRITE]);
            w.test();
            w.jump('jz', name);
            return;
        }
        if (call.kind === 'release')
        {
            w.call('VirtualFree', [base, 0, RELEASE]);
            return;
        }
        const from = base + call.from * PAGE;
        const each = (/** @type {[number, number][]} */ runs, /** @type {boolean} */ zero)=>
            runs.forEach(([page, count], run)=>{
                w.put(0xb8, ...u32(base + page * PAGE)); //  mov eax, address
                walk(w, `${name}-${zero}-${run}`, count * PAGE,
                    wrong(zero ? DIRTY : LOST, index), zero);
            });
        if (call.kind === 'decommit')
        {
            each(call.kept, false);
            w.call('VirtualFree', [from, call.count * PAGE, DECOMMIT]);
            return;
        }
        w.call('VirtualAlloc', [from, call.count * PAGE, COMMIT, READWRITE]);
        w.test();
        w.jump('jz', wrong(REFUSED, index));
        each(call.fresh, true);
        each(call.kept, false);
    });
    return ()=>ends.forEach(([label, code])=>{
        w.label(label);
        w.call('ExitProcess', [code]);
    });
}

/** @param {number} seed */
function program(seed){
    const next = random(seed);
    const [main, other] = [roundOf(next, 60, 5), roundOf(next, 7, 2)];
    return widthProgram(64, {
        imports: { 'KERNEL32.dll': ['VirtualAlloc', 'VirtualFree', 'GetProcessHeap', 'HeapAlloc',
            'HeapFree', 'CreateThread', 'WaitForSingleObject', 'Sleep', 'ExitProcess'] },
        data: { big: 8, cursor: 8, rounds: 8, stop: 8, thread: 8, heap: 8, block0: 8, block1: 8 },
        room: 0x10000,
        routines: { ThreadRoutine: { args: 1, body: w=>{
            w.label('again');
            const ends = emit(w, other, 1);
            w.compare('stop', 0, 0);
            w.jump('jz', 'again');
            w.jump('jmp', 'over');
            ends();
            w.label('over');
        } } },
    }, w=>{
        w.call('GetProcessHeap');
        w.keep('heap');
        w.call('VirtualAlloc', [0, BIG, RESERVE | COMMIT, READWRITE]);
        w.keep('big');
        w.test();
        w.jump('jz', 'no room');
        w.call('CreateThread', [0, 0, at('ThreadRoutine'), 0, 0, 0]);
        w.keep('thread');
        w.store('rounds', 0, ROUNDS);
        w.label('round');
        const ends = emit(w, main, 0);
        // Twice round the large block in all: written, then read as it was.
        w.load('cursor');
        w.put(0x89, 0xc6); //                            mov esi, eax
        w.load('big');
        w.put(0x01, 0xf0, 0x31, 0xc9); //                add eax, esi; xor ecx, ecx
        w.label('large');
        w.put(0x8d, 0x14, 0x08); //                      lea edx, [rax + rcx]
        w.put(0x83, 0x3a, 0); //                         cmp dword [rdx], 0
        w.jump('jz', 'first');
        w.put(0x39, 0x12); //                            cmp [rdx], edx
        w.jump('jnz', 'large lost');
        w.label('first');
        w.put(0x89, 0x12, 0x81, 0xc1, ...u32(PAGE)); //  mov [rdx], edx; add ecx, PAGE
        w.put(0x81, 0xf9, ...u32(STEP)); //              cmp ecx, STEP
        w.jump('jnz', 'large');
        w.add('cursor', STEP);
        w.compare('cursor', 0, BIG);
        w.jump('jnz', 'on');
        w.store('cursor', 0, 0);
        w.label('on');
        w.add('rounds', -1);
        w.jump('jnz', 'round');
        w.store('stop', 0, 1);
        w.call('WaitForSingleObject', [held('thread'), 0xffffffff]);
        w.call('ExitProcess', [RIGHT]);
        ends();
        w.label('no room');
        w.call('ExitProcess', [REFUSED + 0xfff]);
        w.label('large lost');
        w.call('ExitProcess', [LOST + 0xfff]);
    });
}

const SEEDS = Number(process.env.SEEDS ?? 6);
const FIRST = Number(process.env.FIRST ?? 1);
for (const cores of [1, 2])
{
    for (let seed = FIRST; seed < FIRST + SEEDS; seed++)
    {
        test(`memory given is zero and memory kept as written, seed ${seed}, executors: ${cores}`,
            { timeout: 120_000 }, async()=>{
                const quota = 4 * RAM;
                const disk = fakeOpfs({ quota });
                const storage = Object.getOwnPropertyDescriptor(navigator, 'storage');
                Object.defineProperty(navigator, 'storage', { configurable: true, value: {
                    estimate: async()=>({ quota, usage: disk.used() }) } });
                try
                {
                    const app = await createApp({ executable: program(seed),
                        imagePath: 'C:\\App\\given.exe', memorySize: RAM, machineMemory: 2 * RAM,
                        cpu: { cores, eager: true }, pageFile: { root: disk.root } });
                    try
                    {
                        const said = await app.run({ timeoutMs: 100_000 });
                        assert.equal(`0x${said.toString(16)}`, `0x${RIGHT.toString(16)}`);
                        const cpu = (await app.debug.tables()).find((/** @type {any} */ table)=>
                            table.name === 'cpu');
                        const { evictions, pagesIn } = cpu.metrics.cork.frameBacking;
                        assert.ok(evictions > 0 && pagesIn > 0,
                            `${evictions} frames put out, ${pagesIn} brought back`);
                    }
                    finally
                    {
                        await app.dispose();
                    }
                }
                finally
                {
                    storage ? Object.defineProperty(navigator, 'storage', storage)
                        : Reflect.deleteProperty(navigator, 'storage');
                }
            });
    }
}
