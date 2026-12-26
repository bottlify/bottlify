/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Threads' stacks and the heap share a program's low addresses (`spaceAbove`): every thread
 * writes the whole of the stack it asked for, in the pool and past it, all alive at once, and
 * the heap begins low enough for a bottle of 512 MiB to hold 300 MiB in places of their own.
 * Memory past those places is walked by translated code all the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const MIB = 2 ** 20;
/** @param {number} value @returns {number[]} */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];
/** CreateThread's flag: the size is the reserve. */
const RESERVATION = 0x10000;
const NO_THREAD = 99;

/**
 * A program that starts `count` threads asking for `asked` bytes (0: what its header says),
 * each writing `deep` bytes down a word a page and then waiting, and exits with how many did.
 *
 * @param {{ count: number, asked: number, deep: number, reserve?: number }} how
 */
const threads = ({ count, asked, deep, reserve })=>{
    const ENTRY = 0x100;
    const file = buildExe({ codeSize: 0x1000, data: { done: [0, 0, 0, 0] },
        imports: { 'KERNEL32.dll': ['CreateThread', 'Sleep', 'ExitProcess'] },
        code: ({ iat, at, code })=>{
            const call = (/** @type {string} */ name)=>[0xff, 0x15, ...u32(iat(name))];
            const exit = [0x6a, NO_THREAD, ...call('ExitProcess')];
            const make = [0x6a, 0, 0x68, ...u32(asked ? RESERVATION : 0), 0x6a, 0,
                0x68, ...u32(code(ENTRY)), 0x68, ...u32(asked), 0x6a, 0, ...call('CreateThread'),
                0x85, 0xc0, 0x75, exit.length, ...exit, 0x4e]; // test eax; jnz +; exit; dec esi
            // W: Sleep(1); cmp [done], count; jne W
            const wait = [0x6a, 1, ...call('Sleep'), 0x81, 0x3d, ...u32(at('done')), ...u32(count)];
            const main = [0xbe, ...u32(count), ...make, 0x75, -(make.length + 2) & 0xff,
                ...wait, 0x75, -(wait.length + 2) & 0xff,
                0xff, 0x35, ...u32(at('done')), ...call('ExitProcess')];
            assert.ok(main.length <= ENTRY);
            const sleep = [0x6a, 0xff, ...call('Sleep')];
            return [...main, ...new Array(ENTRY - main.length).fill(0x90),
                // mov ecx, pages; mov eax, esp; L: sub eax, 4096; mov [eax], ecx; dec ecx; jnz L
                0xb9, ...u32(deep / 4096), 0x89, 0xe0,
                0x2d, ...u32(4096), 0x89, 0x08, 0x49, 0x75, 0xf6,
                0xf0, 0xff, 0x05, ...u32(at('done')), //        lock inc [done]
                ...sleep, 0xeb, -(sleep.length + 2) & 0xff];
        } });
    if (reserve !== undefined)
    {
        const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
        view.setUint32(view.getUint32(0x3c, true) + 24 + 72, reserve, true);
    }
    return file;
};

for (const { name, lent, ...how } of /** @type {{ name: string, count: number, asked: number,
    reserve?: number, lent: number }[]} */ ([
        { name: 'one of 16 MiB, the pool empty', count: 1, asked: 16 * MIB, lent: 0 },
        { name: 'three of 16 MiB, the pool full', count: 3, asked: 16 * MIB, lent: 2 },
        { name: 'four of 4 MiB, the pool empty', count: 4, asked: 4 * MIB, lent: 0 },
        { name: 'nine of 4 MiB, the pool full', count: 9, asked: 4 * MIB, lent: 5 },
        { name: 'nine of the header\'s 4 MiB', count: 9, asked: 0, reserve: 4 * MIB, lent: 5 },
        { name: 'twenty of the least, a MiB', count: 20, asked: 0, reserve: 0x10000, lent: 4 },
    ]))
{
    test(`threads have the whole of the stacks they asked for: ${name}`, async t=>{
        const size = how.asked || Math.max(how.reserve ?? 0, MIB);
        const app = await createApp({ memorySize: 512 * MIB, pageFile: false,
            executable: threads({ ...how, deep: size - 0x4000 }) });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 60_000 }), how.count);
        const kernel = app.diagnostics().find((/** @type {any} */ one)=>one.name === 'kernel');
        assert.equal(kernel?.metrics.stacksLent, lent, 'taken past the pool');
    });
}

