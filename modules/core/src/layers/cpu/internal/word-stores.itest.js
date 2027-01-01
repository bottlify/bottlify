/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of `word-stores.js`: dwords stored with one look at the tables, in Rust, against the
 * same dwords stored by `writeData` one after another. Two processes alike live through the same
 * seeded run of stores and of changes to their frames and pages, and answer alike all along.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { ifRoom } from '../../../../../cork/src/testing/memory64.js';
import { random } from '../../../../../cork/src/testing/frame-programs.js';
import { testAccount, testPageFile } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';
import { SOURCE_SHA256 } from './words.bytes.js';

const RAM = 64 << 20;
const FRAME = 0x10000;
const PAGE = 0x1000;
/** The frames the seeded run stores into, a few of them backed by no one at first. */
const FRAMES = 8;
/** What a page's flags say of code there (cork's `PageFlag.HAS_CODE`). */
const HAS_CODE = 2;
/** And of a page closed (`PageFlag.INACCESSIBLE`). */
const CLOSED = 1;

/** @type {Record<string, { base: number, config: any, memory: any, run: typeof test }>} */
const KINDS = {
    '32 bits, in one run': { base: 0x40000000, config: { space: 2 ** 31,
        cork: { flatSpace: true } }, memory: { hot: RAM, window: 2 ** 31 }, run: test },
    '32 bits, frames apart': { base: 0x40000000, config: { space: 2 ** 31,
        cork: { flatSpace: false } }, memory: { hot: RAM }, run: test },
    '64 bits, past 4 GiB': { base: 0x140000000, config: { bits: 64, space: 2 ** 33, cork: {} },
        memory: { hot: RAM }, run: test },
    '32 bits, in a memory64': { base: 0x40000000, config: { space: 2 ** 31,
        cork: { flatSpace: false } }, memory: { hot: RAM, limit: 2 ** 33 },
    run: /** @type {any} */ ((/** @type {string} */ name, /** @type {any} */ body)=>
        test(name, ifRoom(body))) },
};

/** @param {typeof KINDS[string]} kind */
async function process({ config, memory }){
    const run = await createMemory({ memory });
    /** @type {any} */
    const host = createCorkHost({ engine, memoryBudget: testAccount(), run, memorySize: RAM,
        pageFile: testPageFile(), trapPort: 0x1234, entryVector: 0x7000, initialStack: 0x300000,
        ...config, cork: { hashSlots: 1 << 16, sliceMs: Infinity, ...config.cork } });
    return { host, close: ()=>run.close() };
}

/** What `work` came to: its answer, or what it threw. @param {() => unknown} work */
const outcome = work=>{
    try
    {
        return work() ?? 'done';
    }
    catch (e){
        return /** @type {Error} */ (e).message;
    }
};

/** A source whose frame is its own number all over, all of them clean. */
const source = ()=>({ writable: ()=>false, wait: ()=>true,
    fill: (/** @type {number} */ frame, /** @type {Uint8Array} */ bytes)=>{
        bytes.fill(frame & 0xff);
        return true;
    } });

/** The dwords one by one, as they were always stored. */
const word = new Uint8Array(4);
const oneByOne = (/** @type {any} */ host, /** @type {number} */ at, /** @type {number[]} */ values)=>
    values.forEach((value, i)=>{
        new DataView(word.buffer).setInt32(0, value, true);
        host.writeData(at + i * 4, word);
    });

test('the modules are of their source', ()=>{
    assert.equal(createHash('sha256').update(readFileSync(new URL('./words-rust/lib.rs',
        import.meta.url))).digest('hex'), SOURCE_SHA256, 'run build-rust-bytes.mjs');
});

