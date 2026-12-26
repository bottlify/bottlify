/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What is left behind of things made and let go of, for a gate: every `Map` and `Set` made after
 * this module is loaded is counted by the line that made it, so a map nobody thought of is held to
 * it too. Import it before anything of the engine, or the maps its modules make are not seen.
 *
 * A gate makes many, asks `leftNow`, makes many more and asks again: `grown` says which lines'
 * maps hold more. The first round has to fill the caches kept to a number on purpose, and a thing
 * has to be used as a program uses it: what is only made and deleted reaches no cache of a draw.
 */

import { setImmediate as turn } from 'node:timers/promises';
import { queryObjects } from 'node:v8';

/** @type {{ ref: WeakRef<any>, at: string }[]} */
let made = [];
for (const name of /** @type {const} */ (['Map', 'Set']))
{
    const Plain = /** @type {any} */ (globalThis[name]);
    const Counted = class extends Plain {
        /** @param {any[]} from */
        constructor(...from){
            super(...from);
            const line = /** @type {string} */ (new Error().stack).split('\n').slice(1)
                .find(one=>!one.includes('left-behind.fixture.js')) ?? '';
            made.push({ ref: new WeakRef(this),
                at: line.replace(/^.*\/src\/|\)?$/g, '').trim() });
        }
    };
    Object.defineProperty(Counted, 'name', { value: name });
    /** @type {any} */ (globalThis)[name] = Counted;
}

/** All the garbage there is, which a `gc()` leaves tens of megabytes of here. */
const collect = ()=>void queryObjects(WeakRef, { format: 'count' });

/**
 * How much is in the maps made at each line, and in the heap.
 *
 * @returns {Promise<{ entries: Record<string, number>, heap: number }>}
 */
export async function leftNow(){
    // What a turn let go of through a weak reference goes at a collection after it.
    for (let k = 0; k < 2; k++)
    {
        collect();
        await turn();
    }
    /** @type {Record<string, number>} */
    const entries = {};
    made = made.filter(({ ref, at })=>{
        const map = ref.deref();
        if (map !== undefined)
        {
            entries[at] = (entries[at] ?? 0) + map.size;
        }
        return map !== undefined;
    });
    // The count's own records of what is gone.
    await turn();
    collect();
    return { entries, heap: process.memoryUsage().heapUsed };
}

/**
 * The lines whose maps hold over `most` more than `before`; of those kept to a number on purpose
 * (`bounded`), which swing below it, the ones that hold more than that.
 *
 * @param {Record<string, number>} before @param {Record<string, number>} now
 * @param {{ most: number, bounded?: readonly { at: RegExp, most: number }[] }} how
 * @returns {{ grown: [string, number][], largest: number }}  and the most any holds more
 */
export function grown(before, now, { most, bounded = [] }){
    const more = Object.entries(now).map(([at, size])=>
        /** @type {[string, number]} */ ([at, size - (before[at] ?? 0)]));
    return { largest: Math.max(...more.map(([, count])=>count)),
        grown: more.filter(([at, count])=>{
            const known = bounded.find(one=>one.at.test(at));
            return known ? now[at] > known.most : count > most;
        }) };
}
