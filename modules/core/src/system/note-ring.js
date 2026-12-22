/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * note-ring — the last few things that happened, for a report to read: what a thread did,
 * where one was resumed. A note is two names already there and two numbers, kept as they
 * are and written over in turn; the text is made when a report asks. Texts made as things
 * happened were garbage at every turn, for reports few runs ever ask for.
 */

/** @param {number} size  how many are kept */
export function noteRing(size){
    /** @type {string[]} */
    const whats = new Array(size).fill('');
    /** @type {string[]} */
    const whos = new Array(size).fill('');
    /** Two a note: an address may be past what a small integer holds. */
    const numbers = new Float64Array(2 * size);
    /** Where the next note goes, and how many were made, up to the ring's size. */
    let at = 0;
    let made = 0;
    return {
        /** @param {string} what @param {string} who @param {number} [first] @param {number} [second] */
        note(what, who, first = 0, second = 0){
            whats[at] = what;
            whos[at] = who;
            numbers[2 * at] = first;
            numbers[2 * at + 1] = second;
            at = at + 1 === size ? 0 : at + 1;
            made = made < size ? made + 1 : size;
        },
        /**
         * Whether the last note was this one.
         * @param {string} what @param {string} who @param {number} [first] @param {number} [second]
         */
        same(what, who, first = 0, second = 0){
            const last = (at === 0 ? size : at) - 1;
            return made > 0 && whats[last] === what && whos[last] === who
                && numbers[2 * last] === first && numbers[2 * last + 1] === second;
        },
        /**
         * The notes as text, the oldest first.
         * @param {(what: string, who: string, first: number, second: number) => string} say
         */
        read(say){
            return Array.from({ length: made }, (_, index)=>{
                const slot = (at - made + index + size) % size;
                return say(whats[slot], whos[slot], numbers[2 * slot], numbers[2 * slot + 1]);
            });
        },
    };
}
