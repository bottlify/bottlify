/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bufferReaching, createRingMemory, createSeqlockMemory, createTableMemory, openByteRing,
    openSeqlock, openTable, ringBytes, ringMemoryAt, seqlockBytes,
    tableBytes } from '@bottlify/cellar';
import { copyOf } from '../../../system/seqlock-copy.js';

/**
 * The track table's layout and the arithmetic that reads it: resampling and
 * mixing, on the audio thread. `mixer.js` (the engine side) and `worklet.js`
 * (the audio thread, bundled with this file by the build) both import it.
 *
 * Every part of the table is a Cellar primitive with one writer: a slot's
 * format and commands are a seqlock the engine writes, what the device did is
 * a seqlock the audio thread writes, and its PCM is a byte ring the engine
 * writes and the device consumes. A flag either side once cleared is a number
 * one side gives and the other answers with the same number. Which slots are
 * held is a Cellar table of slots: a mixer on any thread claims one, and the
 * device releases it once it has seen it closed.
 */

/** A game of this era opens a handful of buffers; more than this falls back. */
export const SLOTS = 64;

/**
 * The audio adapter's one rule for every output a program plays through: a
 * track tells the program its sound was taken this long before the audio
 * thread plays it, as a sound card's FIFO takes it ahead of the speaker, so
 * that much is always in the table already. The engine's thread is held now
 * and then - a busy frame's turn, 40 ms at worst under a virtual machine -
 * and the audio thread plays on regardless; a program whose own queue was
 * shorter (waveOut's three buffers of 20 ms, WASAPI's 20 ms buffer) went
 * short there. Chosen: 80 ms, twice that turn.
 */
export const DEVICE_LEAD_MS = 80;

/**
 * PCM ring per slot, in bytes. A power of two, so a byte offset wraps with a
 * mask rather than a modulo. 1.5 s of 22 kHz mono, 0.37 s of 44.1 kHz stereo --
 * comfortably past the 200 ms of backlog the policy below allows to build up.
 */
export const SLOT_BYTES = 65536;
export const PCM_MASK = SLOT_BYTES - 1;


/**
 * The engine's words of a slot, a seqlock only the engine writes: what the
 * slot is, its format, and the commands the device answers. A command is a
 * number the engine gives (`PLAY`, `SEEK`, `STREAM`) and the device answers
 * with the same number in its own words (`ENDED`, `SOUGHT`, `GAVE_UP`), so
 * neither side writes the other's words, and a number given anew while the
 * device worked is not answered by the device's look at the one before.
 */
/** `STATE_OPEN` while a track or voice holds the slot, `STATE_CLOSED` once let go of. */
export const STATE = 0;
/** The claim this opening holds the slot by (`claims`): the device releases it, and says so (`FREED`). */
export const OPENING = 1;
/** Moved on where the device starts its interpolation afresh: an open, a drop, a seek, a close. */
export const GENERATION = 2;
export const RATE = 3;
export const CHANNELS = 4;
export const BITS = 5;
/** Fixed point, ×`GAIN_SCALE`. */
export const GAIN = 6;
export const PAUSED = 7;
/** Bytes, in the ring's written count: the backlog policy's "skip to here". */
export const DROP_TO = 8;
/** What each side loses, ×`GAIN_SCALE`, on top of `GAIN`: a sound panned to one side. */
export const LEFT_CUT = 9;
export const RIGHT_CUT = 10;
/**
 * What the slot is. A queue (`KIND_QUEUE`) is PCM pushed into the slot's ring
 * and played once, in order: a wave device's buffers. A DMA voice (`KIND_DMA`)
 * is a sound buffer the way a sound card has one: a mirror of the program's
 * whole buffer in the arena, which the device reads on its own clock - round
 * and round while `LOOPING`, to the end once otherwise - whatever the engine
 * thread is doing.
 */
