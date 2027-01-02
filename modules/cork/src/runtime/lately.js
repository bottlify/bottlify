/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where the program ran lately, for an executor that is to run it next.
 * cold: once an executor opens, or a thread moves to one.
 */

/**
 * Each region's entry and x87 top, one after the other: a module at a time, for one is read
 * whole, those entered most first, as there may be no time for all.
 *
 * @param {{ heldModules: Map<any, { records: Iterable<any> }>,
 *     entered: { lately: (entry: number) => boolean } }} rt
 * @returns {number[]}
 */
export function enteredLately({ heldModules, entered }){
    const modules = [...heldModules.values()].map(({ records })=>{
        const lately = [...records].filter(({ entry })=>entered.lately(entry));
        return { lately, heat: lately.reduce((most, { linked, heat = 0, crossed = 0 })=>
            Math.max(most, linked ? Infinity : heat + crossed), 0) };
    });
    modules.sort((a, b)=>(a.heat === b.heat ? 0 : b.heat - a.heat));
    return modules.flatMap(({ lately })=>
        lately.flatMap(({ entry, entryTop })=>[entry, entryTop & 7]));
}
