/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The far end of the track table, running on the browser's audio thread.
 *
 * Loaded with `audioWorklet.addModule(<this file's URL>)` rather than imported
 * by the page: an audio worklet has its own global scope, no DOM and no module
 * graph shared with the page, so the file it loads has to stand alone. The
 * table's layout and the mixer's arithmetic are `output/mix.js`'s, imported
 * here and not copied; the build bundles this file with what it imports into
 * `dist/worklet.js` (`scripts/build.mjs`), so the one the audio thread loads
 * has no import left to resolve.
 *
 * The processor itself does the least work an audio callback can: read every
 * open slot, resample and sum it into the block. No allocation in `process()`
 * - each table's slots, seams and copies of words are made once as it is
 * handed over (`playedTable`) - and nothing that can throw, because a callback that overruns
 * its deadline is heard as a click by everyone listening.
 */

import { mixBlock, playedTable } from './mix.js';

/** @typedef {import('./mix.js').PlayedTable} PlayedTable */

class BottlifyOutput extends AudioWorkletProcessor {
    /** @param {any} options */
    constructor(options){
        super();
        const { table, channels } = options.processorOptions;
        this.channels = channels;
        // 128 is the largest block WebAudio has ever asked for; grown on a
        // bigger request rather than assumed, so a future engine's bigger
        // quantum does not overrun it.
        this.block = new Float32Array(128 * 2);
        this.running = true;
        this.port.onmessage = (/** @type {any} */ event)=>{
            if (event.data === 'stop')
            {
                this.running = false;
            }
            else if (event.data?.type === 'table' && event.data.table)
            {
                this.tables.set(event.data.id, playedTable(event.data.table));
                this.played = [...this.tables.values()];
            }
            else if (event.data?.type === 'untable')
            {
                this.tables.delete(event.data.id);
                this.played = [...this.tables.values()];
            }
        };
        /**
         * Every table this output plays: the run's, and one for each process
         * running beside another, which the page hands over as it starts and
         * takes back as it goes. Each process's sound is its own, as two
         * films playing at once are, and they meet only here. The run's comes
         * later where its program had opened no sound device yet (`'run'`).
         *
         * @type {Map<string | number, PlayedTable>}
         */
        this.tables = new Map();
        if (table)
        {
            this.tables.set('run', playedTable(table));
        }
        /** The tables as a list, walked each block with no iterator made. */
        this.played = [...this.tables.values()];
    }

    /**
     * @param {Float32Array[][]} _inputs
     * @param {Float32Array[][]} outputs
     * @returns {boolean}
     */
    process(_inputs, outputs){
        const output = outputs[0];
        if (!output || output.length === 0)
        {
            return this.running;
        }
        const blockFrames = output[0].length;
        if (this.block.length < blockFrames * 2)
        {
            this.block = new Float32Array(blockFrames * 2);
        }
        // Each table at the engine's own idea of its output rate, not the audio
        // context's: a mismatch between the two is a configuration error
        // elsewhere, and resampling against the rate the engine assumed keeps
        // this processor self-consistent regardless.
        this.block.fill(0, 0, blockFrames * 2);
        for (let index = 0; index < this.played.length; index++)
        {
            mixBlock(this.played[index], this.block, blockFrames);
        }
        for (let channel = 0; channel < output.length; channel++)
        {
            // A mono graph over a stereo mix takes the left side rather than
            // reading past the end of a frame.
            const which = Math.min(channel, this.channels - 1);
            for (let frame = 0; frame < blockFrames; frame++)
            {
                output[channel][frame] = this.block[frame * 2 + which];
            }
        }
        return this.running;
    }
}

registerProcessor('bottlify-output', BottlifyOutput);
