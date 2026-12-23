/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * held-files - the files opened databases and patches are read from, each open for as long
 * as a handle or an installation has its owner and closed with the last: a setup deletes its
 * package once it opens with no sharing.
 */

/**
 * @typedef {Object} Held
 * @property {any} node  The open file, null for an owner that has none.
 * @property {number} keepers
 * @property {object[]} carried  Owners it reads from too, let go of with it.
 */

/** @param {(node: any) => void} close */
export function createHeldFiles(close){
    /** @type {WeakMap<object, Held>} */
    const held = new WeakMap();
    /** @param {object} owner @returns {Held} */
    const of = owner=>{
        const known = held.get(owner) ?? { node: null, keepers: 0, carried: [] };
        held.set(owner, known);
        return known;
    };
    /** The file an owner is read from now, in place of the one before. */
    const put = (/** @type {object} */ owner, /** @type {any} */ node)=>{
        const entry = of(owner);
        if (entry.node)
        {
            close(entry.node);
        }
        entry.node = node;
    };
    /** One more has the owner. @param {object} owner */
    const keep = owner=>{
        of(owner).keepers++;
    };
    /** One less has it, or nobody took it: with the last its files close. @param {object} owner */
    const letGo = owner=>{
        const entry = of(owner);
        entry.keepers = Math.max(0, entry.keepers - 1);
        if (entry.keepers === 0)
        {
            put(owner, null);
            entry.carried.splice(0).forEach(letGo);
        }
    };
    return {
        put, keep, letGo,
        /** The file of one owner becomes another's. @param {object} from @param {object} to */
        move: (from, to)=>{
            put(to, of(from).node);
            of(from).node = null;
        },
        /** `other` stays for as long as `owner` does. @param {object} owner @param {object} other */
        carry: (owner, other)=>{
            keep(other);
            of(owner).carried.push(other);
        },
    };
}
