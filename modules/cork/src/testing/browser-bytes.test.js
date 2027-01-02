/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The tests' calls answer shared memory as a browser's, and plain memory as they did. */

import { test } from 'node:test';
import assert from 'node:assert/strict';

const SHARED = new Uint8Array(new SharedArrayBuffer(4));
const PLAIN = Uint8Array.of(0x61, 0x62);

test('shared memory is refused where a browser refuses it', ()=>{
    for (const input of [SHARED, SHARED.buffer, new DataView(SHARED.buffer)])
    {
        assert.throws(()=>new TextDecoder().decode(input), TypeError);
        assert.throws(()=>new Blob([PLAIN, /** @type {any} */ (input)]), TypeError);
    }
    assert.throws(()=>new TextEncoder().encodeInto('ab', SHARED), TypeError);
});

test('plain memory is taken as ever', async()=>{
    assert.equal(new TextDecoder().decode(PLAIN), 'ab');
    assert.equal(new TextDecoder().decode(), '');
    assert.deepEqual(new TextEncoder().encodeInto('ab', new Uint8Array(2)),
        { read: 2, written: 2 });
    const blob = new Blob([PLAIN, 'c']);
    assert.ok(blob instanceof Blob);
    assert.equal(await blob.text(), 'abc');
    assert.equal(new Blob().size, 0);
});
