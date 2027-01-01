/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The sound device in JavaScript: the reference the one in Rust (`mix-rust/lib.rs`) is held to,
 * sample for sample and word for word (`mix.itest.js`). What it keeps of a slot is its own, not
 * the table's.
 */

import { bufferReaching } from '@bottlify/cellar';
import { copyOf } from '../../../system/seqlock-copy.js';
import {
    ARENA_UNIT, BASE, BITS, BLOCKS, CHANNELS, DEVICE_LEAD_MS, DROP_TO, ENDED, ENDS,
    FLOAT_SAMPLES, FREED, FRESH, GAIN, GAIN_SCALE, GAVE_UP, GENERATION, HELD, KIND, KIND_DMA,
    KIND_QUEUE, LAPS, LEFT_CUT, LENGTH, LOOPING, MIXED_FRAMES, OPENING, OUTPUT_RATE, PAUSED,
    PCM_MASK, PLAY, POSITION, RATE, RIGHT_CUT, SEEK, SEEK_TO, SOUGHT, STARVED_BLOCKS,
    STARVED_FRAMES, STATE, STATE_OPEN, STREAM, WHOLE, ringIn, sampleBytes, tableViews, writerOf,
} from './table.js';

/** @typedef {import('./table.js').SoundRam} SoundRam */
/** @typedef {ReturnType<typeof import('@bottlify/cellar').openByteRing>} ByteRing */

/**
 * How long a stream is waited for before it is played on regardless: this, or
 * a whole lap of the buffer if that is longer. Until the writer has been gone
 * a lap, everything past what it wrote is the lap before - played, it is the
 * same passage heard twice; a writer silent for a whole lap has stopped.
 */
const GIVE_UP_SECONDS = 0.25;

/**
 * The numbers of a slot that are no whole numbers, in a row of doubles the device keeps for it:
 * a double handed from one function to another is an object made, and a block hands them for
 * every voice. `AT`, the next read position in input frames from what the slot reads next,
 * negative reaching into the tail; `STEP`, input frames an output frame; the gain of each side;
 * and the last stereo frame a queue read before it ran dry.
 */
const AT = 0;
const STEP = 1;
const LEFT = 2;
const RIGHT = 3;
const TAIL = 4;
const ROW = 6;

/**
 * The resampler's seam between one output block and the next, kept per slot by the device: the
 * `GENERATION` it was built against, whether the row holds a tail, and the output frames a
 * stream has waited, unbroken.
 *
 * @typedef {{ carried: boolean, generation: number, held: number }} Seam
 */

/** @returns {Seam} */
const createSeam = ()=>({ carried: false, generation: -1, held: 0 });

/**
 * Where a slot's frames are read from, set once a block: a queue's ring from where the device
 * reads (`origin`, round `mask`), or a voice's mirror from its cursor (`start` frames past
 * `origin`, round `wrap` frames, 0 for none). Kept with the slot, so a block makes no closure
 * to read through.
 *
 * @typedef {{ bytes: Uint8Array, mask: number, origin: number, start: number, wrap: number,
 *     stride: number, width: number, code: number, channels: number }} Source
 */

/** @returns {Source} */
const createSource = ()=>({ bytes: new Uint8Array(0), mask: -1, origin: 0, start: 0, wrap: 0,
    stride: 1, width: 1, code: 16, channels: 1 });

/**
 * A slot as the device plays it: the engine's words as last seen whole, its own words, the
 * seam, its row of doubles and the source; and of the `opening` it plays the bytes, a voice's
 * mirror or a queue's `ring`'s, opened once for each. `frames`: the stereo frames a block decodes,
 * one room for all; `led`: its lead is behind it; `waited`: the output frames it has, not led.
 * @typedef {{ engine: ReturnType<typeof copyOf>, device: ReturnType<typeof writerOf>,
 *     opening: number, ring: ByteRing | null, pcm: Uint8Array,
 *     seam: Seam, row: Float64Array,
 *     frames: Float64Array, source: Source, led: boolean, waited: number }} PlayedSlot
 */

/**
 * @typedef {Object} PlayedTable
 * @property {ReturnType<typeof copyOf>} rate
 * @property {ReturnType<typeof writerOf>} counts
 * @property {PlayedSlot[]} slots
 * @property {SoundRam} ram
 */

/** The bytes of a slot that plays nothing. */
const NOTHING = new Uint8Array(0);

