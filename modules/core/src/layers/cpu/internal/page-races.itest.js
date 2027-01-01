/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Executors at work in one page of their process while a third thread holds it for a reader
 * and lets it go, or puts its frame out: no access is the program's fault, and what is stored
 * is there. Where the page changed between two looks at it, an access was answered a
 * violation, or, in the wasm interpreter, went to the null frame and was lost.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost, loadHostEngine } from './cork-host.js';
import { keptIn } from './kept-frame.fixture.js';

const RAM = 64 << 20;
const CODE = 0x50000;
const DATA = 0x1000000;
/** Each a hold and its end, or a frame put out: the old code failed within the first 100 000. */
const ROUNDS = 400_000;
/** What the fixture adds to its count of slices as it ends. */
const ENDED = 1 << 20;
/** A loop that fills the frame as it goes out: how many slices of it, and of how many
 * instructions. Where the frame did not wait for a slice, most runs of these saw what was lost. */
const FILLED = { wasm: { slices: 600, each: 40_000 }, translated: { slices: 80, each: 400_000 } };

// mov edi, DATA + 0x180; mov ecx, 2000; L: movdqa [edi], xmm0; dec ecx; jnz L; jmp to the first
const STORES = [0xbf, 0x80, 0x01, 0x00, 0x01, 0xb9, 0xd0, 0x07, 0, 0, 0x66, 0x0f, 0x7f, 0x07, 0x49,
    0x75, 0xf9, 0xeb, 0xed];
// xor esi, esi; mov ecx, -1; L: mov [DATA + 0x100], ecx; mov eax, [DATA + 0x100]; cmp eax, ecx;
// jne D; dec ecx; jmp L; D: mov esi, 1; hlt
const READS_BACK = [0x31, 0xf6, 0xb9, 0xff, 0xff, 0xff, 0xff, 0x89, 0x0d, 0, 1, 0, 1,
    0xa1, 0, 1, 0, 1, 0x39, 0xc8, 0x75, 0x03, 0x49, 0xeb, 0xee, 0xbe, 1, 0, 0, 0, 0xf4];

// 64 bits: mov ebx, 1; T: mov rdx, rbx; mov ecx, DATA; mov r9d, 1024; L: a turn of a C runtime's
// memset, 64 bytes in eight stores, its count taken before the last three; jnz L; each quadword
// compared with rdx, D where one is not; inc rbx; jmp T; D: mov esi, 1; hlt
const FILLS = [0xbb, 1, 0, 0, 0, 0x48, 0x89, 0xda, 0xb9, 0, 0, 0, 1, 0x41, 0xb9, 0, 4, 0, 0,
    0x48, 0x89, 0x11, 0x48, 0x89, 0x51, 8, 0x48, 0x89, 0x51, 16, 0x48, 0x83, 0xc1, 64,
    0x48, 0x89, 0x51, 0xd8, 0x48, 0x89, 0x51, 0xe0, 0x49, 0xff, 0xc9, 0x48, 0x89, 0x51, 0xe8,
    0x48, 0x89, 0x51, 0xf0, 0x48, 0x89, 0x51, 0xf8, 0x75, 0xd8,
    0xb9, 0, 0, 0, 1, 0x41, 0xb9, 0, 0x20, 0, 0,
    0x48, 0x39, 0x11, 0x75, 14, 0x48, 0x83, 0xc1, 8, 0x49, 0xff, 0xc9, 0x75, 0xf2,
    0x48, 0xff, 0xc3, 0xeb, 0xac, 0xbe, 1, 0, 0, 0, 0xf4];

/** @type {Record<string, (host: any) => void>} */
const changes = {
    'held and let go of': host=>{
        host.holdPages(DATA, 4096, true);
        host.holdPages(DATA, 4096, false);
    },
    'put out and brought back': host=>{
        host.frames().evictNow(DATA, 0x10000);
        host.frames().settle();
    },
};

