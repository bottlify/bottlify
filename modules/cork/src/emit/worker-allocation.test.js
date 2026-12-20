/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Session } from 'node:inspector/promises';
import { bytesPerCall } from '../../../../tools/fixtures/allocation.mjs';
import { MODE_64 } from '../decode/decoder.js';
import { RUNTIME_HELPERS } from '../helpers.js';
import { formRegion } from '../region.js';
import { ownLayout } from '../runtime/layout.js';
import { Writer, valueBytes } from '../runtime/values.js';
import { ModuleBuilder } from '../wasm/encoder.js';
import { closeTables, i32Table, openTables } from './workspace.js';
import { emitRegion, finishModule, prepareModule } from './region.js';

test('a relink signature walks the helper records without making field pairs', async t=>{
    const form = { helpers: RUNTIME_HELPERS.slice(0, 64) };
    const bytes = valueBytes(form);
    const writer = new Writer(bytes, 0, true);
    const allocated = await bytesPerCall(()=>{
        writer.at = 0;
        writer.value(form);
    }, { calls: 100 });
    assert.ok(writer.same);
    assert.equal(writer.at, bytes.length);
    t.diagnostic(`${allocated} bytes/signature`);
    assert.ok(allocated < 1024);
});

test('a repeated workspace layout reuses its table headers', async t=>{
    const allocated = await bytesPerCall(()=>{
        openTables();
        try
        {
            for (let i = 0; i < 32; i++)
            {
                const words = i32Table(8 + i);
                assert.equal(words[0], 0);
                words[0] = 1;
            }
        }
        finally
        {
            closeTables();
        }
    }, { calls: 500 });
    t.diagnostic(`${allocated} bytes/layout`);
    assert.ok(allocated < 256);
});

const limits = {
    emitValueCase: 350, emitInstructions: 350,
    RegionEmitter: 10800, encode: 450, reachedInLoops: 80, storeMemoryState: 340,
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`worker emission allocations at ${bits} bits`, async t=>{
        // An inner branch rejoins the loop, then a return. Copies exercise both functions.
        const code = [0x8d, 0x40, 1, 0x85, 0xc0, 0x74, 2, 0xff, 0xc1,
            0xff, 0xca, 0x75, 0xf3, 0xc3];
        const region = formRegion(at=>code[at - 4096] ?? 0xf4, 4096,
            bits === 64 ? { mode: MODE_64 } : {});
        assert.ok(region.blocks.length >= 4);
        const layout = ownLayout({ ramSize: 16 << 20, bits });
        let copies = true;
        const emit = ()=>{
            const m = new ModuleBuilder();
            const context = prepareModule(m, layout, { simd: true, tailCalls: true }, {},
                { hash: true, callReturn: true, looseStacks: true });
            const result = emitRegion(context, region, { copies, checked: true });
            assert.equal(result.copiesIndex >= 0, copies);
            copies = !copies;
            finishModule(context, [result.functionIndex]);
            m.toBytes();
        };
        const calls = 256;
        for (let i = 0; i < calls; i++)
        {
            emit();
        }
        const session = new Session();
        session.connect();
        try
        {
            await session.post('HeapProfiler.startSampling', { samplingInterval: 128,
                includeObjectsCollectedByMinorGC: true, includeObjectsCollectedByMajorGC: true });
            for (let i = 0; i < calls; i++)
            {
                emit();
            }
            const { profile } = await session.post('HeapProfiler.stopSampling');
            const totals = new Map();
            /** @param {import('node:inspector').HeapProfiler.SamplingHeapProfileNode} node
             * @param {string} parent */
            function walk(node, parent){
                const { url, functionName } = node.callFrame;
                const name = url ? functionName : parent;
                totals.set(name, (totals.get(name) ?? 0) + node.selfSize);
                for (const child of node.children ?? [])
                {
                    walk(child, name);
                }
            }
            walk(profile.head, '');
            assert.ok(totals.get('RegionEmitter') > 0);
            // Path stores are specific to i386. Native iterator and collection
            // allocations are charged to the JavaScript frame that requested them.
            const budgets = bits === 32
                ? { ...limits, emitInstruction: 80, openSegment: 950, planPaths: 3350 }
                : { ...limits, returnLong: 285 };
            for (const [site, limit] of Object.entries(budgets))
            {
                await t.test(site, sub=>{
                    const bytes = (totals.get(site) ?? 0) / calls;
                    sub.diagnostic(`${bytes} bytes/region`);
                    assert.ok(bytes < limit, `${site} allocated ${bytes} bytes/region`);
                });
            }
        }
        finally
        {
            session.disconnect();
        }
    });
}