export const KIND = 11;
export const KIND_QUEUE = 0;
export const KIND_DMA = 1;
/** Bytes: where the voice's mirror starts in the arena, and how long it is. */
export const BASE = 12;
export const LENGTH = 13;
/** 1 to go round at the end, 0 to stop there. */
export const LOOPING = 14;
/** The Play under way, a number of its own (0: stopped by the engine); `PLAYS` the last given. */
export const PLAY = 15;
export const PLAYS = 16;
/** The last cursor move given, and where to: the device moves there when it answers. */
export const SEEK = 17;
export const SEEK_TO = 18;
/**
 * A stream: a buffer the program writes into while it plays. `STREAM` is the
 * stream's number (0: none; `STREAMS` the last given) and `FRESH` the absolute
 * byte - laps times the length plus the offset, in 32 bits that wrap - the
 * program has written up to. The device plays a stream no further than that
 * and waits there, silent, as a stream waits for its data.
 */
export const FRESH = 19;
export const STREAM = 20;
export const STREAMS = 21;
/**
 * The identity of the thread whose mixer holds the slot (Cellar's): a slot a
 * thread said gone left open is closed by the table's maker (`MAKER`).
 */
export const PLACER = 22;
/** Set where the whole sound is at hand as the track opens: it waits for no lead. */
export const WHOLE = 23;
export const ENGINE_WORDS = 24;

/** The device's words of a slot, a seqlock only the audio thread writes. */
/** The last opening the device saw closed, emptied and released. */
export const FREED = 0;
/** Output frames this slot gave the mix over its whole life. */
export const MIXED_FRAMES = 1;
/** Bytes into the mirror: the play cursor. */
export const POSITION = 2;
/** Laps a looping voice came round, and ends a voice that does not loop reached. */
export const LAPS = 3;
export const ENDS = 4;
/** Output frames the device waited, silent, for a stream to be written. */
export const HELD = 5;
/** The Play the device ended at the end of a voice that does not loop. */
export const ENDED = 6;
/** The last cursor move the device made. */
export const SOUGHT = 7;
/** The stream the device stopped waiting for: its writer gone a lap. */
export const GAVE_UP = 8;
export const DEVICE_WORDS = 9;

/**
 * How long a stream is waited for before it is played on regardless: this, or
 * a whole lap of the buffer if that is longer. Until the writer has been gone
 * a lap, everything past what it wrote is the lap before - played, it is the
 * same passage heard twice; a writer silent for a whole lap has stopped.
 */
const GIVE_UP_SECONDS = 0.25;

export const STATE_CLOSED = 0;
export const STATE_OPEN = 1;

export const GAIN_SCALE = 65536;

/**
 * The table's own words: the engine's (its output rate, where its arena's spans
 * lie and where their first byte is, and the identity of the thread that made
 * it) and the device's (its counts).
 */
export const OUTPUT_RATE = 0;
const ARENA_HEAD = 1;
const ARENA_START = 2;
const MAKER = 3;
const ARENA_LENGTH = 4;
const GLOBAL_ENGINE_WORDS = 5;
/**
 * The unit the arena's places are written in: 512 bytes, the spans' grain, which
 * both their head (at a page) and their first byte are multiples of, so a word
 * names a place in a memory of up to a TiB.
 */
const ARENA_UNIT = 512;
export const BLOCKS = 0;
export const STARVED_BLOCKS = 1;
export const STARVED_FRAMES = 2;
/**
 * The sounds that ran out of data while they played and went on: a queue, or a stream the
 * program writes as it plays, how many times and for how many output frames, and the longest.
 * One that took a second or more is a pause: it cannot be told from a sound that had ended. Nor
 * can a sound that ended be told from a gap where another follows it on its queue in less.
 */
