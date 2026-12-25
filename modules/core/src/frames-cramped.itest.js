/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of a process's frames going to the page file: one seeded program in a bottle with room
 * for all of it and in one without, and what it observes is the same. Its threads read and write
 * words all over its memory, each a word of its own in a line they share; then the main thread
 * copies across frames, a file is written from the memory and read into it by the host, and a sum
 * of all it read is its exit code.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp, flatBytesOf } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';
import { ownLosses } from './layers/cpu/testing.fixture.js';

const MiB = 1 << 20;
const BLOCK = 16 * MiB;
const REFUSED = 0xdead;

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

/**
 * Code with its jumps by name: `['jb', 'again']` is a near jump to the label `{ at: 'again' }`.
 *
 * @typedef {number[] | [string, string] | { at: string }} Piece
 * @param {Piece[]} pieces
 */
function assembled(pieces){
    /** @type {Record<string, number[]>} */
    const jumps = { jb: [0x0f, 0x82], jz: [0x0f, 0x84], jnz: [0x0f, 0x85] };
    const jump = (/** @type {Piece} */ piece)=>Array.isArray(piece) && typeof piece[0] === 'string';
    /** @type {Record<string, number>} */
    const labels = {};
    let length = 0;
    for (const piece of pieces)
    {
        if ('at' in piece && !Array.isArray(piece))
        {
            labels[piece.at] = length;
        }
        length += !Array.isArray(piece) ? 0 : jump(piece) ? 6 : piece.length;
    }
    /** @type {number[]} */
    const out = [];
    for (const piece of pieces)
    {
        if (jump(piece))
        {
            const [name, label] = /** @type {[string, string]} */ (piece);
            out.push(...jumps[name], ...u32(labels[label] - out.length - 6));
        }
        else if (Array.isArray(piece))
        {
            out.push(.../** @type {number[]} */ (piece));
        }
    }
    return { code: out, labels };
}

/** The next number of the sequence esi holds. */
const NEXT = [0x69, 0xf6, ...u32(1664525), 0x81, 0xc6, ...u32(1013904223)];

