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
 * graph shared with the page, so the file it loads has to stand alone: the build
 * bundles it with what it imports into `dist/worklet.js` (`scripts/build.mjs`).
 *
 * The processor itself does the least work an audio callback can: it holds the
 * block, and the mixer in Rust (`device.js`) makes it of every open slot of every
 * table, and is copied from where that lies. Nothing is allocated here.
 */

import { createPlayer } from './player.js';
import { MOST_FRAMES } from './table.js';

class BottlifyOutput extends AudioWorkletProcessor {
    /** @param {any} options */
    constructor(options){
        super();
        const { output, channels } = options.processorOptions;
        this.channels = channels;
        this.player = createPlayer(output);
    }

    /**
     * @param {Float32Array[][]} _inputs
     * @param {Float32Array[][]} outputs
     * @returns {boolean}
     */
    process(_inputs, outputs){
        const output = outputs[0];
        const { player } = this;
        if (!output || output.length === 0 || !player.begin())
        {
            return player.current();
        }
        try
        {
            const frames = output[0].length;
            for (let from = 0; from < frames || from === 0; from += MOST_FRAMES)
            {
                const sides = player.mix(Math.min(frames - from, MOST_FRAMES));
                for (let channel = 0; channel < output.length; channel++)
                {
                    // A mono graph over a stereo mix takes the left side.
                    output[channel].set(sides[Math.min(channel, this.channels - 1)], from);
                }
            }
        }
        finally
        {
            player.end();
        }
        return true;
    }
}

registerProcessor('bottlify-output', BottlifyOutput);
