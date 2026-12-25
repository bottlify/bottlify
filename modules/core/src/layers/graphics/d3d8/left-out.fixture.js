/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The programs that show whether the side that records still has all it needs where it leaves
 * calls to its twin (`leftOut`): every call left out before every call that is made. What the
 * two reach is one state or another, as the call left out chose it, so a made call that leans
 * on one left out, or state left out that nothing else keeps, shows in what the side holds.
 */

/**
 * @template Call
 * @param {Record<string, import('./commands.js').CommandEntry>} table
 * @param {Record<string, readonly Call[][]>} ways  for each call of the table the ways it is
 *     made, each a few calls together where one needs others, none of them an error
 * @returns {Generator<{ left: string, made: string, rounds: Call[][] }>}  `rounds`: played one
 *     after another, the state held against a side that made every call after each. The first
 *     three are new to the routines, the same three again are not. None begins with the way
 *     the one before it ended with, where the call has three, so that what a round leaves out
 *     is not there already
 */
export function* leftBeforeMade(table, ways){
    const names = Object.keys(table);
    const left = names.filter(name=>table[name].knownFrom !== undefined);
    const made = names.filter(name=>table[name].knownFrom === undefined);
    for (const [i, one] of left.entries())
    {
        for (const [j, other] of made.entries())
        {
            const [a, b] = [ways[one], ways[other]];
            // A call of many ways - a target each, it may be - is met in each of them.
            for (let at = i + j; at < i + j + (a.length > 3 ? a.length : 1); at++)
            {
                const [first, next, last] = [0, 1, 2].map(k=>a[(at + k) % a.length]);
                const [here, there] = [0, 1].map(k=>b[(at + k) % b.length]);
                const rounds = [[...first, ...here, ...next], [...last, ...there, ...first],
                    [...next, ...here, ...last]];
                yield { left: one, made: other, rounds: [...rounds, ...rounds] };
            }
        }
    }
}