export const QUEUE_GAPS = 3;
export const QUEUE_GAP_FRAMES = 4;
export const STREAM_GAPS = 5;
export const STREAM_GAP_FRAMES = 6;
export const LONGEST_GAP = 7;
export const PAUSES = 8;
export const LONGEST_PAUSE = 9;
const GLOBAL_DEVICE_WORDS = 10;
const GLOBAL_ENGINE_BYTES = seqlockBytes({ words: GLOBAL_ENGINE_WORDS });
const COUNTS_BYTES = seqlockBytes({ words: GLOBAL_DEVICE_WORDS });
/** The claims of the slots, a row each: no cells but a claim's own. */
const CLAIMS_SHAPE = { rows: SLOTS, columns: [], slots: true };
/** Who holds a claim: the run's line of processes, one replacing the other, or one beside it. */
export const OWNER_RUN = 1;
export const OWNER_BESIDE = 2;
const CLAIMS_AT = GLOBAL_ENGINE_BYTES + COUNTS_BYTES;
const GLOBAL_BYTES = CLAIMS_AT + Math.ceil(tableBytes(CLAIMS_SHAPE) / 64) * 64;

const ENGINE_BYTES = seqlockBytes({ words: ENGINE_WORDS });
const DEVICE_BYTES = seqlockBytes({ words: DEVICE_WORDS });
const RING_BYTES = ringBytes({ capacity: SLOT_BYTES });
export const SLOT_STRIDE = ENGINE_BYTES + DEVICE_BYTES + RING_BYTES;

/** @param {number} slot @returns {number} byte offset of that slot's engine words */
export const slotOffset = slot=>GLOBAL_BYTES + slot * SLOT_STRIDE;

// The arena, whose place and length the table names: the DMA voices' mirrors, Cellar spans in a
// run of the run's memory of their own (`run.spans`, `reservedOf`), which any process's mixer
// places its voices in and gives back as they close; a thread said gone has its spans given back
// by the run's repair. It holds a generation's streaming buffers many times over (a sound
// library's is a few hundred KiB) and many whole sounds; a buffer that does not fit plays through
// the engine's queue.

/**
 * The table's bytes: its words and the slots. Placed in the run's memory for
 * the output's life beside its arena, and read in place by the engine and the
 * device.
 */
export const TABLE_BYTES = GLOBAL_BYTES + SLOTS * SLOT_STRIDE;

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
 * stream has waited, unbroken. For the count of gaps: `dry`, how long a queue that played has had
 * nothing, -1 while it has or never had; `sounded`, the Play a voice was last heard in; and
 * `over`, the frames of a gap that ended in this block.
 *
 * @typedef {{ carried: boolean, generation: number, held: number, dry: number, sounded: number,
 *     over: number }} Seam
 */

/** @returns {Seam} */
const createSeam = ()=>({ carried: false, generation: -1, held: 0, dry: -1, sounded: 0,
    over: 0 });

/**
 * The words of a seqlock as its one writer keeps them: its copy is the block,
 * read without a look, and each change is one write. `begin`, `put` and `end`
 * make several changes one write.
 *
 * @param {ReturnType<typeof openSeqlock>} seqlock
 */
export function writerOf(seqlock){
    const words = new Int32Array(seqlock.words);
    if (seqlock.tryRead(words) < 0)
    {
        throw new Error('sound: a slot\'s words were left mid-write');
    }
    return {
        words,
        /** @param {number} index @param {number} value */
        set(index, value){
            words[index] = value;
            seqlock.begin();
            seqlock.store(index, value);
            seqlock.end();
        },
        begin: ()=>seqlock.begin(),
        /** @param {number} index @param {number} value */
        put(index, value){
            words[index] = value;
            seqlock.store(index, value);
        },
        end: ()=>seqlock.end(),
        /** Every word of the copy as one write. */
        publish: ()=>seqlock.write(words),
    };
}

/**
 * The shared memory a table lies in: the run's, which every side maps.
 *
 * @param {Uint8Array} table
 */
const sharedOf = table=>/** @type {SharedArrayBuffer} */ (table.buffer);

/**
 * The table's own words as a reader keeps them: the engine's output rate and
 * the device's counts of blocks.
 *
 * @param {Uint8Array} table
 */
