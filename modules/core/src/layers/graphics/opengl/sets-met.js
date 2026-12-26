/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The sets of textures draws bound lately, each found by the numbers of what it was made for: a
 * scene's draws go round a few hundred of them. So many are made and no more, one drawn with long
 * ago then written over, as the graphics worker's garbage goes uncollected for minutes in Safari.
 */

import { fnv1aKey } from '../../../system/hash.js';

/** How many are made: Doom 3 met 2,126 in 2,170 frames of play. */
const MADE = 2048;
/** The chains they are found by, a power of two. */
const CHAINS = 4096;
/** How many are looked at for the one to write over. */
const ASKED = 8;
/** The frames a set not drawn with keeps its views and samplers for. */
const FRAMES_KEPT = 120;
/** How many are looked at a frame for those (`sweep`): all within a second. */
const LOOKED_AT = 64;

/** A draw's textures as the device holds them. */
export class MetSet {
    /** What it was made for, the first `count` of them. */
    words = new Int32Array(8);
    count = -1;
    /** The counts of texture edits and copies it was filled at: another, and it is filled again. */
    edits = -1;
    copies = -1;
    /** The last frame that drew with it. */
    usedIn = -1;
    /** The backend's set of its views and samplers. @type {any} */
    set = null;
    /** The textures' kinds where no sampler filters one of them, or ''. */
    kinds = '';
    readsDepth = false;
    /** What the device holds of each texture, the first `textures`. @type {any[]} */
    records = [];
    textures = 0;
    /** The next of its chain, and which that is. @type {MetSet | null} */
    next = null;
    chain = -1;

    /** It holds nothing, and is to be filled. */
    empty(){
        this.edits = -1;
        this.set = null;
        this.records.fill(null);
        this.textures = 0;
    }

    /** @param {Int32Array} words @param {number} count */
    isOf(words, count){
        let same = this.count === count;
        for (let k = 0; same && k < count; k++)
        {
            same = this.words[k] === words[k];
        }
        return same;
    }

    /** Made another's, empty. @param {Int32Array} words @param {number} count */
    become(words, count){
        this.empty();
        this.words = this.words.length < count ? new Int32Array(count) : this.words;
        for (let k = 0; k < count; k++)
        {
            this.words[k] = words[k];
        }
        this.count = count;
        return this;
    }
}

export function createSetsMet(){
    /** @type {(MetSet | null)[]} */
    const chains = new Array(CHAINS).fill(null);
    /** @type {MetSet[]} */
    const made = [];
    /** Where the next look for one to write over begins, and the next sweep. */
    let hand = 0;
    let swept = 0;
    let sweptIn = -1;

    /** The one of the next few drawn with longest ago, out of its chain. */
    const oldest = ()=>{
        let found = made[hand];
        for (let k = 1; k < ASKED; k++)
        {
            const one = made[(hand + k) % MADE];
            found = one.usedIn < found.usedIn ? one : found;
        }
        hand = (hand + ASKED) % MADE;
        let before = chains[found.chain];
        if (before === found)
        {
            chains[found.chain] = found.next;
            return found;
        }
        while (before !== null && before.next !== found)
        {
            before = before.next;
        }
        /** @type {MetSet} */ (before).next = found.next;
        return found;
    };

    return {
        /**
         * The set of the first `count` of `words`, empty where it was not met lately.
         *
         * @param {Int32Array} words @param {number} count @returns {MetSet}
         */
        find(words, count){
            const chain = fnv1aKey(words, count) & CHAINS - 1;
            for (let one = chains[chain]; one !== null; one = one.next)
            {
                if (one.isOf(words, count))
                {
                    return one;
                }
            }
            let one;
            if (made.length < MADE)
            {
                one = new MetSet();
                made.push(one);
            }
            else
            {
                one = oldest();
            }
            one.next = chains[chain];
            one.chain = chain;
            chains[chain] = one;
            return one.become(words, count);
        },

        /** Some of the sets no frame drew with lately emptied, once a frame. @param {number} frame */
        sweep(frame){
            if (frame === sweptIn)
            {
                return;
            }
            sweptIn = frame;
            const looks = Math.min(LOOKED_AT, made.length);
            for (let k = 0; k < looks; k++)
            {
                swept = (swept + 1) % made.length;
                const one = made[swept];
                if (one.set !== null && frame - one.usedIn > FRAMES_KEPT)
                {
                    one.empty();
                }
            }
        },

        /** How many hold something. */
        held: ()=>made.reduce((sum, one)=>sum + (one.set !== null ? 1 : 0), 0),
    };
}