for (const [name, kind] of Object.entries(KINDS))
{
    kind.run(`seeded stores answer as one dword after another does: ${name}`, async()=>{
        const ours = await process(kind);
        const theirs = await process(kind);
        const both = [ours.host, theirs.host];
        const { base } = kind;
        const below = random(20270101);
        const frameAt = ()=>base + below(FRAMES) * FRAME;
        const pageAt = ()=>frameAt() + below(16) * PAGE;
        const backed = new Set();
        /** @type {Record<string, (host: any, at: number, step: number) => unknown>} */
        const changes = {
            back: (host, at)=>host.back(at, at + FRAME),
            unback: (host, at)=>host.unback(at, at + FRAME),
            source: (host, at)=>host.source(at, at + FRAME, source()),
            close: (host, at)=>host.pageAccess(at, PAGE, false),
            open: (host, at)=>host.pageAccess(at, PAGE, true),
            hold: (host, at)=>host.holdPages(at, PAGE, true),
            letGo: (host, at)=>host.holdPages(at, PAGE, false),
            code: (host, at)=>host.cork().pages.set(at / PAGE, HAS_CODE),
            noCode: (host, at)=>host.cork().pages.clear(at / PAGE, HAS_CODE),
            putOut: (host, at)=>{
                host.frames().evictNow(at, FRAME);
                host.frames().settle();
            },
            read: (host, at)=>host.readU32(at),
            trim: host=>host.frames().trim(64),
            arm: (host, at)=>{
                /** @type {number[]} */
                const pages = [];
                const count = host.takeWrites(at / PAGE, at / PAGE + 15, pages);
                return pages.slice(0, count).join();
            },
        };
        const names = Object.keys(changes);
        const whole = new Set(['back', 'unback', 'source', 'putOut', 'arm']);
        for (let f = 0; f < FRAMES - 2; f++)
        {
            both.forEach(host=>host.back(base + f * FRAME, base + (f + 1) * FRAME));
        }
        try
        {
            for (let step = 0; step < 12_000; step++)
            {
                if (below(6) === 0)
                {
                    const change = names[below(names.length)];
                    const at = whole.has(change) ? frameAt() : pageAt();
                    const [a, b] = both.map(host=>outcome(()=>changes[change](host, at, step)));
                    assert.deepEqual(a, b, `${change} at 0x${at.toString(16)}, step ${step}`);
                    backed.add(change);
                    continue;
                }
                const count = 1 + below(4);
                const edge = below(3);
                const at = edge === 0 ? frameAt() + below(FRAME / 4) * 4
                    : pageAt() + PAGE - below(6) * 4 - (below(8) === 0 ? below(4) : 0);
                const values = [0, 0, 0, 0].map(()=>Math.imul(below(1 << 24), 0x9e3779b1));
                const [a, b, c, d] = values;
                const said = `${count} at 0x${at.toString(16)}, step ${step}`;
                assert.equal(outcome(()=>ours.host.storeWords(at, count, a, b, c, d)
                    ? 'done' : oneByOne(ours.host, at, values.slice(0, count))),
                outcome(()=>oneByOne(theirs.host, at, values.slice(0, count))), said);
                const [one, other] = both.map(host=>outcome(
                    ()=>[...host.readPhysical(at - 8, 32)]));
                assert.deepEqual(one, other, said);
                assert.equal(ours.host.hostWrittenBytes(), theirs.host.hostWrittenBytes(), said);
            }
            for (let page = 0; page < FRAMES * 16; page++)
            {
                const at = base + page * PAGE;
                const [one, other] = both.map(host=>[host.cork().pages.get(at / PAGE),
                    Buffer.from(host.readPhysical(at, PAGE)).toString('latin1')]);
                assert.deepEqual(one, other, `page 0x${at.toString(16)}`);
            }
            const [mine, its] = both.map(host=>host.framesFigures());
            assert.deepEqual(mine, its);
            const { made, left } = ours.host.wordStores();
            assert.ok(made > 1000 && left > 1000, `both ways are met: ${made} and ${left}`);
            assert.equal(backed.size, names.length, 'every change was');
        }
        finally
        {
            ours.close();
            theirs.close();
        }
    });

    kind.run(`what the one look leaves to the long way, and what not: ${name}`, async()=>{
        const { host, close } = await process(kind);
        const { base } = kind;
        try
        {
            assert.ok(host.back(base, base + 2 * FRAME));
            assert.ok(host.source(base + 4 * FRAME, base + 6 * FRAME, source()));
            let step = 1;
            /** Whether `count` dwords at `at` are stored at once. */
            const atOnce = (/** @type {number} */ at, count = 4)=>{
                const values = [step++, 2, 3, 4];
                const [a, b, c, d] = values;
                const made = host.storeWords(at, count, a, b, c, d);
                made || oneByOne(host, at, values.slice(0, count));
                const there = new Int32Array(4);
                new Uint8Array(there.buffer).set(host.readPhysical(at, count * 4));
                assert.deepEqual([...there.subarray(0, count)], values.slice(0, count));
                return made;
            };
            const page = base + 2 * PAGE;
            assert.ok(atOnce(page), 'data');
            assert.ok(atOnce(page + PAGE - 8), 'over a page\'s edge');
            assert.ok(!atOnce(base + FRAME - 8), 'over a frame\'s edge');
            assert.ok(atOnce(base + FRAME - 8, 2), 'up to it');
            assert.ok(!atOnce(page + 2), 'not aligned');
            for (const at of [page, page + PAGE])
            {
                host.cork().pages.set(at / PAGE, HAS_CODE);
                assert.ok(!atOnce(page + PAGE - 8), 'code on either page');
                host.cork().pages.clear(at / PAGE, HAS_CODE);
            }
            if (base < 2 ** 32)
            {
                host.cork().noteHot(page, 0, 256);
                assert.ok(!atOnce(page), 'code asked for there, and not translated yet');
                assert.ok(atOnce(page), 'asked for no more: what it was is written over');
                host.cork().noteHot(page + PAGE, 0, 256);
                assert.ok(!atOnce(page + PAGE - 8), 'on the second page');
            }
            host.pageAccess(page, PAGE, false);
            assert.ok(!atOnce(page), 'closed');
            assert.ok(atOnce(page + PAGE), 'the page beside a closed one');
            host.pageAccess(page, PAGE, true);
            assert.ok(atOnce(page), 'open again');
            host.takeWrites(page / PAGE, page / PAGE, []);
            assert.ok(!atOnce(page), 'watched: the long way marks it');
            assert.ok(atOnce(page), 'marked');
            const file = base + 4 * FRAME;
            assert.ok(!atOnce(file), 'a file\'s frame not read yet');
            assert.ok(atOnce(file), 'the program\'s own by then');
            host.readU32(file + FRAME);
            assert.ok(!atOnce(file + FRAME), 'a file\'s clean frame, read before');
            assert.ok(atOnce(file + FRAME), 'the program\'s own too');
            // A space in one run has none trimmed, and puts one out once its code was told.
            if (kind.config.cork.flatSpace !== true)
            {
                host.frames().trim(RAM / FRAME);
                assert.ok(!atOnce(page), 'trimmed: the long way says it is used');
                assert.ok(atOnce(page), 'used');
                host.frames().evictNow(base, FRAME);
                host.frames().settle();
                assert.ok(!atOnce(page), 'put out');
                assert.ok(atOnce(page), 'back');
            }
            const none = base + 6 * FRAME;
            assert.throws(()=>atOnce(none), /no region holds/);
            // As another thread sees it for a moment: no one's by its entry, its page open yet.
            host.cork().pages.clear(none / PAGE, CLOSED);
            assert.ok(!host.storeWords(none, 1, 1, 0, 0, 0), 'no one\'s, by its entry');
            host.cork().pages.set(none / PAGE, CLOSED);
            assert.ok(!host.storeWords(kind.config.space, 1, 1, 0, 0, 0), 'past the space');
        }
        finally
        {
            close();
        }
    });
}
