/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { bareGlobals } from './bare-globals.mjs';

test('a bundle asks the global object for the clock once, however often it reads it', async()=>{
    const { outputFiles: [{ text }] } = await build({ write: false, bundle: true, format: 'iife',
        inject: [fileURLToPath(new URL('./host-globals.js', import.meta.url))],
        stdin: { contents: 'for (let k = 0; k < 100; k++) out(performance.now());' } });
    let asked = 0;
    let read = 0;
    const context = { out: ()=>read++ };
    Object.defineProperty(context, 'performance', { get(){
        asked++;
        return { now: ()=>0 };
    } });
    runInNewContext(text, context);
    assert.deepEqual([asked, read], [1, 100]);
});

test('a bundle built without the constant is told, one with it is not', async()=>{
    const of = async(/** @type {string[]} */ inject)=>(await build({ write: false, bundle: true,
        minify: true, format: 'esm', inject,
        stdin: { contents: 'export const at = ()=>performance.now();'
            + ' export const own = { performance: 1 }; own.performance.toFixed();' } }))
        .outputFiles[0].text;
    const constant = fileURLToPath(new URL('./host-globals.js', import.meta.url));
    const told = bareGlobals(new Map([['with.js', await of([constant])],
        ['bare.js', await of([])]]));
    assert.deepEqual(told, ['bare.js: 1 uses of the global performance']);
});
