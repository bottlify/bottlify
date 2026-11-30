/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reserveFlags } from '@bottlify/cellar';
import { forgetLater, readStore } from './store.js';
import { openRunCache } from '../../process/run-cache.js';
import { fakeOpfs } from '../filesystem/internal/opfs.fixture.js';

const KEPT = reserveFlags({ disk: 'kept' });

test('what a run kept is read off the store\'s index without a keeper', async()=>{
    const opfs = fakeOpfs();
    assert.equal(await readStore(opfs.root), null, 'no store yet');
    const run = await openRunCache({ budget: 16 << 20, store: opfs.root });
    assert.ok(run.reader.put('blocks/x/1', new Uint8Array(3000).fill(7), KEPT));
    assert.ok(run.save());
    run.close();
    const saved = await readStore(opfs.root);
    assert.ok(saved);
    const place = saved.bodies.get('blocks/x/1');
    assert.ok(place);
    assert.equal(place.length, 3000);
    const bytes = new Uint8Array(await saved.slice(place).arrayBuffer());
    assert.ok(bytes.every(byte=>byte === 7));
});

test('names a page let go of while no run held the store go as the next run opens it, '
    + 'the others stay', async()=>{
    const opfs = fakeOpfs();
    const first = await openRunCache({ budget: 16 << 20, store: opfs.root });
    assert.ok(first.reader.put('blocks/x/1', new Uint8Array(3000), KEPT));
    assert.ok(first.reader.put('blocks/y/1', new Uint8Array(3000), KEPT));
    first.close();
    await forgetLater(opfs.root, ['blocks/x/']);
    const second = await openRunCache({ budget: 16 << 20, store: opfs.root,
        onLoss: detail=>assert.fail(detail) });
    try
    {
        assert.equal(second.reader.look('blocks/x/1'), null, 'let go of');
        assert.equal(second.reader.look('blocks/y/1'), 'cold', 'kept');
    }
    finally
    {
        second.close();
    }
    const saved = await readStore(opfs.root);
    assert.deepEqual([...saved?.bodies.keys() ?? []], ['blocks/y/1'], 'and the index says so');
    assert.ok(!opfs.names('bottlify-cache.v1').includes('forget'), 'the list taken away');
});
