/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a moved image's page makes as it is brought in, by code V8 has not compiled, as at a
 * program's start: nothing for each relocation block of the image. A file of its own, as the
 * flags are the process's.
 */

import { setFlagsFromString } from 'node:v8';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesAllocatedBy } from '../layers/graphics/opengl/allocation.fixture.js';
import { laidRanges } from './laid-image.js';

setFlagsFromString('--no-opt');
setFlagsFromString('--no-maglev');
setFlagsFromString('--no-sparkplug');

test('a page of a moved image is fixed up with nothing made for others\' blocks', async()=>{
    const PAGES = 400;
    /** A block of four words to fix, at the page's first bytes, and its heading. */
    const BLOCK = 16;
    const directory = PAGES * 4096;
    const file = new Uint8Array(directory + PAGES * BLOCK);
    const view = new DataView(file.buffer);
    for (let page = 0; page < PAGES; page++)
    {
        const at = directory + page * BLOCK;
        view.setUint32(at, page * 4096, true);
        view.setUint32(at + 4, BLOCK, true);
        for (let k = 0; k < 4; k++)
        {
            view.setUint32(page * 4096 + k * 16, 0x400000 + page * 100 + k, true);
            view.setUint16(at + 8 + k * 2, 3 << 12 | k * 16, true);
        }
    }
    const read = laidRanges(/** @type {any} */ ({ read: (/** @type {number} */ at, /** @type {Uint8Array} */ out)=>{
        out.set(file.subarray(at, at + out.length));
        return true;
    } }), { base: 0x500000, size: file.length, runs: [[0, 0, file.length]], delta: 0x100000,
        relocations: { address: directory, size: PAGES * BLOCK }, imageBaseAt: -1, width: 4,
        writable: [] });
    const out = new Uint8Array(4096);
    const words = new DataView(out.buffer);
    let wrong = 0;
    const made = await bytesAllocatedBy(()=>{
        for (let page = 0; page < PAGES; page++)
        {
            read(page * 4096, out);
            for (let k = 0; k < 4; k++)
            {
                wrong += words.getUint32(k * 16, true) === 0x500000 + page * 100 + k ? 0 : 1;
            }
        }
    }, { interval: 1024 });
    assert.equal(wrong, 0);
    // An iterator's step and a block unpacked for each: some 170 bytes a block, 68 KB a page.
    assert.ok(made / PAGES < 4096, `${made / PAGES} bytes a page`);
});
