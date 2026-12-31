/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crossingFiles } from './crossing-files.js';

/** A handle of a browser that clones none, as a function is refused by any. @param {string} text */
const refused = text=>({ kind: 'file', getFile: async()=>new Blob([text]) });
/** The origin's own files: those `held` by their path. @param {Map<any, string[]>} held */
const rootOf = held=>async()=>({ resolve: async(/** @type {any} */ file)=>held.get(file) ?? null });

test('options with no handle in them are the same options', async()=>{
    for (const options of [{ imagePath: 'a' }, { imagePath: 'a', bundle: { file: new Blob(['x']),
        layers: [{ id: 'l', file: new Blob(['y']) }] }, layers: [{ id: 'm', url: 'u' }] }])
    {
        assert.equal(await crossingFiles(options, ()=>assert.fail('asked the origin')), options);
    }
});

test('a handle goes by its place in the origin, else as the file it stands for', async()=>{
    const own = refused('own');
    const picked = refused('picked');
    const options = { imagePath: 'a', bundle: { id: 'b', file: own,
        layers: [{ id: 'l', file: picked }, { id: 'n', url: 'u' }] },
    layers: [{ id: 'm', file: own }] };
    const crossed = /** @type {any} */ (await crossingFiles(options,
        rootOf(new Map([[own, ['bundles', 'game.btl']]]))));
    assert.deepEqual(crossed.bundle.file, { opfs: ['bundles', 'game.btl'] });
    assert.deepEqual(crossed.layers, [{ id: 'm', file: { opfs: ['bundles', 'game.btl'] } }]);
    assert.equal(await crossed.bundle.layers[0].file.text(), 'picked');
    assert.deepEqual(crossed.bundle.layers[1], { id: 'n', url: 'u' });
    structuredClone(crossed);
    assert.equal(options.bundle.file, own, 'what the page gave is as it was');
});

test('an origin that cannot say where a handle is leaves it to its file', async()=>{
    for (const root of [async()=>({}), async()=>{
        throw new DOMException('no origin files here', 'SecurityError');
    }])
    {
        const crossed = /** @type {any} */ (
            await crossingFiles({ bundle: { file: refused('it') } }, root));
        assert.equal(await crossed.bundle.file.text(), 'it');
    }
});
