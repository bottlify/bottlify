/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The runtime functions a call is formed as (`helpers.js`), as the Rust is told of them once: the
 * dictionary's and those a runtime's owner adds, each by the print of its code and by which
 * routine it is made as (`ROUTINES` of `tables.rs`).
 */

import { RUNTIME_HELPERS, helperExtent, kindOfRoutine, routineKinds } from './helper-list.js';

/** @typedef {import('./helpers.js').RuntimeHelper} RuntimeHelper */

/** @param {RuntimeHelper} helper  what a call of it is made as, in a text */
const madeAs = ({ does, precise, lead = [], body = [] })=>
    `${does === undefined ? '' : kindOfRoutine(does, precise)}: ${lead}; ${body}`;

/** By that, the number the Rust knows a routine by. */
const KINDS = new Map([...routineKinds(RUNTIME_HELPERS).values()]
    .map((helper, at)=>[madeAs(helper), at]));

/** @param {number[]} words @param {string} hash */
const putLanes = (words, hash)=>words.push(parseInt(hash.slice(0, 8), 16),
    parseInt(hash.slice(8), 16));

/** @param {number[]} words @param {RuntimeHelper} helper */
function putPrint(words, { hash, quick, length, spans = [[0, length]], masks = [] }){
    putLanes(words, hash);
    words.push(quick === undefined ? 0 : 1);
    quick === undefined || putLanes(words, quick);
    words.push(spans.length, ...spans.flat(), masks.length, ...masks);
}

/** Whether what it does is by a word it was linked with, long mode's told from where it lies.
 * @param {RuntimeHelper} helper */
const ofWord = ({ does })=>does === 'gscookie' || does === 'gscookie64' || does === 'ftol2sse';

/**
 * Tells the Rust the functions it is to look for, in their order; answers whether it can make
 * calls of all of them. `false` for none: a call is a call.
 * @param {any} exports  the instance's @param {Uint32Array} view  its memory
 * @param {boolean | readonly RuntimeHelper[]} asked  as `formRegion` is given them
 * @param {32 | 64} [bits]  the process's: those of the other width are none of its
 */
export function tellHelpers(exports, view, asked, bits = 32){
    const helpers = asked === true ? RUNTIME_HELPERS : asked || [];
    /** @type {number[]} */
    const words = [];
    let count = 0;
    for (const helper of helpers)
    {
        if ((helper.bits ?? 32) !== bits)
        {
            continue;
        }
        const kind = KINDS.get(madeAs(helper));
        const { word = -1, via } = helper;
        if (kind === undefined || via?.via !== undefined || word < 0 && ofWord(helper)
            || (helper.wordRip === true) !== (helper.does === 'gscookie64'))
        {
            return false;
        }
        words.push(kind, word, ...helperExtent(helper));
        putPrint(words, helper);
        words.push(via === undefined ? 0 : 1);
        if (via !== undefined)
        {
            words.push(via.at, via.offset ?? 0);
            putPrint(words, via);
        }
        count++;
    }
    const at = exports.helpers_input(words.length) >>> 0;
    view.set(words, at);
    return exports.helpers_told(at, words.length, count, asked === false ? 0 : 1) !== 0;
}
