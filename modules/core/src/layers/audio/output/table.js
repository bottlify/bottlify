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
 * The track table's layout, as the engine writes it (`mixer.js`) and the device reads it: in
 * Rust, on the audio thread (`mix-rust/lib.rs`), which has the same numbers under the same names.
 * Every part is a Cellar primitive with one writer: the engine's words of a slot and the device's
 * are a seqlock each, and a queue's PCM a byte ring the engine writes and the device consumes.
 * A command is a number one side gives and the other answers with the same number. Which slots
 * are held is a table of slots: a mixer on any thread claims one, and the device frees it once
 * it has seen it closed.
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
 * A queue's PCM ring, in bytes. A power of two, so a byte offset wraps with a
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
/**
 * Where a voice's mirror, or a queue's ring, starts in the run's memory, in units of
 * `ARENA_UNIT`; and how many bytes a mirror has.
 */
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

export const STATE_CLOSED = 0;
export const STATE_OPEN = 1;

export const GAIN_SCALE = 65536;

/**
 * The table's own words: the engine's (its output rate, where its two arenas
 * lie, the identity of the thread that made it, and the words from its start where its slots and
 * the device's states of them begin) and the device's (its counts).
 */
export const OUTPUT_RATE = 0;
const ARENA_HEAD = 1;
const MAKER = 2;
const RINGS_HEAD = 3;
export const STATES_HEAD = 5;
const GLOBAL_ENGINE_WORDS = 6;
/**
 * The unit places in the run's memory are written in: 512 bytes, the spans' grain, so a word
 * names one in a memory of up to a TiB.
 */
export const ARENA_UNIT = 512;
export const BLOCKS = 0;
export const STARVED_BLOCKS = 1;
export const STARVED_FRAMES = 2;
const GLOBAL_DEVICE_WORDS = 3;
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
/** A queue's ring, a span while the queue is open. */
export const RING_BYTES = ringBytes({ capacity: SLOT_BYTES });
export const SLOT_STRIDE = ENGINE_BYTES + DEVICE_BYTES;

/** @param {number} slot @returns {number} byte offset of that slot's engine words */
export const slotOffset = slot=>GLOBAL_BYTES + slot * SLOT_STRIDE;

/**
 * The arenas: the voices' mirrors in one, the queues' rings in the other, Cellar spans that grow a
 * step at a time (`run.spans`), so an output holds what its sounds take. The mirrors have the
 * bottle's share (`reservedOf`), and one that does not fit plays through a queue; the rings have
 * room for every slot's, a span taking a block of a power of two, so no mirror leaves a queue
 * without one. A thread said gone has its spans given back by the run's repair.
 */
export const ARENA_STEP = 1 << 20;
const RING_BLOCK = 2 ** Math.ceil(Math.log2(RING_BYTES));
export const RINGS_STEP = 4 * RING_BLOCK;
export const RINGS_BYTES = SLOTS * RING_BLOCK;

/** What the device keeps of each slot from block to block, for itself alone, after the slots. */
export const STATE_BYTES = 192;
const STATES_AT = GLOBAL_BYTES + SLOTS * SLOT_STRIDE;

/**
 * The table's bytes: its words, the slots and the device's states of them. Placed in
 * the run's memory for the output's life beside its arena, and read in place by the
 * engine and the device.
 */
export const TABLE_BYTES = STATES_AT + SLOTS * STATE_BYTES;

/** Added to a slot's `BITS` when its samples are IEEE floats rather than integers. */
export const FLOAT_SAMPLES = 0x10000;

/**
 * Bytes a sample of a slot's `BITS` takes.
 *
 * @param {number} code
 */
export function sampleBytes(code){
    return Math.max(1, (code & 0xffff) >> 3);
}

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
 * A slot's two parts where they lie in a table: its engine words and its device words.
 *
 * @param {Uint8Array} table @param {number} slot
 */
