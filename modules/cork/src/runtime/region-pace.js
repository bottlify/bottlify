/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * region-pace - which running regions the program is in and how fast they go, beside when each
 * one's module was made: code an engine never compiled, having no room for it (JavaScriptCore,
 * past its bound on machine code), is told by a pace several times the rest's, and an old one.
 * Kept while somebody looks: a report asked for has the slices after it timed, `ASKED` of them,
 * and the next says what they were; with `timings` it is the whole run's. A slice is given to the
 * region it ended in, so the figures are a sample: one that crossed into the host or was
 * interpreted for a tenth or more is in none.
 */

/** The slices looked at that are told apart by region at the most. */
const KEPT = 4096;

/** The slices timed after a look: a minute and more of a busy executor. */
const ASKED = 1 << 19;

/** @param {number} [room] @param {boolean} [always]  timed whoever looks */
export function createRegionPace(room = KEPT, always = false){
    let left = always ? 1 : 0;
    /** By region. @type {Map<any, { slices: number, instructions: number, ms: number }>} */
    const by = new Map();
    let lost = 0;
    return {
        /** Whether a slice begun now is to be timed, and handed to `slice`. */
        wanted: ()=>left > 0,
        /** A report was asked for: what is timed from here on, an older look's forgotten. */
        ask(){
            if (left === 0)
            {
                // cold: a look after a pause
                by.clear();
                lost = 0;
            }
            left = always ? 1 : ASKED;
        },
        /** @param {any} region  the one it ended in, by its record @param {number} ms
         * @param {number} instructions @param {number} interpreted @param {number} crossings */
        slice(region, ms, instructions, interpreted, crossings){
            left -= always ? 0 : 1;
            if (region === null || crossings > 0 || instructions <= 0
                || interpreted * 10 >= instructions)
            {
                return;
            }
            let one = by.get(region);
            if (one === undefined)
            {
                if (by.size >= room)
                {
                    lost++;
                    return;
                }
                by.set(region, one = { slices: 0, instructions: 0, ms: 0 });
            }
            one.slices++;
            one.instructions += instructions;
            one.ms += ms;
        },
        /**
         * The regions most was run in, and all of the slices together.
         * @param {number} count @param {(region: any) => object} told  what else is said of one
         */
        report(count, told){
            const all = { slices: 0, instructions: 0, ms: 0, lost };
            by.forEach(({ slices, instructions, ms })=>{
                all.slices += slices;
                all.instructions += instructions;
                all.ms += ms;
            });
            const most = [...by].sort(([, a], [, b])=>b.instructions - a.instructions)
                .slice(0, count);
            return { ...all, regions: most.map(([region, one])=>
                // cold: for a report
                ({ ...told(region), ...one, nsAnInstruction: one.ms * 1e6 / one.instructions })) };
        },
    };
}
