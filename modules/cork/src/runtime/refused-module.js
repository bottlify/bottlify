/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * refused-module - of a batch's module the wasm engine refuses, the regions it is refused for,
 * and the others in a module of their own. One function the emitter made wrong otherwise takes
 * the batch with it, and what the program asked for is asked for again without end.
 */

import { cutModule } from './cut-module.js';
import { Bytes, CODE, EXPORTS, FUNCTION, IMPORTS, exportsAt, importedAt, sectionsOf }
    from './module-bytes.js';

/** The regions named as a module the engine takes, null where it does not.
 * @param {Uint8Array} wasm @param {string[]} names */
function takenOf(wasm, names){
    let cut = null;
    try
    {
        cut = cutModule(wasm, new Set(names));
    }
    catch {
        // Not to be read as a module: none of it is taken.
    }
    return cut !== null && WebAssembly.validate(/** @type {Uint8Array<ArrayBuffer>} */ (cut))
        ? cut : null;
}

/** @param {string[]} names @param {Set<string>} gone */
const without = (names, gone)=>names.filter(name=>!gone.has(name));

/**
 * Halved until each half is taken or is one region. A road of an emitter's error alone, on the
 * thread that asks: a look costs a cut and the engine's reading of it.
 *
 * @param {Uint8Array} module  refused @param {string[]} names  its regions' exports
 * @returns {{ module: Uint8Array | null, refused: string[] } | null}  the module of those that
 *     are taken, null where none is; null in all where the engine takes the bytes, and refused
 *     them for want of something else
 */
export function soundPart(module, names){
    // The engine need not look at memory another thread may write.
    const wasm = module.slice();
    if (WebAssembly.validate(/** @type {Uint8Array<ArrayBuffer>} */ (wasm)))
    {
        return null;
    }
    /** @type {string[]} */
    const refused = [];
    const halves = [names];
    while (halves.length > 0)
    {
        const some = /** @type {string[]} */ (halves.pop());
        if (some.length === 0 || takenOf(wasm, some) !== null)
        {
            continue;
        }
        if (some.length === 1)
        {
            refused.push(some[0]);
            continue;
        }
        const half = some.length >> 1;
        halves.push(some.slice(half), some.slice(0, half));
    }
    const rest = without(names, new Set(refused));
    const taken = rest.length === 0 ? null : takenOf(wasm, rest);
    return taken === null ? { module: null, refused: names } : { module: taken, refused };
}

/** A region's own function as it lies in a module, null where that is not to be read.
 * @param {Uint8Array} wasm @param {string} name  its export
 * @returns {{ at: number, bytes: Uint8Array } | null}  `at`: from the module's beginning */
export function functionIn(wasm, name){
    try
    {
        const sections = sectionsOf(wasm);
        const from = (/** @type {number} */ id)=>sections.find(one=>one.id === id)?.from;
        const exported = exportsAt(wasm, /** @type {number} */ (from(EXPORTS))).find(one=>
            one.name === name && one.kind === FUNCTION);
        const imports = from(IMPORTS);
        const code = new Bytes(wasm, from(CODE));
        code.number();
        for (let index = imports === undefined ? 0 : importedAt(wasm, imports); ; index++)
        {
            const length = code.number(), { at } = code;
            if (index === /** @type {{ index: number }} */ (exported).index)
            {
                return { at, bytes: wasm.slice(at, at + length) };
            }
            code.at += length;
        }
    }
    catch {
        return null;
    }
}

/** What two makes of a function differ by: how many bytes, and the first run of them. A call's
 * index is of the module, so the same code in another has a few that differ.
 * @param {Uint8Array} before @param {Uint8Array} after */
export function changedIn(before, after){
    const length = Math.min(before.length, after.length);
    let first = -1, count = Math.abs(before.length - after.length);
    for (let i = 0; i < length; i++)
    {
        if (before[i] !== after[i])
        {
            count++;
            first = first < 0 ? i : first;
        }
    }
    const from = Math.max(0, first - 4);
    const said = (/** @type {Uint8Array} */ bytes)=>Array.from(bytes.subarray(from, from + 16),
        one=>one.toString(16).padStart(2, '0')).join(' ');
    return { count, first, before: said(before), after: said(after) };
}