/** @param {{ blocks: number, threads: number, seed: number, steps: number }} how */
const program = ({ blocks, threads, seed, steps })=>buildExe({
    imports: { 'KERNEL32.dll': ['GetProcessHeap', 'HeapAlloc', 'CreateThread',
        'WaitForSingleObject', 'GetExitCodeThread', 'CreateFileA', 'WriteFile', 'ReadFile',
        'SetFilePointer', 'ExitProcess'] },
    data: { blocks: new Array(4 * blocks).fill(0), threads: new Array(4 * threads).fill(0),
        word: u32(0), left: u32(0), sum: u32(0), heap: u32(0),
        name: [...'C:\\\\App\\\\frames.bin'].map(one=>one.charCodeAt(0)).concat(0) },
    codeSize: 0x400,
    code: ({ iat, at, code: placed })=>{
        const call = (/** @type {string} */ name)=>[0xff, 0x15, ...u32(iat(name))];
        /** eax = a place in the memory, from esi: a frame of any block, a line of it. */
        const place = (/** @type {number[]} */ within)=>[
            0x89, 0xf0, 0xb9, ...u32(blocks * BLOCK / 0x10000), 0xf7, 0xe1, ...within,
            0x89, 0xd0, 0xc1, 0xe8, 8, 0x8b, 0x04, 0x85, ...u32(at('blocks')),
            0x0f, 0xb6, 0xd2, 0xc1, 0xe2, 16, 0x01, 0xd0,
            0x89, 0xf2, 0xc1, 0xea, 4, 0x81, 0xe2, ...u32(0xfff0), 0x01, 0xd0];
        /** An even frame, so what runs over its end is in the block still. */
        const even = [0x80, 0xe2, 0xfe];
        const pieces = /** @type {Piece[]} */ ([
            call('GetProcessHeap'), [0xa3, ...u32(at('heap')), 0x31, 0xdb],
            { at: 'block' },
            [0x68, ...u32(BLOCK), 0x6a, 8, 0xff, 0x35, ...u32(at('heap')), ...call('HeapAlloc'),
                0x85, 0xc0], ['jz', 'refused'],
            [0x89, 0x04, 0x9d, ...u32(at('blocks')), 0x43, 0x81, 0xfb, ...u32(blocks)],
            ['jb', 'block'],
            [0x31, 0xdb],
            { at: 'start' },
            [0x6a, 0, 0x6a, 0, 0x53, 0x68, 0, 0, 0, 0, 0x6a, 0, 0x6a, 0, ...call('CreateThread'),
                0x89, 0x04, 0x9d, ...u32(at('threads')), 0x43, 0x81, 0xfb, ...u32(threads)],
            ['jb', 'start'],
            [0x31, 0xdb, 0x31, 0xff],
            { at: 'join' },
            [0x6a, 0xff, 0xff, 0x34, 0x9d, ...u32(at('threads')), ...call('WaitForSingleObject'),
                0x68, ...u32(at('word')), 0xff, 0x34, 0x9d, ...u32(at('threads')),
                ...call('GetExitCodeThread'), 0xc1, 0xc7, 5, 0x33, 0x3d, ...u32(at('word')),
                0x43, 0x81, 0xfb, ...u32(threads)],
            ['jb', 'join'],
            [0x89, 0x3d, ...u32(at('sum')), 0xbe, ...u32(seed ^ 0x5bd1e995),
                0xc7, 0x05, ...u32(at('left')), ...u32(steps >> 5)],
            // 32 KiB from one place to another, over the frames' ends.
            { at: 'copy' },
            [...NEXT, ...place(even), 0x89, 0xc3, ...NEXT, ...place(even), 0x89, 0xc7,
                0x56, 0x89, 0xde, 0xb9, ...u32(0x2000), 0xfc, 0xf3, 0xa5, 0x5e,
                0xff, 0x0d, ...u32(at('left'))],
            ['jnz', 'copy'],
            // Four megabytes to a file and into another block, by the host.
            [0x6a, 0, 0x68, ...u32(0x80), 0x6a, 2, 0x6a, 0, 0x6a, 0, 0x68, ...u32(0xc0000000),
                0x68, ...u32(at('name')), ...call('CreateFileA'), 0x89, 0xc3,
                0x6a, 0, 0x68, ...u32(at('word')), 0x68, ...u32(4 * MiB),
                0xff, 0x35, ...u32(at('blocks')), 0x53, ...call('WriteFile'),
                0x6a, 0, 0x6a, 0, 0x6a, 0, 0x53, ...call('SetFilePointer'),
                0x6a, 0, 0x68, ...u32(at('word')), 0x68, ...u32(4 * MiB),
                0xa1, ...u32(at('blocks') + 4 * (blocks - 1)), 0x05, ...u32(0x1234), 0x50, 0x53,
                ...call('ReadFile'), 0x31, 0xdb, 0x8b, 0x3d, ...u32(at('sum'))],
            { at: 'sum' },
            [0x8b, 0x04, 0x9d, ...u32(at('blocks')), 0x31, 0xc9],
            { at: 'word' },
            [0xc1, 0xc7, 5, 0x33, 0x3c, 0x08, 0x81, 0xc1, ...u32(0x1010),
                0x81, 0xf9, ...u32(BLOCK)],
            ['jb', 'word'],
            [0x43, 0x81, 0xfb, ...u32(blocks)], ['jb', 'sum'],
            [0x57, ...call('ExitProcess')],
            { at: 'refused' },
            [0x68, ...u32(REFUSED), ...call('ExitProcess')],
            // A thread, given its number: `steps` words read, each into its sum, and written.
            { at: 'thread' },
            [0x53, 0x56, 0x57, 0x55, 0x8b, 0x5c, 0x24, 20, 0x69, 0xf3, ...u32(0x9e3779b1),
                0x81, 0xc6, ...u32(seed), 0x31, 0xff, 0xbd, ...u32(steps)],
            { at: 'step' },
            [...NEXT, ...place([]), 0x8d, 0x04, 0x98, 0x8b, 0x08, 0xc1, 0xc7, 5, 0x31, 0xcf,
                0x01, 0xf1, 0x89, 0x08, 0x4d],
            ['jnz', 'step'],
            [0x89, 0xf8, 0x5d, 0x5f, 0x5e, 0x5b, 0xc2, 4, 0],
        ]);
        const { labels } = assembled(pieces);
        // The one address of the code in it: the thread's, handed to CreateThread.
        const start = /** @type {number[]} */ (pieces[pieces.findIndex(one=>
            'at' in one && one.at === 'start') + 1]);
        start.splice(6, 4, ...u32(placed(labels.thread)));
        return assembled(pieces).code;
    },
});

