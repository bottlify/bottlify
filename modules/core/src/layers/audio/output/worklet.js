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
 * open slot, resample and sum it into the block. Only a change to the list
 * of outputs opens new tables, and a sound opened its bytes. An unchanged block
 * allocates nothing.
 */

import { bufferReaching } from '@bottlify/cellar';
import { mixBlock, playedTable, TABLE_BYTES, warmMixer } from './mix.js';
import { deviceOf, ENTRY, HIGH } from './directory.js';

/** @typedef {import('./mix.js').PlayedTable} PlayedTable */

/** Bytes of the run's memory the mixer is warmed on, read and no more. */
const WARMED_ON = 4096;

class BottlifyOutput extends AudioWorkletProcessor {
    /** @param {any} options */
    constructor(options){
        super();
        const { output, channels } = options.processorOptions;
        this.channels = channels;
        // 128 is the largest block WebAudio has ever asked for; grown on a
        // bigger request rather than assumed, so a future engine's bigger
        // quantum does not overrun it.
        this.block = new Float32Array(128 * 2);
        /** @type {({ opening: number, played: PlayedTable } | undefined)[]} */
        this.slots = [];
        /** @type {PlayedTable[]} */
        this.played = [];
        if (output)
        {
            this.attach(output);
        }
        else
        {
            this.attachLater();
        }
    }

    /**
     * The log worker sends the directory straight to this processor. No samples or run memory
     * pass through the window.
     */
    attachLater(){
        this.port.onmessage = ({ data: { port } })=>{
            this.port.onmessage = null;
            port.onmessage = (/** @type {MessageEvent} */ event)=>{
                port.close();
                this.attach(event.data);
            };
        };
    }

    /** @param {Parameters<typeof deviceOf>[0]} output */
    attach(output){
        this.device = deviceOf(output);
        const { list, memory } = this.device;
        warmMixer(new Uint8Array(bufferReaching(memory.ram, WARMED_ON), 0, WARMED_ON));
        this.fixed = memory.fixed ? playedTable(memory.fixed, memory.ram) : null;
        this.generation = -1;
        this.snapshot = new Int32Array(list.words);
    }

    /** Called with the block held. A torn read leaves silence for this quantum. */
    refresh(){
        if (!this.device || !this.snapshot)
        {
            return false;
        }
        const { list, memory } = this.device;
        if (list.generation() === this.generation)
        {
            return true;
        }
        const words = this.snapshot;
        const seen = list.tryRead(words);
        if (seen < 0)
        {
            return false;
        }
        let count = 0;
        for (let at = 0; at < words.length; at += ENTRY)
        {
            const slot = at / ENTRY;
            const opening = words[at];
            if (!opening)
            {
                this.slots[slot] = undefined;
                continue;
            }
            let entry = this.slots[slot];
            if (entry?.opening !== opening)
            {
                // A table placed after the device started can be beyond the
                // original buffer. Fetch the current buffer only on opening.
                const offset = (words[at + 1] >>> 0) + words[at + 2] * HIGH;
                const buffer = bufferReaching(memory.ram, offset + TABLE_BYTES);
                const table = new Uint8Array(buffer, offset, TABLE_BYTES);
                entry = { opening, played: playedTable(table, memory.ram) };
                this.slots[slot] = entry;
            }
            this.played[count++] = entry.played;
        }
        this.played.length = count;
        this.generation = seen;
        return true;
    }

    /**
     * @param {Float32Array[][]} _inputs
     * @param {Float32Array[][]} outputs
     * @returns {boolean}
     */
    process(_inputs, outputs){
        const output = outputs[0];
        const device = this.device;
        if (!device)
        {
            return true;
        }
        if (!output || output.length === 0 || !device.begin())
        {
            return device.current();
        }
        let blockFrames;
        try
        {
            blockFrames = output[0].length;
            if (!device.current())
            {
                return false;
            }
            if (this.block.length < blockFrames * 2)
            {
                this.block = new Float32Array(blockFrames * 2);
            }
            this.block.fill(0, 0, blockFrames * 2);
            if (this.fixed)
            {
                mixBlock(this.fixed, this.block, blockFrames);
            }
            if (this.refresh())
            {
                for (let index = 0; index < this.played.length; index++)
                {
                    mixBlock(this.played[index], this.block, blockFrames);
                }
            }
        }
        finally
        {
            device.end();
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
        return true;
    }
}

registerProcessor('bottlify-output', BottlifyOutput);
