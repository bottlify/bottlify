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
 * cursors in `ASKED` and the status in `POLLED`, and a row nobody asks for is let be. `STATE` is
 * the one lock out in the guest, with the place its range is in, or says that the locks are the
 * host's. A place unlocked holds the state its lock had, until the host copies the range to the
 * device and frees it.
 */
export const ROW = struct([['TURN', 'u32'], ['ANSWERS', 'u32'], ['ASKED', 'u32'], ['AT', 'u32'],
    ['PLAY', 'u32'], ['WRITE', 'u32'], ['FLOOR', 'u32'], ['CARRIED', 'u32'], ['CEILING', 'u32'],
    ['RATE', 'u32'], ['BYTES', 'u32'], ['FRAME', 'u32'], ['ADDRESS', 'u32'],
    ['ADDRESS_HIGH', 'u32'], ['STATE', 'u32'], ['PLACES', 'u32', PLACES * PLACE_WORDS],
    ['STATUS', 'u32'], ['POLLED', 'u32']]).at(4);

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

/** Pumps a row is kept up for since it was last read. */
const KEPT_FOR = 64;
/** Frames a second past which the guest's arithmetic would leave 32 bits. */
const MOST_FRAMES = 1_000_000;

/**
 * @typedef {{ guest: import('../../../system/port.js').Port, bits: 32 | 64,
 *     locksInGuest?: (buffer: any) => boolean,
 *     statusOf?: (buffer: any) => number,
 *     currentThread?: () => any,
 *     ticksPerMs?: number, now: () => number, allocate: (bytes: number) => number,
 *     free?: (at: number) => void, allocateCode?: (bytes: number) => number,
 *     compareExchangeU32?: (at: number, expected: number, value: number) => number }} RowsHost
 *     `ticksPerMs`: of the counter the guest reads, a buffer's line's clock too (`cursorLine`)
 */

