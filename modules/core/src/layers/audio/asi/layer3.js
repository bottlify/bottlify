/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * MPEG audio layer III (ISO/IEC 11172-3 and 13818-3, and MPEG-2.5 by the same rules), decoded in
 * Rust (`layer3-rust/lib.rs`) a whole frame at a time. What a stream carries from frame to frame
 * lies in a region of `LAYER3_STATE_BYTES` the caller gives, and the samples go where the caller
 * says, both in the run's memory; the numbers decoding is defined by lie there once.
 */

import { bufferReaching } from '@bottlify/cellar';
import { rustModule } from '../../../system/rust-module.js';
import { LAYER3_32, LAYER3_64 } from './layer3.bytes.js';
import { layer3Numbers } from './layer3-numbers.js';

/** Bytes a stream's decoder state takes: a multiple of 4, laid out on a 4-aligned address. */
export const LAYER3_STATE_BYTES = 22672;
/** Where in it a frame is put to be decoded, and the most bytes of one. */
const FRAME_AT = 15616;
const FRAME_BYTES = 4608;
/**
 * Decodes one whole layer III frame, the `length` bytes at `from` of `bytes` - header
 * included - into `samples × channels` interleaved samples at the start of `pcm`. A frame
 * that cannot be decoded - the bytes its main data reaches back to are not
 * held, as after a seek, or its code is broken - is written as silence and
 * answers false; its main data is kept for the frames after it all the same.
 *
 * @callback DecodeLayer3
 * @param {Uint8Array} state  `LAYER3_STATE_BYTES`, 4-aligned, zeros for a new stream
 * @param {Uint8Array} bytes  anywhere
 * @param {number} from @param {number} length
 * @param {Int16Array} pcm
 * @returns {boolean}
 */

/**
 * The run's memory as a decoder takes it: its numbers are placed there with the first frame, as
 * few programs play one.
 *
 * @typedef {{ memory: any, place: (bytes: number, options: { name: string }) => number,
 *     give: (at: number) => void }} Layer3Run
 */

/**
 * A decoder over a run's memory, for every stream of this thread's.
 *
 * @param {() => Layer3Run} runOf  asked at the first frame
 * @returns {{ decode: DecodeLayer3, release: () => void }}
 */
export function createLayer3(runOf){
    /** @type {{ run: Layer3Run, at: number, decode: (tables: number, state: number,
     *     length: number, pcm: number, pcmByte: number) => number } | null} */
    let made = null;
    const make = ()=>{
        const run = runOf();
        const numbers = layer3Numbers();
        const at = run.place(numbers.length, { name: 'sound' });
        new Uint8Array(bufferReaching(run.memory, at + numbers.length), at, numbers.length)
            .set(numbers);
        const { decode } = /** @type {any} */ (rustModule(run.memory, LAYER3_32, LAYER3_64));
        return { run, at, decode };
    };
    return {
        decode(state, bytes, from, length, pcm){
            made ??= make();
            if (length > FRAME_BYTES)
            {
                throw new RangeError(`layer III: a frame of ${length} bytes`);
            }
            // A byte at a time: a view of a frame would be an object for each.
            for (let at = 0; at < length; at++)
            {
                state[FRAME_AT + at] = bytes[from + at];
            }
            return made.decode(made.at / 4, state.byteOffset / 4, length,
                Math.floor(pcm.byteOffset / 4), pcm.byteOffset % 4) !== 0;
        },
        /** Gives the numbers back: no stream decodes past it. */
        release(){
            made?.run.give(made.at);
            made = null;
        },
    };
}

/**
 * Forgets what the stream carried: a seek. The next frames decode as a
 * stream's first ones do.
 *
 * @param {Uint8Array} state
 */
export function resetLayer3(state){
    state.fill(0, 0, LAYER3_STATE_BYTES);
}
