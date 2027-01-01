/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { placeCompiled } from '../../../system/guest-code.js';
import { struct } from '../../../system/layout.js';
import { DSBSTATUS_LOOPING, DSBSTATUS_PLAYING } from './buffers.js';
import { COMPILED } from './inguest.calls.js';

/** Places a lock's range is kept in, and the words of each: who has it, offset, length. */
const PLACES = 8;
const PLACE_WORDS = 3;

/**
 * The row a sound buffer has in the program's memory, for its interface's own guest code to
 * answer from (`inguest.js`). The host writes what it says, `TURN` odd while it does: a thread
 * that finds it odd, or changed as it read, asks the host. The guest counts what it answered, the
 * cursors in `ASKED` and the status in `POLLED`; one nobody reads is let be (`IDLE`). `STATE` is
 * the one lock out in the guest, with the place its range is in, or says that the locks are the
 * host's. A place unlocked holds the state its lock had, until the host copies the range to the
 * device and frees it.
 */
export const ROW = struct([['TURN', 'u32'], ['ANSWERS', 'u32'], ['ASKED', 'u32'], ['AT', 'u32'],
    ['PLAY', 'u32'], ['WRITE', 'u32'], ['FLOOR', 'u32'], ['CARRIED', 'u32'], ['CEILING', 'u32'],
    ['RATE', 'u32'], ['BYTES', 'u32'], ['FRAME', 'u32'], ['ADDRESS', 'u32'],
    ['ADDRESS_HIGH', 'u32'], ['STATE', 'u32'], ['PLACES', 'u32', PLACES * PLACE_WORDS],
    ['STATUS', 'u32'], ['POLLED', 'u32'], ['IDLE', 'u32'], ['HEARD', 'u32']]).at(4);

/** The same by word, as the host has it. */
const [TURN, ANSWERS, ASKED, AT, PLAY, WRITE, FLOOR, CARRIED, CEILING, RATE, ROW_BYTES, FRAME,
    ADDRESS, STATE, FIRST_PLACE, STATUS, POLLED, IDLE, HEARD] = [ROW.TURN, ROW.ANSWERS, ROW.ASKED,
    ROW.AT, ROW.PLAY, ROW.WRITE, ROW.FLOOR, ROW.CARRIED, ROW.CEILING, ROW.RATE, ROW.BYTES,
    ROW.FRAME, ROW.ADDRESS, ROW.STATE, ROW.PLACES, ROW.STATUS, ROW.POLLED, ROW.IDLE, ROW.HEARD]
    .map(at=>at / 4);

/** What `ANSWERS` says the row answers: the cursors, Lock and Unlock, and the status - one that
 * only a call changes, or one the device ends, which holds as long as the cursors do. */
const CURSORS = 1;
const LOCKS = 2;
const STEADY = 4;
const LIVE = 8;
/** `STATE`'s low bits, its lock's place, and the count of locks above them (`inguest.js`). */
const KIND = 7;
const FREE = 0;
const HELD = 1;
const HOSTS = 2;
const PLACE_SHIFT = 3;
const COUNT_MASK = -64;
/** A place some thread has; one unlocked holds a state, whose low bits are `HELD`. */
const TAKEN = 2;
/** DSBLOCK_ENTIREBUFFER. */
const ENTIRE = 2;
/** Counts past which the guest finds a row too old (`inguest.js`). */
const STALE = 30000000;

const EMPTY = new Uint8Array(0);

/** Pumps a row is kept up for since it was last read. */
const KEPT_FOR = 64;
/** Frames a second past which the guest's arithmetic would leave 32 bits. */
const MOST_FRAMES = 1_000_000;

/** Rows placed together, and how far apart they lie: in one frame of the guest's, seen whole. */
const TOGETHER = 64;
const STRIDE = Math.ceil(ROW.SIZE / 16) * 16;

/**
 * @typedef {{ guest: import('../../../system/port.js').Port, bits: 32 | 64,
 *     locksInGuest?: (buffer: any) => boolean, statusOf?: (buffer: any) => number,
 *     currentThread?: () => any,
 *     ticksPerMs?: number, now: () => number,
 *     allocate: (bytes: number, alignment?: number) => number,
 *     free?: (at: number) => void, allocateCode?: (bytes: number) => number,
 *     window?: (address: number, length: number) => Uint8Array,
 *     windowStands?: (bytes: Uint8Array, address: number) => boolean }} RowsHost
 */

/** Rows placed together: where the program has them, as the host sees them, and which are taken.
 * @typedef {{ at: number, bytes: Uint8Array, words: Int32Array, taken: any[] }} Block */
