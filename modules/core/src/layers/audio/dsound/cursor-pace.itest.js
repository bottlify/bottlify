/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The cursors of a looping buffer as a program that paces its sound by them sees them, whatever
 * the page's device does: none, one that never takes a block (an AudioContext the browser holds
 * till a click) and one that plays. A cursor that stood for half a second and then went on left
 * a game that writes each block as the cursor comes to it a whole ring behind.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import { CURSOR_RING, cursorProgram } from '../../../../../../tools/fixtures/tone-program.mjs';
import { listen } from '../../../../../../tools/lib/audio-thread.mjs';

const { rate, frame, bytes } = CURSOR_RING;

/**
 * How far the cursors strayed from the program's own clock, in milliseconds, and whether one
 * went back.
 *
 * @param {boolean} drained @param {boolean} plays
 */
async function strayed(drained, plays){
    const app = await createApp({ executable: cursorProgram(), imagePath: 'C:\\cursor.exe',
        audio: { drained, sampleRate: 48000 } });
    const ear = plays ? await listen(app.soundOutput(), { rate: 48000 }) : null;
    try
    {
        assert.equal(await app.run({ timeoutMs: 60_000 }), 0);
        const out = /** @type {Uint8Array} */ (await app.files.read('C:\\out.bin'));
        const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
        let far = 0;
        for (const cursor of [0, 4])
        {
            let went = 0;
            for (let look = 16; look < out.byteLength; look += 16)
            {
                const step = (view.getUint32(look + cursor, true)
                    - view.getUint32(look - 16 + cursor, true) + bytes) % bytes;
                assert.ok(step < bytes / 2, `look ${look / 16}: a cursor went back`);
                went += step;
                const passed = Number(view.getBigUint64(look + 8, true)
                    - view.getBigUint64(8, true)) / 1e6;
                far = Math.max(far, Math.abs(went / frame / rate * 1000 - passed));
            }
        }
        return far;
    }
    finally
    {
        await ear?.done();
        await app.dispose();
    }
}

for (const [name, drained, plays] of /** @type {[string, boolean, boolean][]} */ ([
    ['no device', false, false], ['a device that never takes a block', true, false],
    ['a device that plays', true, true]]))
{
    test(`a stream's cursors keep to the program's clock: ${name}`, { timeout: 120_000 }, async()=>{
        // The best of three: another process may have the processor for a while.
        const far = [];
        for (let n = 0; n < 3; n++)
        {
            far.push(await strayed(drained, plays));
        }
        assert.ok(Math.min(...far) < 90, `${far.map(ms=>ms.toFixed(0)).join(', ')} ms`);
    });
}
