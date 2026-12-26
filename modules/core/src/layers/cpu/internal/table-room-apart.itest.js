/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program whose thread emits nothing itself (`index-rust.js`) in a run that refuses its
 * translators room now and then - their workspaces, the emitter's own, a range more in a batch's
 * middle: the same sums, nothing lost, and code translated in the end.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index-rust.js';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const IMAGES = new URL('../../../../../cork/bench/micro/images/', import.meta.url);
const IMAGE_BASE = 0x401000, ENTRY_VECTOR = 0x7000, STACK = 0x800000;
const CALLS = 6;

/** @param {string} name @param {() => boolean} refuses */
async function sumsOf(name, refuses){
    const image = new Uint8Array(readFileSync(new URL(`${name}-x87.bin`, IMAGES)));
    const memory = await createMemory({ memory: { hot: 128 << 20 } });
    let begun = false;
    let refused = 0;
    const run = /** @type {typeof memory} */ (Object.create(memory, { place: {
        value: (/** @type {number} */ bytes, /** @type {any} */ options)=>{
            if (begun && refuses())
            {
                refused++;
                throw Object.assign(new RangeError(`no room for ${bytes} bytes`),
                    { name: 'RoomRefused' });
            }
            return memory.place(bytes, options);
        } } }));
    /** @type {string[]} */
    const said = [];
    const host = createCorkHost({ memoryBudget: testAccount(), engine, space: 2 ** 31, run,
        memorySize: 64 << 20, trapPort: 0xb077, entryVector: ENTRY_VECTOR, initialStack: STACK,
        onLoss: (/** @type {string} */ loss)=>void said.push(loss),
        cork: { bundleId: 'bench', timings: true, hotThreshold: 2, hotDecay: 0, sliceMs: Infinity,
            hashSlots: 1 << 16, worker: true, emitRust: 'alone' } });
    begun = true;
    host.back(0, 0x10000);
    host.back(IMAGE_BASE & ~0xffff, (IMAGE_BASE + image.length + 0x2ffff) & ~0xffff);
    host.back(STACK - 0x10000, STACK);
    host.writePhysical(IMAGE_BASE, image);
    host.writePhysical(ENTRY_VECTOR, Uint8Array.of(0, 0x10, 0x40, 0));
    const sums = [];
    const none = ()=>host.cork().diagnostics().regions === 0;
    for (let call = 0; call < CALLS || call < 1000 && none(); call++)
    {
        call < CALLS || await new Promise(resolve=>setTimeout(resolve, 10));
        host.runSlice(100_000);
        while (!host.halted())
        {
            host.formPending();
            await new Promise(resolve=>setImmediate(resolve));
            host.runSlice(100_000);
        }
        call < CALLS && sums.push((host.readReg32('eax') >>> 0).toString(16));
    }
    const did = host.cork().diagnostics();
    await host.cork().flush();
    host.cork().dispose?.();
    memory.close();
    return { sums, said, did, refused };
}

for (const name of ['crc', 'load', 'vcall', 'game'])
{
    for (const seed of [1, 2, 3])
    {
        test(`${name}, its translators refused room now and then (seed ${seed})`,
            { timeout: 120_000 }, async t=>{
                const next = random(seed);
                const whole = await sumsOf(name, ()=>false);
                const short = await sumsOf(name, ()=>next() < 0.5);
                t.diagnostic(`${short.refused} refused, ${short.did.noTables} waited; regions `
                    + `${whole.did.regions}, ${short.did.regions}`);
                assert.deepEqual(short.sums, whole.sums);
                assert.deepEqual(short.said, []);
                assert.ok(short.refused > 0, 'room was refused');
                assert.ok(short.did.regions > 0, 'and code was translated');
                assert.equal(short.did.refused?.batch ?? 0, 0, 'no module refused');
            });
    }
}
