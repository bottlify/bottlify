/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { Bytes, CODE, EXPORTS, IMPORTS, exportsAt, importedAt, sectionsOf }
    from '../runtime/module-bytes.js';

/** `drop`, with nothing on the stack. */
const DROP = 0x1a;

/**
 * A module as an emitter's error would have it: each of the functions named begins with an
 * instruction the engine refuses there, and nothing else is changed.
 * @param {Uint8Array} module @param {string[]} names  exports
 */
export function spoiled(module, names){
    const wasm = module.slice();
    /** @param {number} id */
    const from = id=>/** @type {{ from: number }} */ (sectionsOf(wasm).find(one=>one.id === id))
        .from;
    const imported = importedAt(wasm, from(IMPORTS));
    const wanted = new Set(exportsAt(wasm, from(EXPORTS)).filter(one=>names.includes(one.name))
        .map(one=>one.index - imported));
    const bytes = new Bytes(wasm, from(CODE));
    for (let count = bytes.number(), index = 0; index < count; index++)
    {
        const end = bytes.number() + bytes.at;
        if (wanted.has(index))
        {
            for (let groups = bytes.number(); groups > 0; groups--)
            {
                bytes.number();
                bytes.at++;
            }
            wasm[bytes.at] = DROP;
        }
        bytes.at = end;
    }
    return wasm;
}
