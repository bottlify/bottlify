/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesMadeIn } from '../opengl/allocation-by-file.fixture.js';

const { KIND, createRingMemory, openRingIn, openRingOut } = await import('./ring.js');

/** Records a measure takes. */
const RECORDS = 1000;

test('serving a ring makes what waiting on a promise does, and no function a wait', async t=>{
    const memory = createRingMemory({ capacity: 64 << 10, align: 8 });
    const out = openRingOut(memory);
    t.after(()=>out.close());
    let taken = 0;
    /** @type {(() => void) | null} */
    let told = null;
    const into = openRingIn(memory, ()=>{
        taken++;
        if (taken % RECORDS === 0)
        {
            told?.();
        }
    });
    into.serve();
    /** @param {number} together  how many are sent together, a turn waited for between each */
    const madeBy = together=>bytesMadeIn('remote/ring.js', async()=>{
        const all = new Promise(resolve=>{
            told = ()=>resolve(undefined);
        });
        for (let sent = 0; sent < RECORDS; sent += together)
        {
            for (let k = 0; k < together; k++)
            {
                out.writer.u32(k);
                out.publish(KIND.BATCH, 0);
            }
            await new Promise(resolve=>{
                setImmediate(resolve);
            });
        }
        await all;
    }).then(bytes=>bytes / RECORDS);
    // Two closures of an `await` were 200 bytes a wait.
    const turned = await madeBy(50);
    assert.ok(turned > 20 && turned < 140, `${turned} bytes a record, a turn after each`);
    const rung = await madeBy(1);
    assert.ok(rung > 20 && rung < 140, `${rung} bytes a record, the bell waited on for each`);
});
