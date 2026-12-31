/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program given more than its RAM, the rest in the page file, as `GlobalMemoryStatusEx` tells it
 * (`roadmap/decisions.md` A0): it finds in its memory what it wrote, on one executor and on two;
 * and where the disk has no room it is refused, as a Windows at its commit limit refuses it, with
 * what it was given before whole.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { NO_HEAP, heapProgram } from '../../../tools/fixtures/heap-program.mjs';

const MIB = 2 ** 20;
/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

/**
 * @param {Uint8Array} executable
 * @param {{ ram: number, resident?: number, cores?: number, says?: number, takes?: number }} how
 *     in MiB: the RAM, how much of it in memory, what the disk says it has and what it takes
 */
async function run(executable, { ram, resident, cores = 1, says = 4096, takes = says }){
    const disk = fakeOpfs({ quota: takes * MIB });
    const storage = Object.getOwnPropertyDescriptor(navigator, 'storage');
    Object.defineProperty(navigator, 'storage', { configurable: true, value: {
        estimate: async()=>({ quota: says * MIB, usage: disk.used() }) } });
    try
    {
        const app = await createApp({ executable, memorySize: ram * MIB, cpu: { cores },
            ...resident === undefined ? {} : { residentMemory: resident * MIB },
            pageFile: { root: disk.root } });
        try
        {
            /** @type {string[]} */
            const lost = [];
            app.on('loss', (/** @type {any} */ { api, detail })=>lost.push(`${api}: ${detail}`));
            const code = await app.run({ timeoutMs: 100_000, maxTurns: Infinity }) >>> 0;
            const { metrics } = (await app.debug.tables()).find(
                (/** @type {any} */ table)=>table.name === 'cpu');
            return { code, lost, given: metrics.guestMemory.given, frames: metrics.frames,
                standing: metrics.roomWaits.standing };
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
}

for (const [heap, ram] of [[260, 256], [330, 256], [500, 256], [700, 512]])
{
    const program = heapProgram({ heap: heap * MIB, stretch: 32768, repeats: 1, passes: 2,
        scattered: true });
    for (const cores of [1, 2])
    {
        test(`a program of ${heap} MiB in a bottle of ${ram} finds what it wrote, on ${cores}`
            + ' executor(s)', { timeout: 120_000 }, async()=>{
            const roomy = await run(program, { ram: 2048 });
            assert.notEqual(roomy.code, NO_HEAP);
            assert.equal(roomy.frames.pagesIn, 0);
            const short = await run(program, { ram, cores });
            assert.equal(short.code, roomy.code);
            assert.ok(short.given > ram * MIB && short.frames.pagesIn > 0, `${short.given} given`);
            assert.deepEqual(short.lost, []);
        });
    }
}

/** A program that answers what `GlobalMemoryStatus` says of the machine: the RAM in MiB, and the
 * RAM with the page file in the upper half. */
const asks = buildExe({
    imports: { 'KERNEL32.dll': ['GlobalMemoryStatus', 'ExitProcess'] },
    data: { status: new Array(32).fill(0) },
    code: ({ iat, at })=>[0x68, ...u32(at('status')), 0xff, 0x15, ...u32(iat('GlobalMemoryStatus')),
        0xa1, ...u32(at('status') + 16), 0xc1, 0xe8, 20, 0xc1, 0xe0, 16, // its commit limit
        0x8b, 0x0d, ...u32(at('status') + 8), 0xc1, 0xe9, 20, 0x09, 0xc8, // or the RAM
        0x50, 0xff, 0x15, ...u32(iat('ExitProcess'))],
});

test('a program is told its RAM though less of it lies in memory, and no more than the disk holds',
    async()=>{
        const said = async(/** @type {any} */ how)=>{
            const { code } = await run(asks, how);
            return [code & 0xffff, code >>> 16];
        };
        assert.deepEqual(await said({ ram: 512 }), [512, 1536]);
        assert.deepEqual(await said({ ram: 512, resident: 256 }), [512, 1536]);
        assert.deepEqual(await said({ ram: 512, resident: 1024 }), [512, 1536], 'the RAM at most');
        assert.deepEqual(await said({ ram: 512, resident: 256, says: 256 }), [512, 640]);
    });

test('a program within its RAM and past what lies in memory finds what it wrote',
    { timeout: 120_000 },
    async()=>{
        const program = heapProgram({ heap: 330 * MIB, stretch: 32768, repeats: 1, passes: 2,
            scattered: true });
        const roomy = await run(program, { ram: 1024 });
        assert.equal(roomy.frames.pagesIn, 0);
        const short = await run(program, { ram: 1024, resident: 256 });
        assert.equal(short.code, roomy.code);
        assert.ok(short.frames.pagesIn > 0);
        // Each read and write of the page file by this thread was timed, none in a roomy run.
        const of = (/** @type {number[]} */ standing, /** @type {number} */ kind)=>standing
            .reduce((sum, value, at)=>sum + (at % 9 === kind * 3 ? value : 0), 0);
        assert.deepEqual([of(short.standing, 1), of(short.standing, 2) > 0],
            [short.frames.pagesIn, true]);
        assert.equal(of(roomy.standing, 1) + of(roomy.standing, 2), 0);
        assert.deepEqual(short.lost, []);
    });

/** Blocks of a MiB a program asks for at the most, and what it answers where one went bad. */
const BLOCKS = 600;
const SPOILT = 0xbad0000;

/** A program that takes blocks of a MiB and writes each until one is refused, then reads them all
 * again: how many it had. */
const taker = buildExe({
    imports: { 'KERNEL32.dll': ['VirtualAlloc', 'ExitProcess'] }, codeSize: 0x200,
    data: { blocks: new Array(BLOCKS * 4).fill(0) },
    code: ({ iat, at })=>{
        const exit = [0x50, 0xff, 0x15, ...u32(iat('ExitProcess'))];
        // eax: the block; ecx its dwords: each its place and the block's number.
        const each = (/** @type {number[]} */ body)=>[0x31, 0xc9, // xor ecx, ecx
            0x8d, 0x14, 0x0b, //                                  L: lea edx, [ebx+ecx]
            ...body, 0x81, 0xc1, ...u32(1024), //                 add ecx, 1024
            0x81, 0xf9, ...u32(MIB), 0x72, -(3 + body.length + 6 + 6 + 2) & 255]; // jb L
        const write = each([0x89, 0x14, 0x08]); // mov [eax+ecx], edx
        const bad = [0xb8, ...u32(SPOILT), ...exit];
        const read = each([0x39, 0x14, 0x08, 0x74, bad.length, ...bad]); // cmp [eax+ecx], edx; je
        const take = [0x6a, 4, 0x68, ...u32(0x3000), 0x68, ...u32(MIB), 0x6a, 0,
            0xff, 0x15, ...u32(iat('VirtualAlloc')), 0x85, 0xc0]; // test eax, eax
        const kept = [0x89, 0x04, 0x9d, ...u32(at('blocks')), ...write, 0x43, // inc ebx
            0x81, 0xfb, ...u32(BLOCKS)];
        const look = [0x8b, 0x04, 0x9d, ...u32(at('blocks')), ...read, 0x43, 0x39, 0xf3];
        return [0x31, 0xdb, // xor ebx, ebx
            ...take, 0x74, kept.length + 6, ...kept,
            0x0f, 0x82, ...u32(-(take.length + 2 + kept.length + 6)),
            0x89, 0xde, 0x31, 0xdb, // mov esi, ebx; xor ebx, ebx
            ...look, 0x0f, 0x82, ...u32(-(look.length + 6)),
            0x89, 0xf0, ...exit]; // mov eax, esi
    },
});

for (const cores of [1, 2])
{
    test(`with a disk of 64 MiB a program has its RAM and what the disk holds, then a refusal, on ${
        cores} executor(s)`, { timeout: 120_000 }, async()=>{
        const { code, lost } = await run(taker, { ram: 128, cores, says: 64 });
        // Half the disk is promised.
        assert.ok(code > 110 && code <= 160, `${code} blocks of 128 MiB and 32 promised`);
        assert.deepEqual(lost.filter(one=>/brought back|no page/.test(one)), []);
    });

    test(`a disk that took less than it said refuses the next block, those before it whole, on ${
        cores} executor(s)`, { timeout: 120_000 }, async()=>{
        const { code } = await run(taker, { ram: 128, cores, says: 2048, takes: 40 });
        assert.ok(code > 110 && code < 200, `${code} blocks of 128 MiB and a disk of 40`);
    });
}

test('with no disk the RAM is all there is', async()=>{
    const app = await createApp({ executable: taker, memorySize: 128 * MIB, pageFile: false });
    try
    {
        const code = await app.run({ timeoutMs: 60_000 });
        assert.ok(code > 90 && code <= 128, `${code} blocks`);
    }
    finally
    {
        await app.dispose();
    }
});
