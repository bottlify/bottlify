/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * used-again - objects of one shape a region needs on its way to publication and never after:
 * taken, given back once nothing names them, and taken again, so that a region leaves none
 * behind. One not given back is only garbage as before.
 */

/** Kept at most: a few batches' worth. */
const MOST = 1024;
/** Under `watchGivenBack` one waits behind so many others given back, for whoever still names it to
 * come to it before it is another's. */
const AWAY = 64;
let watched = false;

/** For tests: from here on a field of one given back and not taken again throws, read or written,
 * naming the field. Of this thread, and of what is given back after. @param {boolean} [on] */
export function watchGivenBack(on = true){
    watched = on;
}

/** Has each field of `one` throw; what puts them back. @param {any} one @returns {() => void} */
function shut(one){
    const fields = Object.getOwnPropertyDescriptors(one);
    for (const name of Object.keys(fields))
    {
        const said = ()=>{
            throw new Error(`cork: '${name}' of what was given back to be used again`);
        };
        Object.defineProperty(one, name, { get: said, set: said, configurable: true,
            enumerable: true });
    }
    return ()=>{
        Object.defineProperties(one, fields);
    };
}

/**
 * @template T
 * @param {() => T} make  one more, where none is kept
 * @param {(one: T) => void} clear  has one name nothing, as it is given back
 * @param {(one: T) => any[]} [parts]  what is used again with it, objects of its own
 */
export function usedAgain(make, clear, parts = one=>[one]){
    /** @type {T[]} */
    const kept = [];
    /** @type {{ one: T, open: (() => void)[] }[]} */
    const away = [];
    /** @returns {T} */
    const takeWatched = ()=>{
        if (away.length <= AWAY)
        {
            return make();
        }
        const { one, open } = /** @type {typeof away[number]} */ (away.shift());
        open.forEach(put=>put());
        return one;
    };
    return {
        /** @returns {T} */
        take: ()=>(watched ? takeWatched() : kept.pop() ?? make()),
        /** @param {T} one */
        give(one){
            clear(one);
            if (watched)
            {
                away.push({ one, open: parts(one).map(shut) });
                return;
            }
            kept.length < MOST && kept.push(one);
        },
    };
}