/**
 * @param {ReturnType<typeof copyOf>} engine @param {ReturnType<typeof writerOf>} device
 * @param {Float64Array} frames
 * @returns {PlayedSlot}
 */
const createSlot = (engine, device, frames)=>({ engine, device, opening: 0, ring: null,
    pcm: NOTHING, seam: createSeam(), row: new Float64Array(ROW), frames, source: createSource(),
    led: false, waited: 0 });

/**
 * A track table as the device opens it, once: everything a block reads,
 * made here so that a block makes nothing but where a slot was opened since the last.
 *
 * @param {Uint8Array} table @param {SoundRam} ram  the memory its arena lies in
 * @returns {PlayedTable}
 */
export function playedTable(table, ram){
    const views = tableViews(table);
    const frames = new Float64Array(ROOM * 2);
    return {
        rate: copyOf(views.rate),
        counts: writerOf(views.counts),
        slots: views.slots.map(({ engine, device })=>createSlot(copyOf(engine),
            writerOf(device), frames)),
        ram,
    };
}

/** A centre or surround channel's share of a front one when folded to stereo: -3 dB. */
const FOLD = Math.SQRT1_2;

/** The last frame of what never ends: a loop, a buffer written whole. */
const ENDLESS = 0x7fffffff;

/** Input frames decoded at once, for as many output frames as they reach. */
const ROOM = 256;

/** Where a float sample's bits are read back, made once. */
const FLOAT = new Float32Array(1);
const FLOAT_BITS = new Int32Array(FLOAT.buffer);

/**
 * Adds one channel of `count` frames to one side of `frames`, at `into`: each sample as a float
 * around zero, times `share`. Eight bits are unsigned with silence at 128, the wider kinds signed,
 * or 32-bit IEEE floats, as the source's `code` (a slot's `BITS`) says. One loop for each kind:
 * a sample handed back by a function was an object made, for every frame of every voice.
 *
 * @param {Source} source @param {number} at  The first sample's byte.
 * @param {number} count @param {Float64Array} frames @param {number} into
 * @param {number} share
 */
function addChannel(source, at, count, frames, into, share){
    const { bytes, mask, stride, width, code } = source;
    const end = into + count * 2;
    if (width === 1)
    {
        for (let to = into; to < end; to += 2, at += stride)
        {
            frames[to] += (bytes[at & mask] - 128) / 128 * share;
        }
    }
    else if (width === 2)
    {
        for (let to = into; to < end; to += 2, at += stride)
        {
            frames[to] += ((bytes[at & mask] | bytes[(at + 1) & mask] << 8) << 16 >> 16)
                / 0x8000 * share;
        }
    }
    else if (width === 3)
    {
        for (let to = into; to < end; to += 2, at += stride)
        {
            frames[to] += ((bytes[at & mask] << 8 | bytes[(at + 1) & mask] << 16
                | bytes[(at + 2) & mask] << 24) >> 8) / 0x800000 * share;
        }
    }
    else if (width === 4)
    {
        const float = (code & FLOAT_SAMPLES) !== 0;
        for (let to = into; to < end; to += 2, at += stride)
        {
            const bits = bytes[at & mask] | bytes[(at + 1) & mask] << 8
                | bytes[(at + 2) & mask] << 16 | bytes[(at + 3) & mask] << 24;
            FLOAT_BITS[0] = bits;
            frames[to] += (float ? FLOAT[0] : bits / 0x80000000) * share;
        }
    }
    else
    {
        // Wider than a number's 32-bit halves: DirectSound takes any whole number of bytes.
        const half = 2 ** (width * 8 - 1);
        for (let to = into; to < end; to += 2, at += stride)
        {
            let value = 0;
            for (let index = width - 1; index >= 0; index--)
            {
                value = value * 256 + bytes[(at + index) & mask];
            }
            frames[to] += (value >= half ? value - 2 * half : value) / half * share;
        }
    }
}

/**
 * Decodes `count` frames of `source` from `first` into `frames` as stereo: a mono or stereo
 * voice as it is; a surround one folded down as ITU-R BS.775 does, each side's front with the
 * centre and that side's surrounds at -3 dB and the LFE left out. Without the fold a film mixed
 * into 5.1 kept its voice in the centre: silence. The orders are the WAVEFORMATEXTENSIBLE
 * default masks' - 3 FL FR FC, 4 FL FR BL BR, 5 FL FR FC BL BR, 6 FL FR FC LFE BL BR, 8 the six
 * and SL SR.
 *
 * @param {Source} source @param {number} first @param {number} count
 * @param {Float64Array} frames @param {number} into  Where the first frame goes.
 */
