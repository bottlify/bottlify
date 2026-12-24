/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The reference the mixer (`mix.js`) is held to, sample for sample: a stream's PCM converted a
 * buffer at a time, and one side of one frame read by itself, a function for each step. The
 * mixer does the same in loops, since a number handed back by a function is an object made.
 */

import { FLOAT_SAMPLES, sampleBytes } from './mix.js';
import { sampleCodeOf } from './mixer.js';

const OUTPUT_CHANNELS = 2;
/** A centre or surround channel's share of a front one when folded to stereo: -3 dB. */
const FOLD = Math.SQRT1_2;
/** Where a float sample's bits are read back, made once. */
const FLOAT_BITS = new DataView(new ArrayBuffer(4));

/** @typedef {import('./mixer.js').PcmFormat} PcmFormat */

/**
 * Where a frame's samples are read from: a queue's ring from `origin`, round `mask`, clamped to
 * its last frame (`limit`), or a voice's mirror from its cursor (`start` frames past `origin`,
 * round `wrap` frames); `tail` a queue's stereo frame before frame 0.
 *
 * @typedef {{ bytes: Uint8Array, mask: number, origin: number, start: number, wrap: number,
 *     limit: number, stride: number, width: number, code: number,
 *     tail: Float32Array | null }} Read
 */

/**
 * The sample at `at` of `bytes` as a float around zero: unsigned eight-bit
 * with silence at 128, signed sixteen-, twenty-four- and thirty-two-bit, or a
 * thirty-two-bit IEEE float, as `code` (a slot's `BITS`) says. `mask` wraps
 * an offset round a ring, or is -1 for none.
 *
 * @param {Uint8Array} bytes @param {number} at @param {number} code @param {number} mask
 * @returns {number}
 */
export function pcmSample(bytes, at, code, mask){
    const width = sampleBytes(code);
    if (width === 1)
    {
        return (bytes[at & mask] - 128) / 128;
    }
    let value = 0;
    for (let index = width - 1; index >= 0; index--)
    {
        value = value * 256 + bytes[(at + index) & mask];
    }
    if ((code & FLOAT_SAMPLES) !== 0)
    {
        FLOAT_BITS.setUint32(0, value);
        return FLOAT_BITS.getFloat32(0);
    }
    const half = 2 ** (width * 8 - 1);
    return (value >= half ? value - 2 * half : value) / half;
}

/**
 * A sample of a frame of `source`.
 *
 * @param {Read} source @param {number} frame @param {number} channel
 */
function sampleOf(source, frame, channel){
    const at = source.wrap > 0 ? (source.start + frame) % source.wrap
        : Math.min(frame, source.limit);
    return pcmSample(source.bytes, source.origin + at * source.stride + channel * source.width,
        source.code, source.mask);
}

/**
 * One side of the stereo output (0 left, 1 right) from a frame of a voice: a
 * mono or stereo voice as it is; a surround one folded down as ITU-R BS.775
 * does, that side's front with the centre and that side's surrounds at -3 dB
 * and the LFE left out. Without the fold only the first two channels were
 * heard, and a film mixed into 5.1 kept its voice in the centre: silence. The
 * orders are the WAVEFORMATEXTENSIBLE default masks' - 3 FL FR FC, 4 FL FR
 * BL BR, 5 FL FR FC BL BR, 6 FL FR FC LFE BL BR, 8 the six and SL SR. Before a
 * queue's frame 0, the side the last block carried over, already folded.
 *
 * @param {Read} source @param {number} frame @param {number} side @param {number} channels
 * @returns {number}
 */
export function sideOf(source, frame, side, channels){
    if (frame < 0 && source.tail)
    {
        return source.tail[side];
    }
    frame = Math.max(frame, 0);
    if (channels <= 2)
    {
        return sampleOf(source, frame, Math.min(side, channels - 1));
    }
    let value = sampleOf(source, frame, side);
    if (channels !== 4)
    {
        value += sampleOf(source, frame, 2) * FOLD;
    }
    const surround = channels === 4 ? 2 : channels === 5 ? 3 : channels >= 6 ? 4 : -1;
    if (surround >= 0)
    {
        value += sampleOf(source, frame, surround + side) * FOLD;
    }
    if (channels >= 8)
    {
        value += sampleOf(source, frame, 6 + side) * FOLD;
    }
    return value;
}

