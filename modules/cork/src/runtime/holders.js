/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which regions hold each of many things, where nearly every thing is held by one: a block
 * closed in a loop, by its start. A Set for each took 100 bytes in every executor, 15,000
 * times in a program of 4,000 functions; the one holder is kept itself, and a list made only
 * for a second.
 *
 * @template {object} T  what holds, never an array
 */
export function createHolders(){
    /** @type {Map<number, T | T[]>} */
    const byKey = new Map();
    return Object.freeze({
        /** @param {number} key */
        has: key=>byKey.has(key),
        /** How many keys are held. */
        size: ()=>byKey.size,
        /** Those of a key, made for the asking. @param {number} key @returns {readonly T[]} */
        of(key){
            const held = byKey.get(key);
            return held === undefined ? [] : Array.isArray(held) ? held : [held];
        },
        /** Whether it is the key's first. @param {number} key @param {T} holder */
        add(key, holder){
            const held = byKey.get(key);
            if (held === undefined)
            {
                byKey.set(key, holder);
                return true;
            }
            if (Array.isArray(held))
            {
                if (!held.includes(holder))
                {
                    held.push(holder);
                }
            }
            else if (held !== holder)
            {
                byKey.set(key, [held, holder]);
            }
            return false;
        },
        /** Whether it was the key's last. @param {number} key @param {T} holder */
        delete(key, holder){
            const held = byKey.get(key);
            if (held === holder)
            {
                byKey.delete(key);
                return true;
            }
            const at = Array.isArray(held) ? held.indexOf(holder) : -1;
            if (at >= 0)
            {
                const left = /** @type {T[]} */ (held);
                left.splice(at, 1);
                if (left.length === 1)
                {
                    byKey.set(key, left[0]);
                }
            }
            return false;
        },
    });
}
