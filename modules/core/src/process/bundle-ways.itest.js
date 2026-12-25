/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program reads of a bundle is its file's bytes, in the order it asked, whatever is
 * fetched beside it: seeded programs over a line that is late, uneven and drops, with the
 * background filler and without, its blocks unpacked on this thread, on another and on one that
 * dies of it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeBundle } from '../bundle-node.js';
import { placesLength, pour } from '../bundle-fetch.js';
import { Codec } from '../layers/filesystem/internal/bundle/format.js';
import { BLOCK_MISS } from '../layers/filesystem/internal/bundle/source.js';
import { fakeOpfs } from '../layers/filesystem/internal/opfs.fixture.js';
import { createEvents } from '../events.js';
import { mountBundle } from './bundle-mount.js';
import { openRunCache } from './run-cache.js';
import { openWorker } from '../system/open-worker.js';

const BLOCK = 16 << 10;
const FILES = { 'a.pak': 300 * BLOCK, 'b.pak': 200 * BLOCK - 77, 'c.txt': 1000 };

/** @param {number} seed */
function random(seed){
    let state = seed * 2654435761 >>> 0 || 1;
    return (/** @type {number} */ below)=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) % below;
    };
}

/** A bundle of `codecs` in turns, its files' bytes beside it. @param {number[]} codecs */
async function container(codecs){
    const root = await mkdtemp(join(tmpdir(), 'bottlify-ways-'));
    /** @type {Record<string, Uint8Array>} */
    const files = {};
    try
    {
        await mkdir(join(root, 'files'));
        for (const [name, length] of Object.entries(FILES))
        {
            const bytes = files[name] = new Uint8Array(length);
            for (let at = 0; at < length; at++)
            {
                bytes[at] = at % 512 < 256 ? at >>> 9 : Math.imul(at, 0x9e3779b1) >>> 24;
            }
            await writeFile(join(root, 'files', name), bytes);
        }
        let turn = 0;
        await writeBundle({ root: join(root, 'files'), output: join(root, 'b.btl'),
            blockSize: BLOCK, pack: (/** @type {Buffer} */ block)=>{
                const codec = codecs[turn++ % codecs.length];
                return { codec, bytes: codec === Codec.STORED ? block
                    : codec === Codec.ZSTD ? zlib.zstdCompressSync(block)
                        : zlib.deflateRawSync(block) };
            } });
        return { files, bytes: new Uint8Array(await readFile(join(root, 'b.btl'))) };
    }
    finally
    {
        await rm(root, { recursive: true, force: true });
    }
}

/** Reads forward, apart and small of one file and another, by `seed`. @param {number} seed */
function program(seed){
    const next = random(seed);
    /** @type {{ name: string, offset: number, length: number }[]} */
    const reads = [];
    /** @type {Record<string, number>} */
    const at = {};
    while (reads.length < 160)
    {
        const [name, size] = Object.entries(FILES)[next(7) === 0 ? 2 : next(2)];
        let offset = next(5) === 0 ? next(size) : at[name] ?? 0;
        for (let run = 1 + next(12); run > 0; run--)
        {
            const length = Math.min(size - offset, 1 + next(next(3) === 0 ? 5 * BLOCK : BLOCK));
            if (length <= 0)
            {
                break;
            }
            reads.push({ name, offset, length });
            offset += length;
        }
        at[name] = offset >= size ? 0 : offset;
    }
    return reads;
}

/**
 * A line that answers late, in uneven pieces, and drops now and then.
 *
 * @param {Uint8Array} bytes @param {number} seed
 * @returns {import('../bundle-fetch.js').BundleFetch}
 */
function line(bytes, seed){
    const next = random(seed + 77);
    return async(offset, places, watch)=>{
        const end = offset + placesLength(places);
        const drops = next(9) === 0 ? offset + next(end - offset) : Infinity;
        await new Promise(resolve=>setTimeout(resolve, next(4)));
        await pour(new ReadableStream({ pull: async controller=>{
            const to = Math.min(end, offset + 1 + next(6 * BLOCK));
            if (to > drops)
            {
                throw new Error('the line dropped');
            }
            if (next(4) === 0)
            {
                await new Promise(resolve=>setImmediate(resolve));
            }
            controller.enqueue(bytes.slice(offset, to));
            offset = to;
            if (offset === end)
            {
                controller.close();
            }
        } }, { highWaterMark: 0 }), places, watch);
    };
}

