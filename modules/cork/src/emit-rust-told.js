/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * emit-rust-told - a region the JavaScript formed, told to the Rust in words, and the emitter that
 * takes such (`rustEmitter`).
 */

import { WHY_APART } from './emit-rust.js';
import { rustEmitterBy } from './emit-rust-regions.js';
import { NONE_WRITTEN } from './wasm/encoder.js';
import { RUNTIME_HELPERS, kindOfRoutine, routineKinds } from './helpers.js';

/** @typedef {import('./region.js').Region} Region */

/** The exits' kinds by the number the Rust reads (`read_formed` of `form.rs`). */
const KINDS = new Map([['fallthrough', 1], ['jcc', 2], ['jump', 3], ['call', 4], ['indirect', 5],
    ['ret', 6], ['hlt', 7], ['cut', 8], ['refused', 8],
    ['trap', 9], ['loop', 10], ['fault', 11]]);
/** By kind, the number the Rust knows a runtime routine by (`ROUTINES` of `tables.rs`). */
const ROUTINES = new Map([...routineKinds(RUNTIME_HELPERS).keys()].map((kind, at)=>[kind, at]));
/** @type {number[][]} */
const NO_ROUTINES = [];
/** Those that test a word the runtime set. */
const NEED_WORD = new Set(['gscookie', 'gscookie64', 'ftol2sse']);

/** The calls of a block made as runtime routines (`helperInstructions`), five words each: the
 * address, which, its word, and the slot and the target of one an import led to; null where one
 * is not of the Rust's table.
 * @param {import('./decode/decoder.js').Instruction[]} instructions */
function routinesOf(instructions){
    let calls = NO_ROUTINES;
    for (let k = 0; k < instructions.length; k++)
    {
        const { helper, thunk, eip } = instructions[k];
        if (helper === undefined || thunk !== undefined)
        {
            continue;
        }
        // All that is formed for the call: at its address, the last of its length.
        let end = k;
        while (instructions[end].length === 0)
        {
            end++;
        }
        const { crt, crtPrecise, crtWord = 0, crtSlot = 0, crtTarget = 0 } =
            instructions.slice(k, end + 1).find(({ op })=>op === 'crt') ?? {};
        const kind = ROUTINES.get(kindOfRoutine(crt ?? helper.name, crtPrecise));
        if (kind === undefined || NEED_WORD.has(String(crt)) && crtWord === 0)
        {
            return null;
        }
        calls = calls === NO_ROUTINES ? [] : calls;
        calls.push([eip, kind, crtWord, crtSlot, crtTarget]);
        k = end;
    }
    return calls;
}

/** By its targets' places, those an exit left as cold. @param {any} exit */
const coldOf = ({ cold, targets })=>(cold === undefined ? 0
    : targets.reduce((/** @type {number} */ bits, /** @type {number} */ to, /** @type {number} */ k)=>
        (cold.includes(to) ? bits | 1 << 16 + k : bits), 0));

/** @param {any} region  one that keeps the bytes it was read from */
const readerOf = region=>(/** @type {number} */ address)=>{
    const held = region.sources.find((/** @type {any} */ { start, bytes })=>address >= start
        && address < start + bytes.length);
    return held === undefined ? 0xf4 : held.bytes[address - held.start];
};

/**
 * Puts a region's words and bytes in the emitter's room: their place and counts, or why not.
 * @param {Region} region @param {any} exports  the emitter's
 * @param {Uint32Array} view @param {Uint8Array} bytes  the memory it lies in
 * @param {boolean} [long]  its code is long mode's, whose addresses take two words
 */