function decode(source, first, count, frames, into){
    const { origin, start, wrap, stride, width, channels } = source;
    frames.fill(0, into, into + count * 2);
    const surround = channels === 4 ? 2 : channels === 5 ? 3 : channels >= 6 ? 4 : -1;
    for (let done = 0; done < count;)
    {
        // Round a mirror's end a run begins again at its first frame.
        const frame = wrap > 0 ? (start + first + done) % wrap : first + done;
        const run = wrap > 0 ? Math.min(count - done, wrap - frame) : count - done;
        const at = origin + frame * stride;
        const to = into + done * 2;
        addChannel(source, at, run, frames, to, 1);
        if (channels === 1)
        {
            for (let left = to; left < to + run * 2; left += 2)
            {
                frames[left + 1] = frames[left];
            }
        }
        else
        {
            addChannel(source, at + width, run, frames, to + 1, 1);
        }
        if (channels === 3 || channels > 4)
        {
            addChannel(source, at + 2 * width, run, frames, to, FOLD);
            addChannel(source, at + 2 * width, run, frames, to + 1, FOLD);
        }
        if (surround > 0)
        {
            addChannel(source, at + surround * width, run, frames, to, FOLD);
            addChannel(source, at + (surround + 1) * width, run, frames, to + 1, FOLD);
        }
        if (channels >= 8)
        {
            addChannel(source, at + 6 * width, run, frames, to, FOLD);
            addChannel(source, at + 7 * width, run, frames, to + 1, FOLD);
        }
        done += run;
    }
}

/**
 * Adds a slot's sound to an output block, from its row's position on at its step, each output
 * frame between two input frames: while the first of them is `last` at most, the second held at
 * `held`. What a queue carried over is its frame -1. The position moves on in the row.
 *
 * @param {PlayedSlot} slot @param {number} last @param {number} held
 * @param {Float32Array} block @param {number} blockFrames
 * @returns {number} output frames added
 */
function addFrames(slot, last, held, block, blockFrames){
    const { row, source, frames, seam } = slot;
    const step = row[STEP];
    const leftGain = row[LEFT];
    const rightGain = row[RIGHT];
    const reach = Math.max(1, Math.floor((ROOM - 4) / step));
    let at = row[AT];
    let made = 0;
    while (made < blockFrames && Math.floor(at) <= last)
    {
        const first = Math.floor(at);
        const until = Math.min(blockFrames, made + reach);
        const count = Math.min(held - first + 1,
            Math.floor(at - first + (until - made - 1) * step) + 3);
        if (first < 0)
        {
            decode(source, 0, count - 1, frames, 2);
            frames[0] = seam.carried ? row[TAIL] : frames[2];
            frames[1] = seam.carried ? row[TAIL + 1] : frames[3];
        }
        else
        {
            decode(source, first, count, frames, 0);
        }
        for (; made < until; made++, at += step)
        {
            const whole = Math.floor(at);
            if (whole > last)
            {
                break;
            }
            const blend = at - whole;
            const one = (whole - first) * 2;
            if (blend === 0)
            {
                block[made * 2] += frames[one] * leftGain;
                block[made * 2 + 1] += frames[one + 1] * rightGain;
                continue;
            }
            const two = (Math.min(whole + 1, held) - first) * 2;
            block[made * 2] += (frames[one] * (1 - blend) + frames[two] * blend) * leftGain;
            block[made * 2 + 1] += (frames[one + 1] * (1 - blend) + frames[two + 1] * blend)
                * rightGain;
        }
    }
    row[AT] = at;
    return made;
}

/**
 * The step and the gains of a block, from the slot's words into its row.
 *
 * @param {Float64Array} row @param {Int32Array} engine @param {number} outputRate
 */
function setRow(row, engine, outputRate){
    const gain = engine[GAIN] / GAIN_SCALE;
    row[STEP] = (engine[RATE] >>> 0) / outputRate;
    row[LEFT] = gain * (1 - engine[LEFT_CUT] / GAIN_SCALE);
    row[RIGHT] = gain * (1 - engine[RIGHT_CUT] / GAIN_SCALE);
}