test('300 MiB of a program in a bottle of 512 lie in places of their own', async t=>{
    const executable = buildExe({ codeSize: 0x200,
        imports: { 'KERNEL32.dll': ['VirtualAlloc', 'ExitProcess'] },
        code: ({ iat })=>{
            const ask = [0x6a, 4, 0x68, ...u32(0x3000), 0x68, ...u32(MIB), 0x6a, 0,
                0xff, 0x15, ...u32(iat('VirtualAlloc')), 0x85, 0xc0, 0x74, 3, 0x4e];
            // mov esi, 300; L: VirtualAlloc a MiB; test eax; jz end; dec esi; jnz L; end: esi left
            return [0xbe, ...u32(300), ...ask, 0x75, -(ask.length + 2) & 0xff,
                0x56, 0xff, 0x15, ...u32(iat('ExitProcess'))];
        } });
    const app = await createApp({ executable, memorySize: 512 * MIB, pageFile: false });
    t.after(()=>app.dispose());
    assert.equal(await app.run({ timeoutMs: 60_000 }), 0, 'every block given');
    const { frameRuns } = (await app.debug.tables())
        .find((/** @type {any} */ one)=>one.name === 'cpu').metrics.cork;
    assert.ok(frameRuns.mapped > 4800, `${frameRuns.mapped} frames`);
    const elsewhere = frameRuns.mapped - frameRuns.home;
    assert.ok(elsewhere < 48, `${elsewhere} frames of ${frameRuns.mapped} away from home`);
});

for (const { TOP, past } of [{ TOP: 0x19000000, past: 0 }, { TOP: 0x1d000000, past: 256 }])
{
    test(`a loop over all a program has up to 0x${TOP.toString(16)} in 512 MiB, ${past} frames`
        + ' of it past its places, is never forced on by the interpreter', async t=>{
        const TURNS = 40;
        const executable = buildExe({ codeSize: 0x200,
            imports: { 'KERNEL32.dll': ['VirtualAlloc', 'ExitProcess'] },
            code: ({ iat })=>{
                const ask = [0x6a, 4, 0x68, ...u32(0x3000), 0x68, ...u32(MIB), 0x6a, 0,
                    0xff, 0x15, ...u32(iat('VirtualAlloc')), 0x85, 0xc0, 0x74, 7, //  test; jz walk
                    0x3d, ...u32(TOP - MIB)]; //                    cmp eax, the last MiB below it
                // L: mov al, [edx]; add al, [edx + 1]; mov [edx + 2], al; add edx, 64;
                // cmp edx, TOP; jb L
                const walk = [0x8a, 0x02, 0x02, 0x42, 1, 0x88, 0x42, 2, 0x83, 0xc2, 64,
                    0x81, 0xfa, ...u32(TOP)];
                const turn = [0xba, ...u32(TOP - 0x10000000), ...walk,
                    0x72, -(walk.length + 2) & 0xff];
                return [...ask, 0x72, -(ask.length + 2) & 0xff, 0x89, 0xc7, 0xbe, ...u32(TURNS),
                    ...turn, 0x4e, 0x75, -(turn.length + 3) & 0xff, // dec esi; jnz the walk
                    0x57, 0xff, 0x15, ...u32(iat('ExitProcess'))];
            } });
        const app = await createApp({ executable, memorySize: 512 * MIB, pageFile: false });
        t.after(()=>app.dispose());
        const last = await app.run({ timeoutMs: 100_000 }) >>> 0;
        assert.ok(last >= TOP - MIB && last < TOP + MIB,
            `the last block at 0x${last.toString(16)}`);
        const { cork } = (await app.debug.tables())
            .find((/** @type {any} */ one)=>one.name === 'cpu').metrics;
        const elsewhere = cork.frameRuns.mapped - cork.frameRuns.home;
        t.diagnostic(`${elsewhere} frames away from home, ${cork.forcedSteps} steps forced,`
            + ` ${cork.untranslatedBy.held} left held, ${cork.tabled} regions by the table`);
        assert.ok(elsewhere >= past && elsewhere < past + 64, `${elsewhere} frames away from home`);
        assert.ok(cork.forcedSteps < 100, `${cork.forcedSteps} steps forced`);
    });
}
