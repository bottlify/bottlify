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
import { emitRegion, prepareModule } from './region.js';
import { closeTables, openTables, placeWorkerWorkspace, releaseWorkspace } from './workspace.js';

const AT = 0x401000;

/** Loads, stores, pushes and branches, `count` of them, a branch every `every`.
 * @param {number} seed @param {number} count @param {number} every */
function program(seed, count, every){
    let state = seed;
    const pick = (/** @type {number} */ n)=>
        (state = Math.imul(state, 1103515245) + 12345 >>> 0) % n;
    const code = [];
    for (let i = 0; i < count; i++)
    {
        const kind = i % every === every - 1 ? 9 : pick(9);
        const base = [0, 1, 2, 3, 6, 7][pick(6)];
        code.push(...kind === 9 ? [0x75, pick(2) * 2, 0x90, 0x90]
            : kind < 5 ? [pick(2) === 0 ? 0x89 : 0x8b, 0x80 | pick(8) << 3 | base, pick(256),
                pick(16), 0, 0]
                : kind < 6 ? [0x50 | pick(4)] : kind < 7 ? [0x58 | pick(4)]
                    : kind < 8 ? [0x83, 0xc0 | base, pick(100)] : [0x01, 0xc0 | pick(4)]);
    }
    return [...code, 0xc3];
}

/** `count` calls out of the region, a branch after each to one tail of forty blocks: esp is proved
 * anew at every return, and the tail is reached from each of them. @param {number} count */
function calls(count){
    const code = [];
    for (let i = 0; i < count; i++)
    {
        const past = 11 * (count - i - 1);
        // call far away; jz to the tail.
        code.push(0xe8, 0, 0, 0x10, 0, 0x0f, 0x84, past & 0xff, past >> 8, 0, 0);
    }
    return [...code, ...Array(39).fill([0x74, 0]).flat(), 0xc3];
}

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
        for (const code of [program(1, 4000, 12), program(2, 2500, 6), program(3, 1000, 12),
            program(4, 7000, 400), calls(20), calls(200)])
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
            // mov [eax], edx; mov eax, [eax]: a window of its own at each pair.
            const pairs = (/** @type {number} */ count)=>
                [...Array(count).fill([0x89, 0x10, 0x8b, 0]).flat(), 0xc3];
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
