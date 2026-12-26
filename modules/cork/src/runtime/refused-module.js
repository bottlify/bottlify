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