/** Where the host stores and reads back itself, in the program's place. */
const WORDS = DATA + 0x100;
const PUT_OUT = 'put out and brought back';
/** @type {{ name: string, change: (host: any) => void, tier: string, code: number[],
 *     executors: number[], bits?: 32 | 64 }[]} */
const RACES = [
    ...Object.keys(changes).map(how=>({ name: how, change: changes[how], tier: 'wasm',
        code: STORES, executors: [1, 2] })),
    // One executor: the page is its own, so what it reads is what it stored.
    ...['wasm', 'JavaScript', 'translated', 'the host'].map(
        how=>({ name: PUT_OUT, change: changes[PUT_OUT],
            tier: how, code: READS_BACK, executors: [1] })),
    ...['wasm', 'translated'].map(how=>({ name: PUT_OUT, change: changes[PUT_OUT], tier: how,
        code: FILLS, executors: [1], bits: 64 }))];
for (const { name, change, tier, code, executors, bits = 32 } of RACES)
{
    test(`${code === STORES ? 'stores into' : 'what is stored in'} a page ${name} meanwhile`
        + ` ${code === STORES ? 'are no fault of the program\'s' : 'is read back'}, ${tier}${
            code === FILLS ? ', a whole frame at a time' : ''}`,
    async()=>{
        const filled = code === FILLS ? FILLED[/** @type {'wasm'} */ (tier)] : null;
        await engine.loadInterpreter();
        const run = await createMemory({ memory: { hot: RAM, limit: 2 * RAM }, threads: 8 });
        const config = { ...bits === 64 ? { bits, space: 2 ** 33 } : { space: 2 ** 31 },
            memorySize: RAM, trapPort: 0x1234, entryVector: 0x7000,
            initialStack: 0x300000, executors: 3,
            cork: { hashSlots: 1 << 16, sliceMs: Infinity,
                ...tier === 'JavaScript' ? { wasmInterpreter: false }
                    : {} } };
        const kept = new SharedArrayBuffer(0x10000);
        const host = createCorkHost({ ...config, engine, memoryBudget: testAccount(), run,
            pageFile: keptIn(kept) });
        const stop = new SharedArrayBuffer(filled ? 8 : 4);
        /** @type {Worker[]} */
        const workers = [];
        /** @param {Worker} worker @returns {Promise<any>} */
        const heard = worker=>new Promise((resolve, reject)=>{
            worker.once('message', resolve);
            worker.once('error', reject);
        });
        try
        {
            host.back(CODE, CODE + 0x10000);
            host.back(DATA, DATA + 0x10000);
            // Another page of the frame closed: every access to the frame is a tested one.
            bits === 32 && host.pageAccess(DATA + 0x8000, 4096, false);
            host.writePhysical(CODE, Uint8Array.from(code));
            host.frames()?.pin(CODE, 0x10000);
            for (const executor of executors)
            {
                const worker = new Worker(new URL('./page-races.fixture.js', import.meta.url));
                workers.push(worker);
                const ready = heard(worker);
                await run.attach(worker, { extra: { stop, kept, tier, code: CODE, words: WORDS,
                    slice: filled?.each ?? 2000,
                    engineUrl: new URL('../../../../../cork/src/index.js', import.meta.url).href,
                    config: { ...config, executor, ...host.makeRoomFor(executor) } } });
                assert.equal(await ready, 'ready');
            }
            const ends = Promise.all(workers.map(heard));
            const word = new Int32Array(stop);
            // So many slices, the frame gone as often; or the loop over, which adds `ENDED`.
            const goesOn = (/** @type {number} */ k)=>(filled
                ? Atomics.load(word, 1) < filled.slices || Atomics.load(word, 1) < ENDED
                    && host.frames().figures().pagesOut < filled.slices
                : k < ROUNDS);
            for (let k = 0; goesOn(k); k += 1000)
            {
                for (let one = 0; one < 1000; one++)
                {
                    change(host);
                }
            }
            Atomics.store(word, 0, 1);
            for (const { fault, slices, differs, looked } of await ends)
            {
                tier === 'the host' && assert.ok(looked.made > 0 && looked.left > 0,
                    `stored both ways: ${JSON.stringify(looked)}`);
                assert.equal(fault, null);
                assert.equal(differs, false, 'what it stored was there');
                assert.ok(slices > 0, 'it ran');
            }
        }
        finally
        {
            await Promise.all(workers.map(worker=>worker.terminate()));
            run.close();
        }
    });
}

