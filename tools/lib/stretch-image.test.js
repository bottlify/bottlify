/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { imageFile } from '../../modules/cork/src/testing/images.js';
import { functionAt } from '../../modules/cork/src/runtime/code-map.js';
import { isFiles } from '../../modules/cork/src/runtime/code-maps.js';
import { askedAlike, imageAt, tellImage } from './stretch-image.mjs';

const BASE = 0x400000, SIZE = 0x40000;
/** Code of 0x20000 bytes from 0x1000 on: a nop a byte, a return at the end. */
const CODE = new Uint8Array(0x20000).fill(0x90);
CODE[CODE.length - 1] = 0xc3;

/** A host whose memory holds `bytes` from `at` on. @param {number} at @param {Uint8Array} bytes */
const hostWith = (at, bytes)=>({
    backed: (/** @type {number} */ frame)=>frame >= at >>> 16
        && frame < Math.ceil((at + SIZE) / 0x10000),
    readPhysical: (/** @type {number} */ from, /** @type {number} */ length)=>
        Uint8Array.from({ length }, (_, i)=>bytes[from + i - at - 0x1000] ?? 0),
});

test('an image is found in a stretch by its code, and what the program changed told apart', ()=>{
    const folder = mkdtempSync(join(tmpdir(), 'stretch-image-'));
    try
    {
        const path = join(folder, 'program.exe');
        writeFileSync(path, imageFile({ bits: 32, base: BASE, entry: 0x1000,
            sections: [{ at: 0x1000, bytes: CODE, code: true }] }));
        const there = CODE.slice();
        // A page unpacked over the file's, and one the record never had.
        there.fill(0xcc, 0x10000, 0x11000);
        there.fill(0, 0x3000, 0x4000);
        const image = imageAt(hostWith(BASE, there), path);
        assert.deepEqual(image.pages, { met: 31, same: 30 });
        assert.equal(functionAt(image.map, 0x1000), 0x1000);
        assert.deepEqual([0x1000, 0xffff, 0x10000, 0x1ffff, 0x20000].map(at=>
            isFiles(image.changed, BASE + at)), [true, true, false, false, true]);
        // Where the run had it elsewhere, that is to be said.
        const moved = hostWith(0x10000000, there);
        assert.throws(()=>imageAt(moved, path), /no image found/);
        assert.equal(imageAt(moved, `${path}@10000000`).base, 0x10000000);
        assert.throws(()=>tellImage({ cork: ()=>({}) }, image), /takes no image/);
    }
    finally
    {
        rmSync(folder, { recursive: true });
    }
});

test('regions by functions with no image, and an image with no such regions, are refused', ()=>{
    assert.throws(()=>askedAlike({ functionStops: true }, []), /need the image/);
    assert.throws(()=>askedAlike({}, ['a.exe']), /asks for neither/);
    askedAlike({}, []);
    askedAlike({ functionStarts: true }, ['a.exe']);
});
