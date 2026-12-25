/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** How many steps forward without a jump make a reader one that goes on. */
const STEPS_FORWARD = 2;
/** How many reads elsewhere since its last step leave a reader behind: one of three files read in
 * turns sees two as they begin. */
const JUMPS_AWAY = 3;

/** @typedef {(blocks: { index: number, offset: number, packed: number }[],
 *     left: AbortSignal) => void} Ask  `left` aborts as their reader is left behind */

/**
 * `absent`: neither here nor on its way; `lastOf`: the last block of its file; `depth`: how much
 * to have ahead of a reader, packed; `most`: ahead of all of them together, unpacked, at most.
 *
 * @typedef {{ block: (index: number) => { offset: number, packed: number, length: number },
 *     absent: (index: number) => boolean, lastOf: (index: number) => number,
 *     depth: () => number, most: number, ask: Ask }} ReadersDeps
 */

/**
 * Asks for the blocks a forward reader comes to next while the program works on those it has.
 * Those ahead of it, here or on their way, are kept between half of `depth` and all of it, and
 * end where its file does. For a reader that jumps nothing is asked, and what was on its way
 * for one left behind is cancelled. Where memory is short, blocks ahead put one another out: one
 * gone before its reader comes halves what may be ahead, and steps that find theirs give it back.
 *
 * @param {ReadersDeps} deps
 */
export function createForwardReaders({ block, absent, lastOf, depth, most, ask }){
    /**
     * Each reader's last block, how far what was brought for it goes and what of it was asked
     * ahead, how far it is taken as here (`brought`), the bytes between unpacked, its steps,
     * and the reads elsewhere since the last.
     *
     * @typedef {{ at: number, end: number, asked: number, brought: number, ahead: number,
     *     steps: number, jumps: number, left: AbortController }} Reader
     * @type {Reader[]}
     */
    const readers = [];
    /** How much may lie ahead of all of them now, by what became of it: `most` at the most. */
    let allowed = most;

    /** @param {Reader} reader */
    const goOn = reader=>{
        let others = 0;
        for (let i = 0; i < readers.length; i++)
        {
            others += readers[i] === reader ? 0 : readers[i].ahead;
        }
        const wanted = depth();
        const last = lastOf(reader.at);
        // Unpacked, what is ahead takes memory; packed, the line.
        let ahead = 0;
        let carried = 0;
        let unasked = 0;
        let end = reader.at;
        for (; end < last; end++)
        {
            const { packed, length } = block(end + 1);
            if (carried + packed > wanted || others + ahead + length > allowed)
            {
                break;
            }
            ahead += length;
            carried += packed;
            unasked += end + 1 > reader.brought ? packed : 0;
        }
        reader.ahead = ahead;
        // Not a block at a time: a request costs a round trip of its own. What was brought is
        // taken as here till the reader finds one gone: a look at each, at each step, is not free.
        if (unasked > 0 && (unasked >= carried / 2 || end === last))
        {
            reader.brought = end;
            askTo(reader, end);
        }
    };
    /** Those of the blocks between a reader and `end` that are not here asked for.
     * @param {Reader} reader @param {number} end */
    const askTo = (reader, end)=>{
        const blocks = [];
        for (let index = reader.at + 1; index <= end; index++)
        {
            if (absent(index))
            {
                const { offset, packed } = block(index);
                blocks.push({ index, offset, packed });
            }
        }
        if (blocks.length > 0)
        {
            reader.end = end;
            reader.asked = end;
            ask(blocks, reader.left.signal);
        }
    };

    /** A read where no reader was to come: those it leaves behind are followed no more. */
    const jumped = ()=>{
        for (let at = readers.length - 1; at >= 0; at--)
        {
            if (++readers[at].jumps >= JUMPS_AWAY)
            {
                readers.splice(at, 1)[0].left.abort();
            }
        }
    };

    /** Who comes to a block, a read of a file asking at each. @param {number} index */
    const readerAt = index=>{
        for (let i = 0; i < readers.length; i++)
        {
            const one = readers[i];
            if (index >= one.at && index <= one.end + 1)
            {
                return one;
            }
        }
        return undefined;
    };

    return {
        /**
         * The program read of block `index`; `missed`, it was not there, and what is brought
         * for it goes to `end`.
         *
         * @param {number} index @param {{ missed?: boolean, end?: number }} [how]
         */
        read(index, how){
            const missed = how?.missed === true;
            const end = how?.end ?? index;
            const reader = readerAt(index);
            if (reader === undefined)
            {
                jumped();
                readers.push({ at: index, end, asked: -1, brought: end, ahead: 0, steps: 0,
                    jumps: 0, left: new AbortController() });
                return;
            }
            const moved = index > reader.at;
            if (missed && index <= reader.asked)
            {
                allowed = allowed >>> 1;
                reader.asked = -1;
            }
            else if (moved && !missed)
            {
                allowed = Math.min(most, allowed + (block(index).length >>> 3));
            }
            if (missed)
            {
                // Gone, or never brought: what lies past what now comes is asked for anew.
                reader.brought = end;
            }
            reader.at = index;
            reader.end = Math.max(reader.end, end);
            reader.jumps = 0;
            if (moved && ++reader.steps >= STEPS_FORWARD)
            {
                goOn(reader);
            }
        },
    };
}
