/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fittedShot } from './shot.js';

test('a texture too large for a record goes as every so many texels, with what all hold', ()=>{
    const [width, height] = [800, 600];
    const data = new Uint8Array(width * height * 4);
    for (let k = 0; k < width * height; k++)
    {
        data.set([k % width & 255, Math.floor(k / width) & 255, 7, 255], k * 4);
    }
    const small = fittedShot({ width, height, format: 'bgra8unorm', data });
    assert.ok(small.data.length <= 48 << 10 && small.data.length > 24 << 10);
    assert.equal(small.data.length, small.width * small.height * 4);
    const step = Math.ceil(width / small.width);
    assert.deepEqual([...small.data.subarray((3 * small.width + 5) * 4, (3 * small.width + 6) * 4)],
        [5 * step, 3 * step, 7, 255]);
    assert.match(small.info ?? '', /^800x600: bytes 0 to 255, .* [\d.]+,[\d.]+,7,255 on average/);
    const own = { width: 8, height: 8, format: 'r8unorm', data: new Uint8Array(64) };
    assert.equal(fittedShot(own), own);
    const blocks = fittedShot({ width: 512, height: 512, format: 'bc1-rgba-unorm',
        data: new Uint8Array(512 * 512 / 2) });
    assert.equal(blocks.data.length, 48 << 10);
    assert.match(blocks.info ?? '', /first bytes alone/);
});
