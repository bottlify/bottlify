/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * relayed - a core's instance that holds nothing of its run once the run is over.
 * cold: a core is made once a device.
 */

/** What a core asks once its run is over: there is nothing left to do it to. */
const gone = ()=>0;

/**
 * An import's functions, for up to twelve arguments and for more: those not given are undefined.
 * Made here they see their cell alone; made where the run's are, they would hold all those hold.
 *
 * @type {(to: { ask: (...args: any[]) => any }) => (...args: any[]) => any}
 */
const through = to=>(a, b, c, d, e, f, g, h, i, j, k, l)=>
    to.ask(a, b, c, d, e, f, g, h, i, j, k, l);
/** @type {typeof through} */
const throughLong = to=>(a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p, q, r, s, t, u, v, w, x, y,
    z)=>to.ask(a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p, q, r, s, t, u, v, w, x, y, z);
/** What `throughLong` carries. */
const MOST = 26;

/**
 * An instance of a core, the functions it imports let go of by `letGo`. V8 compiles a call of an
 * export into whoever makes it, a method every run shares, and that code keeps the instance for
 * as long as the page lives: what its imports see would be kept too, the last run's memory by
 * them. What is imported as itself, a memory or a table, the instance keeps all the same: code
 * every run shares calls no export of such a core (`check-wasm-callers.mjs`).
 *
 * @param {WebAssembly.Module} module
 * @param {Record<string, Record<string, any>>} asked  by module and name
 * @returns {{ core: any, letGo: () => void }}
 */
export function relayed(module, asked){
    /** @type {{ ask: (...args: any[]) => any }[]} */
    const cells = [];
    /** @type {Record<string, Record<string, any>>} */
    const imports = {};
    for (const [space, functions] of Object.entries(asked))
    {
        imports[space] = {};
        for (const [name, ask] of Object.entries(functions))
        {
            if (typeof ask !== 'function')
            {
                imports[space][name] = ask;
                continue;
            }
            if (ask.length > MOST)
            {
                throw new RangeError(`${name} takes more than ${MOST} arguments`);
            }
            const cell = { ask };
            cells.push(cell);
            imports[space][name] = (ask.length > 12 ? throughLong : through)(cell);
        }
    }
    return { core: new WebAssembly.Instance(module, imports).exports, letGo(){
        for (const cell of cells)
        {
            cell.ask = gone;
        }
    } };
}
