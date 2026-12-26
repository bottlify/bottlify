/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The benchmark's programs on the engine whose thread neither emits nor forms (`index-rust.js`),
 * a translator with the emitter in Rust alone beside it, against the engine that does both: the
 * same sums and no loss, with an empty store, with the store of a run before, with that of other
 * code, and where the program writes its own.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMemory } from '@bottlify/cellar';
import * as usual from '../../../../../cork/src/index.js';
import * as apart from '../../../../../cork/src/index-rust.js';
import * as recordFrames from '../../../../../cork/src/runtime/record-frame.js';
import { createDirectoryTranslationStore } from '../../../process/directory-translation-store.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';
import { createMemoryDirectory } from './translation-store.js';

const IMAGES = new URL('../../../../../cork/bench/micro/images/', import.meta.url);
const IMAGE_BASE = 0x401000;
const ENTRY_VECTOR = 0x7000;
const STACK = 0x800000;

/** @param {string} name */
const imageOf = name=>new Uint8Array(readFileSync(new URL(`${name}.bin`, IMAGES)));

/**
 * Some calls of a program's main, the event loop turning between slices, on a store kept in
 * `folder`: what each summed, and what the runtime did.
 *
 * @param {{ engine: any, cork: object }} arm @param {Uint8Array} image
 * @param {ReturnType<typeof createMemoryDirectory>} folder @param {number} calls
 */
async function run({ engine, cork }, image, folder, calls){
    const store = await createDirectoryTranslationStore(folder, 'bench', recordFrames);
    await store.prepare();
    const memory = await createMemory({ memory: { hot: 64 << 20 } });
    /** @type {string[]} */
    const losses = [];
    const host = createCorkHost({ memoryBudget: testAccount(), engine, space: 2 ** 31, run: memory,
        memorySize: 64 << 20, trapPort: 0xb077, entryVector: ENTRY_VECTOR, initialStack: STACK,
        onLoss: said=>void losses.push(said),
        cork: { store, bundleId: 'bench', timings: true, hotThreshold: 2, hotDecay: 0,
            sliceMs: Infinity, hashSlots: 1 << 16, worker: true, ...cork } });
    host.back(0, 0x10000);
    host.back(IMAGE_BASE & ~0xffff, (IMAGE_BASE + image.length + 0x2ffff) & ~0xffff);
    host.back(STACK - 0x10000, STACK);
    host.writePhysical(IMAGE_BASE, image);
    host.writePhysical(ENTRY_VECTOR, Uint8Array.of(0, 0x10, 0x40, 0));
    const sums = [];
    for (let call = 0; call < calls; call++)
    {
        host.runSlice(100_000);
        while (!host.halted())
        {
            host.cork().translatePending().catch(()=>{});
            await new Promise(resolve=>setImmediate(resolve));
            host.runSlice(100_000);
        }
        sums.push((host.readReg32('eax') >>> 0).toString(16));
        // What it made hot is made before the next: nothing published for a while.
        let { modules } = host.cork().diagnostics();
        for (let still = 0, looks = 0; still < 8 && looks < 1000; looks++)
        {
            host.cork().translatePending().catch(()=>{});
            await new Promise(resolve=>setTimeout(resolve, 10));
            const did = host.cork().diagnostics();
            still = did.modules === modules && (did.modules > 0 || looks > 200) ? still + 1 : 0;
            ({ modules } = did);
        }
    }
    const did = host.cork().diagnostics();
    await host.cork().flush();
    host.cork().dispose?.();
    await store.close();
    memory.close();
    return { sums, losses, did };
}

const USUAL = { engine: usual, cork: {} };
const APART = { engine: apart, cork: { emitRust: 'alone' } };

for (const name of ['load-x87', 'crc-x87', 'patch-x87', 'vm-x87', 'game-x87',
    'calls512-scatter-x87'])
{
    test(`${name}: with an empty store, and then with what it kept`, { timeout: 180_000 },
        async t=>{
            const image = imageOf(name);
            const expected = await run(USUAL, image, createMemoryDirectory(), 3);
            const folder = createMemoryDirectory();
            const cold = await run(APART, image, folder, 3);
            const warm = await run(APART, image, folder, 3);
            t.diagnostic(['regions', 'firstsApart', 'takenUnformed', 'cacheHits', 'cacheMisses',
                'missBytes'].map(key=>`${key} ${cold.did[key]} then ${warm.did[key]}`).join(', '));
            for (const [what, ran] of Object.entries({ cold, warm }))
            {
                assert.deepEqual(ran.losses, [], what);
                assert.deepEqual(ran.sums, expected.sums, what);
                assert.ok(ran.did.regions > 0, `${what}: translated`);
                assert.equal(ran.did.refused?.batch ?? 0, 0, `${what}: no module refused`);
            }
            assert.ok(cold.did.firstsApart > 0, 'formed on the translator');
            assert.ok(warm.did.takenUnformed > 0, 'taken from the store by its record');
        });
}

test('the store of other code gives none of it, and what is there is formed by a translator',
    { timeout: 180_000 }, async()=>{
        // xor eax, eax; mov ecx, 200000; L: add eax, 3; dec ecx; jnz L; hlt
        const image = Uint8Array.of(0x31, 0xc0, 0xb9, 0x40, 0x0d, 3, 0, 0x83, 0xc0, 3, 0x49, 0x75,
            0xfa, 0xf4);
        const folder = createMemoryDirectory();
        const before = await run(APART, image, folder, 3);
        assert.deepEqual(before.sums, Array(3).fill((600_000).toString(16)));
        const changed = image.slice();
        changed[9] = 5;
        const expected = await run(USUAL, changed, createMemoryDirectory(), 3);
        const after = await run(APART, changed, folder, 3);
        const again = await run(APART, changed, folder, 3);
        assert.deepEqual(expected.sums, Array(3).fill((1_000_000).toString(16)));
        assert.deepEqual([after.sums, again.sums], [expected.sums, expected.sums]);
        assert.deepEqual([...after.losses, ...again.losses], []);
        assert.ok(after.did.missBytes > 0, 'a record of other bytes was met');
        assert.ok(after.did.firstsApart > 0, 'its address formed on the translator');
        assert.deepEqual([again.did.firstsApart, again.did.missBytes], [0, 0],
            'and its record in the place of the other');
    });
