/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a step of a full store takes: its regions, whichever stored batches they lie in, in one
 * module (`gatherRegions`), their functions as they were emitted. A module of each batch's own
 * made a run over a full store hold twice the modules of one over an empty store, which has a
 * module a step.
 *
 * The first step cannot tell whether a run wants a few of a batch's regions or all of them by
 * steps. So a batch is charged its part of each module made for it, and once that comes to what
 * the regions not taken yet weigh, they come along with the next: at most twice the better.
 */

import { gatherRegions } from './emit-built.js';
import { EXPORT, exportNameOf } from './record-words.js';

/** @typedef {import('./module-functions.js').ModuleFunctions} ModuleFunctions */

/**
 * What is taken of one stored batch: its regions by their numbers in it, with their addresses
 * (-1 for one that comes along).
 * @typedef {{ numbers: number[], entries: number[] }} Part
 */
/**
 * A module of them: `whole`, the only batch asked of as it is, all of it being wanted; else the
 * regions are its `r0` on, a part's after the one's before. `parts`: of each batch, the numbers of
 * all its regions, rising, and its wasm's length.
 * @typedef {{ wasm: Uint8Array, whole: boolean, parts: { all: Int32Array, bytes: number }[] }} Made
 */

/**
 * @param {Part[]} parts
 * @param {(part: number) => ModuleFunctions | null} opened  a batch's module opened, good until
 *     the next is
 * @param {Parameters<typeof gatherRegions>[2]} layout
 * @param {Parameters<typeof gatherRegions>[3]} features
 * @param {Parameters<typeof gatherRegions>[4] | null} options  what they were emitted under;
 *     null: the first batch as it is
 * @returns {Made | null}  null where a batch cannot be had or read
 */
export function gather(parts, opened, layout, features, options){
    const first = opened(0);
    if (first === null)
    {
        return null;
    }
    const read = [{ all: first.numbers(), bytes: first.wasm.length }];
    return options === null || parts.length === 1 && parts[0].numbers.length === read[0].all.length
        ? { wasm: first.wasm, whole: true, parts: read }
        : gatherOver(parts, opened, first, read, layout, features, options);
}

/** `gather` past the look at the first batch: `first`, open now, and what was `read` of it.
 * @param {Part[]} parts @param {(part: number) => ModuleFunctions | null} opened
 * @param {ModuleFunctions} first @param {Made['parts']} read
 * @param {Parameters<typeof gatherRegions>[2]} layout
 * @param {Parameters<typeof gatherRegions>[3]} features
 * @param {Parameters<typeof gatherRegions>[4]} options @returns {Made | null} */
function gatherOver(parts, opened, first, read, layout, features, options){
    /** By region, its part and its number there. */
    const partOf = parts.flatMap(({ numbers }, k)=>numbers.map(()=>k));
    const numbers = parts.flatMap(part=>part.numbers);
    /** @type {ModuleFunctions | null} */
    let functions = first;
    const wasm = gatherRegions(parts.flatMap(({ entries })=>entries), (index, m)=>{
        if (partOf[index] === read.length)
        {
            functions = opened(read.length);
            functions && read.push({ all: functions.numbers(), bytes: functions.wasm.length });
        }
        return functions === null ? -1 : functions.put(m, numbers[index]);
    }, layout, features, options);
    return wasm && { wasm, whole: false, parts: read };
}

/** The names in the module made of the regions asked for, what comes along left out.
 * @param {Part[]} parts @param {boolean} whole  as `Made` says */
export function askedOf(parts, whole){
    const names = [];
    let next = 0;
    for (const { numbers, entries } of parts)
    {
        for (let i = 0; i < numbers.length; i++, next++)
        {
            entries[i] >= 0 && names.push(exportNameOf(whole ? numbers[i] : next));
        }
    }
    return names;
}

/** What a step took of the stored batches, for every region of it: a module's bytes, or what
 * makes one (`Compiling`), and its instance once its first region is published. No key names it,
 * as a batch's names a module with every region of the batch. */
export class Gathered {
    /** @param {Uint8Array | import('./state.js').Compiling} [bytes] */
    constructor(bytes = undefined){
        /** Given before anybody asks. */
        this.bytes = /** @type {Uint8Array | import('./state.js').Compiling} */ (bytes);
        /** The batch's key where it turned out to be the whole batch. @type {string | undefined} */
        this.key = undefined;
        /** Where a later step finds a region that came along. */
        this.kept = { instance: /** @type {WeakRef<WebAssembly.Instance> | null} */ (null) };
        /** @type {WebAssembly.Instance | null} */
        this.held = null;
    }

