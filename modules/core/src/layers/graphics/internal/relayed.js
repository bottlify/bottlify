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
/**
 * As those two, of a function whose throw is its own loss: in the core it would unwind a packet
 * half carried out.
 *
 * @param {{ ask: (...args: any[]) => any }} to @param {(e: any) => void} lost
 * @returns {(...args: any[]) => any}
 */
const alone = (to, lost)=>(a, b, c, d, m, f, g, h, i, j, k, l, n, o, p, q)=>{
    try
    {
        return to.ask(a, b, c, d, m, f, g, h, i, j, k, l, n, o, p, q);
    }
    catch (e){
        return lost(e);
    }
};
/** @type {Record<string, string>} */
const NONE = Object.freeze({});
const throws = (/** @type {string} */ _, /** @type {any} */ e)=>{
    throw e;
};
/** What `throughLong` carries. */
const MOST = 26;

/**
 * An instance of a core, the functions it imports let go of by `letGo`: V8 compiles a call of an
 * export into code every run shares, which keeps the instance, and what its imports see with it.
 * A memory imported as itself is kept all the same (`check-wasm-callers.mjs`).
 *
 * @param {WebAssembly.Module} module
 * @param {Record<string, Record<string, any>>} asked  by module and name
 * @param {Record<string, string>} [operations]  those whose throw is `lost`, by what each is
 * @param {(what: string, e: any) => void} [lost] @returns {{ core: any, letGo: () => void }}
 */
export function relayed(module, asked, operations = NONE, lost = throws){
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
            const what = operations[name];
            imports[space][name] = what ? alone(cell, e=>lost(what, e))
                : (ask.length > 12 ? throughLong : through)(cell);
        }
    }
    return { core: new WebAssembly.Instance(module, imports).exports, letGo(){
        for (const cell of cells)
        {
            cell.ask = gone;
        }
    } };
}
