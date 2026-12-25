/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A page held for a reader takes no store a program put after the hold: another executor
 * waits for a word set once the page is held, then stores into it. A test of the page moved
 * ahead of the wait, out of the loop or to the region's entry, would let the store land under
 * the reader. A store that nothing puts after the hold may land in it, as one beside the call
 * that copies the bytes does on Windows, so none is asked for here.
 *
 * The page lies where the space's one run has a home for it, or past the last home, where code
 * made for the run leaves it to the interpreters; or the space has no run, and all is found by
 * the frame table, as a 64-bit one's is.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';
import { keptIn } from './kept-frame.fixture.js';

const RAM = 64 << 20;
const CODE = 0x50000;
/** The page's places: a home of the run's, and past the last of a RAM of 64 MiB. */
const [HOME, FAR] = [0x1001000, 0x20001000];
/** @type {[string, 32 | 64, object, number][]} */
const PLACES = [['by the table', 32, {}, HOME], ['by the table, far', 32, {}, FAR],
    ['in one run', 32, { window: 2 ** 31 }, HOME],
    ['past the homes of one run', 32, { window: 2 ** 31 }, FAR],
    ['by the table', 64, {}, HOME], ['by the table, far', 64, {}, FAR]];
const WORD = 0x1010000;
const HOLDS = 5000;

/**
 * L: cmp dword [ebx], 0; je L; inc edx; `stores`; mov dword [ebx], 0; jmp L - the same
 * bytes in long mode, about rbx.
 *
 * @param {number[]} stores
 */
const program = stores=>(/** @type {number} */ data)=>{
    const loop = [0x83, 0x3b, 0x00, 0x74, 0xfb, 0xff, 0xc2, ...stores, 0xc7, 0x03, 0, 0, 0, 0];
    const back = -(loop.length + 5);
    // xor esi, esi; mov edi, data; mov ebx, WORD; xor edx, edx; xor ecx, ecx
    return Uint8Array.of(0x31, 0xf6, 0xbf, 0, 0x10, 0, data >>> 24, 0xbb, 0, 0, 1, 1,
        0x31, 0xd2, 0x31, 0xc9, ...loop, 0xe9, back & 0xff, back >> 8 & 0xff, 0xff, 0xff);
};
const PROGRAMS = {
    // mov [edi], edx; mov [edi + 4], edx; mov [edi + 64], edx
    'dwords about one register': program([0x89, 0x17, 0x89, 0x57, 4, 0x89, 0x57, 64]),
    // eight times mov [edi + ecx * 4], edx; inc ecx, then and ecx, 0x1ff
    'a stream': program([...Array(8).fill([0x89, 0x14, 0x8f, 0xff, 0xc1]).flat(),
        0x81, 0xe1, 0xff, 0x01, 0, 0]),
    // mov eax, edx; push edi; mov ecx, 256; rep stosd; pop edi
    'a string': program([0x89, 0xd0, 0x57, 0xb9, 0, 1, 0, 0, 0xf3, 0xab, 0x5f]),
    // movd xmm0, edx; movdqa [edi], xmm0; movdqa [edi + 16], xmm0
    'sixteen bytes': program([0x66, 0x0f, 0x6e, 0xc2, 0x66, 0x0f, 0x7f, 0x07,
        0x66, 0x0f, 0x7f, 0x47, 16]),
    // movd xmm0, edx; pshufd xmm0, xmm0, 0; movdqu [edi - 8], xmm0: half of it in the page before
    'sixteen bytes over the edge': program([0x66, 0x0f, 0x6e, 0xc2, 0x66, 0x0f, 0x70, 0xc0, 0,
        0xf3, 0x0f, 0x7f, 0x47, 0xf8]),
    // push edi; push esi; mov [ebx + 64], edx; lea esi, [ebx + 64]; mov ecx, 1; rep movsd;
    // pop esi; pop edi
    'a string moved': program([0x57, 0x56, 0x89, 0x53, 64, 0x8d, 0x73, 64, 0xb9, 1, 0, 0, 0,
        0xf3, 0xa5, 0x5e, 0x5f]),
};

