/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * live-wasm's parts are the whole: by the code of a seeded program run on two runtimes over one
 * store, told as a process's two executors are; and what it says is held twice is.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMachine } from '../../modules/cork/src/machine.js';
import { memoryTranslationStore, unpackRegion } from '../../modules/cork/src/runtime/cache.js';
import { functionProgram, CODE, DATA } from '../../modules/cork/src/testing/function-programs.js';
import '../../modules/cork/src/testing/workspace.preload.js';
import { instructionsOf } from '../lib/wasm-code.mjs';
import { account, heldOf, partsOf, tell } from './live-wasm.mjs';
import { rowsOf } from './two-writers.mjs';

const BASE = 0x100000;

/** @param {any} store @param {number} seed */
async function ran(store, seed){
    const { code, data } = functionProgram(seed, 32, BASE, [0xf4]);
    const m = await createMachine({ ramSize: 4 << 20, config: { hashSlots: 1 << 12, hotThreshold: 2,
        store, regionRows: true, relinkAfter: 6 } });
    m.load(BASE + CODE, code);
    m.load(BASE + DATA, data);
    m.setReg('esp', 0xf0000);
    m.setReg('eip', BASE + CODE);
    assert.equal((await m.run({ maxInstructions: 5e6 })).reason, 'halt');
    return /** @type {any} */ (m.diagnostics());
}

test('the parts of the live wasm are the whole, and a second executor\'s are held again', async()=>{
    for (const seed of [2, 5, 9])
    {
        const store = memoryTranslationStore();
        const first = await ran(store, seed);
        const second = await ran(store, seed);
        const report = [{ index: 0, cork: first }, { index: 1, cork: second }];
        /** @type {Map<string, Uint8Array>} */
        const modules = new Map();
        for (const { module, cutFrom } of [...rowsOf(report).values()].flat())
        {
            const key = /** @type {string} */ (module ?? cutFrom);
            const record = await store.get(key);
            modules.set(key, /** @type {any} */ (unpackRegion(/** @type {any} */ (record))).module);
        }
        for (const wasm of modules.values())
        {
            const { regions, shared, code } = partsOf(wasm);
            const bodies = [...shared, ...[...regions.values()].flatMap(({ own, copies })=>
                [own, ...copies])];
            assert.equal(bodies.reduce((sum, body)=>sum + body.length, 0), code);
            for (const body of bodies)
            {
                const all = [...instructionsOf(body)];
                assert.deepEqual([all[all.length - 1].op, all[all.length - 1].end],
                    [0x0b, body.length], 'read to its last end');
                // Every block closes, and the last `end` is the function's.
                const open = all.reduce((depth, { op })=>depth
                    + (op >= 0x02 && op <= 0x04 || op === 0x1f ? 1 : op === 0x0b ? -1 : 0), 0);
                assert.equal(open, -1);
            }
        }
        const held = heldOf(report);
        const found = account(rowsOf(report), held, key=>modules.get(key) ?? null);
        const { all, own, copies, dead, shared, frame, cutFrame, missing } = found.sum;
        assert.ok(all > 0 && all === (held.get(0) ?? 0) + (held.get(1) ?? 0));
        assert.equal(own + copies + dead + shared + frame + cutFrame + missing, all);
        assert.equal(missing, 0);
        assert.equal(Object.values(found.kinds).reduce((sum, one)=>sum + one, 0)
            < own + copies, true);
        assert.ok(found.again.module + found.again.region > 0, 'the second holds the first\'s');
        assert.match(tell(found), /the live regions' functions/);
        // With none of the modules to read, nothing is said of them.
        const blind = account(rowsOf(report), held, ()=>null);
        assert.equal(blind.sum.missing, all);
    }
});
