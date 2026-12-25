/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { MODE_64 } from '../decode/decoder.js';
import { formRegion } from '../region.js';
import { emitBatch } from '../runtime/emit-built.js';
import { ownLayout } from '../runtime/layout.js';
import { okCount } from '../runtime/batch-rows.js';
import { ModuleBuilder } from '../wasm/encoder.js';
import { planInTables } from './memory.js';
import { emitRegion } from './region.js';
import { prepareModule } from './module.js';
import { closeTables, openTables, placeWorkerWorkspace, releaseWorkspace } from './workspace.js';
import { calls, longProgram, pairs } from '../testing/plan-limits.fixture.js';

const AT = 0x401000;

/** @param {number[]} code @param {32 | 64} bits */
const regionOf = (code, bits)=>formRegion(at=>code[at - AT] ?? 0xf4, AT,
    { maxBlocks: 512, ...bits === 64 ? { mode: MODE_64 } : {} });

/** @param {number[]} code @param {32 | 64} bits @param {number} bytes  the workspace's */
function emittedIn(code, bits, bytes){
    const memory = new WebAssembly.Memory({ initial: 65, maximum: 65, shared: true });
    placeWorkerWorkspace(memory, 65536, bytes);
    try
    {
        const layout = ownLayout({ ramSize: 16 << 20, hashSlots: 1 << 12, bits });
        const { module, rows } = emitBatch([{ region: regionOf(code, bits), entryTop: 0 }], layout,
            { simd: true, tailCalls: true }, { hash: true, callReturn: true });
        assert.equal(okCount(rows), 1);
        return createHash('sha256').update(module).digest('hex');
    }
    finally
    {
        releaseWorkspace();
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a region's code does not hang on the room its translator has, ${bits}-bit`, ()=>{
        for (const code of [longProgram(1, 4000, 12), longProgram(2, 2500, 6),
            longProgram(3, 1000, 12), longProgram(4, 7000, 400), calls(20), calls(200)])
        {
            const [least, ...others] = [512, 640, 1024, 4096].map(kilobytes=>
                emittedIn(code, bits, kilobytes * 1024));
            others.forEach(one=>assert.equal(one, least));
        }
    });

    test(`a region's plan is given up by what the region is made of, ${bits}-bit`, ()=>{
        placeWorkerWorkspace(new WebAssembly.Memory({ initial: 65, maximum: 65, shared: true }),
            65536, 4 << 20);
        openTables();
        try
        {
            const planned = (/** @type {number[]} */ code)=>
                planInTables(regionOf(code, bits).blocks, {}) !== null;
            assert.ok(planned(pairs(1500)));
            assert.ok(!planned(pairs(2040)));
        }
        finally
        {
            closeTables();
            releaseWorkspace();
        }
    });

    test(`a stack too many calls reach the same blocks with is not bounded, ${bits}-bit`, ()=>{
        placeWorkerWorkspace(new WebAssembly.Memory({ initial: 65, maximum: 65, shared: true }),
            65536, 4 << 20);
        try
        {
            const layout = ownLayout({ ramSize: 16 << 20, hashSlots: 1 << 12, bits });
            const features = { simd: true, tailCalls: true };
            const proofsOf = (/** @type {number} */ count)=>{
                const m = new ModuleBuilder();
                const context = prepareModule(m, layout, features, {}, { hash: true,
                    callReturn: true });
                return emitRegion(context, regionOf(calls(count), bits), {}).stackProofs;
            };
            assert.ok(proofsOf(50) >= 0);
            assert.equal(proofsOf(200), -1);
        }
        finally
        {
            releaseWorkspace();
        }
    });
}