    get instance(){
        return this.held;
    }

    set instance(instance){
        this.held = instance;
        this.kept.instance = instance && new WeakRef(instance);
    }
}

/** A record's region is its module's `r<number>` from here on.
 * @param {import('./cache.js').StoredRegion} record @param {number} number */
export function renumber({ words }, number){
    words[EXPORT] = number + 1;
}
/** @param {import('./cache.js').StoredRegion} record */
export const numberOf = ({ words })=>Math.max(0, words[EXPORT] - 1);

/** Of a batch's numbers, one with no region, and one whose region is not taken. */
const NONE = -2, STILL = -1;
/** A module holds fewer regions: a home is its module's place times this, and its number there. */
const MOST = 1 << 16;

/**
 * What a run has taken of each stored batch by steps, and what of it comes along with the next.
 * @param {number} moduleBytes  what a module costs beside its wasm
 */
export function createTaken(moduleBytes){
    /** By a batch's key: by number where its region is (null until the batch is read), how many
     * it has, its wasm's length, and its part of what the modules made for it cost.
     * @type {Map<string, { homes: Float64Array | null, count: number, bytes: number,
     *     spent: number }>} */
    const batches = new Map();
    /** The modules homes name. @type {Gathered['kept'][]} */
    const modules = [];
    const said = { modules: 0, regions: 0, along: 0, parts: 0, whole: 0 };
    const batch = (/** @type {string} */ key)=>{
        let one = batches.get(key);
        if (one === undefined)
        {
            batches.set(key, one = { homes: null, count: 0, bytes: 0, spent: 0 });
        }
        return one;
    };
    /** @param {number} home  @returns {WebAssembly.Instance | undefined} */
    const instanceAt = home=>(home < 0 ? undefined
        : modules[Math.floor(home / MOST)].instance?.deref());
    return {
        /** The module a batch's region came in, while it lives, and its number there.
         * @param {string} key @param {number} number */
        homeOf(key, number){
            const home = batches.get(key)?.homes?.[number] ?? NONE;
            const instance = instanceAt(home);
            return instance === undefined ? null : { instance, number: home % MOST };
        },
        /**
         * The parts of a module for regions wanted of these batches, each with what comes along.
         * @param {Map<string, Part>} wanted  by key
         * @returns {Part[]}
         */
        partsOf(wanted){
            return Array.from(wanted, ([key, { numbers, entries }])=>{
                const one = batch(key);
                one.spent += moduleBytes / wanted.size;
                const part = { numbers: [...numbers], entries: [...entries] };
                if (one.homes === null)
                {
                    return part;
                }
                const rest = [];
                for (let number = 0; number < one.homes.length; number++)
                {
                    one.homes[number] !== NONE && !numbers.includes(number)
                        && instanceAt(one.homes[number]) === undefined && rest.push(number);
                }
                if (one.spent >= one.bytes * rest.length / one.count)
                {
                    said.along += rest.length;
                    part.numbers.push(...rest);
                    part.entries.length = part.numbers.length;
                    part.entries.fill(-1, numbers.length);
                }
                return part;
            });
        },
        /**
         * The module is made. @param {Gathered} gathered @param {string[]} keys
         * @param {Part[]} parts  as `partsOf` said @param {Pick<Made, 'whole' | 'parts'>} made
         * @param {number} length  its wasm's
         */
        made(gathered, keys, parts, made, length){
            said.whole += made.whole ? 1 : 0;
            said.modules += made.whole ? 0 : 1;
            said.parts += keys.length;
            const module = modules.length * MOST;
            let next = 0;
            /** About what of its wasm is its regions'; the rest is every module's. */
            let own = 0;
            modules.push(gathered.kept);
            keys.forEach((key, k)=>{
                const one = batch(key);
                const { all, bytes } = made.parts[k];
                if (one.homes === null)
                {
                    one.homes = new Float64Array(all[all.length - 1] + 1).fill(NONE);
                    for (const number of all)
                    {
                        one.homes[number] = STILL;
                    }
                    one.count = all.length;
                    one.bytes = bytes;
                }
                said.regions += parts[k].numbers.length;
                own += bytes * parts[k].numbers.length / all.length;
                for (const number of parts[k].numbers)
                {
                    one.homes[number] = module + (made.whole ? number : next);
                    next++;
                }
            });
            for (const key of keys)
            {
                batch(key).spent += Math.max(0, length - own) / keys.length;
            }
        },
        /** How many regions a batch has, 0 where it was not read by steps. @param {string} key */
        countOf: key=>batches.get(key)?.count ?? 0,
        said: ()=>({ ...said, batches: batches.size }),
    };
}
