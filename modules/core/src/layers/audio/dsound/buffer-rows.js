/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { placeCompiled } from '../../../system/guest-code.js';
import { struct } from '../../../system/layout.js';
import { COMPILED } from './inguest.calls.js';

/** Ranges given back the ring has room for. */
const RANGES = 8;

/**
 * The row a sound buffer has in the program's memory, for its interface's own guest code to
 * answer from (`inguest.js`). The host writes the cursors, `TURN` odd while it does: a thread
 * that finds it odd, or changed as it read, asks the host. The guest sets `ASKED`, and a row
 * nobody asks for is let be. `STATE` is the one lock out in the guest, or says that the locks
 * are the host's; of the ring of ranges given back the guest moves `GIVEN`, the host `TAKEN`.
 */
export const ROW = struct([['TURN', 'u32'], ['ANSWERS', 'u32'], ['ASKED', 'u32'], ['AT', 'u32'],
    ['PLAY', 'u32'], ['WRITE', 'u32'], ['FLOOR', 'u32'], ['CARRIED', 'u32'], ['CEILING', 'u32'],
    ['RATE', 'u32'], ['BYTES', 'u32'], ['FRAME', 'u32'], ['ADDRESS', 'u32'],
    ['ADDRESS_HIGH', 'u32'], ['STATE', 'u32'], ['OFFSET', 'u32'], ['LENGTH', 'u32'],
    ['GIVEN', 'u32'], ['TAKEN', 'u32'], ['RING', 'u32', RANGES * 2]]).at(4);

/** What `ANSWERS` says the row answers: the cursors, and Lock and Unlock. */
const CURSORS = 1;
const LOCKS = 2;
/** `STATE`: a range out in the guest, a call about to give it back, the locks the host's. */
const HELD = 3;
const UNLOCKING = 2;
export const HOSTS = 4;

/** Pumps a row is kept up for since it was last read. */
const KEPT_FOR = 64;
/** Frames a second past which the guest's arithmetic would leave 32 bits. */
const MOST_FRAMES = 1_000_000;

/**
 * @typedef {{ guest: import('../../../system/port.js').Port, bits: 32 | 64,
 *     locksInGuest?: (buffer: any) => boolean,
 *     ticksPerMs?: number, now: () => number, allocate: (bytes: number) => number,
 *     free?: (at: number) => void, allocateCode?: (bytes: number) => number,
 *     compareExchangeU32?: (at: number, expected: number, value: number) => number }} RowsHost
 *     `ticksPerMs`: counts of the time-stamp counter a millisecond of `now`; without it every
 *     call is the host's
 */

/** @param {RowsHost} host */
export function createBufferRows(host){
    const { guest, bits, ticksPerMs = 0, now, allocateCode, compareExchangeU32 } = host;
    const usable = ticksPerMs > 0 && allocateCode !== undefined
        && compareExchangeU32 !== undefined;
    /** Each buffer's row, and the pumps since it was read. @type {Map<any, { at: number, idle: number }>} */
    const rows = new Map();
    /** What a buffer says of its cursors, filled in place (`cursorLine`). */
    const line = new Float64Array(6);

    /** @param {number} at @param {any} buffer */
    const write = (at, buffer)=>{
        const turn = guest.u32(at + ROW.TURN);
        const exchange = /** @type {NonNullable<typeof compareExchangeU32>} */ (compareExchangeU32);
        exchange(at + ROW.TURN, turn, turn + 1);
        const answers = buffer.format.sampleRate <= MOST_FRAMES
            && buffer.frequency <= MOST_FRAMES && buffer.cursorLine(line);
        guest.set32(at + ROW.ANSWERS, (answers ? CURSORS : 0)
            | (host.locksInGuest?.(buffer) ? LOCKS : 0));
        if (answers)
        {
            guest.set32(at + ROW.AT, Math.floor(now() * ticksPerMs) >>> 0);
            guest.set32(at + ROW.PLAY, line[0]);
            guest.set32(at + ROW.WRITE, line[1]);
            guest.set32(at + ROW.FLOOR, line[2]);
            guest.set32(at + ROW.CARRIED, line[3]);
            guest.set32(at + ROW.CEILING, line[4]);
            // Frames of 65536 parts for 4096 counts of the clock.
            guest.set32(at + ROW.RATE, Math.round(line[5] / (ticksPerMs * 1000) * 4096 * 65536));
            guest.set32(at + ROW.FRAME, buffer.format.blockAlign);
        }
        exchange(at + ROW.TURN, turn + 1, turn + 2);
        if (!buffer.locked)
        {
            exchange(at + ROW.STATE, HOSTS, 0);
        }
    };

    /** What the guest gave back since the last look. @param {number} at @param {any} buffer */
    const takeRanges = (at, buffer)=>{
        let taken = guest.u32(at + ROW.TAKEN);
        // An exchange that changes nothing: the count read in its order with the ranges.
        const given = compareExchangeU32?.(at + ROW.GIVEN, taken, taken) ?? taken;
        if (given === taken)
        {
            return;
        }
        for (; taken !== given; taken = (taken + 1) >>> 0)
        {
            const slot = at + ROW.RING + taken % RANGES * 8;
            buffer.written(guest.u32(slot), guest.u32(slot + 4));
        }
        guest.set32(at + ROW.TAKEN, given);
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
                rows.set(buffer, { at, idle: KEPT_FOR });
            }
            return at;
        },

        /**
         * The host is about to answer a call for the buffer: what the guest gave back comes
         * first. `locks`: it is one that looks at the locks, which are the host's from now on.
         *
         * @param {any} buffer @param {boolean} locks
         */
        asked(buffer, locks){
            const row = rows.get(buffer);
            if (!row)
            {
                return;
            }
            takeRanges(row.at, buffer);
            const at = row.at + ROW.STATE;
            for (let state = locks ? guest.u32(at) : HOSTS; state !== HOSTS;)
            {
                const was = /** @type {NonNullable<typeof compareExchangeU32>} */ (
                    compareExchangeU32)(at, state, HOSTS);
                if (was === state)
                {
                    if (state === HELD || (state & 7) === UNLOCKING)
                    {
                        buffer.adopt(guest.u32(row.at + ROW.OFFSET),
                            guest.u32(row.at + ROW.LENGTH));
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
            if (guest.u32(row.at + ROW.ASKED) !== 0)
            {
                guest.set32(row.at + ROW.ASKED, 0);
                row.idle = 0;
            }
            if (++row.idle >= KEPT_FOR)
            {
                guest.set32(row.at + ROW.ANSWERS, guest.u32(row.at + ROW.ANSWERS) & LOCKS);
                return;
            }
            write(row.at, buffer);
        },

        /** The buffer is gone, and its row with it. @param {any} buffer */
        drop(buffer){
            const row = rows.get(buffer);
            if (row)
            {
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
