/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The benchmark's programs on a thread whose run refuses the translator's tables now and then,
 * against one that has them always: the same sums, nothing failed or lost, and code translated
 * in the end. The tables begin so small that nearly every region asks for more; the refusals
 * fall where a seed puts them, on forming, emitting, relinking and a store's records alike.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMemory } from '@bottlify/cellar';
import { placeWorkspaceIn, releaseWorkspace } from '../../../../../cork/src/emit/workspace.js';
import * as engine from '../../../../../cork/src/index.js';
import * as recordFrames from '../../../../../cork/src/runtime/record-frame.js';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { placeTestWorkspace } from '../../../../../cork/src/testing/workspace.fixture.js';
import { createDirectoryTranslationStore } from '../../../process/directory-translation-store.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';
import { createMemoryDirectory } from './translation-store.js';

const IMAGES = new URL('../../../../../cork/bench/micro/', import.meta.url);
const IMAGE_BASE = 0x401000;
const ENTRY_VECTOR = 0x7000;
const CALLS = 6;

/** This thread's tables, in a run that refuses the asks `refuses` says: `small` has them as
 * small as they began, for a thread keeps what it grew to. @param {() => boolean} refuses */
async function tablesIn(refuses){
    const run = await createMemory({ memory: { hot: 64 << 20 } });
    const handle = /** @type {any} */ ({ memory: run.memory, pages: run.pages,
        give: (/** @type {number} */ at)=>run.give(at),
        place: (/** @type {number} */ wanted, /** @type {any} */ options)=>{
            if (refuses())
            {
                throw Object.assign(new RangeError(`no room for ${wanted} bytes`),
                    { name: 'RoomRefused' });
            }
            return run.place(wanted, options);
        } });
    const small = ()=>{
        releaseWorkspace();
        placeWorkspaceIn(handle, 1 << 10);
    };
    small();
    return small;
}

/**
 * Some calls of a program's main, each to its `hlt`, on a store kept in `folder`.
 * @param {string} name @param {32 | 64} bits @param {Record<string, unknown>} cork
 * @param {ReturnType<typeof createMemoryDirectory>} folder @param {() => void} small
 */
async function sumsOf(name, bits, cork, folder, small){
    const image = new Uint8Array(readFileSync(new URL(
        bits === 64 ? `images64/${name}-x64.bin` : `images/${name}-x87.bin`, IMAGES)));
    const store = await createDirectoryTranslationStore(folder, 'bench', recordFrames);
    await store.prepare();
    /** @type {string[]} */
    const said = [];
    const host = createCorkHost({ memoryBudget: testAccount(), engine, memorySize: 16 << 20,
        trapPort: 0xb077, entryVector: ENTRY_VECTOR, initialStack: 0x800000,
        ...bits === 64 ? { bits } : {}, onLoss: (/** @type {string} */ loss)=>said.push(loss),
        cork: { store, bundleId: 'bench', timings: true, hotThreshold: 2, hotDecay: 0,
            sliceMs: Infinity, relinkAfter: 1, relinkQuiet: 0, ...cork } });
    host.writePhysical(IMAGE_BASE, image);
    host.writePhysical(ENTRY_VECTOR, Uint8Array.of(0, 0x10, 0x40, 0, 0, 0, 0, 0));
    const sums = [];
    // And on till code runs translated: what was refused last is asked for again on a timer, and
    // a translator may load yet. A region the program never came to is let go by a relink.
    const none = ()=>host.cork().diagnostics().regions === 0;
    for (let call = 0; call < CALLS || call < 500 && none(); call++)
    {
        call < CALLS || await new Promise(resolve=>setTimeout(resolve, 10));
        host.runSlice(100_000);
        while (!host.halted())
        {
            small();
            host.formPending();
            await new Promise(resolve=>setImmediate(resolve));
            host.runSlice(100_000);
        }
        call < CALLS && sums.push((host.readReg32('eax') >>> 0).toString(16));
    }
    const did = host.cork().diagnostics();
    await host.cork().flush();
    host.cork().dispose?.();
    await store.close();
    return { sums, said, did };
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [name, worker] of /** @type {[string, boolean][]} */ ([['crc', false],
        ['load', false], ['patch', false], ['vcall', false], ['game', true], ['vm', true]]))
    {
        test(`${name} at ${bits} bits, ${worker ? 'beside a translator' : 'translating itself'},`
            + ' in a run that refuses tables now and then', { timeout: 120_000 }, async t=>{
            t.after(async()=>{
                releaseWorkspace();
                await placeTestWorkspace();
            });
            const whole = await sumsOf(name, bits, { worker }, createMemoryDirectory(),
                await tablesIn(()=>false));
            const next = random(bits + name.length);
            let refused = 0;
            const small = await tablesIn(()=>{
                const refuses = next() < 0.4;
                refused += Number(refuses);
                return refuses;
            });
            const folder = createMemoryDirectory();
            const cold = await sumsOf(name, bits, { worker }, folder, small);
            const warm = await sumsOf(name, bits, { worker }, folder, small);
            t.diagnostic(`${refused} refused, ${cold.did.noTables} then ${warm.did.noTables}`
                + ` waited; regions ${whole.did.regions}, ${cold.did.regions},`
                + ` ${warm.did.regions}; relinked ${cold.did.relinked}, ${warm.did.relinked}`);
            assert.deepEqual([cold.sums, warm.sums], [whole.sums, whole.sums]);
            assert.deepEqual([...cold.said, ...warm.said], []);
            assert.ok(refused > 0 && cold.did.noTables > 0, 'tables were refused');
            assert.ok(cold.did.regions > 0 && warm.did.regions > 0, 'and code was translated');
            assert.deepEqual([cold.did.emitFailures, warm.did.emitFailures], [0, 0]);
            assert.deepEqual([cold, warm].map(({ did })=>did.refused?.batch ?? 0), [0, 0],
                'no module refused');
        });
    }
}
