/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';

/** Every real placement must come back exactly once. */
export async function trackedRun(){
    const memory = await createMemory({ memory: { hot: 8 << 20 } });
    const held = new Set();
    return {
        memory: memory.memory,
        growIfRoom: memory.growIfRoom,
        /** @param {number} size @param {{ name?: string }} [how] */
        place(size, how){
            const at = memory.place(size, how);
            assert.ok(!held.has(at));
            held.add(at);
            return at;
        },
        /** @param {number} at */
        give(at){
            assert.ok(held.delete(at));
            return memory.give(at);
        },
        count: ()=>held.size,
        close(){
            assert.equal(held.size, 0);
            memory.close();
        },
    };
}
