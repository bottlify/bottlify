/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bufferReaching, spansBytes } from '@bottlify/cellar';
import { reservedOf } from '../../../system/reserved.js';
import {
    PCM_MASK, SLOT_BYTES,
    STATE, OPENING, GENERATION, RATE, CHANNELS, BITS, GAIN, PAUSED, DROP_TO, LEFT_CUT, RIGHT_CUT,
    KIND, KIND_QUEUE, KIND_DMA, BASE, LENGTH, LOOPING, PLAY, PLAYS, SEEK, SEEK_TO, FRESH, STREAM,
    STREAMS, MIXED_FRAMES, POSITION, LAPS, ENDS, HELD, ENDED, SOUGHT, GAVE_UP, FREED, OWNER_RUN,
    OWNER_BESIDE, ENGINE_WORDS, PLACER, SLOTS,
    TABLE_BYTES, DEVICE_LEAD_MS, STATE_OPEN, STATE_CLOSED, GAIN_SCALE,
    BLOCKS, STARVED_BLOCKS, STARVED_FRAMES, QUEUE_GAPS, QUEUE_GAP_FRAMES, STREAM_GAPS,
    STREAM_GAP_FRAMES, LONGEST_GAP, PAUSES, LONGEST_PAUSE,
    FLOAT_SAMPLES, sampleBytes, tableViews, createTable, writerOf,
    WHOLE,
} from './mix.js';
import { copyOf } from '../../../system/seqlock-copy.js';

/**
 * Several programs' worth of sound, made into one stream.
 *
 * A game of this era opens one wave device and writes to it, or opens a handful
 * of DirectSound buffers and plays them at once, and expects the machine to add
 * them together. There is exactly one device underneath, so the adding happens
 * here.
 *
 * The engine writes every source's raw guest PCM into its own ring inside one
 * shared "track table"; converting and mixing happen on the audio thread, in
 * `worklet.js`, which reads the same table in place.
 */

/** The number after `number` of a command a slot's words give, never 0. @param {number} number */
const nextNumber = number=>number % 0x7fffffff + 1;

/** How often a pump looks at every slot with no voice of its own waiting for it (`settle`). */
const SETTLE_MS = 100;

/**
 * How long the device takes no block before it counts as standing still, ms: a page not yet
 * clicked, whose sound the browser holds, or one whose card is gone. Longer than any gap
 * between the bursts of a device that plays.
 */
const STANDS_MS = 500;

/** How many of the sound's gaps the report tells of one by one, the last of them. */
const GAPS_KEPT = 32;

/** What comes out: the rate a browser's audio graph runs at anyway. */
const OUTPUT_RATE_DEFAULT = 48000;
const OUTPUT_CHANNELS = 2;

/**
 * The rate and channels an output at `sampleRate` mixes to: what a page builds its
 * reader with before the program has made the output.
 *
 * @param {number} [sampleRate]
 */
export const outputFormat = (sampleRate = OUTPUT_RATE_DEFAULT)=>({ sampleRate,
    channels: OUTPUT_CHANNELS });

/**
 * @typedef {Object} PcmFormat
 * @property {number} sampleRate
 * @property {number} channels
 * @property {number} bitsPerSample  8 (unsigned), or 16, 24 or 32 (signed), as Win32 has it.
 * @property {boolean} [float]  32-bit IEEE floats rather than integers (WAVE_FORMAT_IEEE_FLOAT).
 * @property {boolean} [whole]  The whole sound is at hand, so it starts at once and waits for no
 *     lead (`WHOLE`).
 */

/**
 * A format as a slot's `BITS` holds it: the width, and whether its samples are floats.
 *
 * @param {PcmFormat} format
 */
export const sampleCodeOf = format=>format.bitsPerSample | (format.float ? FLOAT_SAMPLES : 0);

/**
 * The run's memory as one thread holds it (Cellar's `createMemory`, `joined`):
 * what an output is placed in, and its arena's spans opened through.
 *
 * @typedef {Awaited<ReturnType<typeof import('@bottlify/cellar').createMemory>>} Run
 */

/**
 * A sound output's memory: the track table (`TABLE_BYTES`), a view of memory
 * shared with whoever plays it, and, where it is made (`outputMemory`), the
 * run it was placed in and what gives it back once the output closes.
 *
 * @typedef {{ table: Uint8Array, release?: () => void, run?: Run,
 *     arena?: { at: number, start: number, bytes: number } }} SoundMemory
 *     what crosses to a worker is `{ table }`; `arena`, where made, is where its arena's
 *     spans lie, their first byte and their length, which the table names once laid out
 */

/**
 * A new output's memory, placed in the run's memory for its life: the table and
 * its arena's spans (`run.spans`), the table a view whose buffer reaches both, so
 * the device finds the arena from the table alone. Null where the run has no room.
 *
 * @param {Run | undefined} run
 * @returns {SoundMemory | null}
 */
export function outputMemory(run){
    if (!run)
    {
        throw new TypeError('a sound output is placed in the run\'s memory, and none was given');
    }
    /** @param {() => number} place */
    const roomFor = place=>{
        try
        {
            return place();
        }
        catch (e){
            if (e instanceof RangeError)
            {
                return -1;
            }
            throw e;
        }
    };
    const arenaBytes = reservedOf(run);
    const arenaAt = roomFor(()=>run.spans(arenaBytes).memory.at);
    if (arenaAt < 0)
    {
        return null;
    }
    const tableAt = roomFor(()=>run.place(TABLE_BYTES));
    if (tableAt < 0)
    {
        run.give(arenaAt);
        return null;
    }
    // The spans' first byte, past their head.
    const start = arenaAt + spansBytes({ bytes: arenaBytes }) - arenaBytes;
    const end = Math.max(tableAt + TABLE_BYTES, start + arenaBytes);
    const table = new Uint8Array(bufferReaching(run.memory, end), tableAt, TABLE_BYTES);
    return {
        table, run, arena: { at: arenaAt, start, bytes: arenaBytes },
        release(){
            // The arena first: a span another thread still holds keeps it, and says so.
            run.give(arenaAt);
            run.give(tableAt);
        },
    };
}