/** The frames a reader goes over, and what lies in a home once its frame has gone from it. */
const FRAMES = 200;
const GONE = 0xeeeeeeee;
/** Where every one of them is laid in the end. */
const SHARED = 0x3000000;
/** @param {number} value */
const le = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];
// xor esi, esi; S: mov ebx, DATA; mov ecx, FRAMES; L: mov eax, [ebx+0x100]; cmp eax, GONE; je D;
// add ebx, 0x10000; dec ecx; jnz L; jmp S; D: mov esi, 1; hlt
const READS_OVER = [0x31, 0xf6, 0xbb, ...le(DATA), 0xb9, ...le(FRAMES), 0x8b, 0x83, ...le(0x100),
    0x3d, ...le(GONE), 0x74, 0x0c, 0x81, 0xc3, ...le(0x10000), 0xff, 0xc9, 0x75, 0xe9, 0xeb, 0xdd,
    0xbe, 1, 0, 0, 0, 0xf4];

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`${bits} bits: a frame of the run laid elsewhere while another executor reads it is read`
        + ' there, not at the home it left', async()=>{
        for (let round = 0; round < 6; round++)
        {
            const run = await createMemory({ memory: { hot: 2 ** 30, window: 2 ** 31 },
                threads: 8 });
            /** @type {any} */
            const config = { memorySize: 2 ** 30, trapPort: 0x1234, entryVector: 0x7000,
                ...bits === 64 ? { bits, space: 2 ** 33 } : { space: 2 ** 31 },
                initialStack: 0x300000, executors: 2, cork: { hashSlots: 1 << 16,
                    sliceMs: Infinity, clock: 'virtual', worker: false } };
            await loadHostEngine({ ...config, engine, run });
            const host = createCorkHost({ ...config, engine, memoryBudget: testAccount(), run });
            const stop = new SharedArrayBuffer(8);
            const word = new Int32Array(stop);
            /** The other executor has run ten slices more, or its last. */
            const ran = async()=>{
                const until = Date.now() + 60_000;
                for (let from = Atomics.load(word, 1), now = from; now - from < 10 && now < ENDED;
                    now = Atomics.load(word, 1))
                {
                    assert.ok(Date.now() < until, 'the other executor stands');
                    await new Promise(resolve=>setTimeout(resolve, 1));
                }
            };
            const worker = new Worker(new URL('./page-races.fixture.js', import.meta.url));
            const heard = ()=>new Promise((resolve, reject)=>{
                worker.once('message', resolve);
                worker.once('error', reject);
            });
            try
            {
                assert.ok(host.back(CODE, CODE + 0x10000)
                    && host.back(DATA, DATA + FRAMES * 0x10000)
                    && host.back(SHARED, SHARED + 0x10000));
                host.writePhysical(CODE, Uint8Array.from(READS_OVER));
                const own = host.shareFrames(SHARED, 0x10000);
                assert.ok(own !== null);
                const ready = heard();
                await run.attach(worker, { extra: { stop, kept: new SharedArrayBuffer(0x10000),
                    tier: 'translated', code: CODE,
                    engineUrl: new URL('../../../../../cork/src/index.js', import.meta.url).href,
                    config: { ...config, executor: 1, ...host.makeRoomFor(1) } } });
                assert.equal(await ready, 'ready');
                const end = heard();
                // Its loop made and running, with no page tested.
                await ran();
                const { pages } = /** @type {any} */ (run);
                /** The homes left whose pages others have not been given yet. @type {number[]} */
                let leaving = [];
                const over = ()=>{
                    host.frames().settle();
                    leaving = leaving.filter(page=>{
                        const home = pages.takeHome(page);
                        if (home !== null)
                        {
                            new Uint32Array(run.memory.buffer, home.page * 0x10000, 0x4000)
                                .fill(GONE);
                            pages.placed(home.page);
                        }
                        return home === null;
                    });
                    return new Promise(resolve=>setImmediate(resolve));
                };
                for (let k = 0; k < FRAMES; k++)
                {
                    const at = DATA + k * 0x10000;
                    assert.ok(host.shareFrames(at, 0x10000, own) !== null, `frame ${k}`);
                    leaving.push(pages.homesAt + at / 0x10000);
                    await over();
                }
                // A home is free once the other executor has left its section of the frames: by its
                // slices, as turns of this thread may all pass within one of them.
                for (let turn = 0; turn < 10 && leaving.length > 0; turn++)
                {
                    await ran();
                    await over();
                }
                assert.equal(leaving.length, 0, 'every home left holds `GONE`, for it to read');
                await ran();
                Atomics.store(word, 0, 1);
                const said = /** @type {any} */ (await end);
                assert.equal(said.fault, null);
                assert.equal(said.differs, false, 'it read a home a frame had left');
                assert.deepEqual([said.framesMapped, said.readSwitches > 0], [false, true],
                    `round ${round}: ${JSON.stringify(said)}`);
            }
            finally
            {
                await worker.terminate();
                run.close();
            }
        }
    });
}

