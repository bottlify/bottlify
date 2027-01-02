/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The calls translated code notes as read in wasm (`call_pairs.rs`) against the host's reading
 * (`sampleCalls`), which a runtime with no slice made there keeps: the same pairs in the same
 * order, asked for one stretch in two, and none of a stretch before.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { WASM_INTERPRETER_AREA, createWasmInterpreter, loadInterpreter } from '../interp-wasm.js';
import { random } from '../testing/seeded-pieces.js';
import { createRelink } from './relink.js';
import { ownLayout } from './layout.js';
import { CallProfile } from './state-places.js';
import { CallSamples } from './call-samples.js';

test('the calls noted are read in wasm as the host reads them', async t=>{
    await loadInterpreter();
    const run = await createMemory({ memory: { hot: 1 << 24 } });
    t.after(()=>run.close());
    const layout = ownLayout({ ramSize: 0x10000, hashSlots: 1 << 16 });
    const tier = createWasmInterpreter(/** @type {any} */ ({ memory: run.memory, layout,
        area: run.place(WASM_INTERPRETER_AREA, { name: 'test' }), hotThreshold: 64,
        trapPort: 1, parkBase: 0xffff0000 }));
    assert.ok(tier !== null);
    const words = new DataView(run.memory.buffer);
    const own = run.place(256), other = run.place(256), told = run.place(8 + 64 * 8);
    tier.module().configureCalls(own, told);
    /** What was sampled of each. @type {number[][][]} */
    const kept = [[], []];
    /** @param {number} profile @param {number} which @param {any} there */
    const reader = (profile, which, there)=>{
        const { add } = CallSamples.prototype;
        const { sampleCalls } = createRelink(/** @type {any} */ ({ settings: { callTargets: true,
            predictAfter: 48, callWindow: 1024, reformWait: 0, maxRegionBlocks: 64,
            batchRegions: 8 }, table: {}, layout: { callProfile: profile }, view: ()=>words,
        counts: {}, CALL_SITES_CAP: 16384, callsRead: ()=>there, corkRetired: 0, retiredThen: 0,
        logOf: ()=>undefined }));
        return ()=>{
            CallSamples.prototype.add = (/** @type {DataView} */ from, /** @type {number} */ at)=>{
                kept[which].push([from.getUint32(at, true), from.getUint32(at + 4, true)]);
            };
            try
            {
                sampleCalls();
            }
            finally
            {
                CallSamples.prototype.add = add;
            }
        };
    };
    const host = reader(other, 0, null);
    const wasm = reader(own, 1, { read: tier.module().readCalls, at: told + 8,
        told: new Int32Array(run.memory.buffer, told, 2) });
    const next = random(3);
    for (let turn = 0; turn < 400; turn++)
    {
        host();
        wasm();
        for (const profile of [own, other])
        {
            assert.equal(words.getUint32(profile + CallProfile.ASKED, true), 1 - turn % 2);
        }
        for (let many = Math.floor(next() * 24); many > 0; many--)
        {
            const k = Math.floor(next() * 16), site = next() * 2 ** 32, target = next() * 2 ** 32;
            for (const profile of [own, other])
            {
                words.setUint32(profile + CallProfile.SITE + 8 * k, site, true);
                words.setUint32(profile + CallProfile.TARGET + 8 * k, target, true);
            }
        }
    }
    assert.ok(kept[0].length > 1000, `${kept[0].length} pairs`);
    assert.deepEqual(kept[1], kept[0]);
    // Left for long, as many as there is room for wait, and no more.
    for (let turn = 0; turn < 40; turn++)
    {
        for (let k = 0; k < 16; k++)
        {
            words.setUint32(own + CallProfile.SITE + 8 * k, 1 + k, true);
        }
        tier.module().readCalls();
    }
    assert.deepEqual([...new Int32Array(run.memory.buffer, told, 2)], [64, 20]);
});
