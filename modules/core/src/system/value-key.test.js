/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * value-key.js keys a table by a value as `JSON.stringify` did: two values
 * the same JSON are one key and hash the same, two values different JSON stay
 * two keys.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ValueMap, hashOf, sameValue } from './value-key.js';

/** Values that JSON writes alike or apart in each way it can. */
const VALUES = [
    null, undefined, true, false, 0, -0, 1, 1.5, -1.5, NaN, Infinity, -Infinity, '', '0', '1',
    'null', 'true', [], [null], [undefined], [0], [-0], ['0'], [1, 2], [2, 1], [[1], 2], [1, [2]],
    {}, { a: 1 }, { a: 1, b: undefined }, { a: 1, b: 2 }, { b: 2, a: 1 }, { a: [1] }, { a: '1' },
    { a: null }, { a: NaN }, { 0: 1 }, { a: { b: 1 } }, { a: { b: 1, c: 2 } }, { a: 1, f(){} },
    Object.freeze({ Filter: 0x15, BorderColor: Object.freeze([0, 0, 0, 1]), MinLOD: -0 }),
    Object.freeze({ Filter: 0x15, BorderColor: Object.freeze([0, 0, 0, 1]), MinLOD: 0 }),
    Object.freeze({ Filter: 0x15, BorderColor: Object.freeze([0, 0, 1, 0]), MinLOD: 0 }),
];

test('two values are the same exactly where their JSON is, and then hash the same', ()=>{
    for (const a of VALUES)
    {
        for (const b of VALUES)
        {
            const json = JSON.stringify(a) === JSON.stringify(b);
            assert.equal(sameValue(a, b), json,
                `${JSON.stringify(a)} against ${JSON.stringify(b)}`);
            if (json)
            {
                assert.equal(hashOf(a), hashOf(b));
            }
        }
    }
});

test('a table finds a value by its content, keeps different ones apart, and lets one go', ()=>{
    /** @type {ValueMap<string>} */
    const table = new ValueMap();
    table.set({ mag: 'linear', lod: [0, 32] }, 'first');
    table.set({ mag: 'linear', lod: [0, 31] }, 'second');
    assert.equal(table.size, 2);
    assert.equal(table.get({ mag: 'linear', lod: [0, 32] }), 'first');
    assert.equal(table.get({ mag: 'linear', lod: [0, 31], extra: undefined }), 'second');
    assert.equal(table.get({ lod: [0, 32], mag: 'linear' }), undefined);
    table.set({ mag: 'linear', lod: [-0, 32] }, 'again');
    assert.equal(table.size, 2);
    assert.equal(table.get({ mag: 'linear', lod: [0, 32] }), 'again');
    assert.equal(table.delete({ mag: 'linear', lod: [0, 32] }), true);
    assert.equal(table.delete({ mag: 'linear', lod: [0, 32] }), false);
    assert.equal(table.size, 1);
    assert.equal(table.get({ mag: 'linear', lod: [0, 32] }), undefined);
});

test('a BigInt, which JSON refuses, is refused as a key', ()=>{
    assert.throws(()=>hashOf({ a: 1n }), TypeError);
});

test('a value hashes as it always did: the hash is a contract of the keys tables hold', ()=>{
    const values = [null, undefined, true, 0, -0, 1.5, NaN, 'abc', '', [],
        [1, 'x', null, undefined], {}, { a: 1, b: undefined, c: [true, { d: 'e' }] },
        { minFilter: 'linear', magFilter: 'nearest', addressModeU: 'repeat', lodMaxClamp: 32,
            maxAnisotropy: 1 }];
    assert.deepEqual(values.map(hashOf), [67918732, 202139684, 101473970, 1326852747,
        1326852747, 1158556299, 67918732, 1825960032, 808256, 3178337891, 3774059584,
        2809083178, 1948631074, 2318111990]);
});

/** A sampler's description found again 5000 times: the least the finds made in four windows. */
const GETS_PROGRAM = `
import { Session } from 'node:inspector/promises';
const { ValueMap } = await import(new URL('./value-key.js', ${JSON.stringify(import.meta.url)}));
const table = new ValueMap();
const keys = Array.from({ length: 16 }, (_, i)=>({ minFilter: 'linear',
    magFilter: i & 1 ? 'nearest' : 'linear', addressModeU: 'repeat', lodMaxClamp: 32 + i }));
keys.forEach((key, i)=>table.set(key, i));
const gets = ()=>{
    for (let n = 0; n < 5000; n++) table.get(keys[n & 15]);
};
for (let round = 0; round < 40; round++) gets();
const session = new Session();
session.connect();
await session.post('HeapProfiler.enable');
let least = Infinity;
for (let window = 0; window < 4; window++)
{
    await session.post('HeapProfiler.startSampling', { samplingInterval: 256,
        includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
    gets();
    const { profile } = await session.post('HeapProfiler.stopSampling');
    let bytes = 0;
    const walk = node=>{
        bytes += /value-key|hash\\.js/.test(node.callFrame.url) ? node.selfSize : 0;
        node.children.forEach(walk);
    };
    walk(profile.head);
    least = Math.min(least, bytes);
}
console.log(least);
`;

test('a value found again makes nothing in the browser\'s engine', async t=>{
    const { existsSync } = await import('node:fs');
    const { execFileSync } = await import('node:child_process');
    const { ELECTRON_BINARY } = await import('../../../../tools/lib/electron-sym/where.mjs');
    if (!existsSync(ELECTRON_BINARY))
    {
        t.skip(`no Electron at ${ELECTRON_BINARY} (tools/run/electron-sym.mjs fetch)`);
        return;
    }
    const out = execFileSync(ELECTRON_BINARY, ['--input-type=module', '-e', GETS_PROGRAM],
        { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    const bytes = Number(out.trim().split('\n').at(-1));
    // Its small integers are 31 bits: a 32-bit hash handed from part to part was a number
    // made at each, 600 KB here.
    assert.ok(bytes < 8192, `${bytes} bytes for 5000 finds`);
});