/** A buffer's row: its place in a block, by word, and how often it was read by the last count.
 * @typedef {{ block: Block, first: number, asked: number, polled: number }} Row */

/** @param {RowsHost} host */
export function createBufferRows(host){
    const { guest, bits, ticksPerMs = 0, now, allocateCode, window, windowStands } = host;
    const usable = ticksPerMs > 0 && allocateCode !== undefined && window !== undefined
        && windowStands !== undefined;
    /** @type {Map<any, Row>} */
    const rows = new Map();
    /** @type {Block[]} */
    const blocks = [];
    /** Whether a block was found elsewhere since `moved` was last asked. */
    let elsewhere = false;

    /** @param {Block} block */
    const see = block=>{
        block.bytes = /** @type {NonNullable<typeof window>} */ (window)(block.at,
            TOGETHER * STRIDE);
        block.words = new Int32Array(block.bytes.buffer, block.bytes.byteOffset,
            TOGETHER * STRIDE / 4);
        elsewhere = true;
    };
    /** The words of a block where they lie now. @param {Block} block */
    const wordsOf = block=>{
        if (!(/** @type {NonNullable<typeof windowStands>} */ (windowStands)(block.bytes, block.at)))
        {
            see(block);
        }
        return block.words;
    };

    /** A place for a row, null where the program's heap has none. @returns {Row | null} */
    const placeRow = ()=>{
        // cold: as a buffer is made
        let block = blocks.find(({ taken })=>taken.includes(undefined));
        if (!block)
        {
            // Aligned past its size, so it lies whole in one of the guest's frames.
            const at = host.allocate(TOGETHER * STRIDE,
                2 ** Math.ceil(Math.log2(TOGETHER * STRIDE)));
            if (at === 0)
            {
                return null;
            }
            block = { at, bytes: EMPTY, words: new Int32Array(0),
                taken: new Array(TOGETHER).fill(undefined) };
            see(block);
            blocks.push(block);
        }
        const which = block.taken.indexOf(undefined);
        const row = { block, first: which * STRIDE / 4, asked: 0, polled: 0 };
        block.taken[which] = row;
        const words = wordsOf(block);
        words.fill(0, row.first, row.first + STRIDE / 4);
        words[row.first + IDLE] = KEPT_FOR;
        return row;
    };
    /**
     * Calls the guest answered, and those of the four that reached the host by what the row
     * could not answer: `off`, a buffer that notifies or has effects; `asleep`, a row let be;
     * `offStack`, a pointer the guest does not write through; `stale`, no pump for 10 ms;
     * `arguments`, a flag or a range of the host's; `locked`, a lock of the host's or a second
     * one; `other`, a write met in the middle, a range unlocked that is not the one out.
     */
    const counts = { cursors: 0, statuses: 0, unlocks: 0, off: 0, asleep: 0, offStack: 0, stale: 0,
        arguments: 0, locked: 0, other: 0 };

    /** @param {number} address */
    const offStack = address=>{
        const thread = host.currentThread?.();
        return address !== 0 && !!thread && (address < (thread.stackLimit ?? 0)
            || address >= (thread.stackBase ?? thread.stackTop ?? Infinity));
    };

    /**
     * Why the guest left a call to the host, looked at in the guest's own order.
     *
     * @param {Row} row @param {Int32Array} words @param {string} name @param {number[]} args
     * @returns {Exclude<keyof typeof counts, 'cursors' | 'statuses' | 'unlocks'>}
     */
    const whyHere = ({ first: at }, words, name, args)=>{
        const status = name === 'GetStatus';
        const asks = status || name === 'GetCurrentPosition';
        const answers = words[at + ANSWERS];
        if (status && args[0] === 0)
        {
            return 'arguments';
        }
        if ((answers & (status ? STEADY | LIVE : asks ? CURSORS : LOCKS)) === 0)
        {
            return asks && words[at + IDLE] >= KEPT_FOR ? 'asleep' : 'off';
        }
        if (asks)
        {
            return offStack(args[0]) || !status && offStack(args[1]) ? 'offStack'
                : status && (answers & STEADY) !== 0 ? 'other'
                    : (Math.floor(now() * ticksPerMs) - words[at + AT]) >>> 0 > STALE
                        ? 'stale' : 'other';
        }
        const state = words[at + STATE];
        if (name === 'Unlock')
        {
            return (state & KIND) === HELD ? 'other' : 'locked';
        }
        const [offset, length, first, firstBytes, second, secondBytes, flags] = args;
        const bytes = words[at + ROW_BYTES] >>> 0;
        if (first === 0 || firstBytes === 0 || (flags & ~ENTIRE) !== 0 || offset >= bytes
            || flags === 0 && (length === 0 || length > bytes))
        {
            return 'arguments';
        }
        return offStack(first) || offStack(firstBytes) || offStack(second)
            || offStack(secondBytes) ? 'offStack' : (state & KIND) === FREE ? 'other' : 'locked';
    };

    /**
     * Counts what the guest answered since the last look.
     *
     * @param {Row} row @param {Int32Array} words
     */
    const countAsked = (row, words)=>{
        const asked = words[row.first + ASKED];
        const since = (asked - row.asked) >>> 0;
        row.asked = asked;
        counts.cursors += since;
        const polled = words[row.first + POLLED];
        const polls = (polled - row.polled) >>> 0;
        row.polled = polled;
        counts.statuses += polls;
    };

    /** What a buffer says of its cursors, filled in place (`cursorLine`). */
    const line = new Float64Array(7);

    /** @param {Int32Array} words @param {number} at  the row's first @param {any} buffer */
    const write = (words, at, buffer)=>{
        const turn = words[at + TURN];
        Atomics.store(words, at + TURN, turn + 1 | 0);
        const answers = buffer.format.sampleRate <= MOST_FRAMES
            && buffer.frequency <= MOST_FRAMES && buffer.cursorLine(line);
        // A position passed is told by a call the host answers.
        const status = host.statusOf && !buffer.notifies ? host.statusOf(buffer) : -1;
        words[at + ANSWERS] = (answers ? CURSORS : 0)
            | (host.locksInGuest?.(buffer) ? LOCKS : 0)
            | (status < 0 ? 0 : (status & DSBSTATUS_PLAYING) === 0
                || (status & DSBSTATUS_LOOPING) !== 0 ? STEADY : answers ? LIVE : 0);
        words[at + STATUS] = status;
        if (answers)
        {
            // The counter at the buffer's own look, which the line is reckoned from.
            words[at + AT] = Math.floor(line[6] * ticksPerMs);
            words[at + PLAY] = line[0];
            words[at + WRITE] = line[1];
            words[at + FLOOR] = line[2];
            words[at + CARRIED] = line[3];
            words[at + CEILING] = line[4];
            // Frames of 65536 parts for 4096 counts of the clock, never more than there are: a
            // reader ahead of the host by one is shown it going back.
            words[at + RATE] = Math.floor(line[5] / (ticksPerMs * 1000) * 4096 * 65536);
            words[at + FRAME] = buffer.format.blockAlign;
        }
        Atomics.store(words, at + TURN, turn + 2 | 0);
        const state = words[at + STATE];
        if ((state & KIND) === HOSTS && !buffer.locked)
        {
            Atomics.compareExchange(words, at + STATE, state, state & COUNT_MASK | FREE);
        }
    };

    /** What the guest gave back since the last look, the lock given first first.
     * @param {Int32Array} words @param {number} at  the row's first @param {any} buffer */
    const takeRanges = (words, at, buffer)=>{
        for (;;)
        {
            let oldest = -1;
            let unlocked = 0;
            for (let kept = at + FIRST_PLACE; kept < at + FIRST_PLACE + PLACES * PLACE_WORDS;
                kept += PLACE_WORDS)
            {
                const state = Atomics.load(words, kept);
                if (state !== 0 && state !== TAKEN
                    && (oldest < 0 || (state - unlocked | 0) < 0))
                {
                    oldest = kept;
                    unlocked = state;
                }
            }
            if (oldest < 0)
            {
                return;
            }
            // The exchange orders the samples and the range before what is read of them here.
            Atomics.compareExchange(words, oldest, unlocked, TAKEN);
            buffer.written(words[oldest + 1] >>> 0, words[oldest + 2] >>> 0);
            Atomics.compareExchange(words, oldest, TAKEN, 0);
            counts.unlocks++;
        }
    };

    return {
        /** A buffer's row, made as its interface is published; 0 for none. @param {any} buffer */
        rowOf(buffer){
            const had = rows.get(buffer);
            const row = had ?? (usable && !buffer.primary ? placeRow() : null);
            if (row === null)
            {
                return 0;
            }
            if (!had)
            {
                const { block, first } = row;
                const words = wordsOf(block);
                words[first + ADDRESS] = buffer.address;
                words[first + ADDRESS + 1] = Math.floor(buffer.address / 2 ** 32);
                words[first + ROW_BYTES] = buffer.bytes;
                rows.set(buffer, row);
            }
            return row.block.at + row.first * 4;
        },

        /**
         * Where a buffer's row lies in the run's memory, by word: 0 for none. Good until `moved`
         * says that one lies elsewhere.
         *
         * @param {any} buffer
         */
        wordOf(buffer){
            const row = rows.get(buffer);
            return row ? (wordsOf(row.block).byteOffset >> 2 >>> 0) + row.first : 0;
        },
        /** Whether the guest reads the buffer's cursors, so each of the device's reports is
         * written for it. @param {any} buffer */
        follows(buffer){
            const row = rows.get(buffer);
            return row !== undefined && wordsOf(row.block)[row.first + IDLE] < KEPT_FOR;
        },
        /** Whether a row lies elsewhere than when this was last asked. */
        moved(){
            for (let index = 0; index < blocks.length; index++)
            {
                wordsOf(blocks[index]);
            }
            const was = elsewhere;
            elsewhere = false;
            return was;
        },

        /**
         * The host is about to answer a call for the buffer: what the guest gave back comes
         * first. `locks`: it is one that looks at the locks, which are the host's from now on.
         *
         * @param {any} buffer @param {boolean} locks
         * @param {string} [name] @param {number[]} [args]  the call
         */
        asked(buffer, locks, name = '', args = []){
            const row = rows.get(buffer);
            if (!row)
            {
                return;
            }
            const words = wordsOf(row.block);
            if (Object.hasOwn(COMPILED, name))
            {
                counts[whyHere(row, words, name, args)]++;
            }
            takeRanges(words, row.first, buffer);
            const at = row.first + STATE;
            for (let state = locks ? words[at] : HOSTS; (state & KIND) !== HOSTS;)
            {
                const was = Atomics.compareExchange(words, at, state, state & COUNT_MASK | HOSTS);
                if (was === state)
                {
                    if ((state & KIND) === HELD)
                    {
                        const kept = row.first + FIRST_PLACE
                            + (state >>> PLACE_SHIFT & PLACES - 1) * PLACE_WORDS;
                        buffer.adopt(words[kept + 1] >>> 0, words[kept + 2] >>> 0);
                        Atomics.compareExchange(words, kept, TAKEN, 0);
                    }
                    return;
                }
                state = was;
            }
        },

        /** The host answered a call for the buffer: its row says what holds now. @param {any} buffer */
        answered(buffer){
            const row = rows.get(buffer);
            if (row)
            {
                const words = wordsOf(row.block);
                words[row.first + IDLE] = 0;
                write(words, row.first, buffer);
            }
        },

        /** A pump looked at the buffer. @param {any} buffer */
        pumped(buffer){
            const row = rows.get(buffer);
            if (!row)
            {
                return;
            }
            const words = wordsOf(row.block);
            takeRanges(words, row.first, buffer);
            const at = row.first;
            if (words[at + IDLE] >= KEPT_FOR)
            {
                return;
            }
            countAsked(row, words);
            const read = words[at + ASKED] + words[at + POLLED] | 0;
            words[at + IDLE] = read === words[at + HEARD] ? words[at + IDLE] + 1 : 1;
            words[at + HEARD] = read;
            if (words[at + IDLE] >= KEPT_FOR)
            {
                words[at + ANSWERS] &= LOCKS | STEADY;
                return;
            }
            write(words, at, buffer);
        },

        /** How the four calls were answered, for a report. */
        answers(){
            // cold: a report
            rows.forEach(row=>countAsked(row, wordsOf(row.block)));
            return { ...counts };
        },

        /** The buffer is gone, and its row with it. @param {any} buffer */
        drop(buffer){
            const row = rows.get(buffer);
            if (row)
            {
                countAsked(row, wordsOf(row.block));
                rows.delete(buffer);
                row.block.taken[row.block.taken.indexOf(row)] = undefined;
            }
        },

        /**
         * A method with its guest code, the trap answering what the row does not say.
         *
         * @template {{ name: string }} T
         * @param {T} method @returns {T}
         */
        inGuest(method){
            const compiled = /** @type {Record<string,
                import('../../../system/guest-code.js').GuestFunction | undefined>} */ (COMPILED)[
                    method.name];
            return !usable || !compiled ? method : { ...method, guest: Object.assign((
                /** @type {{ trap: number }} */ { trap })=>placeCompiled(compiled.at(bits), trap,
                { allocateCode, guest }), { wide: true }) };
        },
    };
}
