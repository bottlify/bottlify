/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * lock-times - what the locks of textures and surfaces that reach the host cost, by what is locked:
 * a report names the pool, the usage and the flags a slow one was asked with, and whether the time
 * went to the device's ring, played before it, or to the lock, which waits for whoever still reads
 * the level.
 */

/** Kinds told apart: a program streams into a few; the rest are the last one's. */
const KINDS = 32;
/** Sets of flags told apart of one kind. */
const FLAGS = 4;
/** Kinds a report says. */
const LINES = 12;

const ms = (/** @type {number} */ value)=>value.toFixed(1);

/**
 * @typedef {Object} LockKind
 * @property {string} name @property {number} locks @property {number} ring  milliseconds
 * @property {number} lock @property {number} worst
 * @property {number[]} flags  each set met @property {number[]} times  how often
 */

export function createLockTimes(){
    /** @type {LockKind[]} */
    const kinds = [];
    /** @type {WeakMap<object, LockKind>} */
    const kindOf = new WeakMap();
    /**
     * @param {any} object  a texture, or a surface of its own or a texture's
     * @returns {LockKind}
     */
    const kindMade = object=>{
        // cold: once an object.
        /** @type {{ desc?: any, surface?: any }} */
        const held = {};
        if (typeof object.GetDesc === 'function')
        {
            object.GetDesc(held);
        }
        else
        {
            object.cube ? object.GetCubeMapSurface(0, 0, held) : object.GetSurfaceLevel(0, held);
            held.surface?.GetDesc(held);
            held.surface?.release();
        }
        const { Pool, Usage, Format, Width, Height } = held.desc ?? {};
        const name = kinds.length >= KINDS - 1 ? 'others'
            : `pool ${Pool} usage 0x${(Usage >>> 0).toString(16)} format ${Format} ${Width}x${
                Height}`;
        // cold: with it.
        let kind = kinds.find(one=>one.name === name);
        if (!kind)
        {
            kind = { name, locks: 0, ring: 0, lock: 0, worst: 0, flags: [], times: [] };
            kinds.push(kind);
        }
        kindOf.set(object, kind);
        return kind;
    };
    return {
        /**
         * @param {any} object @param {number} flags  D3DLOCK
         * @param {number} ring  the milliseconds of the ring played first @param {number} lock
         */
        took(object, flags, ring, lock){
            const kind = kindOf.get(object) ?? kindMade(object);
            kind.locks++;
            kind.ring += ring;
            kind.lock += lock;
            kind.worst = Math.max(kind.worst, ring + lock);
            let at = kind.flags.indexOf(flags);
            if (at < 0)
            {
                at = kind.flags.length < FLAGS ? kind.flags.push(flags) - 1 : FLAGS - 1;
                kind.times[at] ??= 0;
            }
            kind.times[at]++;
        },
        /** The dearest first, a line each. */
        lines(){
            // cold: for a report.
            const dearest = [...kinds].sort((a, b)=>b.ring + b.lock - a.ring - a.lock);
            /** @type {string[]} */
            const lines = [];
            for (let at = 0; at < Math.min(LINES, dearest.length); at++)
            {
                const kind = dearest[at];
                let flags = '';
                for (let k = 0; k < kind.flags.length; k++)
                {
                    flags += ` 0x${kind.flags[k].toString(16)}:${kind.times[k]}`;
                }
                lines.push(`${kind.name}: ${kind.locks} locks, ring ${ms(kind.ring)} ms, lock ${
                    ms(kind.lock)} ms, worst ${ms(kind.worst)} ms, flags${flags}`);
            }
            return lines;
        },
    };
}
