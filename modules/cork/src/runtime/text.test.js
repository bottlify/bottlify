/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeText } from './text.js';
import { entryOf, readEntry } from './kept.js';
import { packRegion, unpackRegion } from './cache.js';

/**
 * Runs `work` with TextDecoder refusing a view of shared memory, as a browser's does
 * ("The provided ArrayBufferView value must not be shared"); node's decodes it.
 *
 * @template T @param {() => T} work @returns {T}
 */
function asBrowser(work){
    const decode = TextDecoder.prototype.decode;
    /** @param {any} input @param {any} [options] */
    TextDecoder.prototype.decode = function(input, options){
        if (input && /** @type {any} */ (input).buffer instanceof SharedArrayBuffer)
        {
            throw new TypeError('The provided ArrayBufferView value must not be shared.');
        }
        return decode.call(this, input, options);
    };
    try
    {
        return work();
    }
    finally
    {
        TextDecoder.prototype.decode = decode;
    }
}

/** @param {Uint8Array} bytes */
const shared = bytes=>{
    const copy = new Uint8Array(new SharedArrayBuffer(bytes.length));
    copy.set(bytes);
    return copy;
};

test('text in shared memory is decoded where a browser refuses to decode it in place', ()=>{
    const bytes = shared(new TextEncoder().encode('kept'));
    assert.equal(asBrowser(()=>decodeText(bytes)), 'kept');
});

test('a cache record and a kept entry read from shared memory, as the run\'s cache holds them',
    ()=>{
        const record = shared(packRegion({
            module: new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]),
            labels: [[0x1000, 0]], cut: [], entryTop: 6, instructions: 42 }));
        assert.equal(asBrowser(()=>unpackRegion(record))?.instructions, 42);
        const entry = entryOf('ké:4198400', [3], { functions: [[1, [1], [1], 8]], own: 0,
            calls: [], body: new Uint8Array(8),
            region: { labels: [[1, 0]], cut: [], entryTop: 0, instructions: 1,
                closed: [], unsupported: [], refusals: [], relaxedReads: [],
                x87RelaxedReads: 0 } });
        const bytes = new Uint8Array(new SharedArrayBuffer(entry.length));
        entry.write(bytes, 0);
        assert.equal(asBrowser(()=>readEntry(bytes)).key, 'ké:4198400');
    });