/**
 * The mixer over a track table (`createSharedMixer`).
 *
 * `fill` is asked for more sound before each mix. A wave device pushes its
 * audio in when the program hands a buffer over, but a DirectSound buffer is a
 * region the program wrote into long ago and plays out of at its own pace:
 * somebody has to read out the part its cursor has just passed, and the only
 * moment that makes sense is just before mixing.
 *
 * `memory` is the table of the output an earlier machine made. Given, this
 * mixer's output is that same table rather than a new one: the process was
 * replaced, not the device, and whoever reads the far end -- a worklet, a
 * person's own sound card -- still holds it.
 *
 * `made` is memory made for a new output (`outputMemory`); one of the two
 * is given. `run` is the run's memory as this thread holds it, which the
 * arena's spans are opened through: `made`'s own where not given.
 *
 * @param {Object} options
 * @param {number} [options.sampleRate]
 * @param {() => void} [options.fill]
 * @param {SoundMemory} [options.memory]
 * @param {SoundMemory} [options.made]
 * @param {Run} [options.run]
 * @param {boolean} [options.beside]
 * @param {() => number} [options.now]  the program's clock in ms, `performance.now` by default
 * @param {() => number} [options.deviceNow]  the host's clock in ms, which says whether the
 *     device stands; the program's where not given
 * @param {(ms: number) => string} [options.ranIn]  which threads held this one in the last so
 *     many ms, for a gap in the sound
 * @param {(detail: string, severity?: 'loss') => void} [options.divergence]
 */
export function createMixer(options){
    return createSharedMixer(options);
}

/**
 * The shared-table backend: the engine writes raw guest PCM into a per-track
 * ring inside one `SharedArrayBuffer`, and does no converting or mixing at
 * all -- `worklet.js` does both, on the audio thread, from the same table.
 *
 * @param {Object} options
 * @param {number} [options.sampleRate]
 * @param {() => void} [options.fill]
 * @param {SoundMemory} [options.memory]
 * @param {SoundMemory} [options.made]
 * @param {Run} [options.run]
 * @param {boolean} [options.beside]
 *     A process beside another on the same table rather than in its place:
 *     the other's slots are left as they are.
 * @param {() => number} [options.now]
 * @param {() => number} [options.deviceNow]
 * @param {(ms: number) => string} [options.ranIn]
 * @param {(detail: string, severity?: 'loss') => void} [options.divergence]
 */