for (const [place, bits, window, data] of PLACES)
{
    for (const [tier, name] of ['translated', 'wasm', 'JavaScript'].flatMap(each=>
        Object.keys(PROGRAMS).map(one=>[each, one])))
    {
        test(`${name} stored after a hold wait for its end, ${tier}, ${bits} bits, ${place}`,
            async()=>{
                const wide = bits === 64 ? { bits, space: 2 ** 34 } : { space: 2 ** 31 };
                await engine.loadInterpreter();
                const run = await createMemory({ memory: { hot: RAM, limit: 2 * RAM, ...window },
                    threads: 8 });
                const config = { ...wide, memorySize: RAM, trapPort: 0x1234,
                    entryVector: 0x7000, initialStack: 0x300000, executors: 2,
                    cork: { hashSlots: 1 << 16, sliceMs: Infinity,
                        ...tier === 'JavaScript' ? { wasmInterpreter: false }
                            : { wasmInterpreterAfter: 0 } } };
                const kept = new SharedArrayBuffer(0x10000);
                /** @type {any} */
                const host = createCorkHost({ ...config, engine, memoryBudget: testAccount(), run,
                    pageFile: keptIn(kept) });
                // The page last: a far one before them took a home of theirs, left later.
                for (const from of [CODE, WORD, 0x2f0000, data])
                {
                    host.back(from & ~0xffff, (from & ~0xffff) + 0x10000);
                }
                host.writePhysical(CODE, PROGRAMS[/** @type {keyof typeof PROGRAMS} */ (name)](data));
                const words = new Int32Array(run.memory.buffer);
                const placeOf = (/** @type {number} */ address)=>
                    host.ramView().byteOffset + host.placed(address) >>> 2;
                const [page, word] = [placeOf(data), placeOf(WORD)];
                const stop = new SharedArrayBuffer(4);
                const worker = new Worker(new URL('./page-races.fixture.js', import.meta.url));
                /** @type {any} */
                let ended = null;
                const ends = new Promise((resolve, reject)=>{
                    worker.on('message', said=>{
                        ended = said === 'ready' ? null : said;
                        resolve(said);
                    });
                    worker.on('error', reject);
                });
                try
                {
                    await run.attach(worker, { extra: { stop, kept, tier, code: CODE,
                        engineUrl: new URL('../../../../../cork/src/index.js', import.meta.url).href,
                        config: { ...config, executor: 1, ...host.makeRoomFor(1) } } });
                    assert.equal(await ends, 'ready');
                    let landed = 0;
                    for (let k = 0; k < HOLDS; k++)
                    {
                        assert.equal(host.holdPages(data, 4096, true), true);
                        const before = words.slice(page, page + 1024);
                        Atomics.store(words, word, 1);
                        // Held for a while longer at some, so that the store meets the hold at any
                        // step of its own.
                        for (let turn = k % 7 * 300; turn > 0; turn--)
                        {
                            Atomics.load(words, word);
                        }
                        const after = words.subarray(page, page + 1024);
                        landed += before.some((value, at)=>value !== after[at]) ? 1 : 0;
                        host.holdPages(data, 4096, false);
                        // The program stored and took the word back.
                        const until = performance.now() + 20_000;
                        while (Atomics.load(words, word) !== 0)
                        {
                            assert.ok(performance.now() < until, `store ${k} never came`);
                        }
                    }
                    assert.equal(landed, 0, `of ${HOLDS} stores, in the page while it was held`);
                    assert.equal(Math.max(...words.subarray(page, page + 1024)), HOLDS,
                        'and each was made after');
                    assert.equal(ended, null, 'no fault ended it');
                }
                finally
                {
                    Atomics.store(new Int32Array(stop), 0, 1);
                    await worker.terminate();
                    run.close();
                }
            });
    }
}
