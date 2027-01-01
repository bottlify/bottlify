/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A sound output's memory as a test's mixer is handed it: placed in a real
 * run's memory (Cellar's `createMemory`), as the audio layer places one in
 * the run's.
 */

import { bufferReaching, createMemory } from '@bottlify/cellar';
import { copyOf } from '../../../system/seqlock-copy.js';
import {
    ARENA_UNIT, BASE, LENGTH, MOST_FRAMES, STATES_HEAD, STATE_BYTES, deviceBytes, ringIn,
    tableViews,
} from './table.js';
import { rustModule } from '../../../system/rust-module.js';
import { MIX_GATE_32, MIX_GATE_64 } from './mix-gate.bytes.fixture.js';
import { createDevice } from './device.js';
import { outputMemory } from './mixer.js';

/** The run a test file's outputs are placed in, on this thread. */
export const soundRun = await createMemory({ memory: { hot: 256 << 20 }, threads: 16 });

/**
 * The outputs handed out and not let go of yet, oldest first: a test's
 * mixers live for one test, and a file of them would otherwise hold a table
 * each for as long as it runs.
 *
 * @type {(() => void)[]}
 */
const out = [];

/** Outputs a test holds at once, at most. */
const AT_ONCE = 8;

/** @returns {import('./mixer.js').SoundMemory} */
export function soundMemory(){
    while (out.length >= AT_ONCE)
    {
        out.shift()?.();
    }
    const made = outputMemory(soundRun);
    if (made === null)
    {
        throw new Error('no room for a sound output in the test\'s run');
    }
    const release = /** @type {() => void} */ (made.release);
    let given = false;
    // Once: a test that releases its output leaves nothing for the sweep above.
    const once = ()=>{
        if (!given)
        {
            given = true;
            release();
        }
    };
    out.push(once);
    return { ...made, release: once };
}

/** `bytes` of a run's memory, zeros, for what a test has there. @param {number} bytes */
export function roomIn(bytes, run = soundRun){
    const at = run.place(bytes);
    return new Uint8Array(bufferReaching(run.memory, at + bytes), at, bytes).fill(0);
}

/** A run's one device, its room placed in it. @type {WeakMap<object, ReturnType<typeof createDevice>>} */
const devices = new WeakMap();

/** @param {{ memory: any, place: (bytes: number, options: { name: string }) => number }} run */
const deviceIn = run=>{
    let device = devices.get(run.memory);
    if (!device)
    {
        device = createDevice(run.memory, run.place(deviceBytes(), { name: 'sound' }));
        devices.set(run.memory, device);
    }
    return device;
};

/** The double of a state that counts the frames a queue has waited for its lead. */
const WAITED_AT = 48;

/** @typedef {ReturnType<typeof playedIn>} Played */

/**
 * A table as the audio thread plays it, from now on and never before: by the shipped device, in
 * Rust, on this thread.
 *
 * @param {Uint8Array} table
 * @param {{ memory: any, place: (bytes: number, options: { name: string }) => number }} [run]
 * @param {() => void} [between]  called before every word it shares with the engine, as the
 *     engine's thread runs while a block is made
 */
export function playedIn(table, run = soundRun, between){
    const device = between ? createDevice(run.memory, run.place(deviceBytes(), { name: 'sound' }),
        rustModule(run.memory, MIX_GATE_32, MIX_GATE_64, { between })) : deviceIn(run);
    device.open(table.byteOffset);
    const views = tableViews(table);
    const states = table.byteOffset + copyOf(views.rate).look()[STATES_HEAD] * 4;
    return {
        device, at: table.byteOffset,
        /** What the device said of `slot`, as it stands now. @param {number} slot */
        words: slot=>copyOf(views.slots[slot].device).look(),
        /** The lead of the queue in `slot` waited out (`play_queue`). @param {number} slot */
        waitOut(slot){
            new Float64Array(run.memory.buffer, states + slot * STATE_BYTES + WAITED_AT, 1)
                .fill(Infinity);
        },
    };
}

/**
 * Adds to `block`, interleaved, what `mix` makes of its frames, a room's worth at a time.
 *
 * @param {Played} played @param {Float32Array} block @param {number} frames
 * @param {(frames: number) => number} mix
 */
function addedTo({ device }, block, frames, mix){
    let made = 0;
    for (let from = 0; from < frames || from === 0; from += MOST_FRAMES)
    {
        const count = Math.min(frames - from, MOST_FRAMES);
        device.clear(count);
        made += mix(count);
        for (let side = 0; side < 2; side++)
        {
            for (let frame = 0; frame < count; frame++)
            {
                block[(from + frame) * 2 + side] += device.sides[side][frame];
            }
        }
    }
    return made;
}

/** A block of every slot of a table: the most frames one gave.
 * @param {Played} played @param {Float32Array} block @param {number} frames */
export const mixBlock = (played, block, frames)=>addedTo(played, block, frames,
    count=>played.device.mix(played.at, count));

/** A block of one slot alone: the frames it gave. @param {Played} played @param {number} slot
 * @param {Float32Array} block @param {number} frames */
export const mixSlot = (played, slot, block, frames)=>addedTo(played, block, frames,
    count=>played.device.mixSlot(played.at, slot, count));

/** Where the span of the sound in `slot` lies, a mirror or a ring. @param {Uint8Array} table @param {number} slot */
export const spanOf = (table, slot)=>
    copyOf(tableViews(table).slots[slot].engine).look()[BASE] * ARENA_UNIT;

/** The ring of the queue in `slot`. @param {Uint8Array} table @param {number} slot */
export const ringOf = (table, slot, run = soundRun)=>ringIn(run.memory, spanOf(table, slot));

/** The mirror of the voice in `slot`. @param {Uint8Array} table @param {number} slot */
export const mirrorOf = (table, slot, run = soundRun)=>new Uint8Array(run.memory.buffer,
    spanOf(table, slot), copyOf(tableViews(table).slots[slot].engine).look()[LENGTH]);