function createSharedMixer(options){
    const { sampleRate = OUTPUT_RATE_DEFAULT, fill, memory, made, beside = false,
        now: clock = ()=>performance.now(), deviceNow = clock, ranIn,
        divergence } = options;
    const run = options.run ?? made?.run;
    const isFresh = !memory?.table;
    const kept = memory?.table ? memory : made;
    if (!kept)
    {
        throw new TypeError('a mixer is given its output\'s memory, held or made');
    }
    if (!run)
    {
        throw new TypeError('a mixer is given the run\'s memory its arena\'s spans are opened in');
    }
    const table = kept.table;
    /** What lets the memory go, where this mixer's output was made over it (`release`). */
    let owned = kept === made ? made.release : undefined;
    if (isFresh)
    {
        // Memory placed for it may hold what was there before: the table's words
        // and rings are laid out anew, and the arena's place written among them.
        createTable(table, sampleRate, kept.arena ?? { at: 0, start: 0, bytes: 0 },
            run.identity.id);
    }
    const views = tableViews(table);
    const { arena, arenaAt, arenaStart, maker } = views;
    /** The arena's spans, this thread's opening: a voice's mirror is a span of them. */
    const spans = run.spansAt(arenaAt);
    const me = run.identity.id;
    /** @param {number} id */
    const live = id=>run.identity.identities.live(id);
    const counts = copyOf(views.counts);
    const { claims } = views;
    /** Whose claims this mixer's are: a process beside another leaves the other's alone. */
    const owner = beside ? OWNER_BESIDE : OWNER_RUN;
    /**
     * Each slot as the engine sees it: the device's words and the ring. A
     * mixer that claims a slot writes its words until the device releases it.
     */
    const slots = views.slots.map(({ engine, device, ring, pcm })=>({
        engine, words: copyOf(engine), device: copyOf(device), ring, pcm,
    }));
    /** @typedef {typeof slots[number]} EngineSlot */
    /**
     * A free slot claimed, on whichever thread a mixer of the table runs:
     * `{ slot, claim }`, or null where every slot is held.
     */
    const claimSlot = ()=>{
        settle();
        const claim = claims.claim(1, owner);
        return claim === -1 ? null : { slot: claims.slot(claim), claim };
    };
    /**
     * The slot's words written by this mixer from now on, as they stand, for
     * an open: the numbers the slot gave before go on from where they were.
     *
     * @param {EngineSlot} slot @param {number} kind @param {number} claim
     */
    const takeSlot = (slot, kind, claim)=>{
        const writer = writerOf(slot.engine);
        const { words } = writer;
        words[KIND] = kind;
        words[GAIN] = GAIN_SCALE;
        words[LEFT_CUT] = 0;
        words[RIGHT_CUT] = 0;
        words[PAUSED] = 0;
        words[PLAY] = 0;
        words[STREAM] = 0;
        words[FRESH] = 0;
        words[LOOPING] = 0;
        words[DROP_TO] = slot.ring.written();
        words[GENERATION]++;
        words[OPENING] = claim;
        words[PLACER] = me;
        words[STATE] = STATE_OPEN;
        return writer;
    };
    /**
     * Lets the slot go: the device empties it and frees it at its next block.
     *
     * @param {ReturnType<typeof writerOf>} writer
     */
    const closeSlot = writer=>{
        writer.begin();
        writer.put(PLAY, 0);
        writer.put(GENERATION, writer.words[GENERATION] + 1);
        writer.put(STATE, STATE_CLOSED);
        writer.end();
        awaited = true;
    };

    /**
     * Closes a slot whose writer is gone - a process replaced, a thread said gone -
     * under `claim`, taking over a write it left half done.
     *
     * @param {number} slot @param {number} claim
     */
    const closeLeft = (slot, claim)=>{
        const { engine } = slots[slot];
        const words = new Int32Array(ENGINE_WORDS);
        const whole = engine.tryRead(words) >= 0;
        words[STATE] = STATE_CLOSED;
        words[OPENING] = claim;
        words[GENERATION]++;
        if (whole)
        {
            engine.write(words);
        }
        else
        {
            engine.takeOver(words);
        }
    };

    if (!isFresh && !beside)
    {
        // A process replacement, not a device replacement: the replaced
        // process's slots are still open with nothing left to close them, so
        // they are closed here and the device frees them at its next block.
        // Only its claims: a process beside it plays on.
        for (const claim of claims.owned(OWNER_RUN))
        {
            closeLeft(claims.slot(claim), claim);
        }
    }

    /**
     * What the table's slots need of the engine, on whatever thread a mixer of
     * it runs: a voice's slot the device has freed has its claim released and
     * its mirror given back, by whichever mixer releases the claim - never
     * before, as the device may still be reading it. While the device has begun
     * no block it reads none, and every closed slot is freed here, or a program
     * would run out of them before the page's first click. On the table's maker, a
     * slot left open by a thread said gone is closed, so its mirror, lent to
     * the maker and not given back by the gone, goes the same way.
     */
    const settle = ()=>{
        awaited = false;
        settledAt = performance.now();
        // Looked at after the slot was closed: the device begins, then reads a slot's state.
        const unread = counts.look()[BLOCKS] === 0;
        for (let slot = 0; slot < SLOTS; slot++)
        {
            const words = slots[slot].words.look();
            const claim = words[OPENING];
            if (words[STATE] === STATE_OPEN)
            {
                const placer = words[PLACER];
                if (maker === me && placer !== 0 && placer !== me && !live(placer)
                    && claims.slot(claim) === slot)
                {
                    closeLeft(slot, claim);
                }
            }
            else if (claim !== 0 && (words[KIND] === KIND_DMA || unread))
            {
                if (!unread && slots[slot].device.look()[FREED] !== claim)
                {
                    awaited = true;
                }
                else if (claims.release(claim) && words[KIND] === KIND_DMA)
                {
                    spans.give(arenaStart + words[BASE]);
                }
            }
        }
    };
    /** Whether a voice closed is not freed by the device yet; and when `settle` last ran. */
    let awaited = false;
    let settledAt = -Infinity;
    /**
     * `settle` where a voice waits for it, else every `SETTLE_MS`, for what other threads left:
     * the sound is pumped up to a thousand times a second, and each look was at every slot.
     */
    const settleDue = ()=>{
        if (awaited || performance.now() - settledAt >= SETTLE_MS)
        {
            settle();
        }
    };

    /**
     * The device's count of blocks as last seen, and when it was seen to move. An inherited
     * output stands before its program has a clock: there it is counted from the first look.
     */
    let blocksSeen = isFresh ? counts.look()[BLOCKS] : -1;
    let movedAt = isFresh ? deviceNow() : 0;
    /** What `standing` last answered: a track reads it at every write, and no clock for it. */
    let stands = false;
    /**
     * Whether the device takes nothing, and has not for `STANDS_MS`: looked at once a turn. By
     * the host's clock, as the program's catches up in leaps: a device that played on through
     * one was taken for dead, and 140 ms of sound was lost.
     */
    const standing = (words = counts.look())=>{
        const blocks = words[BLOCKS];
        if (blocks !== blocksSeen)
        {
            blocksSeen = blocks;
            movedAt = deviceNow();
            stands = false;
        }
        else
        {
            stands = deviceNow() - movedAt >= STANDS_MS;
        }
        return stands;
    };
    /** Said once each: why what a track plays is not heard. @type {Set<string>} */
    const silenced = new Set();
    /** @param {string} why */
    const saySilent = why=>{
        if (!silenced.has(why))
        {
            silenced.add(why);
            divergence?.(`a sound is played by the clock and not heard: ${why}`, 'loss');
        }
    };

    /** @type {Set<any>} */
    const openTracks = new Set();
    /** The voices this mixer opened and has not closed. @type {Set<any>} */
    const openVoices = new Set();
    let fallbackTracks = 0;

    let voices = 0;
    let refusedVoices = 0;
    let pumps = 0;
    let idlePumps = 0;
    /** The last pump's time; the longest between two, of the run and since the last gap; and
     * the first pump's time. */
    const pumpTimes = new Float64Array(4);
    /** The gaps the device told of, as this thread came to know. @type {string[]} */
    const gapsTold = [];
    let gapsSeen = 0;
    let gapFramesSeen = 0;
    /** What the device ran short of since the last pump, and what this thread did meanwhile:
     * from the device's counts as the pump read them. */
    const noteGaps = (/** @type {Int32Array} */ words)=>{
        const at = deviceNow();
        if (pumps === 0)
        {
            pumpTimes[0] = at;
            pumpTimes[3] = at;
        }
        const since = at - pumpTimes[0];
        pumpTimes[0] = at;
        pumpTimes[1] = Math.max(pumpTimes[1], since);
        pumpTimes[2] = Math.max(pumpTimes[2], since);
        const gaps = words[QUEUE_GAPS] + words[STREAM_GAPS];
        if (gaps === gapsSeen)
        {
            return;
        }
        const ms = msOf(words[QUEUE_GAP_FRAMES] + words[STREAM_GAP_FRAMES] - gapFramesSeen);
        gapFramesSeen += words[QUEUE_GAP_FRAMES] + words[STREAM_GAP_FRAMES] - gapFramesSeen;
        const seconds = (at - pumpTimes[3]) / 1000;
        gapsTold.push(`${seconds.toFixed(1)} s: ${gaps - gapsSeen} of ${ms} ms, ${
            Math.round(pumpTimes[2])} ms the longest unpumped; ran ${
            ranIn?.(ms + since) ?? 'not measured'}`);
        gapsTold.length > GAPS_KEPT && gapsTold.shift();
        gapsSeen = gaps;
        pumpTimes[2] = 0;
    };
    /** @param {number} frames  output frames */
    const msOf = frames=>Math.round(frames * 1000 / sampleRate);
    const arenaFree = ()=>{
        const { bytes, usedBytes } = spans.figures();
        return bytes - usedBytes;
    };

    const capacityFrames = Math.round(sampleRate / 5);

    return {
        sampleRate,
        channels: OUTPUT_CHANNELS,
        table,
        // What a rebuilt machine or another thread is handed: the table alone,
        // which crosses to a worker as it is.
        memory: { table },

        /**
         * Lets go of the memory this output was made over, once nothing will
         * play it again: a process's own output, as the process goes. An
         * output inherited is its maker's to let go of. Once.
         */
        release(){
            const releasing = owned;
            owned = undefined;
            releasing?.();
        },
        capacityFrames,

        /** @param {PcmFormat} format */
        open(format){
            if (!(format.sampleRate > 0) || !(format.channels > 0))
            {
                throw new Error('audio: a track needs a rate and a channel count');
            }
            const track = createTrack(format);
            openTracks.add(track);
            return track;
        },

        /**
         * A sound buffer as a sound card holds one: a slot and a mirror of the
         * whole buffer in the arena, which the device (`worklet.js`) plays on
         * its own clock from `POSITION`. The engine writes what the program
         * unlocks into the mirror and reads the play cursor back; nothing is
         * pushed per turn, so a busy engine thread is not heard. Null when no
         * slot or no room is left -- the caller then plays the buffer through
         * a queue as before.
         *
         * @param {PcmFormat & { bytes: number }} format
         */
        openVoice(format){
            if (!(format.sampleRate > 0) || !(format.channels > 0) || !(format.bytes > 0))
            {
                return null;
            }
            const claimed = claimSlot();
            const placed = claimed ? spans.placeIfRoom(format.bytes) : -1;
            if (!claimed || placed === -1)
            {
                if (claimed)
                {
                    claims.release(claimed.claim);
                }
                refusedVoices++;
                return null;
            }
            // Lent to the table's maker: a gone of this thread then leaves it
            // placed until the maker has closed its slot and the device freed it.
            if (maker !== me && live(maker))
            {
                spans.lend(placed, maker);
            }
            const { slot } = claimed;
            const { device } = slots[slot];
            const writer = takeSlot(slots[slot], KIND_DMA, claimed.claim);
            const { words } = writer;
            /** The mirror's first byte in the arena, which the device reads it from. */
            const mirror = placed - arenaStart;
            words[BASE] = mirror;
            words[LENGTH] = format.bytes;
            words[RATE] = format.sampleRate;
            words[CHANNELS] = format.channels;
            words[BITS] = sampleCodeOf(format);
            // The cursor at 0: a move the device makes before it plays.
            words[SEEK] = nextNumber(words[SEEK]);
            words[SEEK_TO] = 0;
            writer.publish();
            const heldBase = device.look()[HELD];
            voices++;
            let closed = false;
            let nextWrite = -1;
            /** A stream the device has not stopped waiting for. */
            const streaming = ()=>words[STREAM] !== 0 && device.look()[GAVE_UP] !== words[STREAM];
            /** The cursor: one the engine moved and the device has not reached yet, or the device's. */
            const position = ()=>{
                const seen = device.look();
                return words[SEEK] !== seen[SOUGHT] ? words[SEEK_TO] : seen[POSITION];
            };
            const voice = {
                slot,
                /**
                 * Bytes of the program's buffer into the mirror at `offset`, made there by
                 * `produce`, as a track's `writeMade` is.
                 *
                 * @param {number} offset @param {number} length
                 * @param {(from: number, bytes: number, into: Uint8Array, at: number)
                 *     => void} produce
                 * @param {number} [source]
                 */
                writeMade(offset, length, produce, source = 0){
                    const count = Math.min(length, format.bytes - offset);
                    if (count > 0)
                    {
                        produce(source, count, arena, mirror + offset);
                    }
                },
                /**
                 * The program wrote `length` bytes at `offset` while it plays:
                 * the voice is a stream from now on, written up to where that
                 * write ends -- measured from the cursor, round the circle, so
                 * a write behind it is the next lap's. Never moved back.
                 *
                 * @param {number} offset @param {number} length
                 */
                wrote(offset, length){
                    const size = format.bytes;
                    if (size <= 0 || length <= 0)
                    {
                        return;
                    }
                    // The cursor's lap and offset as one moment: one copy of
                    // the device's words.
                    const laps = device.look()[LAPS];
                    const at = position();
                    // A stream is written in sequence, each write where the
                    // last ended; a buffer rewritten once while it loops is not
                    // one, and is played round as it is. Once one, a write that
                    // jumps ahead still moves it on: the gap is the program's.
                    const sequential = offset === nextWrite;
                    nextWrite = (offset + length) % size;
                    if (length >= size)
                    {
                        // The whole buffer at once says nothing of where a
                        // stream stands -- the program may have written any of
                        // it -- and marked as written to the end of this lap it
                        // held the device silent at every lap's turn: a program
                        // that locks the whole buffer to mix into part of it
                        // plays round the circle, as the hardware would.
                        if (words[STREAM] !== 0)
                        {
                            writer.set(STREAM, 0);
                        }
                        return;
                    }
                    const on = streaming();
                    if (!sequential && !on)
                    {
                        return;
                    }
                    const ahead = ((offset + length - at) % size + size) % size || size;
                    const fresh = (laps * size + at + ahead) | 0;
                    writer.begin();
                    if (!on || ((fresh - words[FRESH]) | 0) > 0)
                    {
                        writer.put(FRESH, fresh);
                    }
                    if (!on)
                    {
                        writer.put(STREAMS, nextNumber(words[STREAMS]));
                        writer.put(STREAM, words[STREAMS]);
                    }
                    writer.end();
                },
                /** Output frames the device waited, silent, for a stream to be written. */
                get held(){
                    return Math.max(0, (device.look()[HELD] - heldBase) | 0);
                },
                /** @param {boolean} looping */
                play(looping){
                    nextWrite = -1;
                    writer.begin();
                    writer.put(STREAM, 0);
                    writer.put(LOOPING, looping ? 1 : 0);
                    // A number of its own, so that the device, ending the Play
                    // before this one in a block it was part way through, does
                    // not end this one with it.
                    writer.put(PLAYS, nextNumber(words[PLAYS]));
                    writer.put(PLAY, words[PLAYS]);
                    writer.end();
                },
                stop(){
                    writer.set(PLAY, 0);
                },
                get playing(){
                    return words[PLAY] !== 0 && device.look()[ENDED] !== words[PLAY];
                },
                /** The play cursor, bytes into the buffer: the device's. */
                get position(){
                    return position();
                },
                /** Moves the cursor; the device starts its interpolation afresh there. */
                set position(value){
                    nextWrite = -1;
                    writer.begin();
                    writer.put(STREAM, 0);
                    writer.put(SEEK, nextNumber(words[SEEK]));
                    writer.put(SEEK_TO, value);
                    writer.put(GENERATION, words[GENERATION] + 1);
                    writer.end();
                },
                get laps(){
                    return device.look()[LAPS];
                },
                get ends(){
                    return device.look()[ENDS];
                },
                /** @param {number} value */
                set gain(value){
                    writer.set(GAIN, Math.round(value * GAIN_SCALE));
                },
                /** @param {number[]} sides */
                set balance([left, right]){
                    writer.begin();
                    writer.put(LEFT_CUT, Math.round((1 - left) * GAIN_SCALE));
                    writer.put(RIGHT_CUT, Math.round((1 - right) * GAIN_SCALE));
                    writer.end();
                },
                /** @param {number} rate */
                retune(rate){
                    if (rate > 0)
                    {
                        writer.set(RATE, rate);
                    }
                },
                /** Its slot closed; its mirror goes back once the device freed it (`settle`). */
                close(){
                    if (closed)
                    {
                        return;
                    }
                    closed = true;
                    closeSlot(writer);
                    voices--;
                    openVoices.delete(voice);
                },
                /**
                 * Closed where its slot is still its own: a successor's sweep may
                 * have closed it, and the device freed it and another claimed it.
                 */
                leave(){
                    const now = slots[slot].words.look();
                    if (now[OPENING] === claimed.claim && now[STATE] === STATE_OPEN)
                    {
                        voice.close();
                    }
                    else
                    {
                        closed = true;
                        voices--;
                        openVoices.delete(voice);
                    }
                },
            };
            openVoices.add(voice);
            return voice;
        },

        /**
         * Closes every track and voice this mixer opened: its process has
         * ended, and a slot it held is the reader's to free, not a later
         * process's to find open.
         */
        close(){
            for (const track of [...openTracks])
            {
                track.close();
            }
            for (const voice of [...openVoices])
            {
                voice.close();
            }
            settle();
        },

        /**
         * Closes the voices of a process replaced whose slots are still its
         * own - its successor may have swept and claimed them already - so
         * their mirrors go back once the device freed them; on this thread no
         * gone would give them back.
         */
        letGo(){
            for (const voice of [...openVoices])
            {
                voice.leave();
            }
            settle();
        },

        /** What the table's slots need of the engine now: a gone process's closed. */
        settle,

        /** Whether the device takes nothing: what plays then plays by the program's clock. */
        standing: ()=>standing(),

        /** Not meaningful for a table with no single output cursor. */
        consumed: ()=>counts.look()[BLOCKS],

        /**
         * Calls `fill` -- the DirectSound feed -- and nothing else: no
         * converting, no mixing, no `Float32Array` allocated. `worklet.js`
         * does all of that now, on the audio thread, from this same table.
         */
        pump(){
            const words = counts.look();
            standing(words);
            noteGaps(words);
            fill?.();
            settleDue();
            pumps++;
            if (openTracks.size === 0 && openVoices.size === 0)
            {
                idlePumps++;
            }
            return 0;
        },

        /** The tracks open: what the run loop asks each turn, without the report. */
        tracks: ()=>openTracks.size,

        diagnostics: ()=>({
            tracks: openTracks.size,
            queuedFrames: [...openTracks].reduce((sum, track)=>sum + track.pending(), 0),
            ringFilled: [...openTracks].reduce((sum, track)=>sum + track.pending(), 0),
            produced: [...openTracks].reduce((sum, track)=>sum + track.played(), 0),
            consumed: [...openTracks].reduce((sum, track)=>sum + track.played(), 0),
            deviceBlocks: counts.look()[BLOCKS],
            starvedBlocks: counts.look()[STARVED_BLOCKS],
            starvedFrames: counts.look()[STARVED_FRAMES],
            shortfall: 0,
            // Sounds that ran out while they played and went on, by kind and in ms; a second
            // or more is a pause, as it cannot be told from a sound that had ended. The rest
            // of the starved blocks is silence: nothing was playing. The gaps told are by the
            // seconds since the first pump.
            queueGaps: counts.look()[QUEUE_GAPS],
            queueGapMs: msOf(counts.look()[QUEUE_GAP_FRAMES]),
            streamGaps: counts.look()[STREAM_GAPS],
            streamGapMs: msOf(counts.look()[STREAM_GAP_FRAMES]),
            longestGapMs: msOf(counts.look()[LONGEST_GAP]),
            pauses: counts.look()[PAUSES],
            longestPauseMs: msOf(counts.look()[LONGEST_PAUSE]),
            longestUnpumpedMs: Math.round(pumpTimes[1]),
            gapsTold: [...gapsTold],
            perTrack: [...openTracks].map(t=>`slot=${t.slot} pending=${t.pending()}`
                + ` played=${t.played()}`),
            idlePumps,
            pumps,
            // Slots no open would get, those closed among them until the device frees them;
            // tracks opened with none left, and those silent now, for want of one or as the
            // device stands.
            slotsHeld: [OWNER_RUN, OWNER_BESIDE]
                .reduce((held, whose)=>held + claims.owned(whose).length, 0),
            fallbackTracks,
            silentTracks: [...openTracks].filter(track=>track.silent).length,
            standing: standing(),
            voices,
            refusedVoices,
            // The whole arena's, every process's on the table, and where it lies.
            arenaFree: arenaFree(),
            arenaAt,
        }),
    };

    /**
     * A track's place in the table: a slot's ring, which the device plays from.
     *
     * @param {PcmFormat} format @param {number} slot
     * @param {EngineSlot} view @param {number} claim
     */
    function createSlotTrack(format, slot, view, claim){
        const { pcm, ring, device } = view;
        const bytesPerSample = sampleBytes(sampleCodeOf(format));
        const stride = bytesPerSample * format.channels;
        const writer = takeSlot(view, KIND_QUEUE, claim);
        const { words } = writer;
        words[RATE] = format.sampleRate;
        words[CHANNELS] = format.channels;
        words[BITS] = sampleCodeOf(format);
        words[WHOLE] = format.whole ? 1 : 0;
        writer.publish();

        // What played() and playedBytes() report starts at the open and again
        // at a reset; the ring's counts and MIXED_FRAMES go on over the slot's
        // whole life, so the bases below are subtracted back off.
        let bytesBase = ring.written();
        let framesBase = device.look()[MIXED_FRAMES];
        /** What `playedBytes()` last told, held so it never goes back. */
        let told = 0;
        /** Where the device reads from now: what it consumed, or the drop it was told of. */
        const effectiveRead = ()=>{
            const consumed = ring.consumed();
            return ((words[DROP_TO] - consumed) | 0) > 0 ? words[DROP_TO] : consumed;
        };
        const leadBytes = ()=>Math.round(track.format.sampleRate * DEVICE_LEAD_MS / 1000) * stride;

        const track = {
            format,
            slot,
            // In this backend `pending()` counts guest frames at the track's
            // own rate, not the output's, so the 200 ms the policy allows is
            // 200 ms of that rate -- the mixer-wide `capacityFrames` above is
            // in output frames and would be the wrong unit to compare it to.
            capacityFrames: Math.round(format.sampleRate / 5),
            rate: sampleRate,

            get gain(){
                return words[GAIN] / GAIN_SCALE;
            },
            set gain(value){
                writer.set(GAIN, Math.round(value * GAIN_SCALE));
            },
            /** @returns {number[]} */
            get balance(){
                return [1 - words[LEFT_CUT] / GAIN_SCALE, 1 - words[RIGHT_CUT] / GAIN_SCALE];
            },
            set balance([left, right]){
                writer.begin();
                writer.put(LEFT_CUT, Math.round((1 - left) * GAIN_SCALE));
                writer.put(RIGHT_CUT, Math.round((1 - right) * GAIN_SCALE));
                writer.end();
            },
            get paused(){
                return words[PAUSED] !== 0;
            },
            set paused(value){
                writer.set(PAUSED, value ? 1 : 0);
            },

            /**
             * Copies the guest's own bytes into the slot's ring, as many as
             * fit. A short write is not an error -- but unlike the engine
             * ring's `write()`, whose caller re-offers exactly what a short
             * write left over, this slot's only caller (`module.js`'s
             * `feedBuffers`) does not: what does not fit here is dropped, not
             * queued. The slot's `SLOT_BYTES` (65,536) is a second, harder cap
             * behind the 200 ms backlog policy, reached only when a turn's
             * backlog is already near that policy's own limit.
             *
             * Room is what the device has consumed, never `DROP_TO`: `DROP_TO`
             * is only the reader's next instruction and takes effect a whole
             * block later, so sizing against it lets a write land on bytes
             * the reader is still mid-block on - a torn block, heard as a
             * click, once per drop.
             *
             * @param {Uint8Array} data
             * @returns {number} output frames the guest's bytes became - the
             *          same unit `played()`/`pending()` count in, not bytes
             */
            write(data){
                const take = Math.min(data.length, ring.free());
                if (take > 0)
                {
                    // Copied byte by byte round the ring's end: a view of each
                    // piece would be an object a call.
                    const at = ring.reserve(take);
                    for (let i = 0; i < take; i++)
                    {
                        pcm[(at + i) & PCM_MASK] = data[i];
                    }
                    ring.commit(take);
                }
                return Math.round(take / stride * sampleRate / track.format.sampleRate);
            },

            /**
             * Fill the slot directly, making one reservation and rounding once
             * even across a wrap. A failed reader must not strand the writer
             * or publish a prefix. The callback is synchronous and cannot
             * retain the slot or re-enter the mixer.
             * @param {number} length
             * @param {(from: number, bytes: number, into: Uint8Array, at: number) => void} produce
             *     the guest port's snapshot or a decoder with the same destination range
             * @param {number} [source]  first byte in the source or decoded stream
             */
            writeMade(length, produce, source = 0){
                const take = Math.min(length, ring.free());
                if (take > 0)
                {
                    const at = ring.reserve(take);
                    const first = Math.min(take, pcm.length - at);
                    let publish = 0;
                    try
                    {
                        produce(source, first, pcm, at);
                        if (take > first)
                        {
                            produce(source + first, take - first, pcm, 0);
                        }
                        publish = take;
                    }
                    finally
                    {
                        ring.commit(publish);
                    }
                }
                return Math.round(take / stride * sampleRate / track.format.sampleRate);
            },

            /**
             * Bytes the next `write` takes whole: a caller that must lose
             * nothing (a film's sound) offers that much and keeps the rest.
             */
            room: ()=>ring.free(),

            /** Bytes written since the open or the last `reset`. */
            writtenBytes: ()=>(ring.written() - bytesBase) | 0,

            /**
             * Tells the reader the rate to resample from. It applies to what
             * is still unread in the slot as well, a turn's worth at most,
             * because the slot has one rate and no marker in its bytes.
             *
             * @param {number} rate
             */
            retune(rate){
                track.format = { ...track.format, sampleRate: rate };
                track.capacityFrames = Math.round(rate / 5);
                writer.set(RATE, rate);
            },

            /** Output frames the audio thread has actually mixed from this slot. */
            played(){
                return Math.max(0, (device.look()[MIXED_FRAMES] - framesBase) | 0);
            },

            /**
             * Guest bytes played. The ring's consumed count is exactly that:
             * the audio thread consumes only bytes it has resampled or folded
             * into its seam, so a program waiting for one small buffer back is
             * credited it whole the moment the audio thread has looked at it.
             * Less `bytesBase`, which `reset()` moves up to what was written
             * then: a caller like `waveOutReset` expects the cursor to restart
             * at zero.
             *
             * Taken, not heard: `DEVICE_LEAD_MS` ahead of the read while the
             * track is not held (a stream before its Start is), never past what
             * was written, and never back.
             */
            playedBytes(){
                const written = ring.written();
                const read = effectiveRead();
                const ahead = track.paused ? 0 : leadBytes();
                const taken = Math.min((written - bytesBase) | 0, (read - bytesBase + ahead) | 0);
                told = Math.max(told, taken, 0);
                return told;
            },

            /** Guest frames of this track still queued, by its own rate. */
            pending(){
                return Math.max(0, Math.floor(((ring.written() - effectiveRead()) | 0) / stride));
            },

            /**
             * Drops the backlog: the audio thread skips ahead to what is
             * written now rather than working through what is behind. The
             * track stays open on its slot; only the automatic policy below
             * and a caller that wants the same thing use this.
             */
            reset(){
                bytesBase = ring.written();
                framesBase = device.look()[MIXED_FRAMES];
                told = 0;
                writer.begin();
                writer.put(DROP_TO, bytesBase);
                writer.put(GENERATION, words[GENERATION] + 1);
                writer.end();
            },

            /**
             * Closes the slot; the audio thread frees it (`FREED`) once it
             * has seen the close and emptied the ring, so the engine can never
             * reuse a slot the reader has not caught up on.
             */
            close(){
                closeSlot(writer);
            },
        };
        return track;
    }

    /**
     * What a program plays, whatever plays it: a slot of the table while there is one and the
     * device takes blocks, else the program's clock, at the track's own rate and heard by
     * nobody. One rule for every sound API: a program is never held up by a device that is not
     * there, and never told it played faster than its rate, which a program that writes as room
     * comes would follow. A slot is asked for again as it plays, and what was queued goes on
     * from where it stands.
     *
     * @param {PcmFormat} format
     */
    function createTrack(format){
        const bytesPerSample = sampleBytes(sampleCodeOf(format));
        const stride = bytesPerSample * format.channels;
        /** Silence, as the format has it, for what was queued with no slot to hold it. */
        const silence = format.bitsPerSample === 8 ? 0x80 : 0;
        const quiet = (/** @type {number} */ _from, /** @type {number} */ bytes,
            /** @type {Uint8Array} */ into, /** @type {number} */ at)=>
            into.fill(silence, at, at + bytes);
        /** @type {ReturnType<typeof createSlotTrack> | null} */
        let seat = null;
        /** Whether the clock plays it now. */
        let silent = true;
        /** Bytes played, and output frames, before the seat it has now. */
        let base = 0;
        let baseFrames = 0;
        /** By the clock: bytes written past `base`, those played of them, and since when. */
        let written = 0;
        let credit = 0;
        let since = clock();
        let askedAt = -Infinity;
        let gain = 1;
        /** @type {number[]} */
        let balance = [1, 1];
        let paused = false;
        const whole = (/** @type {number} */ bytes)=>Math.floor(bytes / stride) * stride;
        const framesOf = (/** @type {number} */ bytes)=>
            Math.round(bytes / stride * sampleRate / track.format.sampleRate);
        /** The clock's bytes up to now: none are saved up while it is dry or held. */
        const advance = ()=>{
            const at = clock();
            if (!paused)
            {
                credit = Math.min(written, credit
                    + Math.max(0, at - since) * track.format.sampleRate * stride / 1000);
            }
            since = at;
            return credit >= written ? written : whole(credit);
        };
        const claimSeat = ()=>{
            const claimed = claimSlot();
            if (!claimed)
            {
                return null;
            }
            const taken = createSlotTrack(track.format, claimed.slot, slots[claimed.slot],
                claimed.claim);
            taken.gain = gain;
            taken.balance = balance;
            taken.paused = paused;
            return taken;
        };
        /** Out of the slot's hands, whose backlog is dropped: heard late, it would be a repeat. */
        const toClock = ()=>{
            const held = /** @type {NonNullable<typeof seat>} */ (seat);
            const taken = held.playedBytes();
            base += taken;
            baseFrames += held.played();
            written = held.writtenBytes() - taken;
            credit = 0;
            since = clock();
            silent = true;
            held.reset();
        };
        /** Into the slot, silence standing for what was queued while nothing held it. */
        const toSlot = ()=>{
            const taken = advance();
            const queued = written - taken;
            const held = /** @type {NonNullable<typeof seat>} */ (seat);
            if (held.room() < queued)
            {
                return;
            }
            base += taken;
            baseFrames += framesOf(taken);
            held.reset();
            held.writeMade(queued, quiet);
            written = 0;
            credit = 0;
            silent = false;
        };
        /** The seat it is to have now: looked at as it is used, for a slot each `SETTLE_MS`. */
        const settleSeat = ()=>{
            if (!silent)
            {
                if (stands)
                {
                    saySilent('the sound device takes nothing (a page not clicked yet, or no'
                        + ' device)');
                    toClock();
                }
                return;
            }
            if (standing())
            {
                return;
            }
            if (!seat)
            {
                const at = clock();
                if (at - askedAt < SETTLE_MS)
                {
                    return;
                }
                askedAt = at;
                seat = claimSeat();
            }
            seat && toSlot();
        };

        const track = {
            format,
            /** Its slot in the table, -1 while it has none. */
            get slot(){
                return seat ? seat.slot : -1;
            },
            /** Whether nothing of it is heard now. */
            get silent(){
                return silent;
            },
            // In the track's own frames, as `pending()` counts: 200 ms of its rate.
            capacityFrames: Math.round(format.sampleRate / 5),
            rate: sampleRate,
            get gain(){
                return seat ? seat.gain : gain;
            },
            set gain(value){
                gain = value;
                seat && (seat.gain = value);
            },
            /** @returns {number[]} */
            get balance(){
                return seat ? seat.balance : balance;
            },
            set balance(sides){
                balance = sides;
                seat && (seat.balance = sides);
            },
            get paused(){
                return paused;
            },
            set paused(value){
                if (silent)
                {
                    advance();
                }
                paused = value;
                seat && (seat.paused = value);
            },
            /**
             * @param {Uint8Array} data
             * @returns {number} output frames the guest's bytes became
             */
            write(data){
                settleSeat();
                return silent ? count(data.length)
                    : /** @type {NonNullable<typeof seat>} */ (seat).write(data);
            },
            /**
             * @param {number} length
             * @param {(from: number, bytes: number, into: Uint8Array, at: number) => void} produce
             * @param {number} [source]
             */
            writeMade(length, produce, source = 0){
                settleSeat();
                return silent ? count(length)
                    : /** @type {NonNullable<typeof seat>} */ (seat)
                        .writeMade(length, produce, source);
            },
            /** Bytes the next `write` takes whole. */
            room(){
                settleSeat();
                return silent ? SLOT_BYTES - (written - advance())
                    : /** @type {NonNullable<typeof seat>} */ (seat).room();
            },
            /** @param {number} rate */
            retune(rate){
                if (silent)
                {
                    advance();
                }
                track.format = { ...track.format, sampleRate: rate };
                track.capacityFrames = Math.round(rate / 5);
                seat?.retune(rate);
            },
            /** Output frames of it mixed, or gone by. */
            played(){
                settleSeat();
                return baseFrames + (silent ? framesOf(advance())
                    : /** @type {NonNullable<typeof seat>} */ (seat).played());
            },
            /** Guest bytes played since the open or the last `reset`: never back. */
            playedBytes(){
                settleSeat();
                return base + (silent ? advance()
                    : /** @type {NonNullable<typeof seat>} */ (seat).playedBytes());
            },
            /** Guest frames of it still queued, by its own rate. */
            pending(){
                settleSeat();
                return silent ? Math.floor((written - advance()) / stride)
                    : /** @type {NonNullable<typeof seat>} */ (seat).pending();
            },
            reset(){
                base = 0;
                baseFrames = 0;
                written = 0;
                credit = 0;
                since = clock();
                seat?.reset();
            },
            close(){
                seat?.close();
                openTracks.delete(track);
            },
        };
        /** Bytes the clock is to play, as many as a slot would take. @param {number} length */
        const count = length=>{
            const take = Math.min(length, SLOT_BYTES - (written - advance()));
            written += take;
            return framesOf(take);
        };
        askedAt = clock();
        seat = claimSeat();
        if (!seat)
        {
            fallbackTracks++;
            saySilent('every slot of the output is held');
        }
        silent = seat === null;
        return track;
    }
}
