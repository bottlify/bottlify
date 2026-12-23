/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the tables a region is formed in that are not zeroed (`i32Room`, `f64Room`):
 * formed over whatever the workspace held, a region is the one formed over zeros, with its
 * instructions' records and without, the longest ones and those with callees among them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MODE_64 } from './decode/decoder.js';
import { placeWorkspace } from './emit/workspace.js';
import { formRegion } from './region.js';
import { regionsOf } from './testing/image-batches.js';

const ROOM = 4 << 20;

for (const bits of [32, 64])
{
    test(`a region formed over a workspace of any bytes is the same: ${bits} bits`, ()=>{
        const workspace = new Uint8Array(ROOM);
        placeWorkspace(workspace.buffer, 0, ROOM, ()=>{
            throw new Error('past the room of the test');
        }, ()=>{});
        const names = ['lua', 'game'].map(name=>`${name}-${bits === 64 ? 'x64' : 'x87'}.bin`);
        let instructions = 0;
        for (const name of names)
        {
            const { regions, read } = regionsOf(bits, name, 150);
            for (const { entry } of regions)
            {
                for (const records of [true, false])
                {
                    const formed = (/** @type {number} */ held)=>{
                        workspace.fill(held);
                        return formRegion(read, entry, { records,
                            ...bits === 64 ? { mode: MODE_64 } : {} });
                    };
                    const [zeros, ones, other] = [0, 0xff, 0x41].map(formed);
                    assert.deepEqual(ones, zeros, `${name} ${entry.toString(16)}`);
                    assert.deepEqual(other, zeros, `${name} ${entry.toString(16)}`);
                    instructions += zeros.blocks.reduce((sum, block)=>
                        sum + (records ? block.instructions.length : block.count ?? 0), 0);
                }
            }
        }
        assert.ok(instructions > 5000, `${instructions} instructions formed`);
    });
}
