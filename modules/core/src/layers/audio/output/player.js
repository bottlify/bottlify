/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createDevice } from './device.js';
import { deviceOf } from './directory.js';

/** @typedef {ReturnType<typeof import('./directory.js').connectSound>['output']} Output */

/** The first `count` frames of each side. @param {Float32Array[]} sides @param {number} count */
// cold: a device asks for one length of block
const firstOf = (sides, count)=>sides.map(side=>side.subarray(0, count));

/**
 * A run's sound output as whoever plays it holds it, the AudioWorklet or what stands in for one:
 * a block is begun, mixed, and ended, and is none where another device is in its last one.
 *
 * @param {Output} output
 */
export function createPlayer(output){
    const device = deviceOf(output);
    const { ram, room, list, fixed } = device.memory;
    const mixer = createDevice(/** @type {WebAssembly.Memory} */ (ram), room);
    /** Whether the room is this device's yet: it is the one's before until that ends its block. */
    let started = false;
    let { sides } = mixer;
    const player = {
        current: device.current,
        /** Begins a block: false where there is none to make now. */
        begin(){
            if (!device.begin())
            {
                return false;
            }
            if (!device.current())
            {
                device.end();
                return false;
            }
            return true;
        },
        /**
         * The next `count` frames of every table, `MOST_FRAMES` at the most: each side's, where
         * they lie until the next. Nothing is made but where the count is another.
         *
         * @param {number} count
         */
        mix(count){
            if (!started)
            {
                mixer.start(list.at, fixed ? fixed.byteOffset : 0);
                started = true;
            }
            mixer.play(count);
            if (sides[0].length !== count)
            {
                sides = firstOf(mixer.sides, count);
            }
            return sides;
        },
        end: device.end,
    };
    return player;
}
