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

/**
 * The body from which on a function's first call is not left to an executor's thread
 * (`firstCallBytes`): V8's baseline compiler takes some 50 us a KB in node, and took 280 in a
 * loaded Chromium, where five functions of 148 KB one after another held a game for 296 ms.
 */
export const FIRST_CALL_BYTES = 16384;

/** The export of a region's copies (`emitCopies`), by its region's. @param {string} name */
export const copiesOf = name=>`${name}-copies`;

/** A function of a module by its export's name. @typedef {{ name: string, bytes: number }} Body */
/** Functions their first call compiles: how many, their bodies' bytes and the largest's.
 * @typedef {{ functions: number, bytes: number, largest: number }} FirstCalls */

/**
 * What a new module's functions wait for: the regions with a `large` one, theirs or their
 * copies', to be compiled before they are published, and what is left to first calls. Those of
 * `done` are compiled already.
 *
 * @param {readonly Body[]} bodies @param {readonly string[]} done  regions, by their exports
 * @param {number} bound  the bytes from which on one is large
 * @returns {{ large: string[], firstCalls: FirstCalls }}
 */
export function firstCallsOf(bodies, done, bound){
    /** @param {Body} body */
    const regionOf = ({ name })=>name.replace(/-copies$/, '');
    const ready = new Set(done);
    const left = bodies.filter(body=>!ready.has(regionOf(body)));
    const large = new Set(left.filter(({ bytes })=>bytes >= bound).map(regionOf));
    const firstCalls = { functions: 0, bytes: 0, largest: 0 };
    for (const body of left)
    {
        // A region is compiled with its copies where they are exported, or they are small.
        if (!large.has(regionOf(body)) || body.name !== regionOf(body) && body.bytes < bound)
        {
            addFirstCalls(firstCalls, { functions: 1, bytes: body.bytes, largest: body.bytes });
        }
    }
    return { large: [...large], firstCalls };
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
 * @param {import('../wasm/features.js').Features} features
 * @param {readonly string[]} names  the regions' exports to compile, those the module has not
 *     left out
 * @returns {number}  the functions compiled; one that did not trap is an error thrown
 */
export function compileFunctions(module, memory, layout, features, names){
    const { bits, range } = widthOf(layout, features);
    const wide = layout.address === 'i64';
    const { exports } = instanceOf(module, memory, wide);
    const carried = bits === 64 ? BigInt(NOWHERE) : NOWHERE;
    const told = Error.stackTraceLimit;
    Error.stackTraceLimit = 0;
    let compiled = 0;
    try
    {
        // A region's copies with it, where they are exported.
        const last = range === undefined ? carried : wide ? BigInt(NOWHERE) : NOWHERE;
        for (let i = 0; i < names.length; i++)
        {
            compiled += compiledIn(exports, names[i], carried, last)
                + compiledIn(exports, copiesOf(names[i]), carried, last);
        }
    }
    finally
    {
        Error.stackTraceLimit = told;
    }
    return compiled;
}

/** The stand-ins made so far, for the modules of one memory and width: a list of a module's
 * imports is an object each, and those of a run ask for the same ones.
 * @type {{ memory: WebAssembly.Memory | null, wide: boolean,
 *     imports: Record<string, Record<string, any>> }} */
const stand = { memory: null, wide: false, imports: {} };

/** @param {WebAssembly.Module} module @param {WebAssembly.Memory} memory @param {boolean} wide */
function instanceOf(module, memory, wide){
    if (stand.memory === memory && stand.wide === wide)
    {
        try
        {
            return new WebAssembly.Instance(module, stand.imports);
        }
        catch (e){
            // One that asks for more than those before it: found by its list, below.
            if (!(e instanceof WebAssembly.LinkError || e instanceof TypeError))
            {
                throw e;
            }
        }
    }
    else
    {
        stand.memory = memory;
        stand.wide = wide;
        stand.imports = {};
    }
    const { imports } = stand;
    for (const { module: from, name, kind } of WebAssembly.Module.imports(module))
    {
        (imports[from] ??= {})[name] ??= standIn(name, kind, memory, wide);
    }
    return new WebAssembly.Instance(module, imports);
}

/** What each function is called with, by how many it takes: a module's are of one type.
 * @type {any[][]} */
const PARAMS = [];

/**
 * Compiles one function of an instance, by calling it: 1, or 0 where there is none - a region the
 * emitter refused, or one with no copies to export.
 * @param {WebAssembly.Exports} exports @param {string} name
 * @param {bigint | number} carried  what the registers a transfer carries are given
 * @param {bigint | number} last  and the range, which comes last
 */
function compiledIn(exports, name, carried, last){
    const fn = /** @type {any} */ (exports[name]);
    if (fn === undefined)
    {
        return 0;
    }
    // The label and the budget, then the registers.
    const params = PARAMS[fn.length] ??= new Array(fn.length).fill(0);
    params[0] = NOWHERE;
    params[1] = 0;
    for (let i = 2; i < fn.length; i++)
    {
        params[i] = i === fn.length - 1 ? last : carried;
    }
    if (!traps(fn, params))
    {
        throw new Error(`cork: ${name} ran with its range nowhere`);
    }
    return 1;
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