/**
 * Whether a queue plays now. What arrives at an empty one is played once the adapter's lead
 * (`DEVICE_LEAD_MS`) is behind it, or that long after it came: played at once, a stream had no
 * lead until its program had written ahead, and the engine's first slow turns were heard as
 * gaps 10 ms into its sound. A sound at hand whole (`WHOLE`) has nothing to wait for.
 *
 * @param {PlayedSlot} slot @param {number} frames  queued @param {number} rate  theirs
 * @param {number} blockFrames @param {number} outputRate @param {boolean} whole
 */
function hasLead(slot, frames, rate, blockFrames, outputRate, whole){
    if (!slot.led)
    {
        slot.led = whole || frames * 1000 >= rate * DEVICE_LEAD_MS
            || slot.waited * 1000 >= outputRate * DEVICE_LEAD_MS;
        slot.waited = slot.led ? 0 : slot.waited + blockFrames;
    }
    return slot.led;
}

/**
 * The span a slot was opened with, seen on this thread: the memory may have grown to it since.
 *
 * @param {PlayedSlot} slot @param {Int32Array} engine @param {SoundRam} ram
 */
function openSpan(slot, engine, ram){
    const at = engine[BASE] * ARENA_UNIT;
    slot.opening = engine[OPENING];
    slot.ring = null;
    slot.pcm = NOTHING;
    if (engine[KIND] === KIND_QUEUE)
    {
        const { ring, pcm } = ringIn(ram, at);
        slot.ring = ring;
        slot.pcm = pcm;
    }
    else if (engine[KIND] === KIND_DMA)
    {
        slot.pcm = new Uint8Array(bufferReaching(ram, at + engine[LENGTH]), at, engine[LENGTH]);
    }
}

/**
 * One slot into an output block of interleaved stereo float, added into what
 * is there: a queue's PCM resampled off its ring and consumed by what it read,
 * or a voice played from its mirror. A slot closed is said freed once (`FREED`):
 * its claim and its span are the engine's to give back once it sees that, as one
 * given back while its slot was still read would be played as another's bytes.
 *
 * A queue with less than the block needs contributes what it has and leaves
 * the rest of the block untouched. A slot paused contributes nothing.
 *
 * @param {PlayedSlot} slot
 * @param {SoundRam} ram  The memory the slots' spans lie in.
 * @param {Float32Array} block  Interleaved stereo, added into.
 * @param {number} blockFrames  Frames of `block` to fill, from 0.
 * @param {number} outputRate
 * @returns {number} output frames this slot produced
 */
export function resampleInto(slot, ram, block, blockFrames, outputRate){
    const engine = slot.engine.look();
    const { device, seam, row, source } = slot;
    const state = engine[STATE];
    if (state !== STATE_OPEN)
    {
        if (device.words[FREED] !== engine[OPENING])
        {
            slot.ring = null;
            slot.pcm = NOTHING;
            slot.opening = 0;
            seam.generation = -1;
            device.set(FREED, engine[OPENING]);
        }
        return 0;
    }
    if (slot.opening !== engine[OPENING])
    {
        openSpan(slot, engine, ram);
    }
    const { ring } = slot;
    if (ring === null)
    {
        // A voice, or a kind this reader does not know, which it leaves silent.
        return engine[KIND] === KIND_DMA
            ? playVoice(slot, engine, block, blockFrames, outputRate) : 0;
    }
    if (engine[PAUSED] !== 0)
    {
        return 0;
    }
    if (engine[GENERATION] !== seam.generation)
    {
        seam.generation = engine[GENERATION];
        seam.carried = false;
        row[AT] = 0;
        slot.led = false;
        slot.waited = 0;
        // Counts that wrap at 2^32, so the difference is formed in 32 bits.
        const behind = (engine[DROP_TO] - ring.consumed()) | 0;
        if (behind > 0)
        {
            ring.consume(Math.min(behind, ring.available()));
        }
    }

    const rate = engine[RATE] >>> 0;
    const width = sampleBytes(engine[BITS]);
    const stride = width * engine[CHANNELS];
    const there = ring.available();
    const availableFrames = Math.floor(there / stride);
    if (availableFrames === 0)
    {
        slot.led = false;
        slot.waited = 0;
        return 0;
    }
    if (!hasLead(slot, availableFrames, rate, blockFrames, outputRate, engine[WHOLE] !== 0))
    {
        return 0;
    }
    source.bytes = slot.pcm;
    source.mask = PCM_MASK;
    source.origin = ring.peek(0, there);
    source.start = 0;
    source.wrap = 0;
    source.stride = stride;
    source.width = width;
    source.code = engine[BITS];
    source.channels = engine[CHANNELS];
    setRow(row, engine, outputRate);
    const lastFrame = availableFrames - 1;

    /** @type {number} */
    let produced;
    /** @type {number} */
    let consumedFrames;

    if (rate === outputRate)
    {
        // No seam to carry: consecutive blocks already concatenate exactly.
        row[AT] = 0;
        produced = addFrames(slot, lastFrame, lastFrame, block, blockFrames);
        consumedFrames = produced;
        row[AT] = 0;
        seam.carried = false;
    }
    else
    {
        produced = addFrames(slot, lastFrame - 1, lastFrame, block, blockFrames);
        if (row[AT] < lastFrame)
        {
            // The block filled before the ring ran dry: only the whole input
            // frames behind the read position are done with, so the fraction
            // in front of it stays in the ring for the next block to read.
            // Before the first frame nothing is, and the tail is still to be read.
            consumedFrames = Math.max(0, Math.floor(row[AT]));
            row[AT] -= consumedFrames;
        }
        else
        {
            // The ring ran dry before the block filled: everything available
            // is retired, and the last frame carries into the seam so the
            // interpolation across it is not lost.
            consumedFrames = availableFrames;
            row[AT] -= availableFrames;
            decode(source, lastFrame, 1, slot.frames, 0);
            row[TAIL] = Math.fround(slot.frames[0]);
            row[TAIL + 1] = Math.fround(slot.frames[1]);
            seam.carried = true;
        }
    }

    if (consumedFrames > 0)
    {
        ring.consume(consumedFrames * stride);
    }
    // Run dry inside the block: what comes next waits for a lead again.
    slot.led = produced === blockFrames;
    if (produced > 0)
    {
        device.set(MIXED_FRAMES, device.words[MIXED_FRAMES] + produced);
    }
    return produced;
}

