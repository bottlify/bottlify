/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The host's side of what the command ring's routines keep of a context in its block beside
 * what a draw checks: what is bound and selected (`GL_BOUND`), and the names a bind may have
 * made objects of (`GL_NAMES`).
 */

import {
    GL_BLOCK, GL_BOUND, GL_NAMES, GL_TEXTURE_SLOTS, GL_UNIT_WORDS,
} from '../seam/block.js';

/** @typedef {import('../../../system/port.js').Port} Port */

/**
 * Has a sharing group hand out no name that guest code bound: a byte a name in each block.
 *
 * @param {Port} guest @param {any} group
 * @param {() => Iterable<number>} blocks  of the contexts of the group current on a thread
 */
export function markedNames(guest, group, blocks){
    for (const [names, { at, most }] of /** @type {const} */ ([
        [group.textures, GL_NAMES.TEXTURES], [group.buffers, GL_NAMES.BUFFERS],
        [group.programs, GL_NAMES.PROGRAMS]]))
    {
        names.boundBy({
            /** @param {number} name */
            has(name){
                for (const block of name < most ? blocks() : [])
                {
                    if (guest.u8(block + at + name) !== 0)
                    {
                        return true;
                    }
                }
                return false;
            },
            /** @param {number} name */
            forget(name){
                for (const block of name < most ? blocks() : [])
                {
                    guest.set8(block + at + name, 0);
                }
            },
        });
    }
}

/**
 * Holds a block's words against the context's, its ring just played with no error: the
 * routines keep them as the context takes the calls. For a run under observation.
 *
 * @param {Port} guest @param {number} block @param {any} context
 * @param {(detail: string) => void} differs
 */
export function verifyWords(guest, block, context, differs){
    const sources = context.drawSources;
    for (let at = 0; at < sources.length; at++)
    {
        const kept = guest.u32(block + GL_BLOCK.ARRAY_BUFFER + at * 4);
        if (kept !== sources[at])
        {
            differs(`the block keeps ${kept} for ${Object.keys(GL_BLOCK)[at]}, the context `
                + sources[at]);
        }
    }
    const bound = context.boundWords;
    for (let at = 0; at < bound.length; at++)
    {
        const kept = guest.u32(block + GL_BOUND.ACTIVE_UNIT + at * 4);
        if (kept !== bound[at])
        {
            differs(`the block keeps ${kept} for ${nameOf(at)}, the context ${bound[at]}`);
        }
    }
}

/** What a word of `GL_BOUND` is. @param {number} at  from its first */
function nameOf(at){
    const byte = GL_BOUND.ACTIVE_UNIT + at * 4;
    if (byte >= GL_BOUND.TEXTURES)
    {
        const word = (byte - GL_BOUND.TEXTURES) / 4;
        return `unit ${Math.floor(word / GL_UNIT_WORDS)}'s texture of target 0x${
            GL_TEXTURE_SLOTS[word % GL_UNIT_WORDS]?.toString(16)}`;
    }
    const [name, from] = Object.entries(GL_BOUND).filter(([, start])=>start <= byte)
        .reduce((last, one)=>(one[1] > last[1] ? one : last));
    return `${name} ${(byte - from) / 4}`;
}
