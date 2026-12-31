/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The numbers a command ring's calls go by, as a renderer in Rust was built with them. They come
 * of the ring's own table (`commandSet`) alone, and a call added to it moves those after it: a
 * module built before would play one call for another. So a build writes the table's stamp into the
 * module, and one with another stamp, or none, is not loaded.
 */

import { utf8 } from '../../../system/text.js';

/** The module's section with it (`scripts/stamped.mjs` writes it). */
export const SECTION = 'bottlify.commands';

/**
 * @param {{ COMMANDS: Record<string, unknown>, commandSlot: (name: string) => number }} set
 * @returns {string}
 */
export function stampOf({ COMMANDS, commandSlot }){
    let hash = 0x811c9dc5;
    // cold: once a renderer.
    for (const name of Object.keys(COMMANDS))
    {
        for (const letter of `${name}=${commandSlot(name)};`)
        {
            hash = Math.imul(hash ^ letter.charCodeAt(0), 0x01000193);
        }
    }
    return `${Object.keys(COMMANDS).length}:${(hash >>> 0).toString(16)}`;
}

/**
 * @param {WebAssembly.Module} module @param {string} stamp
 * @returns {WebAssembly.Module} the module, of the same table
 */
export function ofTable(module, stamp){
    const held = WebAssembly.Module.customSections(module, SECTION)[0];
    const built = held ? utf8.decode(new Uint8Array(held)) : 'none';
    if (built !== stamp)
    {
        throw new Error(`the renderer was built with another command table (${built}, the ring's`
            + ` is ${stamp}): build it again`);
    }
    return module;
}
