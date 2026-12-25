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

import { createMemory } from '@bottlify/cellar';
import { copyOf } from '../../../system/seqlock-copy.js';
import { ARENA_UNIT, BASE, LENGTH, playedTable, ringIn, tableViews } from './mix.js';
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

/**
 * A table as the audio thread plays it, its sounds read where they lie in `run`.
 *
 * @param {Uint8Array} table @param {{ memory: { buffer: ArrayBufferLike } }} [run]
 */
export const playedIn = (table, run = soundRun)=>playedTable(table, run.memory);

/** Where the span of the sound in `slot` lies, a mirror or a ring. @param {Uint8Array} table @param {number} slot */
export const spanOf = (table, slot)=>
    copyOf(tableViews(table).slots[slot].engine).look()[BASE] * ARENA_UNIT;

/** The ring of the queue in `slot`. @param {Uint8Array} table @param {number} slot */
export const ringOf = (table, slot, run = soundRun)=>ringIn(run.memory, spanOf(table, slot));

/** The mirror of the voice in `slot`. @param {Uint8Array} table @param {number} slot */
export const mirrorOf = (table, slot, run = soundRun)=>new Uint8Array(run.memory.buffer,
    spanOf(table, slot), copyOf(tableViews(table).slots[slot].engine).look()[LENGTH]);
