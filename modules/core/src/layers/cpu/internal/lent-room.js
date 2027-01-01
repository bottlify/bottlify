/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Pages of the run an executor has for a while: a table larger than the one it always has, which
 * is a help and no need (the interpreter's `MANY_RECORDS`). They lie at the far end of the homes a
 * program grows up to, and go back before it is there: a page of the program's off its home costs
 * it its flat code. So they do where pages are wanted that the cache has none to give for.
 *
 * A word of the process's for each executor says where they lie, and whether it is at them: it is
 * in its outermost slice alone. Between slices any executor may give back another's, as one parked
 * or gone would never; the one it was lent to finds it out as its next slice begins.
 */

/** What of the run a program leaves ahead of it where pages are lent, and where they go back. */
const LENT_PAST = 1 / 4, BACK_PAST = 1 / 8;
const PAGE = 0x10000;

/**
 * The run's pages, with the page past the program's part of its homes, 0 where it has none: a word
 * between the keeper and the spaces that Cellar's types leave out.
 * @typedef {import('@bottlify/cellar').Pages & { homesEnd: () => number }} HomePages
 */

/** @param {number} executors */
export const lentRoomBytes = executors=>executors * 4;

/**
 * @param {Object} room
 * @param {Int32Array} room.words  `lentRoomBytes` of the process's own, zeros as it starts
 * @param {number} room.index  this executor's
 * @param {HomePages} room.pages  the run's
 * @param {number} room.length  how many of them
 * @param {{ take: (bytes: number) => boolean, give: (bytes: number) => void }} room.budget  the
 *     machine's memory, as this executor takes of it
 * @param {(page: number, count: number) => void} room.clear  fills them with zeros
 */
export function createLentRoom({ words, index, pages, length, budget, clear }){
    const counts = { lent: 0, back: 0, refused: 0 };
    /** How often it is asked before they are lent again, twice as often each time they went back:
     * a run at its edge is not asked and given back by turns. */
    let rest = 0, rested = 1;
    /** This executor has them, as it knows. */
    let has = false;
    /** The run's pages past the program's part of the homes, as a share of all. */
    const ahead = ()=>{
        const end = pages.homesEnd();
        return end === 0 ? 0 : 1 - end / pages.count;
    };
    const wanted = ()=>ahead() < BACK_PAST || pages.demand() > pages.spare();
    /** @param {number} first */
    const givePages = first=>{
        for (let page = first; page < first + length; page++)
        {
            pages.give(page);
        }
        counts.back++;
    };
    const gone = ()=>{
        has = false;
        rest = rested;
        rested *= 2;
        budget.give(length * PAGE);
    };
    return {
        counts,
        /** Where they lie, asked for in a slice; 0 where the program is near or none are free. */
        take(){
            if (has)
            {
                return (Atomics.load(words, index) >>> 1) * PAGE;
            }
            // As many are left free, for the program's next.
            if (rest > 0 || ahead() < LENT_PAST || pages.free() < 2 * length
                || !budget.take(length * PAGE))
            {
                rest = Math.max(0, rest - 1);
                counts.refused++;
                return 0;
            }
            // Free already: nothing is moved aside or waited for.
            const page = pages.highestRun(length);
            const run = page === null ? null : pages.takeAt(page, length);
            if (run === null)
            {
                budget.give(length * PAGE);
                counts.refused++;
                return 0;
            }
            pages.placed(run.page, length, pages.named('lent'));
            for (const one of run.given)
            {
                clear(one, 1);
            }
            has = true;
            Atomics.store(words, index, run.page * 2 + 1);
            counts.lent++;
            return run.page * PAGE;
        },
        /** The outermost slice begins: whether what was lent is lent no more. */
        begin(){
            if (!has)
            {
                return false;
            }
            const word = Atomics.load(words, index);
            if (word === 0 || Atomics.compareExchange(words, index, word, word | 1) !== word)
            {
                gone();
                return true;
            }
            if (!wanted())
            {
                return false;
            }
            Atomics.store(words, index, 0);
            givePages(word >>> 1);
            gone();
            return true;
        },
        /** And ends. */
        end(){
            has && Atomics.and(words, index, ~1);
        },
        /** The program grows: what executors between their slices have goes back, if it is wanted. */
        grows(){
            if (!wanted())
            {
                return;
            }
            for (let one = 0; one < words.length; one++)
            {
                const word = Atomics.load(words, one);
                if (word !== 0 && (word & 1) === 0
                    && Atomics.compareExchange(words, one, word, 0) === word)
                {
                    givePages(word >>> 1);
                }
            }
        },
        /** An executor is past its last slice, here or on a worker that is gone.
         * @param {number} [one] */
        ended(one = index){
            const word = Atomics.exchange(words, one, 0);
            word !== 0 && givePages(word >>> 1);
            one === index && has && gone();
        },
    };
}
