/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The buffers a pump need not look at: one whose voice plays is watched, in Rust
 * (`looks-rust/lib.rs`), from its look until something happens to it - its Play ends, it comes half
 * a lap on, a range of it is unlocked in the guest - and is walked by no pump meanwhile. Where the
 * guest reads its row, each report of the device's is written there by the watch. A call of the
 * program's wakes it too, as it wakes any (`awakeBuffers`).
 */

import { bufferReaching } from '@bottlify/cellar';
import { rustModule } from '../../../system/rust-module.js';
import { copyOf } from '../../../system/seqlock-copy.js';
import { LAPS, PLAY, POSITION, SLOTS, slotOffset, tableViews } from '../output/table.js';
import { DSBSTATUS_LOOPING } from './buffers.js';
import { LOOKS_32, LOOKS_64 } from './looks.bytes.js';

/** A watch's words (`FLAGS` on, in the Rust), and its doubles. */
const WATCH = 32;
const [FLAGS, SEEN, PLAYING, WAS_LAPS, WAS_AT, REACH, LENGTH, ROW, FRAME, LEAD] =
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];
const [SINCE, RATE, CURSOR] = [5, 6, 7];
/** The cursor's numbers in `buffers.js`. */
const CURSOR_NUMBERS = 6;
const WATCHED = 1;
const READ = 2;
const LOOPING = 4;
const BYTES = (SLOTS * WATCH + SLOTS) * 4;

/**
 * @typedef {{ memory: any, place: (bytes: number, options: { name: string }) => number,
 *     give: (at: number) => void }} LooksRun
 */

/**
 * @param {LooksRun} run  the run's memory, which the table and the guest's are in
 * @param {Uint8Array} table  the output's the voices are slots of
 * @param {number} ticksPerMs  of the counter the guest reads, 0 where it reads none
 */
export function createLooks(run, table, ticksPerMs){
    const at = run.place(BYTES, { name: 'sound' });
    const words = new Int32Array(bufferReaching(run.memory, at + BYTES), at, BYTES / 4);
    const times = new Float64Array(words.buffer, at, SLOTS * WATCH / 2);
    words.fill(0);
    const { due } = /** @type {{ due: (watches: number, slots: number, now: number,
        ticks: number) => number }} */ (
        /** @type {unknown} */ (rustModule(run.memory, LOOKS_32, LOOKS_64)));
    const slots = (table.byteOffset + slotOffset(0)) / 4;
    // cold: as the output stands
    const views = tableViews(table).slots.map(({ engine, device })=>({ device,
        said: copyOf(device), told: copyOf(engine), before: -1 }));
    /** Each slot's cursor, which its buffer reckons by too. */
    // cold: the same
    const cursors = views.map((_, slot)=>times.subarray(slot * WATCH / 2 + CURSOR,
        slot * WATCH / 2 + CURSOR + CURSOR_NUMBERS));
    /** The buffer whose voice has each slot, while it is watched. @type {any[]} */
    const watched = new Array(SLOTS).fill(null);
    let count = 0;
    /** @param {number} slot @param {import('./walk.js').Walk} awake */
    const wake = (slot, awake)=>{
        const buffer = watched[slot];
        watched[slot] = null;
        count--;
        awake.add(buffer);
    };
    return {
        /** Where the cursor of the voice in `slot` is kept. @param {number} slot */
        cursorOf: slot=>cursors[slot],

        /** Buffers watched now. */
        count: ()=>count,

        /** Wakes those something happened to since they were looked at.
         * @param {import('./walk.js').Walk} awake @param {number} now  ms */
        wakeDue(awake, now){
            if (count === 0)
            {
                return;
            }
            const named = due(at / 4, slots, now, ticksPerMs);
            for (let index = 0; index < named; index++)
            {
                wake(words[SLOTS * WATCH + index], awake);
            }
        },

        /** Wakes every one: what holds for all of them changed. @param {import('./walk.js').Walk} awake */
        wakeAll(awake){
            if (count === 0)
            {
                return;
            }
            for (let slot = 0; slot < SLOTS; slot++)
            {
                if (watched[slot] !== null)
                {
                    words[slot * WATCH + FLAGS] = 0;
                    wake(slot, awake);
                }
            }
        },

        /** A look at the buffer begins: what its device reports from now on is for the next.
         * @param {any} buffer */
        begin(buffer){
            const view = buffer.device ? views[buffer.device.slot] : undefined;
            if (view)
            {
                view.before = view.device.generation();
            }
        },

        /**
         * Watches a buffer just looked at (`begin`), whose voice plays. A voice opened by the look
         * itself is looked at once more.
         *
         * @param {any} buffer @param {number} row  its row's word in the run's memory, 0 for none
         * @param {boolean} read  whether the guest reads its row
         * @param {number} now  ms
         */
        watch(buffer, row, read, now){
            const { slot } = buffer.device;
            const view = views[slot];
            const { said, told } = view;
            const first = slot * WATCH;
            words[first + SEEN] = view.before;
            view.before = -1;
            const own = said.look();
            words[first + PLAYING] = told.look()[PLAY];
            words[first + WAS_LAPS] = own[LAPS];
            words[first + WAS_AT] = own[POSITION];
            words[first + REACH] = buffer.bytes >>> 1;
            words[first + LENGTH] = buffer.bytes;
            words[first + ROW] = row;
            words[first + FRAME] = buffer.format.blockAlign;
            words[first + LEAD] = buffer.lead;
            times[first / 2 + RATE] = buffer.byteRate;
            times[first / 2 + SINCE] = now;
            words[first + FLAGS] = WATCHED | (read ? READ : 0)
                | ((buffer.status() & DSBSTATUS_LOOPING) !== 0 ? LOOPING : 0);
            if (watched[slot] === null)
            {
                count++;
            }
            watched[slot] = buffer;
        },

        /** Watches a buffer no more: a call of the program's is about to change it, or it has gone.
         * @param {any} buffer */
        drop(buffer){
            // A slot it had before the one it has may be watched yet.
            for (let slot = watched.indexOf(buffer); slot >= 0; slot = watched.indexOf(buffer))
            {
                words[slot * WATCH + FLAGS] = 0;
                watched[slot] = null;
                count--;
            }
        },

        release: ()=>run.give(at),
    };
}
