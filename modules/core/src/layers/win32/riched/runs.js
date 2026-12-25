/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What stretches of a text carry: a list of runs, each a value and how many characters have it.
 * A list is never changed but made anew, so that an undo keeps the one it goes back to. The last
 * run has no end: it carries the last paragraph's end, which the text does not hold, and what is
 * typed after it.
 */

/**
 * @template T
 * @typedef {readonly { readonly length: number, readonly value: T }[]} Runs
 */

/** One value for a whole text. @template T @param {T} value @returns {Runs<T>} */
export const wholeRun = value=>[{ length: Infinity, value }];

/** Runs one after another, neighbours of one value made one. @template T @param {Runs<T>} runs */
const joined = runs=>{
    /** @type {{ length: number, value: T }[]} */
    const made = [];
    for (const { length, value } of runs)
    {
        const last = made[made.length - 1];
        if (last?.value === value)
        {
            last.length += length;
        }
        else if (length > 0)
        {
            made.push({ length, value });
        }
    }
    return made;
};

/**
 * The runs of the characters from one to another.
 *
 * @template T @param {Runs<T>} runs @param {number} from @param {number} to
 * @returns {Runs<T>}
 */
export const between = (runs, from, to)=>{
    /** @type {{ length: number, value: T }[]} */
    const found = [];
    let start = 0;
    for (const { length, value } of runs)
    {
        const end = start + length;
        const taken = Math.min(end, to) - Math.max(start, from);
        if (taken > 0)
        {
            found.push({ length: taken, value });
        }
        start = end;
    }
    return found;
};

/** The value of the character at a place. @template T @param {Runs<T>} runs @param {number} at */
export const valueAt = (runs, at)=>between(runs, at, at + 1)[0].value;

/**
 * The runs once the characters from one to another gave way to `length` of a value.
 *
 * @template T @param {Runs<T>} runs @param {number} from @param {number} to
 * @param {number} length @param {T} value @returns {Runs<T>}
 */
export const replaced = (runs, from, to, length, value)=>joined([...between(runs, 0, from),
    { length, value }, ...between(runs, to, Infinity)]);

/**
 * The runs with the value of each character from one to another made by `change`, asked once of
 * each value there is.
 *
 * @template T @param {Runs<T>} runs @param {number} from @param {number} to
 * @param {(value: T) => T} change @returns {Runs<T>}
 */
export const changed = (runs, from, to, change)=>{
    /** @type {Map<T, T>} */
    const known = new Map();
    const within = between(runs, from, to).map(({ length, value })=>{
        if (!known.has(value))
        {
            known.set(value, change(value));
        }
        return { length, value: /** @type {T} */ (known.get(value)) };
    });
    return joined([...between(runs, 0, from), ...within, ...between(runs, to, Infinity)]);
};
