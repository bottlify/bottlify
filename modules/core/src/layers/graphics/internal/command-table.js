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

/** The module's section with it. */
const SECTION = 'bottlify.commands';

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

/** A module's bytes with the stamp after them. @param {Uint8Array} wasm @param {string} stamp */
export function stamped(wasm, stamp){
    const text = new TextEncoder().encode(stamp);
    const name = new TextEncoder().encode(SECTION);
    const body = [name.length, ...name, ...text];
    if (body.length > 127)
    {
        throw new Error('a stamp fits a length of one byte');
    }
    return Uint8Array.from([...wasm, 0, body.length, ...body]); // cold: as a renderer is built.
}

/**
 * @param {WebAssembly.Module} module @param {string} stamp
 * @returns {WebAssembly.Module} the module, of the same table
 */
export function ofTable(module, stamp){
    const [held] = WebAssembly.Module.customSections(module, SECTION);
    const built = held ? new TextDecoder().decode(held) : 'none';
    if (built !== stamp)
    {
        throw new Error(`the renderer was built with another command table (${built}, the ring's`
            + ` is ${stamp}): build it again`);
    }
    return module;
}
