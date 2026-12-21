/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formRegion } from '../region.js';
import { piece } from '../testing/seeded-pieces.js';
import { relinkBatch, relinkJob } from './emit-built.js';
import { keptEmitCache } from './kept.js';
import { createKeptTally } from './kept-tally.js';
import { ownLayout } from './layout.js';

const ok = /** @type {any} */ ({ ok: true });

test('a body is counted by its reads, its region\'s relink and who wrote it', ()=>{
    const tally = createKeptTally();
    for (const [name, bytes] of /** @type {[string, number][]} */ ([['a', 10], ['b', 20],
        ['c', 40]]))
    {
        tally.wrote(name, bytes);
    }
    // A relink takes a; b's region is emitted again as d; c's code changed, and it stays.
    tally.wrote('d', 80);
    const changed = /** @type {any} */ ({ ok: false, message: 'changed' });
    tally.batch({ results: [ok, ok, changed], keptAs: ['x a', 'x d', 'x c'],
        keptHow: ['taken', 'emitted: context differs', 'emitted: changed'] },
    ['x a', 'x b', 'x c']);
    // Another runtime's body, and one not kept.
    tally.batch({ results: [ok, ok], keptAs: ['x other', '!too large'],
        keptHow: ['taken', 'emitted: never'] });
    assert.deepEqual(tally.figures(), {
        written: { bodies: 4, bytes: 150 }, neverRead: { bodies: 3, bytes: 140 },
        readOnce: { bodies: 1, bytes: 10 }, readMore: { bodies: 0, bytes: 0 },
        relinked: { bodies: 3, bytes: 110 }, elsewhere: { bodies: 1, reads: 1 } });
    tally.batch({ results: [ok], keptAs: ['x a'], keptHow: ['taken'] });
    assert.deepEqual(tally.figures().readMore, { bodies: 1, bytes: 10 });
    // Another function under the name is another body.
    tally.wrote('a', 11);
    assert.deepEqual(tally.figures().neverRead, { bodies: 4, bytes: 151 });
});

test('a relink told what its regions were kept as counts the function it takes', ()=>{
    const layout = ownLayout({ ramSize: 16 << 20 });
    const features = { simd: true, tailCalls: true, defaultNaNNegative: false };
    const { code } = piece(3, 50, 5);
    const page = new Uint8Array(4096).fill(0xf4);
    page.set(code);
    const region = formRegion(address=>page[address & 0xfff], 0x2000, { maxBlocks: 128 });
    const relink = { jobs: [relinkJob(region, { entryTop: 0 }, {})],
        pages: /** @type {[number, Uint8Array][]} */ ([[2, page]]), form: { maxBlocks: 128 } };
    /** @type {Map<string, Uint8Array>} */
    const bodies = new Map();
    const tally = createKeptTally();
    const cache = keptEmitCache({
        with: (name, read)=>(bodies.has(name)
            ? read(/** @type {Uint8Array} */ (bodies.get(name))) : undefined),
        put: ()=>false,
        fill(name, length, write){
            const bytes = new Uint8Array(length);
            write(bytes);
            bodies.set(name, bytes);
            return true;
        } }, undefined, tally);
    const first = relinkBatch(relink, layout, features, { hash: true }, cache);
    const [[, { length }]] = bodies;
    const all = { bodies: 1, bytes: length };
    assert.deepEqual([tally.figures().neverRead, tally.figures().relinked],
        [all, { bodies: 0, bytes: 0 }]);
    const second = relinkBatch({ ...relink, kept: first.keptAs }, layout, features,
        { hash: true }, cache);
    assert.deepEqual(second.keptHow, ['taken']);
    assert.deepEqual([tally.figures().readOnce, tally.figures().relinked], [all, all]);
});
