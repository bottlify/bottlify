/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The probe of the table over a device, as a core is. */

import { createPlayer } from './player.mjs';

/** @param {WebAssembly.Module} module @param {any} device */
export function probeOver(module, device){
    const player = createPlayer(device);
    const probe = /** @type {any} */ (new WebAssembly.Instance(module, { gpu: player.table })
        .exports);
    player.connect(probe.memory);
    /** @param {readonly number[]} words @returns {number} where they lie */
    const put = words=>{
        const at = probe.reserve(words.length);
        new Uint32Array(probe.memory.buffer, at, words.length).set(words);
        return at;
    };
    return { player, probe,
        /** Commands in words, given by the core and played. @param {readonly number[]} words */
        give: words=>probe.give(put(words), words.length),
        /** @param {number} kind @param {number} number @param {readonly number[]} words */
        make: (kind, number, words)=>probe.describe(kind, number, put(words), words.length) };
}
