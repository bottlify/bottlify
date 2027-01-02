/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ddsHeader, readDds } from './dds.js';
import { FMT, isCopyable, isIndexed, layoutOf } from './formats.js';
import { ImageError } from './image-error.js';

/** @param {Parameters<typeof ddsHeader>[1]} of */
function header(of){
    const bytes = new Uint8Array(128);
    ddsHeader(bytes, of);
    return new DataView(bytes.buffer);
}

const FLAT = { width: 4, height: 4, depth: 1, mipLevels: 1, cube: false };
/** Every format a DDS file may hold, the numbered ones too. */
const FORMATS = [...Object.values(FMT), 110, 111, 112, 113, 114, 115, 116, 117]
    .filter(isCopyable);

test('a header written for a format is read back as that format', ()=>{
    assert.ok(FORMATS.length > 40);
    for (const format of FORMATS)
    {
        const view = header({ ...FLAT, format });
        const { rowBytes, rows } = layoutOf(format, 4, 4);
        const whole = 128 + (isIndexed(format) ? 1024 : 0) + rowBytes * rows;
        const { format: read, width, height, mipLevels, depth } = readDds(view, whole);
        assert.deepEqual([read, width, height, mipLevels, depth], [format, 4, 4, 1, undefined]);
        assert.throws(()=>readDds(view, whole - 1), ImageError, `${format} a byte short`);
    }
});

test('a header is D3DX\'s: no pitch, a level count for more than one level, an alpha\'s cap', ()=>{
    const words = (/** @type {DataView} */ view, /** @type {number[]} */ ...at)=>
        at.map(o=>view.getUint32(o, true));
    // Flags, pitch, depth, levels; the format's flags and masks; the caps.
    const at = [8, 20, 24, 28, 80, 84, 88, 92, 96, 100, 104, 108, 112];
    assert.deepEqual(words(header({ ...FLAT, format: FMT.A8R8G8B8 }), ...at),
        [0x1007, 0, 0, 0, 0x41, 0, 32, 0xff0000, 0xff00, 0xff, 0xff000000, 0x1002, 0]);
    assert.deepEqual(words(header({ ...FLAT, format: FMT.X8R8G8B8, mipLevels: 3 }), ...at),
        [0x21007, 0, 0, 3, 0x40, 0, 32, 0xff0000, 0xff00, 0xff, 0, 0x401008, 0]);
    assert.deepEqual(words(header({ ...FLAT, format: FMT.DXT5, cube: true }), ...at),
        [0x1007, 0, 0, 0, 0x4, FMT.DXT5, 0, 0, 0, 0, 0, 0x1008, 0xfe00]);
    assert.deepEqual(words(header({ ...FLAT, format: FMT.A8P8, depth: 4 }), ...at),
        [0x801007, 0, 4, 0, 0x21, 0, 16, 0, 0, 0, 0xff00, 0x1102, 0x200000]);
    assert.deepEqual(words(header({ ...FLAT, format: FMT.A8 }), 80, 104, 108), [0x2, 0xff, 0x1002]);
    assert.deepEqual(words(header({ ...FLAT, format: FMT.Q8W8V8U8 }), 80, 104, 108),
        [0x80000, 0xff000000, 0x1000], 'the fourth component of a bump map is no alpha');
});

test('the depth flag alone makes a volume, over a cube map\'s caps', ()=>{
    const view = header({ ...FLAT, format: FMT.A8R8G8B8, depth: 4, cube: true, mipLevels: 3 });
    const volume = readDds(view, 128 + 292);
    assert.deepEqual([volume.depth, volume.faces, volume.mipLevels], [4, undefined, 3]);
    view.setUint32(24, 0, true);
    assert.equal(readDds(view, 128 + 292).depth, 1, 'a volume of no depth has one slice');
    view.setUint32(8, 0x1007, true);
    assert.equal(readDds(view, 128 + 6 * 84).faces?.length, 6);
    view.setUint32(112, 0x200600, true);
    assert.throws(()=>readDds(view, 128 + 6 * 84), /six faces/);
    view.setUint32(112, 0x200000, true);
    assert.equal(readDds(view, 128 + 84).depth, undefined, 'the volume caps alone make none');
    assert.equal(readDds(view, 128 + 84).mipLevels, 3, 'the level count needs no flag');
});

test('levels past the last halving are of one texel each', ()=>{
    const view = header({ width: 256, height: 256, depth: 1, cube: false, format: FMT.R8G8B8,
        mipLevels: 20 });
    assert.equal(readDds(view, 128 + 262176).mipLevels, 20);
    assert.throws(()=>readDds(view, 128 + 262175), /cut short/);
    view.setUint32(28, 0x7fffffff, true);
    assert.throws(()=>readDds(view, 1e9), /levels/);
});
