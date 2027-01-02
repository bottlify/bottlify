/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The tessellator's passes are one text, in files for the cores in Rust and in a module for the
 * JavaScript, and what Rust takes for the most a patch makes is what the reference makes of it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TESSELLATOR_WGSL, TESS_SCAN_WGSL } from '../d3d10/tessellator-wgsl.js';
import { patchMost } from '../d3d10/tessellation.js';

const here = (/** @type {string} */ name)=>readFileSync(new URL(name, import.meta.url), 'utf8');

test('the texts are the JavaScript\'s', ()=>{
    assert.equal(here('tessellator.wgsl'), TESSELLATOR_WGSL.trimStart());
    assert.equal(here('tessellatorSums.wgsl'), TESS_SCAN_WGSL.trimStart());
});

test('the most a patch makes is what the reference makes at the largest factors', ()=>{
    const table = here('tessellator.rs').split('const MOST')[1].split('= [')[1];
    const numbers = [...table.matchAll(/\((\d+), (\d+)\)/g)].map(([, a, b])=>[+a, +b]);
    const expected = /** @type {const} */ (['isoline', 'tri', 'quad']).flatMap(domain=>
        [0, 1, 2, 3].flatMap(partitioning=>[0, 1, 2].map(output=>{
            const { points, indices } = patchMost(domain, partitioning, output);
            return [points, indices];
        })));
    assert.deepEqual(numbers, expected);
});
