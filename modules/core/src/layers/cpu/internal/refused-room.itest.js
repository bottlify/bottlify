/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A request for more frames than the run has pages for, refused after some were mapped: none of
 * them stays, in the space or on the account, and a frame a neighbour was given meanwhile does.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost, loadHostEngine } from './cork-host.js';

const FRAME = 65536;
const MIB = 1 << 20;
/** Where the request begins, in frames, and how many: past the run's pages, not the limit. */
const FIRST = 0x800;
const COUNT = 256 * MIB / FRAME;

/** A disk that says it has room and takes `most` frames: the commit limit promises on what it says.
 * @param {number} most */
const diskOf = most=>{
    /** @type {Map<string, Uint8Array>} */
    const kept = new Map();
    return {
        evict: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
            if (kept.size >= most)
            {
                return false;
            }
            kept.set(name, view.slice());
            return true;
        },
        restore: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
            view.set(/** @type {Uint8Array} */ (kept.get(name)));
            return true;
        },
        drop: (/** @type {string} */ name)=>kept.delete(name),
    };
};

/** @param {{ window: boolean, wide: boolean }} how */
async function space({ window, wide }){
    const run = await createMemory({ memory: { hot: 128 * MIB, limit: 1024 * MIB,
        ...window ? { window: 2 ** 32 } : {} }, threads: 4 });
    /** @type {any} */
    const config = { space: wide ? 2 ** 33 : 2 ** 31, memorySize: 512 * MIB, trapPort: 0x1234,
        entryVector: 0x7000, initialStack: 0x300000, ...wide ? { bits: 64 } : {},
        cork: { hashSlots: 1 << 16, sliceMs: Infinity } };
    await loadHostEngine({ ...config, engine, run });
    const host = createCorkHost({ ...config, engine, memoryBudget: testAccount(), run,
        pageFile: diskOf(64) });
    const back = (/** @type {number} */ first, /** @type {number} */ count)=>
        host.back(first * FRAME, (first + count) * FRAME);
    const unback = (/** @type {number} */ first, /** @type {number} */ count)=>
        host.unback(first * FRAME, (first + count) * FRAME);
    return { run, host, back, unback, given: ()=>host.ramGiven().given };
}

for (const window of [false, true])
{
    for (const wide of [false, true])
    {
        const how = `${window ? 'one run' : 'by the table'}, ${wide ? 64 : 32} bits`;
        test(`a refused request leaves no frame and no charge: ${how}`, async()=>{
            const { run, host, back, unback, given } = await space({ window, wide });
            const before = given();
            assert.equal(back(FIRST, COUNT), false);
            assert.equal(given(), before);
            for (let frame = FIRST; frame < FIRST + COUNT; frame++)
            {
                assert.equal(host.backed(frame), false, `frame ${frame} stayed`);
            }
            // The next at the same addresses is a new one: charged, zero, written, given back.
            assert.equal(back(FIRST, 16), true);
            assert.equal(given(), before + 16 * FRAME);
            // What of a range lies in memory: a frame's part, and none past what was given.
            assert.equal(host.inMemory((FIRST - 4) * FRAME, FIRST * FRAME + 100), 100);
            assert.equal(host.inMemory((FIRST + 15) * FRAME, 2 ** 46), FRAME);
            host.writePhysical(FIRST * FRAME, Uint8Array.of(1));
            unback(FIRST, 16);
            assert.equal(given(), before);
            run.close();
        });

        test(`a frame a neighbour was given while the request waited stays its: ${how}`,
            async()=>{
                const { run, host, back, unback, given } = await space({ window, wide });
                const before = given();
                let asked = false;
                host.onRoomWait(()=>{
                    if (!asked)
                    {
                        asked = true;
                        // The last of the request's frames, a block of the neighbour's in it.
                        assert.equal(back(FIRST + COUNT - 1, 1), true);
                        host.writePhysical((FIRST + COUNT - 1) * FRAME, Uint8Array.of(77));
                    }
                    return false;
                });
                assert.equal(back(FIRST, COUNT), false);
                assert.ok(asked, 'the request waited for room');
                assert.equal(host.readPhysical((FIRST + COUNT - 1) * FRAME, 1)[0], 77);
                assert.equal(given(), before + FRAME);
                unback(FIRST + COUNT - 1, 1);
                assert.equal(given(), before);
                run.close();
            });

        test(`a frame the request had mapped before it waited is new to a neighbour: ${how}`,
            async()=>{
                const { run, host, back, unback, given } = await space({ window, wide });
                const before = given();
                let met = false;
                host.onRoomWait(()=>{
                    if (!met && host.backed(FIRST))
                    {
                        met = true;
                        const { given: charged } = host.ramGiven();
                        assert.equal(back(FIRST, 1), true);
                        assert.equal(given(), charged + FRAME);
                        // Open, as its program writes it next: a page kept shut is held for no one.
                        assert.ok(host.holdPages(FIRST * FRAME, FRAME, true), 'shut to its owner');
                        host.holdPages(FIRST * FRAME, FRAME, false);
                    }
                    return false;
                });
                assert.equal(back(FIRST, COUNT), false);
                assert.ok(met, 'the request had mapped some as it waited');
                assert.equal(given(), before + FRAME);
                assert.equal(host.backed(FIRST), true);
                unback(FIRST, 1);
                assert.equal(given(), before);
                run.close();
            });

        test(`a frame a neighbour was given while the request waited is charged once: ${how}`,
            async()=>{
                const { run, host, back, unback, given } = await space({ window, wide });
                const before = given();
                // Together more than the pages and the disk; the neighbour's go at the first wait.
                const held = 640;
                const fits = 1700;
                assert.equal(back(FIRST + COUNT, held), true);
                let asked = false;
                host.onRoomWait(()=>{
                    if (!asked)
                    {
                        asked = true;
                        unback(FIRST + COUNT, held);
                        assert.equal(back(FIRST + fits - 1, 1), true);
                        host.writePhysical((FIRST + fits - 1) * FRAME, Uint8Array.of(77));
                    }
                    return false;
                });
                assert.equal(back(FIRST, fits), true);
                assert.ok(asked, 'the request waited for room');
                assert.equal(host.readPhysical((FIRST + fits - 1) * FRAME, 1)[0], 77);
                assert.equal(given(), before + fits * FRAME);
                unback(FIRST, fits);
                assert.equal(given(), before);
                run.close();
            });
    }
}
