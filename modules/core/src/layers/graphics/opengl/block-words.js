/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The host's side of what the command ring's routines keep of a context in its block beside
 * what a draw checks: what is bound and selected (`GL_BOUND`).
 */

import {
    GL_BLOCK, GL_BOUND, GL_TEXTURE_SLOTS, GL_UNIT_WORDS,
} from '../seam/block.js';

import { commandWord, recordWords, wordBase } from '../d3d8/commands.js';
import { GL_COMMANDS } from './commands.js';

/** The slot of the table's first call. */
const FIRST_SLOT = 3;

/** @typedef {import('../../../system/port.js').Port} Port */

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

/**
 * The records of a run the engine has to look at, found by a walk: what the routines list.
 *
 * @param {import('../internal/guest-span.js').ByteSource} records
 * @returns {number[]}  where each begins, in words from the run's start
 */
export function walkListed(records){
    const all = recordWords(records);
    const base = wordBase(records);
    const entries = Object.values(GL_COMMANDS.COMMANDS);
    /** @type {number[]} */
    const walked = [];
    for (let at = 0; at < records.byteLength / 4;)
    {
        const bytes = commandWord(all, base + at + 1);
        const wanted = entries[commandWord(all, base + at) - FIRST_SLOT]?.listed;
        if (wanted === true || (typeof wanted === 'number' && bytes >= wanted))
        {
            walked.push(at);
        }
        at += bytes / 4;
    }
    return walked;
}

/**
 * Holds the list the routines kept of a run's records against a walk over the run. For a run
 * under observation.
 *
 * @param {import('../internal/guest-span.js').ByteSource} records
 * @param {import('../seam/block.js').Listed} listed @param {(detail: string) => void} differs
 */
export function verifyListed(records, listed, differs){
    const walked = walkListed(records);
    const kept = listed.at.subarray(0, listed.count);
    if (kept.join() !== walked.join())
    {
        differs(`the routines listed the records at ${kept.subarray(0, 8)}, ${kept.length} in all,`
            + ` a walk finds ${walked.slice(0, 8)}, ${walked.length}`);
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
