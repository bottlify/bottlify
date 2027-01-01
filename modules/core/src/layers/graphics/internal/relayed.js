/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** relayed - a core's instance that holds nothing of its run once the run is over. */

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
 * An instance of a core with a memory of its own, its imports let go of by `letGo`. V8 compiles a
 * call of an export into whoever makes it, a method every run shares, and that code keeps the
 * instance for as long as the page lives: what its imports see would be kept too, the last
 * run's memory by them.
 *
 * @param {WebAssembly.Module} module
 * @param {Record<string, Record<string, (...args: any[]) => any>>} asked  by module and name
 * @returns {{ core: any, letGo: () => void }}
 */
export function relayed(module, asked){
    /** @type {{ ask: (...args: any[]) => any }[]} */
    const cells = [];
    /** @type {Record<string, Record<string, (...args: any[]) => any>>} */
    const imports = {};
    for (const [space, functions] of Object.entries(asked)) // cold: once a device
    {
        imports[space] = {};
        for (const [name, ask] of Object.entries(functions)) // cold: so too
        {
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