export function tableWords(table){
    const buffer = sharedOf(table);
    const { byteOffset } = table;
    return {
        rate: copyOf(openSeqlock({ buffer, at: byteOffset })),
        counts: copyOf(openSeqlock({ buffer, at: byteOffset + GLOBAL_ENGINE_BYTES })),
    };
}

/**
 * A slot's three parts where they lie in a table: its engine words, its
 * device words and its PCM ring.
 *
 * @param {Uint8Array} table @param {number} slot
 */
function slotParts(table, slot){
    const buffer = sharedOf(table);
    const at = table.byteOffset + slotOffset(slot);
    const ring = openByteRing(ringMemoryAt(buffer, at + ENGINE_BYTES + DEVICE_BYTES));
    return {
        engine: openSeqlock({ buffer, at }),
        device: openSeqlock({ buffer, at: at + ENGINE_BYTES }),
        ring,
        pcm: /** @type {Uint8Array} */ (ring.viewOf(Uint8Array)),
    };
}

/**
 * Lays a new table out over `table` (`TABLE_BYTES`, at a multiple of 64): its
 * words, and each slot's words and ring, every word 0, and where its arena lies:
 * the place of its spans (`run.spans`), their first byte and how many, which the
 * table's buffer reaches; and `maker`, the identity of the thread making it.
 *
 * @param {Uint8Array} table @param {number} outputRate
 * @param {{ at: number, start: number, bytes: number }} arena @param {number} maker
 */
export function createTable(table, outputRate, arena, maker){
    const buffer = sharedOf(table);
    const { byteOffset } = table;
    const { at: head, start, bytes } = arena;
    if (!(head > 0 && head % ARENA_UNIT === 0 && start % ARENA_UNIT === 0 && start > head
        && bytes > 0 && bytes % ARENA_UNIT === 0 && start + bytes <= buffer.byteLength))
    {
        throw new RangeError(`sound: an arena at ${head} the table's memory does not reach`);
    }
    const rate = openSeqlock(createSeqlockMemory({ words: GLOBAL_ENGINE_WORDS, memory: buffer,
        at: byteOffset }));
    createSeqlockMemory({ words: GLOBAL_DEVICE_WORDS, memory: buffer,
        at: byteOffset + GLOBAL_ENGINE_BYTES });
    createTableMemory({ ...CLAIMS_SHAPE, memory: buffer, at: byteOffset + CLAIMS_AT });
    for (let slot = 0; slot < SLOTS; slot++)
    {
        const at = byteOffset + slotOffset(slot);
        createSeqlockMemory({ words: ENGINE_WORDS, memory: buffer, at });
        createSeqlockMemory({ words: DEVICE_WORDS, memory: buffer, at: at + ENGINE_BYTES });
        createRingMemory({ capacity: SLOT_BYTES, mode: 'bytes', memory: buffer,
            at: at + ENGINE_BYTES + DEVICE_BYTES });
    }
    rate.write([outputRate, head / ARENA_UNIT, start / ARENA_UNIT, maker,
        bytes / ARENA_UNIT]);
}

/**
 * A table's parts as the engine opens them: its output rate, the device's
 * counts, and each slot's words and ring; where its arena's spans lie
 * (`arenaAt`), their first byte (`arenaStart`), and the arena's bytes from
 * there, which a voice's `BASE` counts from.
 *
 * @param {Uint8Array} table
 * @param {{ buffer: ArrayBufferLike } | null} [memory]  the table's, for a thread
 *     whose view of it may end before the arena: the memory grew since the thread last looked
 */