/**
 * Two threads of the program, each read's bytes against the file's, and the order they ended.
 *
 * @param {{ files: Record<string, Uint8Array>, bytes: Uint8Array }} made @param {number} seed
 * @param {{ prefetch?: boolean, clock?: string, budget?: number, dies?: boolean }} way  `dies`:
 *     the thread blocks are unpacked on ends in the middle of its work, each time it is opened
 */
async function ran(made, seed, { prefetch = false, clock, budget = 8 << 20, dies = false }){
    let deaths = 0;
    /** @type {typeof openWorker} */
    const dying = async(url, name)=>{
        const worker = await openWorker(url, name);
        return { ...worker, lastTurn: async()=>{}, post: (message, transfer)=>{
            worker.post(message, transfer);
            setTimeout(()=>{
                deaths++;
                worker.terminate();
            }, 40 + seed * 7 % 60);
        } };
    };
    const home = await openRunCache({ store: fakeOpfs().root, budget });
    const events = createEvents();
    /** @type {any[]} */
    const wrong = [];
    for (const name of ['loss', 'bundle-unavailable', 'bundle-prefetch-failed'])
    {
        events.on(name, (/** @type {any} */ payload)=>wrong.push([name, payload]));
    }
    const bundle = /** @type {any} */ (await mountBundle({ home, events,
        ...dies ? { openWorker: dying } : {}, options: { clock,
            bundle: { fetch: line(made.bytes, seed), prefix: '', prefetch,
                retry: { attempts: 50, baseDelayMs: 0 } } } }));
    try
    {
        const threads = [program(seed), program(seed + 1000)];
        return await Promise.all(threads.map(async reads=>{
            const order = [];
            for (const { name, offset, length } of reads)
            {
                const out = new Uint8Array(length);
                for (let tries = 0; ; tries++)
                {
                    try
                    {
                        bundle.source.readInto(name, offset, length,
                            (/** @type {Uint8Array} */ part, /** @type {number} */ at)=>
                                out.set(part, at));
                        break;
                    }
                    catch (e){
                        const miss = /** @type {any} */ (e);
                        if (miss.code !== BLOCK_MISS || tries > 20)
                        {
                            throw miss;
                        }
                        await bundle.fetch(miss.blocks);
                    }
                }
                assert.ok(Buffer.from(out).equals(made.files[name].subarray(offset,
                    offset + length)), `${name} ${offset}+${length} of seed ${seed}`);
                order.push(`${name} ${offset} ${length}`);
            }
            return order;
        })).then(orders=>({ orders, wrong, deaths, ahead: bundle.ahead(),
            unpacked: bundle.unpacked().blocks }));
    }
    finally
    {
        await bundle.stop();
        home.close();
    }
}

test('a program reads the same bytes in the same order with the filler, without it, and with a'
    + ' cache smaller than the bundle', { timeout: 120_000 }, async()=>{
    const every = await container([Codec.STORED, Codec.DEFLATE_RAW, Codec.ZSTD]);
    // zstd's packed bytes are held in a segment such a cache has no room for.
    const plain = await container([Codec.STORED, Codec.DEFLATE_RAW]);
    // Node itself aborts where a thread ends inside its zlib.
    const ours = await container([Codec.STORED, Codec.ZSTD]);
    const total = { ahead: 0, unpacked: 0, deaths: 0 };
    for (let seed = 1; seed <= 24; seed++)
    {
        const ways = [];
        for (const way of [{}, { prefetch: true }, { clock: 'virtual' }])
        {
            ways.push(await ran(every, seed, way));
        }
        ways.push(await ran(plain, seed, { budget: 6 << 20 }));
        ways.push(await ran(ours, seed, { dies: true }));
        const asked = [program(seed), program(seed + 1000)].map(reads=>reads.map(
            ({ name, offset, length })=>`${name} ${offset} ${length}`));
        for (const { orders, wrong, ...counts } of ways)
        {
            total.ahead += counts.ahead;
            total.unpacked += counts.unpacked;
            total.deaths += counts.deaths;
            assert.deepEqual(orders, asked);
            assert.deepEqual(wrong, []);
        }
    }
    assert.ok(total.ahead > 1000 && total.unpacked > 1000 && total.deaths > 20,
        `${JSON.stringify(total)}: too few to say anything`);
});
