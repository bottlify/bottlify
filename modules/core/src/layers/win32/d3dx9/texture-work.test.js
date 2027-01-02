/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { deviceRig } from './device.fixture.js';
import { FMT, layoutOf } from './formats.js';
import { readPlace, textureWork, writePlace } from './texture-work.js';

test('a level is read where it lies when packed, row by row when not, and written the same way',
    async()=>{
        const r = deviceRig();
        const run = await trackedRun();
        const { guest } = r.host;
        const { contiguous } = guest;
        let isWhole = true;
        guest.run = run;
        guest.contiguous = (at, length)=>(isWhole ? contiguous(at, length) : null);
        for (const format of [FMT.R5G6B5, FMT.R8G8B8, FMT.DXT1])
        {
            const shape = { width: 7, height: 5, depth: 2, format };
            const { rowBytes, rows } = layoutOf(format, 7, 5);
            const packed = Uint8Array.from({ length: rowBytes * rows * 2 }, (_, i)=>i * 13 + 3);
            for (const spare of [0, 5])
            {
                const pitch = rowBytes + spare;
                const slicePitch = pitch * rows + spare;
                const place = { bits: r.heap.allocate(slicePitch * 2), pitch, slicePitch };
                writePlace(guest, place, shape, packed);
                for (isWhole of [true, false])
                {
                    assert.equal(await textureWork(guest, async work=>{
                        const level = readPlace(guest, place, shape, work, false);
                        assert.deepEqual(new Uint8Array(level), packed);
                        assert.equal(run.count(), isWhole && !spare ? 0 : 1);
                        assert.equal(readPlace(guest, place, shape, work, true).buffer,
                            run.memory.buffer, 'what is to outlive the lock is the run\'s');
                        return 0;
                    }), 0);
                    assert.equal(run.count(), 0);
                }
            }
        }
        run.close();
    });
