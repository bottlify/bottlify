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

import { mathImports } from '../emit/region.js';
import { widthOf } from '../emit/width.js';

/** Where a process's range is said to lie: any offset past it is past 4 GiB, and past what a
 * memory64 may hold. */
const NOWHERE = -1;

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
 * @param {import('../wasm/features.js').Features} features
 * @param {readonly string[]} names  the exports to compile, those the module has not left out
 * @returns {number}  the functions compiled; one that did not trap is an error thrown
 */
export function compileFunctions(module, memory, layout, features, names){
    const { bits, range } = widthOf(layout, features);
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
        for (const name of names)
        {
            const fn = /** @type {any} */ (exports[name]);
            if (fn === undefined)
            {
                // A region the emitter refused.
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
