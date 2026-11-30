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
 * -- the per-slot seam state and the scratch block are made once in the
 * constructor -- and nothing that can throw, because a callback that overruns
 * its deadline is heard as a click by everyone listening.
 */

import { OUTPUT_RATE, SLOTS, createSeam, mixBlock, tableViews } from './mix.js';

/** @typedef {import('./mix.js').Seam} Seam */

/**
 * @typedef {{ global: Int32Array, slots: { header: Int32Array, pcm: Uint8Array }[],
 *     seams: Seam[], arena: Uint8Array | null }} PlayedTable
 */

/**
 * A track table as the output reads it: its header, its slots, and the DMA
 * voices' mirrors after the last slot -- a table made without them plays its
 * queues alone. The table is a view of memory the run holds (a span of its
 * cache's segment), so every view here starts at its offset.
 *
 * @param {Uint8Array} table
 * @returns {PlayedTable}
 */
function playedTable(table){
    return { ...tableViews(table), seams: Array.from({ length: SLOTS }, ()=>createSeam()) };
}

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
            }
            else if (event.data?.type === 'untable')
            {
                this.tables.delete(event.data.id);
            }
        };
        /**
         * Every table this output plays: the run's, and one for each process
         * running beside another, which the page hands over as it starts and
         * takes back as it goes. Each process's sound is its own, as two
         * films playing at once are, and they meet only here.
         *
         * @type {Map<string | number, PlayedTable>}
         */
        this.tables = new Map();
        this.tables.set('run', playedTable(table));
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
        // The engine's own idea of its output rate, not the audio context's: a
        // mismatch between the two is a configuration error elsewhere, and
        // resampling against the rate the engine actually assumed is what keeps
        // this processor self-consistent regardless.
        this.block.fill(0, 0, blockFrames * 2);
        for (const played of this.tables.values())
        {
            mixBlock({ ...played, block: this.block, blockFrames,
                outputRate: Atomics.load(played.global, OUTPUT_RATE) });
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
