/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What `writtenSpans` makes for pages sent in part. In a file of its own: `bytesMadeIn` turns
 * inlining off for its process.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { bytesMadeIn } from '../../opengl/allocation-by-file.fixture.js';
import { createWriteStamps } from '../../remote/write-stamps.js';
import { pageMarksOf, writtenSpans } from './changed.js';

test('a page filled a piece at a time, written again and filled again, makes nothing', async t=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    t.after(()=>run.close());
    const stamps = createWriteStamps(run);
    const base = 0x10000;
    const length = 4 * 4096;
    const tracked = { watch: stamps.watch(base, length), dirty: pageMarksOf(base, length, false) };
    let found = 0;
    const frame = ()=>{
        found = 0;
        for (let page = 0; page < 4; page++)
        {
            stamps.mark(base + page * 4096, 1);
            // Every second piece, then those between: apart first, then joined.
            for (const first of [0, 512])
            {
                for (let at = first; at < 4096; at += 1024)
                {
                    found += writtenSpans(tracked, base, length, page * 4096 + at, page * 4096
                        + at + 512);
                }
            }
        }
    };
    const frames = ()=>{
        for (let k = 0; k < 50; k++)
        {
            frame();
        }
    };
    frames();
    assert.equal(await bytesMadeIn('/webgpu/internal/changed.js', frames), 0);
    assert.equal(found, 4 * 8 * 2, 'each piece sent once');
    stamps.close();
});