/**
 * A DMA voice into an output block: the mirror read from the cursor at the
 * voice's rate, gained and panned, added into the block; the cursor moved by
 * what was read, round the mirror while it loops, and the Play ended at the
 * end - `ENDED` its number, the cursor back to 0, `ENDS` counted - when it
 * does not. What the engine thread does meanwhile does not matter to it: a
 * Play or a cursor move made during the block is a number of its own, which
 * the next block answers.
 *
 * @param {PlayedSlot} slot @param {Int32Array} engine
 * @param {Float32Array} block @param {number} blockFrames @param {number} outputRate
 * @returns {number} output frames this voice produced
 */
function playVoice(slot, engine, block, blockFrames, outputRate){
    const { device, seam, row } = slot;
    const own = device.words;
    const playing = engine[PLAY];
    if (playing === 0 || playing === own[ENDED])
    {
        return 0;
    }
    device.begin();
    if (engine[SEEK] !== own[SOUGHT])
    {
        device.put(POSITION, engine[SEEK_TO]);
        device.put(SOUGHT, engine[SEEK]);
        seam.generation = -1;
    }
    if (engine[GENERATION] !== seam.generation)
    {
        seam.generation = engine[GENERATION];
        seam.carried = false;
        row[AT] = 0;
    }
    const produced = playVoiceBlock(slot, engine, block, blockFrames, outputRate, playing);
    device.end();
    return produced;
}

/**
 * The block of `playVoice`, inside the device's one write of its words.
 *
 * @param {PlayedSlot} slot @param {Int32Array} engine
 * @param {Float32Array} block @param {number} blockFrames
 * @param {number} outputRate @param {number} playing
 */