export function tellRegion(region, exports, view, bytes, long = false){
    const { blocks } = region;
    if (blocks.length === 0)
    {
        return 'no blocks';
    }
    let count = 2;
    let length = 0;
    for (const { start, end, exit, instructions } of blocks)
    {
        if (!KINDS.has(exit.kind))
        {
            return `exit: ${exit.kind}`;
        }
        const calls = routinesOf(instructions);
        if (calls === null)
        {
            return 'a routine';
        }
        count += calls.length === 0 ? 0 : 1 + 5 * calls.length;
        count += 7 + exit.targets.length + (exit.table ? 2 + exit.table.entries.length : 0)
            + (long ? 1 + exit.targets.length + (exit.table ? 2 : 0) : 0);
        length += end - start;
    }
    const from = exports.input(count, length);
    let word = from >>> 2;
    let byte = from + 4 * count;
    const read = region.read ?? readerOf(region);
    view[word++] = region.entry;
    view[word++] = blocks.length;
    for (const { start, end, exit, instructions } of blocks)
    {
        const last = instructions[instructions.length - 1];
        const stub = last?.thunk === undefined ? undefined : last;
        const calls = /** @type {number[][]} */ (routinesOf(instructions));
        view[word++] = start;
        view[word++] = end;
        view[word++] = /** @type {number} */ (KINDS.get(exit.kind)) | (exit.predicted ? 0x100 : 0)
            | (exit.quiet ? 0x200 : 0) | (stub === undefined ? 0 : 0x400) | coldOf(exit)
            | (exit.apart === undefined ? 0 : WHY_APART.indexOf(exit.apart) << 24)
            | (calls.length === 0 ? 0 : 0x800);
        view[word++] = exit.next;
        long && (view[word++] = Math.floor(exit.next / 2 ** 32));
        if (calls.length > 0)
        {
            view[word++] = calls.length;
            view.set(calls.flat(), word);
            word += 5 * calls.length;
        }
        if (stub !== undefined)
        {
            view[word++] = /** @type {number} */ (stub.operands[0].disp);
        }
        view[word++] = exit.targets.length;
        for (let k = 0; k < exit.targets.length; k++)
        {
            view[word++] = exit.targets[k];
            long && (view[word++] = Math.floor(exit.targets[k] / 2 ** 32));
        }
        const { table } = exit;
        view[word++] = table?.entries.length ?? 0;
        if (table)
        {
            view[word++] = table.index;
            view[word++] = table.address;
            if (long)
            {
                view[word++] = table.entrySize ?? 4;
                view[word++] = table.before === undefined ? 0 : table.before + 1;
            }
            view.set(table.entries, word);
            word += table.entries.length;
        }
        for (let address = start; address < end; address++)
        {
            bytes[byte++] = read(address);
        }
    }
    return { from, count, length };
}

/** What a function's words are, from the answer's sixteenth. */
const FUNCTIONS = 16, FUNCTION_WORDS = 8;

/** Numbers of the memory as a list: `Array.from` makes an object of each on the way.
 * @param {Uint8Array | Uint32Array} from @param {number} at @param {number} length */
function listed(from, at, length){
    const out = new Array(length);
    for (let k = 0; k < length; k++)
    {
        out[k] = from[at + k];
    }
    return out;
}

/**
 * Puts the functions of the region the Rust emitted last into a module built here: their indices,
 * the region's own and its copies', -1 without `two`.
 * @param {any} context @param {ReturnType<typeof import('./emit-rust.js').createRustEmitter>} rust
 * @param {Uint32Array} view  its memory @param {boolean} two
 */
export function takeFunctions({ m, regionType, hash }, { words, bytes }, view, two){
    const take = (/** @type {number} */ k, /** @type {number | undefined} */ at)=>{
        const own = FUNCTIONS + FUNCTION_WORDS * k;
        const body = m.draft(words[own + 3] + 1);
        body.reserve(words[own + 3]);
        body.buffer.set(bytes.subarray(words[own + 2], words[own + 2] + words[own + 3]));
        body.size = words[own + 3] - 1;
        for (let n = 0; n < words[own + 5]; n++)
        {
            body.hint(view[(words[own + 4] >>> 2) + n]);
        }
        const calls = words[own + 7] & 0x7fffffff;
        for (let n = 0; n < calls; n++)
        {
            body.noteCall(view[(words[own + 6] >>> 2) + n]);
        }
        body.ranged = words[own + 7] >>> 31 !== 0;
        const declared = listed(bytes, words[own], words[own + 1]);
        return m.defined(regionType, declared, body, NONE_WRITTEN, at, undefined);
    };
    // Under the hash the region's own goes before its copies.
    const held = two && hash === true ? m.reserveFunction(regionType) : undefined;
    const copies = two ? take(0, undefined) : -1;
    return [take(two ? 1 : 0, held), copies];
}

const HERE = Object.freeze({ tell: tellRegion, take: takeFunctions });

/** `rustEmitterBy` of regions formed here too.
 * @param {WebAssembly.Memory} memory @param {number} place @param {WebAssembly.Module} module
 * @param {Parameters<typeof rustEmitterBy>[4]} [options] */
export const rustEmitter = (memory, place, module, options)=>
    rustEmitterBy(HERE, memory, place, module, options);
