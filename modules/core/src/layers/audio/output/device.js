/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The sound device as JavaScript calls it: the mixer in Rust (`mix-rust/lib.rs`) over the run's
 * memory, and the room there it keeps what it knows from block to block in. A block is one call,
 * and what it made is read where it lies.
 */

import { bufferReaching } from '@bottlify/cellar';
import { rustModule } from '../../../system/rust-module.js';
import { MIX_32, MIX_64 } from './mix.bytes.js';
import { MOST_FRAMES, SIDES_AT, deviceBytes } from './table.js';

/** What a refusal of the mixer's says. @type {Record<number, string>} */
const WHY = { [-1]: 'memory of another layout', [-2]: 'the device\'s words were left mid-write' };

/** Throws where `answer` is a refusal. @param {number} answer */
const checked = answer=>{
    if (answer < 0)
    {
        throw new Error(`sound: ${WHY[answer]}`);
    }
    return answer;
};

/**
 * @typedef {{ start: (device: number, list: number, fixed: number) => number,
 *     play: (device: number, frames: number) => number, open: (table: number) => number,
 *     mix: (device: number, table: number, frames: number) => number,
 *     mix_slot: (device: number, table: number, slot: number, frames: number) => number,
 *     clear: (device: number, frames: number) => void }} MixKernel
 */

/**
 * The mixer over `memory` with its room at byte `at`; every place below is a byte of the memory.
 *
 * @param {WebAssembly.Memory} memory @param {number} at
 * @param {WebAssembly.Exports} [made]  a test's build of the same
 */
export function createDevice(memory, at, made = rustModule(memory, MIX_32, MIX_64)){
    const kernel = /** @type {MixKernel} */ (/** @type {unknown} */ (made));
    const room = at / 4;
    const buffer = bufferReaching(memory, at + deviceBytes());
    /** @param {number} side */
    const sideOf = side=>new Float32Array(buffer, at + SIDES_AT + side * MOST_FRAMES * 4,
        MOST_FRAMES);
    return {
        /** The block: each side's frames, from 0. */
        sides: [sideOf(0), sideOf(1)],
        /** Forgets all it played, and plays the tables of the list from now on, and `fixed`.
         * @param {number} list @param {number} fixed  0 for none */
        start: (list, fixed)=>void checked(kernel.start(room, list / 4, fixed / 4)),
        /** A block of every table, `MOST_FRAMES` at the most. @param {number} frames */
        play: frames=>void checked(kernel.play(room, frames)),
        /** Takes one table up by itself, as one never played. @param {number} table */
        open: table=>void checked(kernel.open(table / 4)),
        /** Its part of a block added to the sides: the most frames any slot of it gave.
         * @param {number} table @param {number} frames */
        mix: (table, frames)=>checked(kernel.mix(room, table / 4, frames)),
        /** As `mix`, of one slot alone: for a test of it.
         * @param {number} table @param {number} slot @param {number} frames */
        mixSlot: (table, slot, frames)=>checked(kernel.mix_slot(room, table / 4, slot, frames)),
        /** Both sides silent. @param {number} frames */
        clear: frames=>kernel.clear(room, frames),
    };
}
