/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * module-tally - whether a batch's module was worth storing, for a run under `timings`:
 * the bytes put in the store, read back by any runtime, and replaced by a relink with no
 * one having read them, and how long those stood. Marks in the run's cache tell the
 * runtimes of a run what the others put and read.
 */

const PUT = 'module-put/';
const READ = 'module-read/';
const MARK = new Uint8Array(1);

/**
 * @param {Pick<import('./kept.js').KeptSpace, 'put' | 'look'>} space  where marks are left
 * @param {() => number} now  ms
 */
export function createModuleTally(space, now){
    /** By key, those this runtime put and no relink has replaced.
     * @type {Map<string, { bytes: number, at: number }>} */
    const standing = new Map();
    const sum = ()=>({ modules: 0, bytes: 0 });
    const figures = { put: sum(), read: sum(), readFromEarlierRun: sum(), replaced: sum(),
        replacedUnread: sum(), replacedMs: 0, replacedLongestMs: 0 };
    /** @param {{ modules: number, bytes: number }} into @param {number} bytes */
    const add = (into, bytes)=>{
        into.modules++;
        into.bytes += bytes;
    };
    return {
        /** @param {string} key @param {number} bytes */
        put(key, bytes){
            if (!standing.has(key))
            {
                standing.set(key, { bytes, at: now() });
                add(figures.put, bytes);
                space.put(PUT + key, MARK);
            }
        },
        /** Read out of the store to be compiled; counted once a run, whoever reads it.
         * @param {string} key @param {number} bytes */
        read(key, bytes){
            if (!space.look?.(READ + key))
            {
                space.put(READ + key, MARK);
                add(space.look?.(PUT + key) ? figures.read : figures.readFromEarlierRun, bytes);
            }
        },
        /** No region of this runtime runs from it any more: a relink moved the last.
         * @param {string} key */
        replaced(key){
            const module = standing.get(key);
            if (module === undefined)
            {
                return;
            }
            standing.delete(key);
            const stood = now() - module.at;
            add(figures.replaced, module.bytes);
            figures.replacedMs += stood;
            figures.replacedLongestMs = Math.max(figures.replacedLongestMs, stood);
            if (!space.look?.(READ + key))
            {
                add(figures.replacedUnread, module.bytes);
            }
        },
        figures: ()=>({ ...figures, put: { ...figures.put }, read: { ...figures.read },
            readFromEarlierRun: { ...figures.readFromEarlierRun },
            replaced: { ...figures.replaced }, replacedUnread: { ...figures.replacedUnread } }),
    };
}