/**
 * The program in a bottle of `ram` bytes: its answer, what was lost, and its frames' figures.
 *
 * @param {Uint8Array} executable
 * @param {{ ram: number, cores: number, quota?: number }} how  `quota`: what the disk takes
 */
async function run(executable, { ram, cores, quota = 4 * ram }){
    // The quota is what says how large the page file is; Node has no storage manager of its own.
    const disk = fakeOpfs({ quota });
    const storage = Object.getOwnPropertyDescriptor(navigator, 'storage');
    Object.defineProperty(navigator, 'storage', { configurable: true, value: {
        estimate: async()=>({ quota: 4 * ram, usage: disk.used() }) } });
    try
    {
        const app = await createApp({ executable, imagePath: 'C:\\App\\frames.exe',
            memorySize: ram, machineMemory: 2 * ram, cpu: { cores },
            pageFile: { root: disk.root } });
        try
        {
            /** @type {string[]} */
            const losses = [];
            app.on('loss', (/** @type {any} */ event)=>
                losses.push(`${event.api}: ${event.detail}`));
            const code = await app.run({ timeoutMs: 100_000 }).catch(
                (/** @type {Error} */ error)=>{ throw Object.assign(error, { losses }); }) >>> 0;
            const { metrics } = (await app.debug.tables()).find((/** @type {any} */ table)=>
                table.name === 'cpu');
            return { code, losses, frames: metrics.cork.frameBacking };
        }
        finally
        {
            await app.dispose();
        }
    }
    finally
    {
        if (storage)
        {
            Object.defineProperty(navigator, 'storage', storage);
        }
        else
        {
            Reflect.deleteProperty(navigator, 'storage');
        }
    }
}

for (const { how, blocks, roomy, cramped, cores } of [
    { how: 'through the frame table', blocks: 7, roomy: 512, cramped: 128, cores: 1 },
    { how: 'through the frame table', blocks: 7, roomy: 512, cramped: 128, cores: 3 },
    { how: 'in the one run of a flat process', blocks: 36, roomy: 1024, cramped: 640, cores: 1 },
    { how: 'in the one run of a flat process', blocks: 29, roomy: 1024, cramped: 512, cores: 1 },
])
{
    test(`a program observes the same in a bottle short of memory, ${how}, on ${cores} executor(s)`,
        { timeout: 60_000 }, async()=>{
            const executable = program({ blocks, threads: 3, seed: blocks, steps: 6000 });
            assert.equal(flatBytesOf(cramped * MiB) > 0, how.includes('flat'));
            const whole = await run(executable, { ram: roomy * MiB, cores });
            const short = await run(executable, { ram: cramped * MiB, cores });
            assert.equal(whole.frames.evictions, 0, 'room for all of it');
            assert.ok(short.frames.evictions > 0 && short.frames.pagesIn > 0, 'and not');
            assert.deepEqual([ownLosses(whole.losses), ownLosses(short.losses)], [[], []]);
            assert.notEqual(whole.code, REFUSED);
            assert.equal(short.code, whole.code);
        });
}

test('a disk that takes no more ends the program or its block, said, never the wait', {
    timeout: 60_000 }, async()=>{
    const executable = program({ blocks: 8, threads: 3, seed: 5, steps: 6000 });
    // Less than the frames out at once, a slot each: 40 MiB, too few for packs, hold them all.
    for (const quota of [4 * MiB, 12 * MiB])
    {
        const said = await run(executable, { ram: 128 * MiB, cores: 1, quota }).then(
            ({ code, losses })=>(code === REFUSED ? 'a block refused'
                : ownLosses(losses).join('; ')),
            // A page of its own that cannot come back is the fault it ends by, said as lost.
            (/** @type {Error & { losses: string[] }} */ { losses })=>
                ownLosses(losses).join('; '));
        assert.match(said, /block refused|no page|brought back/, `${quota / MiB} MiB: ${said}`);
    }
});
