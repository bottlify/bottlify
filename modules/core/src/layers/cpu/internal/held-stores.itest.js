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
const DATA = 0x1000000;
const WORD = 0x1010000;
const HOLDS = 5000;

/**
 * L: cmp dword [ebx], 0; je L; inc edx; `stores`; mov dword [ebx], 0; jmp L - the same
 * bytes in long mode, about rbx.
 *
 * @param {number[]} stores
 */
const program = stores=>{
    const loop = [0x83, 0x3b, 0x00, 0x74, 0xfb, 0xff, 0xc2, ...stores, 0xc7, 0x03, 0, 0, 0, 0];
    const back = -(loop.length + 5);
    // xor esi, esi; mov edi, DATA; mov ebx, WORD; xor edx, edx; xor ecx, ecx
    return Uint8Array.of(0x31, 0xf6, 0xbf, 0, 0, 0, 1, 0xbb, 0, 0, 1, 1, 0x31, 0xd2, 0x31, 0xc9,
        ...loop, 0xe9, back & 0xff, back >> 8 & 0xff, 0xff, 0xff);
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
};

for (const [tier, bits] of /** @type {[string, 32 | 64][]} */ ([['translated', 32], ['wasm', 32],
    ['JavaScript', 32], ['translated', 64], ['wasm', 64], ['JavaScript', 64]]))
{
    for (const [name, code] of Object.entries(PROGRAMS))
    {
        test(`${name} stored after a hold wait for its end, ${tier}, ${bits} bits`, async()=>{
            const wide = bits === 64 ? { bits, space: 2 ** 34 } : { space: 2 ** 31 };
            await engine.loadInterpreter();
            const run = await createMemory({ memory: { hot: RAM, limit: 2 * RAM }, threads: 8 });
            const config = { ...wide, memorySize: RAM, trapPort: 0x1234,
                entryVector: 0x7000, initialStack: 0x300000, executors: 2,
                cork: { hashSlots: 1 << 16, sliceMs: Infinity,
                    ...tier === 'JavaScript' ? { wasmInterpreter: false }
                        : { wasmInterpreterAfter: 0 } } };
            const kept = new SharedArrayBuffer(0x10000);
            /** @type {any} */
            const host = createCorkHost({ ...config, engine, memoryBudget: testAccount(), run,
                pageFile: keptIn(kept) });
            for (const from of [CODE, DATA, WORD, 0x2f0000])
            {
                host.back(from, from + 0x10000);
            }
            host.writePhysical(CODE, code);
            const words = new Int32Array(run.memory.buffer);
            const page = host.placed(DATA) >>> 2;
            const word = host.placed(WORD) >>> 2;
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
                    assert.equal(host.holdPages(DATA / 4096, 1, true), true);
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
                    host.holdPages(DATA / 4096, 1, false);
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
