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

import { mixBlock, playedTable } from '../../../src/layers/audio/output/mix.js';

/** Frames of slack a drain may fall behind by before it starts dropping the
 * backlog rather than trying to catch up in one giant block -- the same 200
 * ms depth the ring's own default capacity was. */
const DRAIN_CAP_FRAMES = 16384;

/**
 * Stands in for the worklet this harness never creates, over the shared
 * track table: the same `mixBlock` a real `worklet.js` runs, called on a
 * timer on the page's own thread instead of the audio-rendering thread. See
 * `drainSound` in `harness.js`.
 *
 * @param {Uint8Array} table  the track table, a view of where it lies
 * @param {{ buffer: ArrayBufferLike }} ram  the run's memory, which the sounds lie in
 * @param {number} sampleRate
 * @param {{ fromMs: number, toMs: number, blocks: Int16Array[] } | null} capture
 */
export function drainTable(table, ram, sampleRate, capture){
    // The table as the worklet opens it: its slots, and the voices' mirrors a
    // playing buffer is read from as a device reads its DMA region.
    const played = playedTable(table, ram);
    const block = new Float32Array(DRAIN_CAP_FRAMES * 2);
    const started = performance.now();
    let readAt = started;
    setInterval(()=>{
        const owed = Math.floor((performance.now() - readAt) * sampleRate / 1000);
        const blockFrames = Math.min(DRAIN_CAP_FRAMES, owed);
        if (blockFrames <= 0)
        {
            return;
        }
        // mixBlock adds into the block, as the worklet's does after zeroing
        // it: left as the last tick made it, every block carried all the
        // earlier ones, and a capture heard a drifting offset clipped to full
        // scale where the program wrote clean sound.
        block.fill(0, 0, blockFrames * 2);
        mixBlock(played, block, blockFrames);
        const at = readAt - started;
        if (capture && at >= capture.fromMs && at < capture.toMs)
        {
            capture.blocks.push(Int16Array.from(block.subarray(0, blockFrames * 2),
                value=>Math.max(-32768, Math.min(32767, Math.round(value * 32767)))));
        }
        readAt += blockFrames * 1000 / sampleRate;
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
