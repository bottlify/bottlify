/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The GPU objects a draw's state decides, kept by what they were made from, in two
 * generations: an entry asked for again moves to the newer, and once the newer holds
 * its limit the older may go. It goes no sooner than two whole frames after the last
 * did, so what the last frame asked for stays however much of it there is. A recorded
 * frame holds the objects it names itself, and one that is destroyed (`letGo`) is
 * destroyed by its owner once the frames that read it are submitted.
 */

/** The GPU process's memory a generation of one kind comes to: the one limit. */
const GENERATION_KB = 20 << 10;

/**
 * What one of each costs the GPU process, measured in Chromium 158 on its software
 * adapter: a pipeline 21 to 250 by its shader. A pipeline is also the one that is dear
 * to make again: 6 to 35 ms there, a bind group 0.007.
 */
const KB_EACH = Object.freeze({ pipeline: 64, uniform: 6, 'bind group': 5, layout: 2,
    sampler: 1 });

/** @typedef {keyof typeof KB_EACH} CachedKind */

const unheard = ()=>{};
/**
 * A pipeline kept until a frame asks for it: refused before then, as a lost device refuses all it
 * owes, it is told to whoever asks, and is no unhandled error meanwhile.
 *
 * @template T @param {T} building @returns {T}
 */
export const heard = building=>{
    /** @type {any} */ (building)?.catch?.(unheard);
    return building;
};

/** How many of a kind a generation holds. @param {CachedKind} kind */
export function generationOf(kind){
    const each = KB_EACH[kind];
    if (each === undefined)
    {
        throw new Error(`No cost is known for a cached ${kind}`);
    }
    return Math.floor(GENERATION_KB / each);
}

/**
 * What is left of a list by `next` without those `goes` answers true for: its first, or undefined.
 *
 * @param {any} list @param {(value: any) => boolean} goes
 */
const restOf = (list, goes)=>{
    let first;
    /** @type {any} */
    let last;
    for (let one = list; one !== undefined;)
    {
        const { next } = one;
        if (!goes(one))
        {
            one.next = undefined;
            if (last === undefined)
            {
                first = one;
            }
            else
            {
                last.next = one;
            }
            last = one;
        }
        one = next;
    }
    return first;
};

const NO_FRAMES = Object.freeze({ presents: 0, before: 0 });

/** @template K, V */
export class ObjectCache {
    /**
     * @param {CachedKind | 'pieces'} kind  'pieces': no object of the GPU's, with a `generation`
     * @param {{ letGo?: (value: V) => void, generation?: number,
     *     frames?: { presents: number, before: number } }} [options]  `letGo` is told
     *     each value that goes; `frames` are its owner's (`scope.js` `Cuts`), none for a cache
     *     asked outside any frame; `generation` how many one holds, else by what the kind costs
     */
    constructor(kind, { letGo, generation = generationOf(/** @type {CachedKind} */ (kind)), frames = NO_FRAMES } = {}){
        this.kind = kind;
        this.letGo = letGo;
        this.generation = generation;
        this.frames = frames;
        /** The recording that was open at the last turn. */
        this.turnedIn = frames.presents;
        /** @type {Map<K, V>} */
        this.young = new Map();
        /** @type {Map<K, V>} */
        this.old = new Map();
        this.made = 0;
        this.found = 0;
        this.gone = 0;
        this.turns = 0;
    }

    /** Asked for at every draw: makes nothing. @param {K} key @returns {V | undefined} */
    get(key){
        let value = this.young.get(key);
        if (value === undefined)
        {
            value = this.old.get(key);
            if (value === undefined)
            {
                return undefined;
            }
            this.old.delete(key);
            this.young.set(key, value);
        }
        this.found++;
        return value;
    }

    /** A value `get` did not find. @param {K} key @param {V} value @returns {V} */
    set(key, value){
        // A whole frame lies between the last two shown where both ended after the turn.
        if (this.young.size >= this.generation && this.frames.before >= this.turnedIn)
        {
            this.turn();
        }
        this.young.set(key, this.kind === 'pipeline' ? heard(value) : value);
        this.made++;
        return value;
    }

    /**
     * Lets go of each value that `goes` answers true for. The values of one key are a list by
     * `next`, as where the keys are hashes; a key whose list is empty goes too.
     *
     * @param {(value: any) => boolean} goes
     */
    cut(goes){
        // By `forEach`: a walk by pairs makes a list of each.
        for (const generation of [this.young, this.old])
        {
            generation.forEach((value, key)=>{
                const first = restOf(value, goes);
                if (first === undefined)
                {
                    generation.delete(key);
                    this.gone++;
                }
                else if (first !== value)
                {
                    generation.set(key, first);
                }
            });
        }
    }

    /** The older generation goes, the newer becomes it. */
    turn(){
        this.turnedIn = this.frames.presents;
        this.turns++;
        this.gone += this.old.size;
        if (this.letGo)
        {
            this.old.forEach(this.letGo);
        }
        this.old = this.young;
        this.young = new Map();
    }

    clear(){
        this.turn();
        this.turn();
    }

    stats(){
        return { held: this.young.size + this.old.size, made: this.made, found: this.found,
            letGo: this.gone, turns: this.turns };
    }
}