/**
 * The state a track's resampler carries between the buffers a program streams.
 *
 * A stream is one continuous signal delivered in pieces, and the pieces do not
 * fall on output-sample boundaries: the read position lands part way between
 * two input frames at the end of one buffer and must resume there in the next,
 * reading across the seam. Restarting the read at zero for every buffer instead
 * -- which is what a stateless resample does -- both drops the fractional frame
 * at each seam and interpolates the first output of a buffer from that buffer's
 * own start rather than from where the last one left off. For a program that
 * streams thousands of small buffers a second that is a discontinuity per
 * buffer, heard as a continuous buzz over the sound rather than as one click.
 *
 * @typedef {Object} ResampleState
 * @property {number} pos    The next read position, in input frames, measured
 *                           from the start of the buffer being written now.
 *                           Negative reaches back into `tail`. Zero to begin.
 * @property {Float32Array | null} tail  The last input frame of the previous
 *                           buffer, per channel, so the seam interpolates.
 */

/**
 * One buffer of a stream's PCM as interleaved stereo float at the output's
 * rate, resampled continuously with the piece before it.
 *
 * Resampling is linear. It is not the last word on quality and is not meant to
 * be: what it has to be is cheap and free of discontinuities at a block
 * boundary, because a click is audible where a slightly soft high end is not --
 * and free of them across a boundary too, which is what `state` carries.
 *
 * @param {Uint8Array} pcm @param {PcmFormat} format @param {number} rate
 * @param {ResampleState} state  Read and advanced; the seam lives here.
 * @returns {Float32Array}
 */
export function convert(pcm, format, rate, state){
    const code = sampleCodeOf(format);
    const bytesPerSample = sampleBytes(code);
    const stride = bytesPerSample * format.channels;
    const inputFrames = Math.floor(pcm.length / stride);
    if (inputFrames === 0)
    {
        return new Float32Array(0);
    }

    const ratio = rate / format.sampleRate;

    /**
     * A channel of an input frame. Frame -1 is the previous buffer's last
     * frame, carried in `tail`; a first-ever buffer has none, so -1 reads the
     * buffer's own first frame, which is a flat start and not a click.
     *
     * @param {number} frame @param {number} channel
     * @returns {number}
     */
    const sample = (frame, channel)=>{
        if (frame < 0)
        {
            return state.tail ? state.tail[channel] : sample(0, channel);
        }
        // Eight-bit wave audio is unsigned with silence at 128; the wider kinds
        // are signed with silence at zero, or floats. Reading one as another
        // is no subtle difference -- it is a loud constant offset, or noise.
        return pcmSample(pcm, Math.min(frame, inputFrames - 1) * stride
            + channel * bytesPerSample, code, -1);
    };

    // At the output's own rate there is nothing to resample: one input frame is
    // one output frame, consecutive buffers already concatenate exactly, and so
    // there is no seam to carry. A mono source is still spread across both
    // channels. Kept a separate path because the resampler below holds a
    // fractional frame back for the next buffer, which is right for a stream at
    // another rate and wrong for an exact copy -- it would delay every sample
    // by one and leave a program's one-buffer probe a frame short for ever.
    if (rate === format.sampleRate)
    {
        const out = new Float32Array(inputFrames * OUTPUT_CHANNELS);
        for (let frame = 0; frame < inputFrames; frame++)
        {
            for (let channel = 0; channel < OUTPUT_CHANNELS; channel++)
            {
                out[frame * OUTPUT_CHANNELS + channel] =
                    sample(frame, Math.min(channel, format.channels - 1));
            }
        }
        return out;
    }

    // Emit while the right interpolation neighbour is still inside this buffer;
    // the last fractional step is carried in `pos`, to resume across the seam.
    let pos = state.pos;
    const step = 1 / ratio;
    // A generous upper bound on the output frames, so the loop always ends on
    // the read position and never on the buffer running out under a rounding
    // error, which would drop a frame at the seam -- the very thing this fixes.
    const capacity = Math.max(0, Math.ceil((inputFrames - 1 - pos) / step)) + 2;
    const out = new Float32Array(capacity * OUTPUT_CHANNELS);
    let frame = 0;
    while (pos < inputFrames - 1 && frame < capacity)
    {
        const left = Math.floor(pos);
        const blend = pos - left;
        for (let channel = 0; channel < OUTPUT_CHANNELS; channel++)
        {
            // A mono source is heard from both sides rather than from one.
            const which = Math.min(channel, format.channels - 1);
            out[frame * OUTPUT_CHANNELS + channel] = sample(left, which) * (1 - blend)
                + sample(left + 1, which) * blend;
        }
        pos += step;
        frame++;
    }

    // Carry the seam into the next buffer, whose frame 0 is this buffer's frame
    // count: the read position and the last frame both shift back by that many.
    state.pos = pos - inputFrames;
    if (!state.tail || state.tail.length !== OUTPUT_CHANNELS)
    {
        state.tail = new Float32Array(OUTPUT_CHANNELS);
    }
    for (let channel = 0; channel < OUTPUT_CHANNELS; channel++)
    {
        state.tail[channel] = sample(inputFrames - 1, Math.min(channel, format.channels - 1));
    }
    return out.subarray(0, frame * OUTPUT_CHANNELS);
}
