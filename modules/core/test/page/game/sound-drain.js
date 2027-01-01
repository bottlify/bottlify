/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the page reads of the sound table, apart from the harness: in worker
 * mode the page drains the table the engine's worker made, and imports only
 * this, not the engine.
 */

import { connectSound } from '../../../src/layers/audio/output/directory.js';
import { createPlayer } from '../../../src/layers/audio/output/player.js';
import { MOST_FRAMES } from '../../../src/layers/audio/output/table.js';

/** Frames of slack a drain may fall behind by before it starts dropping the
 * backlog rather than trying to catch up in one giant block -- the same 200
 * ms depth the ring's own default capacity was. */
const DRAIN_CAP_FRAMES = 16384;

/**
 * Stands in for the worklet this harness never creates, over the run's sound
 * output: the same device `worklet.js` plays it on, called on a timer on the
 * page's own thread instead of the audio-rendering thread. See `drainSound`
 * in `harness.js`.
 *
 * @param {import('../../../src/layers/audio/output/directory.js').SoundDirectory} output
 * @param {number} sampleRate
 * @param {{ fromMs: number, toMs: number, blocks: Int16Array[] } | null} capture
 */
export function drainOutput(output, sampleRate, capture){
    const player = createPlayer(connectSound(output).output);
    const started = performance.now();
    let readAt = started;
    setInterval(()=>{
        const owed = Math.floor((performance.now() - readAt) * sampleRate / 1000);
        const frames = Math.min(DRAIN_CAP_FRAMES, owed);
        if (frames <= 0 || !player.begin())
        {
            return;
        }
        try
        {
            for (let from = 0; from < frames; from += MOST_FRAMES)
            {
                const [left, right] = player.mix(Math.min(frames - from, MOST_FRAMES));
                const at = readAt - started;
                if (capture && at >= capture.fromMs && at < capture.toMs)
                {
                    capture.blocks.push(Int16Array.from({ length: left.length * 2 }, (_, sample)=>
                        Math.max(-32768, Math.min(32767, Math.round(
                            (sample & 1 ? right : left)[sample >> 1] * 32767)))));
                }
            }
        }
        finally
        {
            player.end();
        }
        readAt += frames * 1000 / sampleRate;
    }, 20);
}

/**
 * What a capture holds, as a result carries it: the blocks in one run of
 * 16-bit stereo, base64.
 *
 * @param {{ blocks: Int16Array[] }} capture @param {number} sampleRate
 */
export function packCapture(capture, sampleRate){
    const length = capture.blocks.reduce((sum, one)=>sum + one.length, 0);
    const all = new Int16Array(length);
    let offset = 0;
    for (const one of capture.blocks)
    {
        all.set(one, offset);
        offset += one.length;
    }
    return { sampleRate, pcm: toBase64(new Uint8Array(all.buffer)) };
}

/** @param {Uint8Array} bytes @returns {string} */
export function toBase64(bytes){
    let binary = '';
    // In chunks: `apply` on a whole texture's worth of arguments overflows the
    // call stack, and does so only for the large textures.
    for (let at = 0; at < bytes.length; at += 0x8000)
    {
        binary += String.fromCharCode.apply(null, [...bytes.subarray(at, at + 0x8000)]);
    }
    return btoa(binary);
}