function slotParts(table, slot){
    const buffer = sharedOf(table);
    const at = table.byteOffset + slotOffset(slot);
    return { engine: openSeqlock({ buffer, at }),
        device: openSeqlock({ buffer, at: at + ENGINE_BYTES }) };
}

/**
 * The memory a table's arena lies in, as a thread reads it: the run's, whose buffer is another
 * once it has grown; a table's own buffer where a reader has no more.
 *
 * @typedef {{ buffer: ArrayBufferLike }} SoundRam
 */

/** A new ring over `RING_BYTES` of `ram` at byte `at`, empty. @param {SoundRam} ram @param {number} at */
export const layRing = (ram, at)=>void createRingMemory({ capacity: SLOT_BYTES, mode: 'bytes',
    memory: /** @type {SharedArrayBuffer} */ (bufferReaching(ram, at + RING_BYTES)), at });

/**
 * A queue's ring where it lies, and its bytes.
 *
 * @param {SoundRam} ram @param {number} at
 */
export function ringIn(ram, at){
    const buffer = /** @type {SharedArrayBuffer} */ (bufferReaching(ram, at + RING_BYTES));
    const ring = openByteRing(ringMemoryAt(buffer, at));
    return { ring, pcm: /** @type {Uint8Array} */ (ring.viewOf(Uint8Array)) };
}

/**
 * Lays a new table out over `table` (`TABLE_BYTES`, at a multiple of 64): its
 * words, and each slot's words, every word 0, and the places of its arenas'
 * spans (`run.spans`); and `maker`, the identity of the thread making it.
 *
 * @param {Uint8Array} table @param {number} outputRate
 * @param {{ arenaAt: number, ringsAt: number }} arenas @param {number} maker
 */
export function createTable(table, outputRate, { arenaAt, ringsAt }, maker){
    const buffer = sharedOf(table);
    const { byteOffset } = table;
    if (![arenaAt, ringsAt].every(at=>at > 0 && at % ARENA_UNIT === 0))
    {
        throw new RangeError(`sound: arenas at ${arenaAt} and ${ringsAt}`);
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
    }
    rate.write([outputRate, arenaAt / ARENA_UNIT, maker, ringsAt / ARENA_UNIT, GLOBAL_BYTES / 4,
        STATES_AT / 4]);
}

/**
 * A table's parts as the engine opens them: its output rate, the device's
 * counts, and each slot's words; and where the spans of its mirrors lie
 * (`arenaAt`) and of its rings (`ringsAt`).
 *
 * @param {Uint8Array} table
 */
export function tableViews(table){
    const buffer = sharedOf(table);
    const { byteOffset } = table;
    const slots = [];
    for (let slot = 0; slot < SLOTS; slot++)
    {
        slots.push(slotParts(table, slot));
    }
    const rate = openSeqlock({ buffer, at: byteOffset });
    const words = copyOf(rate).look();
    return {
        rate,
        counts: openSeqlock({ buffer, at: byteOffset + GLOBAL_ENGINE_BYTES }),
        claims: openTable({ buffer, at: byteOffset + CLAIMS_AT, ...CLAIMS_SHAPE }),
        slots,
        arenaAt: words[ARENA_HEAD] * ARENA_UNIT,
        ringsAt: words[RINGS_HEAD] * ARENA_UNIT,
        maker: words[MAKER],
    };
}

/** Output frames mixed at once, at the most: a longer block is made of several. */
export const MOST_FRAMES = 1024;
/** Where the block's two sides begin in the device's room, in bytes: after its words and the
 * frames a slot decodes. */
export const SIDES_AT = (32 + 256 * 4) * 4;

/**
 * The bytes of the device's room over a list of `tables` (`directory.js`): its words, the block,
 * and a copy of the list with what it made of each. From a multiple of 64.
 *
 * @param {number} [tables]
 */
export const deviceBytes = (tables = 0)=>SIDES_AT + (2 * MOST_FRAMES + tables * 5) * 4;