/** Frames of the run changing all the while, by what is done to them. */
const RUN = 2 ** 30;
/** @type {Record<string, { at: number, frames: number,
 *     change: (host: any, at: number) => void }>} */
const onTheirWay = {
    'going out and coming home': { at: DATA, frames: 1, change: (host, at)=>{
        host.writePhysical(at, Uint8Array.of(1, 2, 3, 4));
        host.frames().evictNow(at, 0x10000);
        host.frames().settle();
        host.readPhysical(at, 4);
    } },
    'given up and taken again': { at: DATA, frames: 1, change: (host, at)=>{
        host.unback(at, at + 0x10000);
        assert.ok(host.back(at, at + 0x10000));
    } },
    // It has no home, so its pages are shut to flat code: each a new one.
    'taken past the run': { at: RUN + DATA, frames: 14_000, change: (host, at)=>{
        assert.ok(host.back(at, at + 0x10000));
    } },
};
for (const [name, { at, frames, change }] of Object.entries(onTheirWay))
{
    test(`an executor that looks where the run's frames lie, some ${name}, leaves the run to flat`
        + ' code', async()=>{
        const run = await createMemory({ memory: { hot: RUN, limit: 2 * RUN, window: RUN },
            threads: 8 });
        /** @type {any} */
        const config = { memorySize: RUN, space: 2 ** 31, trapPort: 0x1234, entryVector: 0x7000,
            initialStack: 0x300000, executors: 2, cork: { hashSlots: 1 << 16,
                sliceMs: Infinity, clock: 'virtual', worker: false } };
        await loadHostEngine({ ...config, engine, run });
        const kept = new SharedArrayBuffer(0x10000);
        const host = createCorkHost({ ...config, engine, memoryBudget: testAccount(), run,
            pageFile: keptIn(kept) });
        const stop = new SharedArrayBuffer(8);
        const words = new Int32Array(stop, 0);
        words[1] = at / 0x10000;
        const worker = new Worker(new URL('./page-races.fixture.js', import.meta.url));
        /** @returns {Promise<any>} */
        const heard = ()=>new Promise((resolve, reject)=>{
            worker.once('message', resolve);
            worker.once('error', reject);
        });
        try
        {
            assert.equal(host.corkDiagnostics().oneRun, true, 'the space has its run');
            assert.ok(host.back(CODE, CODE + 0x10000)
                && (frames > 1 || host.back(at, at + 0x10000)));
            const ready = heard();
            await run.attach(worker, { extra: { stop, kept, tier: 'none', looks: true,
                code: CODE,
                engineUrl: new URL('../../../../../cork/src/index.js', import.meta.url).href,
                config: { ...config, executor: 1, ...host.makeRoomFor(1) } } });
            assert.equal(await ready, 'ready');
            // A frame of another's page: from here on some may lie away from their homes.
            assert.ok(host.back(SHARED, SHARED + 0x20000));
            const own = host.shareFrames(SHARED, 0x10000);
            assert.ok(host.shareFrames(SHARED + 0x10000, 0x10000, own) !== null);
            const end = heard();
            const until = Date.now() + 4000;
            const goesOn = (/** @type {number} */ k)=>Date.now() < until
                && (frames === 1 || k < frames);
            for (let k = 0; goesOn(k); k++)
            {
                const now = at + k % frames * 0x10000;
                Atomics.store(words, 1, now / 0x10000);
                change(host, now);
            }
            Atomics.store(words, 0, 1);
            const { framesMapped, slices } = await end;
            assert.ok(name !== 'going out and coming home'
                || host.frames().figures().pagesOut > 1000, 'it went out');
            assert.ok(slices > 100_000, `it looked ${slices} times`);
            assert.equal(framesMapped, false, 'each was found, or told as on its way');
            assert.equal(host.corkDiagnostics().framesMapped, false);
        }
        finally
        {
            await worker.terminate();
            run.close();
        }
    });
}