export function tableViews(table, memory = null){
    const buffer = sharedOf(table);
    const { byteOffset } = table;
    const slots = [];
    for (let slot = 0; slot < SLOTS; slot++)
    {
        slots.push(slotParts(table, slot));
    }
    const rate = openSeqlock({ buffer, at: byteOffset });
    const words = copyOf(rate).look();
    const arenaStart = words[ARENA_START] * ARENA_UNIT;
    const arenaBytes = words[ARENA_LENGTH] * ARENA_UNIT;
    return {
        rate,
        counts: openSeqlock({ buffer, at: byteOffset + GLOBAL_ENGINE_BYTES }),
        claims: openTable({ buffer, at: byteOffset + CLAIMS_AT, ...CLAIMS_SHAPE }),
        slots,
        arenaAt: words[ARENA_HEAD] * ARENA_UNIT,
        maker: words[MAKER],
        arenaStart,
        arena: new Uint8Array(memory === null ? buffer
            : bufferReaching(memory, arenaStart + arenaBytes), arenaStart, arenaBytes),
    };
}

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
 * ring, the seam, its row of doubles and the source. `frames`, the stereo frames a block
 * decodes, is one room for every slot; `led`: a queue plays with its lead behind it; `waited`:
 * the output frames what came to an empty one has waited.
 *
 * @typedef {{ engine: ReturnType<typeof copyOf>, device: ReturnType<typeof writerOf>,
 *     ring: ReturnType<typeof openByteRing>, pcm: Uint8Array, seam: Seam, row: Float64Array,
 *     frames: Float64Array, source: Source, led: boolean, waited: number }} PlayedSlot
 */

/**
 * @typedef {Object} PlayedTable
 * @property {ReturnType<typeof copyOf>} rate
 * @property {ReturnType<typeof writerOf>} counts
 * @property {ReturnType<typeof openTable>} claims
 * @property {PlayedSlot[]} slots
 * @property {Uint8Array} arena
 */

/**
 * @param {ReturnType<typeof copyOf>} engine @param {ReturnType<typeof writerOf>} device
 * @param {ReturnType<typeof openByteRing>} ring @param {Uint8Array} pcm
 * @param {Float64Array} frames
 * @returns {PlayedSlot}
 */
const createSlot = (engine, device, ring, pcm, frames)=>({ engine, device, ring, pcm,
    seam: createSeam(), row: new Float64Array(ROW), frames, source: createSource(),
    led: false, waited: 0 });

/**
 * A track table as the device opens it, once: everything a block reads,
 * made here so that a block makes nothing.
 *
 * @param {Uint8Array} table @param {Parameters<typeof tableViews>[1]} [memory]
 * @returns {PlayedTable}
 */
export function playedTable(table, memory = null){
    const views = tableViews(table, memory);
    const frames = new Float64Array(ROOM * 2);
    return {
        rate: copyOf(views.rate),
        counts: writerOf(views.counts),
        claims: views.claims,
        slots: views.slots.map(({ engine, device, ring, pcm })=>createSlot(copyOf(engine),
            writerOf(device), ring, pcm, frames)),
        arena: views.arena,
    };
}

/** A centre or surround channel's share of a front one when folded to stereo: -3 dB. */
const FOLD = Math.SQRT1_2;

/** The last frame of what never ends: a loop, a buffer written whole. */
const ENDLESS = 0x7fffffff;

/** Input frames decoded at once, for as many output frames as they reach. */
const ROOM = 256;

/** Added to a slot's `BITS` when its samples are IEEE floats rather than integers. */
export const FLOAT_SAMPLES = 0x10000;

/** Where a float sample's bits are read back, made once. */
const FLOAT = new Float32Array(1);
const FLOAT_BITS = new Int32Array(FLOAT.buffer);

/**
 * Bytes a sample of a slot's `BITS` takes.
 *
 * @param {number} code
 */
export function sampleBytes(code){
    return Math.max(1, (code & 0xffff) >> 3);
}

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

/** Blocks `warmMixer` plays: the loops are compiled by then. */
const WARM_BLOCKS = 300;

/**
 * Plays each width of sample into nothing, on the thread that will mix, before its first block
 * is due: run for the first time in a block, thirty voices took twice as long as it lasts.
 * `bytes` is what is read, any of the run's memory: V8 compiles for the kind of buffer it saw.
 *
 * @param {Uint8Array} bytes
 */