/** @param {RowsHost} host */
export function createBufferRows(host){
    const { guest, bits, ticksPerMs = 0, now, allocateCode, compareExchangeU32 } = host;
    const usable = ticksPerMs > 0 && allocateCode !== undefined
        && compareExchangeU32 !== undefined;
    /**
     * Each buffer's row, the pumps since it was read, and how often it was by then.
     *
     * @type {Map<any, { at: number, idle: number, asked: number, polled: number }>}
     */
    const rows = new Map();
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
     * @param {{ at: number, idle: number }} row @param {string} name @param {number[]} args
     * @returns {Exclude<keyof typeof counts, 'cursors' | 'statuses' | 'unlocks'>}
     */
    const whyHere = ({ at, idle }, name, args)=>{
        const status = name === 'GetStatus';
        const asks = status || name === 'GetCurrentPosition';
        const answers = guest.u32(at + ROW.ANSWERS);
        if (status && args[0] === 0)
        {
            return 'arguments';
        }
        if ((answers & (status ? STEADY | LIVE : asks ? CURSORS : LOCKS)) === 0)
        {
            return asks && idle >= KEPT_FOR ? 'asleep' : 'off';
        }
        if (asks)
        {
            return offStack(args[0]) || !status && offStack(args[1]) ? 'offStack'
                : status && (answers & STEADY) !== 0 ? 'other'
                    : (Math.floor(now() * ticksPerMs) - guest.u32(at + ROW.AT)) >>> 0 > STALE
                        ? 'stale' : 'other';
        }
        const state = guest.u32(at + ROW.STATE);
        if (name === 'Unlock')
        {
            return (state & KIND) === HELD ? 'other' : 'locked';
        }
        const [offset, length, first, firstBytes, second, secondBytes, flags] = args;
        const bytes = guest.u32(at + ROW.BYTES);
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
     * @param {{ at: number, asked: number, polled: number }} row
     */
    const countAsked = row=>{
        const asked = guest.u32(row.at + ROW.ASKED);
        const since = (asked - row.asked) >>> 0;
        row.asked = asked;
        counts.cursors += since;
        const polled = guest.u32(row.at + ROW.POLLED);
        const polls = (polled - row.polled) >>> 0;
        row.polled = polled;
        counts.statuses += polls;
        return since + polls;
    };

    /** What a buffer says of its cursors, filled in place (`cursorLine`). */
    const line = new Float64Array(7);

    /** @param {number} at @param {any} buffer */
    const write = (at, buffer)=>{
        const turn = guest.u32(at + ROW.TURN);
        const exchange = /** @type {NonNullable<typeof compareExchangeU32>} */ (compareExchangeU32);
        exchange(at + ROW.TURN, turn, turn + 1);
        const answers = buffer.format.sampleRate <= MOST_FRAMES
            && buffer.frequency <= MOST_FRAMES && buffer.cursorLine(line);
        // A position passed is told by a call the host answers.
        const status = host.statusOf && !buffer.notifies ? host.statusOf(buffer) : -1;
        guest.set32(at + ROW.ANSWERS, (answers ? CURSORS : 0)
            | (host.locksInGuest?.(buffer) ? LOCKS : 0)
            | (status < 0 ? 0 : (status & DSBSTATUS_PLAYING) === 0
                || (status & DSBSTATUS_LOOPING) !== 0 ? STEADY : answers ? LIVE : 0));
        guest.set32(at + ROW.STATUS, status);
        if (answers)
        {
            // The counter at the buffer's own look, which the line is reckoned from.
            guest.set32(at + ROW.AT, Math.floor(line[6] * ticksPerMs) >>> 0);
            guest.set32(at + ROW.PLAY, line[0]);
            guest.set32(at + ROW.WRITE, line[1]);
            guest.set32(at + ROW.FLOOR, line[2]);
            guest.set32(at + ROW.CARRIED, line[3]);
            guest.set32(at + ROW.CEILING, line[4]);
            // Frames of 65536 parts for 4096 counts of the clock, never more than there are: a
            // reader ahead of the host by one is shown it going back.
            guest.set32(at + ROW.RATE, Math.floor(line[5] / (ticksPerMs * 1000) * 4096 * 65536));
            guest.set32(at + ROW.FRAME, buffer.format.blockAlign);
        }
        exchange(at + ROW.TURN, turn + 1, turn + 2);
        const state = guest.u32(at + ROW.STATE);
        if ((state & KIND) === HOSTS && !buffer.locked)
        {
            exchange(at + ROW.STATE, state, (state & COUNT_MASK | FREE) >>> 0);
        }
    };

    /** @param {number} at @param {number} place */
    const placeAt = (at, place)=>at + ROW.PLACES + place * PLACE_WORDS * 4;

    /** What the guest gave back since the last look, the lock given first first. @param {number} at @param {any} buffer */
    const takeRanges = (at, buffer)=>{
        for (;;)
        {
            let [oldest, unlocked] = [-1, 0];
            for (let place = 0; place < PLACES; place++)
            {
                const state = guest.u32(placeAt(at, place));
                if (state !== 0 && state !== TAKEN
                    && (oldest < 0 || (state - unlocked | 0) < 0))
                {
                    oldest = place;
                    unlocked = state;
                }
            }
            if (oldest < 0)
            {
                return;
            }
            const kept = placeAt(at, oldest);
            // The exchange orders the samples and the range before what is read of them here.
            const exchange = /** @type {NonNullable<typeof compareExchangeU32>} */ (
                compareExchangeU32);
            exchange(kept, unlocked, TAKEN);
            buffer.written(guest.u32(kept + 4), guest.u32(kept + 8));
            exchange(kept, TAKEN, 0);
            counts.unlocks++;
        }
    };

    return {
        /** A buffer's row, made as its interface is published; 0 for none. @param {any} buffer */
        rowOf(buffer){
            const had = rows.get(buffer);
            if (had || !usable || buffer.primary)
            {
                return had?.at ?? 0;
            }
            const at = host.allocate(ROW.SIZE);
            if (at !== 0)
            {
                guest.fill(at, 0, ROW.SIZE);
                guest.setPtr(at + ROW.ADDRESS, buffer.address);
                guest.set32(at + ROW.BYTES, buffer.bytes);
                rows.set(buffer, { at, idle: KEPT_FOR, asked: 0, polled: 0 });
            }
            return at;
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
            if (Object.hasOwn(COMPILED, name))
            {
                counts[whyHere(row, name, args)]++;
            }
            takeRanges(row.at, buffer);
            const at = row.at + ROW.STATE;
            const exchange = /** @type {NonNullable<typeof compareExchangeU32>} */ (
                compareExchangeU32);
            for (let state = locks ? guest.u32(at) : HOSTS; (state & KIND) !== HOSTS;)
            {
                const was = exchange(at, state, (state & COUNT_MASK | HOSTS) >>> 0) >>> 0;
                if (was === state)
                {
                    if ((state & KIND) === HELD)
                    {
                        const kept = placeAt(row.at, state >>> PLACE_SHIFT & PLACES - 1);
                        buffer.adopt(guest.u32(kept + 4), guest.u32(kept + 8));
                        exchange(kept, TAKEN, 0);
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
                row.idle = 0;
                write(row.at, buffer);
            }
        },

        /** A pump looked at the buffer. @param {any} buffer */
        pumped(buffer){
            const row = rows.get(buffer);
            if (row)
            {
                takeRanges(row.at, buffer);
            }
            if (!row || row.idle >= KEPT_FOR)
            {
                return;
            }
            if (countAsked(row) !== 0)
            {
                row.idle = 0;
            }
            if (++row.idle >= KEPT_FOR)
            {
                guest.set32(row.at + ROW.ANSWERS,
                    guest.u32(row.at + ROW.ANSWERS) & (LOCKS | STEADY));
                return;
            }
            write(row.at, buffer);
        },

        /** How the four calls were answered, for a report. */
        answers: ()=>({ ...counts }),

        /** The buffer is gone, and its row with it. @param {any} buffer */
        drop(buffer){
            const row = rows.get(buffer);
            if (row)
            {
                countAsked(row);
                rows.delete(buffer);
                host.free?.(row.at);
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