function playVoiceBlock(slot, engine, block, blockFrames, outputRate, playing){
    const { device, seam, row, source } = slot;
    const own = device.words;
    const rate = engine[RATE] >>> 0;
    const width = sampleBytes(engine[BITS]);
    const stride = width * engine[CHANNELS];
    const frames = Math.floor(engine[LENGTH] / stride);
    if (rate <= 0 || frames <= 0)
    {
        return 0;
    }
    const start = Math.floor(own[POSITION] / stride) % frames;
    source.bytes = slot.pcm;
    source.mask = -1;
    source.origin = 0;
    source.start = start;
    source.wrap = frames;
    source.stride = stride;
    source.width = width;
    source.code = engine[BITS];
    source.channels = engine[CHANNELS];
    setRow(row, engine, outputRate);

    // Past the last frame a voice that does not loop has nothing: the
    // interpolation holds that frame rather than reading round to the first.
    const end = engine[LOOPING] !== 0 ? ENDLESS : frames - 1 - start;
    // And a stream has nothing past what was written of it.
    let written = ENDLESS;
    const streaming = engine[STREAM] !== 0 && engine[STREAM] !== own[GAVE_UP];
    if (streaming)
    {
        const readAt = (own[LAPS] * frames + start) * stride;
        const ahead = (engine[FRESH] - readAt) | 0;
        written = Math.floor(Math.max(ahead, 0) / stride) - 1;
    }
    const last = Math.min(end, written);
    const produced = addFrames(slot, last, last, block, blockFrames);
    const consumed = Math.floor(row[AT]);
    // A block can fill on a one-shot's last frame. The next frame to read is
    // then past the end as surely as if the loop had come round to it, and
    // read as a lap it starts the sound again from the beginning.
    const ended = consumed > end;
    if (!ended && produced < blockFrames)
    {
        device.put(HELD, own[HELD] + blockFrames - produced);
        // A writer gone this long has stopped streaming, not fallen behind:
        // the buffer plays on round the circle, as the hardware would.
        seam.held += blockFrames - produced;
        if (streaming && seam.held > outputRate * Math.max(GIVE_UP_SECONDS, frames / rate))
        {
            device.put(GAVE_UP, engine[STREAM]);
            seam.held = 0;
        }
    }
    else
    {
        seam.held = 0;
    }
    if (ended)
    {
        row[AT] = 0;
        device.put(ENDED, playing);
        device.put(POSITION, 0);
        device.put(ENDS, own[ENDS] + 1);
    }
    else
    {
        row[AT] -= consumed;
        const reached = start + consumed;
        device.put(POSITION, (reached % frames) * stride);
        if (reached >= frames)
        {
            device.put(LAPS, own[LAPS] + Math.floor(reached / frames));
        }
    }
    if (produced > 0)
    {
        device.put(MIXED_FRAMES, own[MIXED_FRAMES] + produced);
    }
    return produced;
}

/**
 * Whether any slot is to be heard: a queue open and not paused, a voice whose Play has not come
 * to its end. Asked where a block came out short.
 *
 * @param {PlayedTable['slots']} slots
 */
function anyAsked(slots){
    for (let slot = 0; slot < slots.length; slot++)
    {
        const engine = slots[slot].engine.look();
        if (engine[STATE] === STATE_OPEN && (engine[KIND] === KIND_DMA
            ? engine[PLAY] !== 0 && slots[slot].device.words[ENDED] !== engine[PLAY]
            : engine[PAUSED] === 0))
        {
            return true;
        }
    }
    return false;
}

/**
 * One table's part of an output block: every slot played into it, the
 * table's block and starvation counts moved on. The caller zeroes the block
 * once and adds each process's table in turn, as two films playing at once
 * meet only at the speaker.
 *
 * A block is starved - the artifact a person hears as a click - when a sound was
 * asked for and no slot had enough to fill it. With nothing open, or every voice
 * stopped or played out, the silence is the program's: counted, the time before a
 * game opened its sound read as 1500 blocks of hunger.
 *
 * @param {PlayedTable} played
 * @param {Float32Array} block  Added into; zeroed by the caller.
 * @param {number} blockFrames
 * @returns {number} the most any one slot produced
 */
export function mixBlock(played, block, blockFrames){
    const outputRate = played.rate.look()[OUTPUT_RATE];
    const counts = played.counts;
    // The first block is counted before a slot is read: until then the engine frees what it
    // closes itself (`settle`, `mixer.js`).
    const first = counts.words[BLOCKS] === 0;
    if (first)
    {
        counts.set(BLOCKS, 1);
    }
    let maxProduced = 0;
    for (let slot = 0; slot < played.slots.length; slot++)
    {
        const produced = resampleInto(played.slots[slot], played.ram, block, blockFrames,
            outputRate);
        if (produced > maxProduced)
        {
            maxProduced = produced;
        }
    }
    counts.begin();
    counts.put(BLOCKS, counts.words[BLOCKS] + (first ? 0 : 1));
    if (maxProduced < blockFrames && anyAsked(played.slots))
    {
        counts.put(STARVED_BLOCKS, counts.words[STARVED_BLOCKS] + 1);
        counts.put(STARVED_FRAMES, counts.words[STARVED_FRAMES] + blockFrames - maxProduced);
    }
    counts.end();
    return maxProduced;
}
