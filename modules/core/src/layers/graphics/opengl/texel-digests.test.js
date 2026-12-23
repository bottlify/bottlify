/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import * as source from './texel-digests.js';

/** The module as a production bundle has it: its guards folded (`scripts/build.mjs`). */
const shipped = async()=>{
    const { outputFiles: [{ text }] } = buildSync({ bundle: true, write: false, format: 'esm',
        minifySyntax: true, define: { 'import.meta.BOTTLIFY_DIAGNOSTICS': 'false' },
        entryPoints: [fileURLToPath(new URL('./texel-digests.js', import.meta.url))] });
    return import(`data:text/javascript,${encodeURIComponent(text)}`);
};

/** Bytes that count how often one of them is read, handed over in each of the three ways. */
const readsOf = (/** @type {typeof source} */ digests)=>{
    let reads = 0;
    const bytes = /** @type {any} */ (new Proxy({ length: 16 }, { get: (_, key)=>{
        reads += key === 'length' ? 0 : 1;
        return key === 'length' ? 16 : 7;
    } }));
    digests.digestRows({ rowOf: ()=>bytes }, 4, 4, 4, 0x1000);
    digests.digestImage(bytes, 0xde1, 0, 4, 4);
    digests.digestBlocks(bytes, 0, 4, 4, null);
    return reads;
};

test('a bundle that ships looks at no byte of a texture for a report nobody reads', async()=>{
    const digests = await shipped();
    digests.askDigests();
    assert.equal(readsOf(digests), 0);
    assert.deepEqual([digests.pixelDigests, digests.imageDigests, digests.compressedDigests],
        [[], [], []]);
});

test('a run that asks has each upload by its size, its place and what it holds; no other'
    + ' looks', ()=>{
    assert.equal(readsOf(source), 0, 'not asked');
    source.askDigests();
    assert.ok(readsOf(source) >= 6 * 16, 'every byte is in a digest');
    const one = Uint8Array.of(1, 2, 3, 4);
    const other = Uint8Array.of(1, 2, 3, 5);
    source.digestRows({ rowOf: y=>(y === 0 ? one : other) }, 2, 1, 2, 0x2000);
    source.digestRows({ rowOf: y=>(y === 0 ? one : one) }, 2, 1, 2, 0x2000);
    const [first, second] = source.pixelDigests.slice(-2);
    assert.match(first, /^1x2@2000:[\da-f]+$/);
    assert.notEqual(first, second, 'a byte that differs is seen');
    source.digestImage(one, 0x806f, 1, 1, 1, 3);
    assert.match(String(source.imageDigests.at(-1)), /^806f:1:1x1x3:[\da-f]+$/);
    assert.equal(source.imageTimes.length, source.imageDigests.length);
    source.digestBlocks(one, 2, 4, 4, one);
    assert.match(String(source.compressedDigests.at(-1)), /^2:4x4@-:[\da-f]+$/);
});
