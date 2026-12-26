/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Functions of a compiled module made machine code ahead, on the thread that asks. A wasm
 * engine compiles a function as it is first called, on the calling thread: a module relinked
 * from code a program is running had each of its functions compiled between two of its frames.
 * Only those the program will come to are asked for: half of a module none ever enters, and
 * its machine code is held as long as the module is.
 * A module's code is one whichever thread's instance runs it, so each is called here once,
 * with a range no memory reaches: it is compiled and traps at its first load, before anything
 * of it is done.
 */

import { exportNameOf } from './record-words.js';
import { mathImports } from '../emit/math-imports.js';
import { widthOf } from '../emit/width.js';

/** Where a process's range is said to lie: any offset past it is past 4 GiB, and past what a
 * memory64 may hold. */
const NOWHERE = -1;

/**
 * The body from which on a function's first call is not left to an executor's thread
 * (`firstCallBytes`): V8's baseline compiler takes some 50 us a KB in node, and took 280 in a
 * loaded Chromium, where five functions of 148 KB one after another held a game for 296 ms.
 */
export const FIRST_CALL_BYTES = 16384;

/** The export of a region's copies (`emitCopies`), by its region's. @param {string} name */
export const copiesOf = name=>`${name}-copies`;

/** The regions of a module just emitted, three numbers each: its export's (`exportNameOf`), its
 * body's bytes, and its copies' body's or -1 for none.
 * @typedef {import('../kept-list.js').KeptList<number>} Bodies */
/** Functions their first call compiles: how many, their bodies' bytes and the largest's.
 * @typedef {{ functions: number, bytes: number, largest: number }} FirstCalls */

/** @returns {{ large: string[], firstCalls: FirstCalls }} */
export const noFirstCalls = ()=>({ large: [],
    firstCalls: { functions: 0, bytes: 0, largest: 0 } });

/**
 * What a new module's functions wait for: the regions with a `large` one, theirs or their
 * copies', to be compiled before they are published, and what is left to first calls. Those of
 * `done` are compiled already.
 *
 * @param {Readonly<Bodies>} bodies @param {readonly string[]} done  regions, by their exports
 * @param {number} bound  the bytes from which on one is large
 * @param {{ large: string[], firstCalls: FirstCalls }} [into]  the last batch's, for this one's
 */
export function firstCallsOf(bodies, done, bound, into = noFirstCalls()){
    const { large, firstCalls } = into;
    if (large.length > 0)
    {
        large.length = 0;
    }
    firstCalls.functions = firstCalls.bytes = firstCalls.largest = 0;
    const { items } = bodies;
    for (let i = 0; i < bodies.length; i += 3)
    {
        const name = exportNameOf(items[i]), own = items[i + 1], copies = items[i + 2];
        if (done.length > 0 && done.includes(name))
        {
            continue;
        }
        // A region is compiled with its copies where they are exported, or they are small.
        if (own >= bound || copies >= bound)
        {
            large.push(name);
        }
        else
        {
            addFirstCall(firstCalls, own);
        }
        copies >= 0 && copies < bound && addFirstCall(firstCalls, copies);
    }
    return into;
}

/** @param {FirstCalls} into @param {number} bytes */
function addFirstCall(into, bytes){
    into.functions++;
    into.bytes += bytes;
    into.largest = Math.max(into.largest, bytes);
}

/** @param {FirstCalls} into @param {FirstCalls} more */
export function addFirstCalls(into, { functions, bytes, largest }){
    into.functions += functions;
    into.bytes += bytes;
    into.largest = Math.max(into.largest, largest);
}

/** What an import of `kind` is given: nothing calls or reads it, a range apart.
 * @param {string} name @param {WebAssembly.ImportExportKind} kind
 * @param {WebAssembly.Memory} memory @param {boolean} wide  the range is an i64 */
function standIn(name, kind, memory, wide){
    switch (kind)
    {
        case 'memory':
            return memory;
        case 'table':
            return new WebAssembly.Table({ element: 'anyfunc', initial: 0 });
        case 'global':
            return new WebAssembly.Global({ value: wide ? 'i64' : 'i32', mutable: false },
                /** @type {any} */ (wide ? BigInt(NOWHERE) : NOWHERE));
        default:
            return /** @type {Record<string, any>} */ (mathImports())[name] ?? (()=>0);
    }
}

/**
 * @param {WebAssembly.Module} module  its regions made for a placed layout (`placedLayout`):
 *     what they load first lies in their process's range
 * @param {WebAssembly.Memory} memory  the run's, which nothing is written into
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {readonly string[]} names  the regions' exports to compile, those the module has not
 *     left out
 * @returns {number}  the functions compiled; one that did not trap is an error thrown
 */
export function compileFunctions(module, memory, layout, names){
    const { bits, range } = widthOf(layout);
    const wide = layout.address === 'i64';
    /** @type {Record<string, Record<string, any>>} */
    const imports = {};
    for (const { module: from, name, kind } of WebAssembly.Module.imports(module))
    {
        (imports[from] ??= {})[name] = standIn(name, kind, memory, wide);
    }
    const { exports } = new WebAssembly.Instance(module, imports);
    const carried = bits === 64 ? BigInt(NOWHERE) : NOWHERE;
    const told = Error.stackTraceLimit;
    Error.stackTraceLimit = 0;
    let compiled = 0;
    try
    {
        // A region's copies with it, where they are exported.
        for (const name of new Set(names.flatMap(one=>[one, copiesOf(one)])))
        {
            const fn = /** @type {any} */ (exports[name]);
            if (fn === undefined)
            {
                // A region the emitter refused, or one with no copies to export.
                continue;
            }
            // The label and the budget, then the registers a transfer carries, the range last.
            const params = [NOWHERE, 0, ...new Array(fn.length - 2).fill(carried)];
            if (range !== undefined)
            {
                params[fn.length - 1] = wide ? BigInt(NOWHERE) : NOWHERE;
            }
            if (!traps(fn, params))
            {
                throw new Error(`cork: ${name} ran with its range nowhere`);
            }
            compiled++;
        }
    }
    finally
    {
        Error.stackTraceLimit = told;
    }
    return compiled;
}

/** @param {(...params: any[]) => unknown} fn @param {any[]} params */
function traps(fn, params){
    try
    {
        fn(...params);
        return false;
    }
    catch (e){
        if (!(e instanceof WebAssembly.RuntimeError))
        {
            throw e;
        }
        return true;
    }
}
