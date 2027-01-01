/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the speaker has played, read straight from the sound table a page
 * already holds (`app.audio.memory().table`, the one its worklet mixes): the
 * device's rate, the blocks it has asked for, and those that found too little
 * sound - the gaps a person hears as a crackle. Nothing is asked of the
 * engine, so a meter reads it on every animation frame, as it reads the
 * frame clock.
 */

import { BLOCKS, OUTPUT_RATE, STARVED_BLOCKS, STARVED_FRAMES, tableWords }
    from '../layers/audio/output/table.js';

/** The last table read and its words, opened once: a meter reads one table each frame. */
let opened = /** @type {{ table: Uint8Array, words: ReturnType<typeof tableWords> } | null} */ (
    null);

/**
 * @param {Uint8Array} table  the sound output's table, a view of the memory the run holds
 * @returns {{ rate: number, blocks: number, starvedBlocks: number, starvedFrames: number }}
 *     the device's rate in hertz, and since the table was made: output blocks asked
 *     for, those not filled, and the frames they lacked
 */
export function readSoundTable(table){
    if (opened?.table !== table)
    {
        opened = { table, words: tableWords(table) };
    }
    const rate = opened.words.rate.look();
    const counts = opened.words.counts.look();
    return {
        rate: rate[OUTPUT_RATE],
        blocks: counts[BLOCKS] >>> 0,
        starvedBlocks: counts[STARVED_BLOCKS] >>> 0,
        starvedFrames: counts[STARVED_FRAMES] >>> 0,
    };
}
