/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { Mark } from './mark.js';

/** The numbers a list starts with room for; one given more takes more. */
const ROOM = 32;
/** A number that is no whole one, by its bits. */
const FRACTION = new Float32Array(1);
const FRACTION_BITS = new Int32Array(FRACTION.buffer);

/** Numbers put one after another, a list filled again by each draw: `words` up to `count`. */
export class Numbers {
    words = new Int32Array(ROOM);
    count = 0;

    /** @param {number} number */
    put(number){
        if (this.count === this.words.length)
        {
            const { words } = this;
            this.words = new Int32Array(this.count * 2);
            for (let k = 0; k < this.count; k++)
            {
                this.words[k] = words[k];
            }
        }
        this.words[this.count++] = number;
    }

    /** @param {number} number */
    putFraction(number){
        FRACTION[0] = number;
        this.put(FRACTION_BITS[0]);
    }
}

/**
 * One part of a draw, its pipeline say: the last draw's answer and the numbers it was found at.
 * While a draw brings the same the answer stands; else the caller finds one by its key or makes
 * it, and hands it in. Its own mark is raised where the answer is another. What a draw owes
 * whatever stands (texels to send) is not the finding's, and an answer is never written again.
 *
 * @template {object} T
 */
export class Part extends Mark {
    /** @type {T | null} */
    answer = null;
    #words = new Int32Array(ROOM);
    /** How many of them, 0 for a part that holds nothing. */
    #count = 0;
    #counts;
    #keeps;

    /**
     * @param {{ kept: number, found: number }} counts  how often it stood, and did not
     * @param {boolean} [keeps]  false: it never stands, the arm a kept one is held against
     */
    constructor(counts, keeps = true){
        super();
        this.#counts = counts;
        this.#keeps = keeps;
    }

    /** Whether the answer is that of these numbers. @param {Numbers} numbers */
    stands({ words, count }){
        let same = this.#keeps && count > 0 && count === this.#count;
        for (let k = 0; same && k < count; k++)
        {
            same = words[k] === this.#words[k];
        }
        if (same)
        {
            this.#counts.kept++;
        }
        else
        {
            this.#counts.found++;
        }
        return same;
    }

    /** @param {Numbers} numbers @param {T} answer @returns {T} */
    take({ words, count }, answer){
        if (count > this.#words.length)
        {
            this.#words = new Int32Array(words.length);
        }
        for (let k = 0; k < count; k++)
        {
            this.#words[k] = words[k];
        }
        this.#count = count;
        if (answer !== this.answer)
        {
            this.answer = answer;
            this.raise();
        }
        return answer;
    }
}
