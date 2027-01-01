/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A stream whatever the page's device does: none, one that never takes a block (an AudioContext
 * the browser holds till a click), one that plays and one that begins late. The program's
 * cursors keep to its clock, and what it plays is heard from its start: a cure of the one that
 * passed over the first 200 ms of the other is why both are held here.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import { connectSound } from '../output/directory.js';
import { createPlayer } from '../output/player.js';
import { CURSOR_RING, cursorProgram, directSoundTone, waveOutTone }
    from '../../../../../../tools/fixtures/tone-program.mjs';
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

// A device that never begins is waited for once, 150 ms (`BEGINS_MS`).
for (const [name, drained, plays, most] of /** @type {[string, boolean, boolean, number][]} */ ([
    ['no device', false, false, 90], ['a device that never takes a block', true, false, 230],
    ['a device that plays', true, true, 90]]))
{
    test(`a stream's cursors keep to the program's clock: ${name}`, { timeout: 120_000 }, async()=>{
        // The best of three: another process may have the processor for a while.
        const far = [];
        for (let n = 0; n < 3; n++)
        {
            far.push(await strayed(drained, plays));
        }
        assert.ok(Math.min(...far) < most, `${far.map(ms=>ms.toFixed(0)).join(', ')} ms`);
    });
}

/** Milliseconds heard of a tone whose device takes its first block so long after the output is
 * made. @param {Uint8Array} executable @param {number} late */
async function heardOf(executable, late){
    const app = await createApp({ executable, windows: 'win7',
        audio: { drained: true, sampleRate: 48000 } });
    /** @type {ReturnType<typeof createPlayer> | null} */
    let player = null;
    let from = 0;
    let taken = 0;
    let sounded = 0;
    const play = ()=>{
        if (player === null)
        {
            return;
        }
        const due = (performance.now() - from - late) * 48;
        for (; taken < due; taken += 128)
        {
            assert.ok(player.begin());
            const [left] = player.mix(128);
            player.end();
            // A block with any of the tone in it: a sine at 1 kHz is never still for one.
            sounded += left.some(sample=>Math.abs(sample) > 1e-4) ? 128 : 0;
        }
    };
    app.on('sound-table', ()=>{
        player = createPlayer(connectSound(app.soundOutput()).output);
        from = performance.now();
    });
    const device = setInterval(play, 2);
    try
    {
        assert.equal(await app.run({ timeoutMs: 60_000 }), 0);
        play();
        return sounded / 48;
    }
    finally
    {
        clearInterval(device);
        await app.dispose();
    }
}

for (const [api, tone] of /** @type {[string, () => Uint8Array][]} */ ([
    ['DirectSound', directSoundTone], ['waveOut', waveOutTone]]))
{
    test(`a tone is heard whole by a device that begins 100 ms after it: ${api}`,
        { timeout: 120_000 }, async()=>{
            // The tone lasts a second. A stall of this one thread is the machine's: the best of 3.
            const heard = [];
            for (let n = 0; n < 3; n++)
            {
                heard.push(await heardOf(tone(), 100));
            }
            assert.ok(Math.max(...heard) >= 995, `${heard.map(ms=>ms.toFixed(0)).join(', ')} ms`);
        });
}