test('an executor opened late finds the run whatever state its frames stand in', async()=>{
    const run = await createMemory({ memory: { hot: RUN, limit: 2 * RUN, window: RUN },
        threads: 8 });
    /** @type {any} */
    const config = { memorySize: RUN, space: 2 ** 31, trapPort: 0x1234, entryVector: 0x7000,
        initialStack: 0x300000, executors: 2, engine, run, cork: { hashSlots: 1 << 16,
            sliceMs: Infinity, clock: 'virtual', worker: false } };
    await loadHostEngine(config);
    const host = createCorkHost({ ...config, memoryBudget: testAccount(),
        pageFile: keptIn(new SharedArrayBuffer(0x10000)) });
    const frame = (/** @type {number} */ k)=>DATA + k * 0x10000;
    assert.ok(host.back(DATA, frame(8)) && host.back(RUN + DATA, RUN + frame(2))
        && host.back(SHARED, SHARED + 0x10000));
    host.writePhysical(DATA, new Uint8Array(8 * 0x10000).fill(7));
    // Lent from another, given up, closed whole and in part, out on the disk, emptied, and held.
    const own = host.shareFrames(SHARED, 0x10000);
    assert.ok(host.shareFrames(frame(0), 0x10000, own) !== null);
    host.unback(frame(1), frame(2));
    host.pageAccess(frame(2), 0x10000, false);
    host.pageAccess(frame(3), 4096, false);
    assert.equal(host.frames().evictNow(frame(4), 0x10000), 1);
    host.frames().settle();
    host.frames().discard(frame(5), 0x10000);
    assert.equal(host.holdPages(frame(6), 0x10000, true), true);
    host.unback(RUN + DATA, RUN + frame(1));
    const late = createCorkHost({ ...config, memoryBudget: testAccount(), executor: 1,
        ...host.makeRoomFor(1) });
    for (const one of [late, host])
    {
        const { oneRun, framesMapped, runLeft } = one.corkDiagnostics();
        assert.deepEqual({ oneRun, framesMapped, runLeft },
            { oneRun: true, framesMapped: false, runLeft: null });
    }
    run.close();
});