export function warmMixer(bytes){
    const none = /** @type {any} */ (null);
    const slot = createSlot(none, none, none, bytes, new Float64Array(ROOM * 2));
    const { row, source } = slot;
    const block = new Float32Array(256);
    source.bytes = bytes;
    for (let turn = 0; turn < WARM_BLOCKS; turn++)
    {
        source.width = turn % 4 + 1;
        source.code = source.width * 8;
        source.channels = turn % 3 + 1;
        source.stride = source.width * source.channels;
        source.wrap = Math.floor(bytes.length / source.stride);
        row[AT] = 0;
        row[STEP] = turn % 2 ? 1 : 0.459375;
        row[LEFT] = 0.5;
        row[RIGHT] = 0.5;
        addFrames(slot, ENDLESS, ENDLESS, block, block.length / 2);
    }
}

/**
 * The step and the gains of a block, from the slot's words into its row.
 *
 * @param {Float64Array} row @param {Int32Array} engine @param {number} outputRate
 */
function setRow(row, engine, outputRate){
    const gain = engine[GAIN] / GAIN_SCALE;
    row[STEP] = engine[RATE] / outputRate;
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
 * One slot into an output block of interleaved stereo float, added into what
 * is there: a queue's PCM resampled off its ring and consumed by what it read,
 * or a voice played from its mirror. A slot closed is emptied and said freed
 * once (`FREED`), so no mixer claims one the device still reads. A queue's
 * claim is released here; a voice's is the engine's to release, with its
 * mirror, once it sees it freed: a mirror given back while its slot was still
 * read would be played as another voice's bytes.
 *
 * A queue with less than the block needs contributes what it has and leaves
 * the rest of the block untouched. A slot paused contributes nothing.
 *
 * @param {PlayedSlot} slot
 * @param {ReturnType<typeof openTable>} claims
 * @param {Float32Array} block  Interleaved stereo, added into.
 * @param {number} blockFrames  Frames of `block` to fill, from 0.
 * @param {Uint8Array} arena  The DMA voices' mirrors.
 * @param {number} outputRate
 * @returns {number} output frames this slot produced
 */
export function resampleInto(slot, claims, block, blockFrames, arena, outputRate){
    const engine = slot.engine.look();
    const { device, ring, seam, row, source } = slot;
    const state = engine[STATE];
    if (state !== STATE_OPEN)
    {
        if (device.words[FREED] !== engine[OPENING])
        {
            ring.consume(ring.available());
            seam.generation = -1;
            if (engine[KIND] !== KIND_DMA)
            {
                claims.release(engine[OPENING]);
            }
            device.set(FREED, engine[OPENING]);
        }
        return 0;
    }
    const kind = engine[KIND];
    if (kind !== KIND_QUEUE)
    {
        // A voice, or a kind this reader does not know, which it leaves silent.
        return kind === KIND_DMA
            ? playVoice(slot, engine, block, blockFrames, arena, outputRate) : 0;
    }
    if (engine[PAUSED] !== 0)
    {
        seam.dry = -1;
        return 0;
    }
    if (engine[GENERATION] !== seam.generation)
    {
        seam.generation = engine[GENERATION];
        seam.carried = false;
        seam.dry = -1;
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

    const rate = engine[RATE];
    const width = sampleBytes(engine[BITS]);
    const stride = width * engine[CHANNELS];
    const there = ring.available();
    const availableFrames = Math.floor(there / stride);
    if (availableFrames === 0)
    {
        // It may have run out at the very end of the block before.
        seam.dry = slot.led ? blockFrames : seam.dry < 0 ? -1 : seam.dry + blockFrames;
        slot.led = false;
        slot.waited = 0;
        return 0;
    }
    if (!hasLead(slot, availableFrames, rate, blockFrames, outputRate, engine[WHOLE] !== 0))
    {
        seam.dry += seam.dry < 0 ? 0 : blockFrames;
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
    seam.over = Math.max(seam.dry, 0);
    seam.dry = slot.led ? -1 : blockFrames - produced;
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
 * @param {Float32Array} block @param {number} blockFrames
 * @param {Uint8Array} arena @param {number} outputRate
 * @returns {number} output frames this voice produced
 */
function playVoice(slot, engine, block, blockFrames, arena, outputRate){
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
    const produced = playVoiceBlock(slot, engine, block, blockFrames, arena, outputRate, playing);
    device.end();
    return produced;
}

/**
 * The block of `playVoice`, inside the device's one write of its words.
 *
 * @param {PlayedSlot} slot @param {Int32Array} engine
 * @param {Float32Array} block @param {number} blockFrames
 * @param {Uint8Array} arena @param {number} outputRate @param {number} playing
 */
function playVoiceBlock(slot, engine, block, blockFrames, arena, outputRate, playing){
    const { device, seam, row, source } = slot;
    const own = device.words;
    const rate = engine[RATE];
    const width = sampleBytes(engine[BITS]);
    const stride = width * engine[CHANNELS];
    const frames = Math.floor(engine[LENGTH] / stride);
    if (rate <= 0 || frames <= 0)
    {
        return 0;
    }
    const start = Math.floor(own[POSITION] / stride) % frames;
    source.bytes = arena;
    source.mask = -1;
    source.origin = engine[BASE];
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
            // The gap ends here, in sound heard before.
            seam.over = seam.sounded === playing ? seam.held : 0;
            seam.held = 0;
        }
    }
    else
    {
        // Before its first sound a stream waits to be written: no gap.
        seam.over = seam.sounded === playing ? seam.held : 0;
        seam.held = 0;
    }
    seam.sounded = produced > 0 ? playing : seam.sounded;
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
 * A sound that had run out goes on: its gap into the table's counts.
 *
 * @param {ReturnType<typeof writerOf>} counts @param {PlayedSlot} slot
 * @param {number} outputRate
 */
function noteGap(counts, slot, outputRate){
    const frames = slot.seam.over;
    slot.seam.over = 0;
    const { words } = counts;
    const pause = frames >= outputRate;
    const longest = pause ? LONGEST_PAUSE : LONGEST_GAP;
    counts.begin();
    if (pause)
    {
        counts.put(PAUSES, words[PAUSES] + 1);
    }
    else
    {
        const gaps = slot.engine.look()[KIND] === KIND_QUEUE ? QUEUE_GAPS : STREAM_GAPS;
        counts.put(gaps, words[gaps] + 1);
        counts.put(gaps + 1, words[gaps + 1] + frames);
    }
    counts.put(longest, Math.max(words[longest], frames));
    counts.end();
}

/**
 * One table's part of an output block: every slot played into it, the
 * table's block and starvation counts moved on. The caller zeroes the block
 * once and adds each process's table in turn, as two films playing at once
 * meet only at the speaker.
 *
 * A block is starved - the artifact a person hears as a click - when no slot
 * had enough to fill it: an idle title with nothing open counts too, because
 * that is what the reader really found.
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
        const produced = resampleInto(played.slots[slot], played.claims, block, blockFrames,
            played.arena, outputRate);
        if (produced > maxProduced)
        {
            maxProduced = produced;
        }
        if (played.slots[slot].seam.over > 0)
        {
            noteGap(counts, played.slots[slot], outputRate);
        }
    }
    counts.begin();
    counts.put(BLOCKS, counts.words[BLOCKS] + (first ? 0 : 1));
    if (maxProduced < blockFrames)
    {
        counts.put(STARVED_BLOCKS, counts.words[STARVED_BLOCKS] + 1);
        counts.put(STARVED_FRAMES, counts.words[STARVED_FRAMES] + blockFrames - maxProduced);
    }
    counts.end();
    return maxProduced;
}
