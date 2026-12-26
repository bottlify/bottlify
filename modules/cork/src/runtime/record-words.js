/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * record-words - what translating a region gave, as 32-bit words: a stored record's (`cache.js`)
 * and a batch's row (`batch-rows.js`) alike, read where they lie by functions of the words and
 * of where they begin. An address of a list can take two words; any other number is one.
 */

/**
 * The words by place: MAGIC and VERSION; WORDS, how many there are, the summary's last
 * (`summary.js`), and FROM, where it begins; what `CachedRegion` says in a number each, EXPORT
 * the function's of `r<number>` plus one; how many there are of each list, plus one where one
 * can be absent, TARGETS in words; the two words of the bytes' hash and of OPTIONS, 0 for none
 * said. The lists follow in the order of their counts, KEY the module key's characters, four a
 * word. A batch's row says the lists up to PRIVATE alone, and no word that is a store's.
 */
export const VERSION = 1, WORDS = 2, FROM = 3, FLAGS = 4, ENTRY_TOP = 5, INSTRUCTIONS = 6,
    EXPORT = 7, FALLBACK = 8, HASH = 9;
export const LABELS = 11, CUT = 12, CLOSED = 13, PRIVATE = 14, STOPS = 15, BASES = 16, TARGETS = 17,
    KEY = 18, OPTIONS = 19;
export const HEADER = 21;
/** The words one of each list takes, from LABELS on; an address of a list a run's samples or
 * registers gave takes two, as it can lie past 4 GiB. */
const WIDTHS = [2, 1, 1, 2, 2, 4, 1, 1];
/** The lists that can be absent, which is not the same as empty. */
const ABSENT = PRIVATE;
/** Of FLAGS: the module is a relinked one; there is a shape. */
export const LINKED = 1, SHAPED = 2;

/** How many of a list there are. @param {Uint32Array} words @param {number} at
 * @param {number} list */
export const countOf = (words, at, list)=>(list < ABSENT ? words[at + list]
    : Math.max(0, words[at + list] - 1));

/** The words a list takes. @param {Uint32Array} words @param {number} at @param {number} list */
export const lengthOf = (words, at, list)=>(list === KEY ? countOf(words, at, KEY) + 3 >>> 2
    : countOf(words, at, list) * WIDTHS[list - LABELS]);

/** Where a list begins; past KEY: where they end. @param {Uint32Array} words
 * @param {number} at @param {number} list */
export function placeOf(words, at, list){
    let place = at + HEADER;
    for (let before = LABELS; before < list; before++)
    {
        place += lengthOf(words, at, before);
    }
    return place;
}

/** Whether a list of single words has this one: cut labels and closed starts, few or none.
 * @param {Uint32Array} words @param {number} at @param {number} list @param {number} word */
export function listHas(words, at, list, word){
    const count = countOf(words, at, list);
    if (count === 0)
    {
        return false;
    }
    const from = placeOf(words, at, list);
    for (let i = from; i < from + count; i++)
    {
        if (words[i] === word)
        {
            return true;
        }
    }
    return false;
}

/** A list of pairs, one after another, where they lie. @param {Uint32Array} words
 * @param {number} at @param {number} list */
export function pairsOf(words, at, list){
    const from = placeOf(words, at, list);
    return words.subarray(from, from + 2 * countOf(words, at, list));
}

/** @param {Uint32Array} words @param {number} at @param {number} list @returns {number[]} */
export function numbersOf(words, at, list){
    const from = placeOf(words, at, list);
    const numbers = new Array(countOf(words, at, list));
    for (let i = 0; i < numbers.length; i++)
    {
        numbers[i] = words[from + i];
    }
    return numbers;
}

/** @type {string[]} */
const names = [];
/** The export of a region's function in its module, a string made once a number.
 * @param {number} number */
export const exportNameOf = number=>names[number] ??= `r${number}`;

/** The number an export of a region is named by. @param {string} name */
export function exportNumber(name){
    let number = 0;
    for (let i = 1; i < name.length; i++)
    {
        number = 10 * number + name.charCodeAt(i) - 48;
    }
    return number;
}

/** The export a record's words name, `r0` where they say none. @param {Uint32Array} words
 * @param {number} at */
export const exportOf = (words, at)=>exportNameOf(Math.max(0, words[at + EXPORT] - 1));

/** Words written one after another, a buffer that grows and is used again. */
export class WordPage {
    words = new Uint32Array(1 << 10);
    /** The same as bytes: what a record is copied from and to whole. */
    bytes = new Uint8Array(this.words.buffer);
    next = 0;

    /** @param {number} count */
    room(count){
        const least = this.next + count;
        if (least > this.words.length)
        {
            const longer = new Uint32Array(Math.max(least, 2 * this.words.length));
            longer.set(this.words);
            this.words = longer;
            this.bytes = new Uint8Array(longer.buffer);
        }
    }

    /** @param {number} word */
    put(word){
        this.room(1);
        this.words[this.next++] = word;
    }

    /** An address in two words, the low one first. @param {number} address */
    putAddress(address){
        this.put(address);
        this.put(address <= 0xffffffff && address >= 0 ? 0 : Math.floor(address / 2 ** 32));
    }

    /** @param {ArrayLike<number>} list */
    putAll(list){
        this.room(list.length);
        for (let i = 0; i < list.length; i++)
        {
            this.words[this.next++] = list[i];
        }
    }

    /** @param {Uint32Array} words @param {number} from @param {number} to */
    copy(words, from, to){
        this.room(to - from);
        for (let i = from; i < to; i++)
        {
            this.words[this.next++] = words[i];
        }
    }

    /** Words of 0. @param {number} count @returns {number} where they begin */
    blank(count){
        this.room(count);
        const at = this.next;
        this.words.fill(0, at, this.next += count);
        return at;
    }
}
