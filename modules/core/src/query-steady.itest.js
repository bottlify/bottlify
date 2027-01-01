/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What VirtualQuery says of memory nobody changed stays word for word, and so do its bytes,
 * whatever happens beside it: another thread takes, closes and gives back blocks of its own, and
 * the program writes more than its RAM, so that frames of all of it go to the disk and come back.
 * A program that walks its own memory, as a collector does, trusts each of these answers.
 *
 * Each seed is a program of its own: the blocks that stay, where each is asked of, and what the
 * other thread does.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';
import { at, held, random, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const MiB = 1 << 20;
const RAM = 128 * MiB;
/** With the engine's share, more than the RAM holds. */
const BIG = 112 * MiB;
const PAGE = 0x1000;
const FRAME = 0x10000;
/** What of the large block is read and written again between two rounds of questions. */
const STEP = 4 * MiB;
const LAPS = 120;
const [COMMIT, RESERVE, RELEASE, BOTH] = [0x1000, 0x2000, 0x8000, 0x3000];
const [NOACCESS, READONLY, READWRITE, EXECUTE_READ] = [1, 2, 4, 0x20];
/** MEMORY_BASIC_INFORMATION of a 64-bit process, and its words. */
const INFORMATION = 48;
/** Where the blocks that stay lie, 1 MiB for each, past what the system gives by itself. */
const STEADY = 0x50000000;

/** What the program ends with. */
const RIGHT = 0x77;
const SAID = 0x100;
const BYTES = 0x200;
const REFUSED = 0x300;

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */

/**
 * From the address in RAX plus RCX, at each `step` to `to` past RAX: its own address written, or
 * read and compared, `wrong` where it is not there.
 *
 * @param {Writer} w @param {string} name @param {number} step @param {number} to
 * @param {string} [wrong]
 */
const each = (w, name, step, to, wrong)=>{
    w.label(name);
    w.put(0x8d, 0x14, 0x08); //                          lea edx, [rax + rcx]
    if (wrong)
    {
        w.put(0x39, 0x12); //                            cmp [rdx], edx
        w.jump('jnz', wrong);
    }
    else
    {
        w.put(0x89, 0x12); //                            mov [rdx], edx
    }
    w.put(0x81, 0xc1, ...u32(step)); //                  add ecx, step
    w.put(0x81, 0xf9, ...u32(to)); //                    cmp ecx, to
    w.jump('jnz', name);
};
/** @param {Writer} w */
const fromStart = w=>w.put(0x31, 0xc9); //               xor ecx, ecx

/** @param {number} seed */
function program(seed){
    const next = random(seed);
    const one = (/** @type {number[]} */ of)=>of[next(of.length)];
    /** Blocks of 1 to 16 frames, a part of each committed, and that closed or not. */
    const blocks = Array.from({ length: 6 }, (_, index)=>{
        const size = (1 + next(16)) * FRAME;
        const from = next(size / PAGE - 1) * PAGE;
        const length = (1 + next((size - from) / PAGE)) * PAGE;
        return { address: STEADY + index * MiB, size, from, length,
            closed: (1 + next(length / PAGE)) * PAGE,
            protect: one([READWRITE, READONLY, NOACCESS, EXECUTE_READ]) };
    });
    /** Asked of: three places of each block, and the program's own image. */
    const asked = [...blocks.flatMap(({ address, size, from, length, closed })=>[
        address + next(size), address + from + next(closed), address + from + next(length)]),
    'information', 'ThreadRoutine'];

    /** What the other thread does in a round: a block's size, a part of it closed, and how. */
    const taken = Array.from({ length: 5 }, ()=>{
        const size = (1 + next(64)) * FRAME;
        return { size, closed: (1 + next(size / PAGE)) * PAGE,
            protect: one([READONLY, NOACCESS, EXECUTE_READ]) };
    });
    const WORDS = ['one', 'other', 'big', 'cursor', 'laps', 'stop', 'old', 'theirOld', 'thread',
        'block'];

    return widthProgram(64, {
        imports: { 'KERNEL32.dll': ['VirtualAlloc', 'VirtualProtect', 'VirtualFree', 'VirtualQuery',
            'CreateThread', 'WaitForSingleObject', 'ExitProcess'] },
        data: { before: asked.length * INFORMATION, information: INFORMATION,
            ...Object.fromEntries(WORDS.map(name=>[name, 8])) },
        room: 0x10000,
        routines: { ThreadRoutine: { args: 1, body: w=>{
            w.label('again');
            taken.forEach(({ size, closed, protect }, index)=>{
                w.call('VirtualAlloc', [0, size, BOTH, READWRITE]);
                w.keep('block');
                w.test();
                w.jump('jz', `none${index}`);
                fromStart(w);
                each(w, `written${index}`, FRAME, size);
                w.call('VirtualProtect', [held('block'), closed, protect,
                    at('theirOld')]);
                w.call('VirtualFree', [held('block'), 0, RELEASE]);
                w.label(`none${index}`);
            });
            w.compare('stop', 0, 0);
            w.jump('jz', 'again');
        } } },
    }, w=>{
        const end = (/** @type {number} */ code)=>{
            w.put(0xbf, ...u32(code)); //                mov edi, code
            w.exit();
        };
        const ask = (/** @type {number | string} */ place, /** @type {number} */ into)=>{
            w.call('VirtualQuery', [typeof place === 'number' ? place : at(place),
                at('information'), INFORMATION]);
            const words = into < 0 ? 0 : INFORMATION;
            for (let offset = 0; offset < words; offset += 4)
            {
                w.copy('information', offset, 'one');
                w.load('one');
                w.keep('before', into * INFORMATION + offset);
            }
        };
        // Each page of the image that is written at all is, before the first question: a page is
        // another run's once it is.
        WORDS.forEach(name=>w.store(name, 0, 0));
        for (const { address, size, from, length, closed, protect } of blocks)
        {
            w.call('VirtualAlloc', [address, size, RESERVE, READWRITE]);
            w.call('VirtualAlloc', [address + from, length, COMMIT, READWRITE]);
            w.test();
            w.jump('jz', 'refused');
            fromStart(w);
            each(w, `block${address}`, PAGE, length);
            w.call('VirtualProtect', [address + from, closed, protect, at('old')]);
        }
        w.call('VirtualAlloc', [0, BIG, BOTH, READWRITE]);
        w.keep('big');
        w.test();
        w.jump('jz', 'refused');
        fromStart(w);
        each(w, 'large', FRAME, BIG);
        asked.forEach(ask);
        w.call('CreateThread', [0, 0, at('ThreadRoutine'), 0, 0, 0]);
        w.keep('thread');
        w.store('laps', 0, LAPS);
        w.label('lap');
        asked.forEach((place, index)=>{
            ask(place, -1);
            for (let offset = 0; offset < INFORMATION; offset += 4)
            {
                w.copy('before', index * INFORMATION + offset, 'one');
                w.copy('information', offset, 'other');
                w.compareWords('one', 'other');
                w.jump('jnz', `said${index}`);
            }
        });
        w.load('cursor');
        w.put(0x89, 0xc6); //                            mov esi, eax
        w.load('big');
        w.put(0x01, 0xf0); //                            add eax, esi
        fromStart(w);
        each(w, 'kept', FRAME, STEP, 'bytes');
        w.add('cursor', STEP);
        w.compare('cursor', 0, BIG);
        w.jump('jnz', 'on');
        w.store('cursor', 0, 0);
        w.label('on');
        w.add('laps', -1);
        w.jump('jnz', 'lap');
        w.store('stop', 0, 1);
        w.call('WaitForSingleObject', [held('thread'), 0xffffffff]);
        for (const { address, from, length, closed } of blocks)
        {
            w.call('VirtualProtect', [address + from, closed, READWRITE, at('old')]);
            w.put(0xb8, ...u32(address + from)); //      mov eax, address
            fromStart(w);
            each(w, `stays${address}`, PAGE, length, 'bytes');
        }
        end(RIGHT);
        asked.forEach((_, index)=>{
            w.label(`said${index}`);
            end(SAID + index);
        });
        w.label('bytes');
        end(BYTES);
        w.label('refused');
        end(REFUSED);
    });
}

for (const executors of [1, 2])
{
    for (const seed of [1, 2, 3, 4])
    {
        test(`what VirtualQuery says of memory nobody changed stays, seed ${seed}, executors: ${
            executors}`, { timeout: 120_000 }, async()=>{
            const quota = 4 * RAM;
            const disk = fakeOpfs({ quota });
            const storage = Object.getOwnPropertyDescriptor(navigator, 'storage');
            Object.defineProperty(navigator, 'storage', { configurable: true, value: {
                estimate: async()=>({ quota, usage: disk.used() }) } });
            try
            {
                const app = await createApp({ executable: program(seed),
                    imagePath: 'C:\\App\\steady.exe', memorySize: RAM, machineMemory: 2 * RAM,
                    cpu: { cores: executors, eager: true }, pageFile: { root: disk.root } });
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
