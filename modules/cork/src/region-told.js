/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** region-told - what a region was formed with beside its bytes, to form it once more alike. */

/** @type {{ callTargets?: Map<number, number[]>, stops?: number[],
 *     baseOf?: (reg: number) => number | null }} */
const NO_FORMATION = Object.freeze({});

/**
 * The inputs to replay a region's formation, shared by the worker, the
 * relinker and the cache. Targets belong to the caller, stops and switch
 * bases to the region that used them.
 * @param {{ stops?: number[], bases?: [number, number][] }} region
 * @param {[number, number[]][]} [targets]
 */
export function formationOf(region, targets){
    if (targets === undefined && region.stops === undefined && region.bases === undefined)
    {
        return NO_FORMATION;
    }
    /** @type {{ targets?: typeof targets, stops?: number[], bases?: [number, number][] }} */
    const formation = {};
    tellFormation(formation, region, targets);
    return formation;
}

/** The same written into a record, which has fields for it already or takes them.
 * @param {{ targets?: [number, number[]][], stops?: number[], bases?: [number, number][] }} into
 * @param {{ stops?: number[], bases?: [number, number][] }} region
 * @param {[number, number[]][]} [targets] */
export function tellFormation(into, { stops, bases }, targets){
    if (targets !== undefined)
    {
        into.targets = targets;
    }
    if (stops !== undefined)
    {
        into.stops = stops;
    }
    if (bases !== undefined)
    {
        into.bases = bases;
    }
}

/** The bases forming is told, by register. @param {[number, number][]} bases */
export function basesBy(bases){
    const known = new Map(bases);
    return (/** @type {number} */ reg)=>known.get(reg) ?? null;
}

/**
 * What a region was formed with that its bytes do not say, as `formRegion` takes it: by
 * indirect call the callees formed in (`targets`), the code left out (`stops`), the switch
 * tables' bases (`bases`). Formed again from its record, job or shape it is the same region.
 *
 * @param {{ targets?: [number, number[]][], stops?: number[], bases?: [number, number][],
 *     ran?: (address: number) => boolean }} of  `ran`: of a region formed for the first time
 * @returns {{ callTargets?: Map<number, number[]>, stops?: number[],
 *     ran?: (address: number) => boolean, baseOf?: (reg: number) => number | null }}
 */
export function formedWith({ targets, stops, bases, ran }){
    if (targets === undefined && stops === undefined && bases === undefined
        && ran === undefined)
    {
        return NO_FORMATION;
    }
    return { ...targets === undefined ? {} : { callTargets: new Map(targets) },
        ...stops === undefined ? {} : { stops },
        ...ran === undefined ? {} : { ran },
        ...bases === undefined ? {} : { baseOf: basesBy(bases) } };
}
