/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * note-ring - the last few things that happened, for a report to read: what a thread did,
 * where one was resumed. A note is two names already there and four numbers, kept as they
 * are and written over in turn; the text is made when a report asks. Texts made as things
 * happened were garbage at every turn, for reports few runs ever ask for.
 */

/** The numbers a note has. */
const NUMBERS = 4;

/** @param {number} size  how many are kept */
export function noteRing(size){
    /** @type {string[]} */
    const whats = new Array(size).fill('');
    /** @type {string[]} */
    const whos = new Array(size).fill('');
    /** As doubles: an address may be past what a small integer holds. */
    const numbers = new Float64Array(NUMBERS * size);
    /** Where the next note goes, and how many were made, up to the ring's size. */
    let at = 0;
    let made = 0;
    return {
        /**
         * @param {string} what @param {string} [who] @param {number} [first]
         * @param {number} [second] @param {number} [third] @param {number} [fourth]
         */
        note(what, who = '', first = 0, second = 0, third = 0, fourth = 0){
            const to = NUMBERS * at;
            whats[at] = what;
            whos[at] = who;
            numbers[to] = first;
            numbers[to + 1] = second;
            numbers[to + 2] = third;
            numbers[to + 3] = fourth;
            at = at + 1 === size ? 0 : at + 1;
            made = made < size ? made + 1 : size;
        },
        /**
         * Whether the last note was this one, by its names and its first number.
         * @param {string} what @param {string} who @param {number} [first]
         */
        same(what, who, first = 0){
            const last = (at === 0 ? size : at) - 1;
            return made > 0 && whats[last] === what && whos[last] === who
                && numbers[NUMBERS * last] === first;
        },
        /**
         * The notes as text, the oldest first.
         * @param {(what: string, who: string, first: number, second: number, third: number,
         *     fourth: number) => string} say
         */
        read(say){
            return Array.from({ length: made }, (_, index)=>{
                const slot = (at - made + index + size) % size;
                const from = NUMBERS * slot;
                return say(whats[slot], whos[slot], numbers[from], numbers[from + 1],
                    numbers[from + 2], numbers[from + 3]);
            });
        },
    };
}
