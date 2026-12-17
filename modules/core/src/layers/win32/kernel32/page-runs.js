/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A value per page of a reservation, kept as runs: sorted, apart, and a run
 * merged with a neighbour that touches it and holds the same value. What a
 * reservation's pages were given (VirtualAlloc's commit, VirtualProtect) is
 * a few runs however large the reservation; kept page by page, a collector
 * that commits a gigabyte again and again paid a million writes a call (a
 * .NET world generator at 55 ms a VirtualAlloc), where Windows pays nothing.
 */

/**
 * @template T
 * @typedef {{ from: number, to: number, value: T }} PageRun  `[from, to)`, addresses
 */

/**
 * @template {{ from: number, to: number }} R
 * @param {R[]} runs @param {number} address
 */
export function firstEndingAfter(runs, address){
    let low = 0;
    let high = runs.length;
    while (low < high)
    {
        const middle = (low + high) >>> 1;
        if (runs[middle].to <= address)
        {
            low = middle + 1;
        }
        else
        {
            high = middle;
        }
    }
    return low;
}

/**
 * Replace a range in a sorted list owned by the caller.
 * @template {{ from: number, to: number }} R
 * @template T
 * @param {R[]} runs @param {number} from @param {number} to
 * @param {T | undefined} value @param {(run: R) => T} read
 * @param {(start: number, end: number, value: T) => R} make
 */
export function putPageRun(runs, from, to, value, read, make){
    if (to <= from)
    {
        return;
    }
    let first = firstEndingAfter(runs, from);
    const start = runs[first];
    if (start && start.from <= from && start.to >= to && read(start) === value)
    {
        return;
    }
    let after = first;
    while (after < runs.length && runs[after].from < to)
    {
        after++;
    }
    const last = runs[after - 1];
    let right;
    if (start && start.from < from)
    {
        if (start.to > to)
        {
            right = make(to, start.to, read(start));
        }
        start.to = from;
        first++;
    }
    if (!right && last && last.to > to)
    {
        last.from = to;
        after--;
    }
    if (value !== undefined)
    {
        const left = runs[first - 1];
        if (left && left.to === from && read(left) === value)
        {
            from = left.from;
            first--;
        }
        const next = runs[after];
        if (next && next.from === to && read(next) === value)
        {
            to = next.to;
            after++;
        }
    }
    // Move the untouched tail once. No temporary arrays, even when a large
    // range replaces many small ones.
    const count = (value === undefined ? 0 : 1) + (right ? 1 : 0);
    const delta = first + count - after;
    const length = runs.length;
    if (delta > 0)
    {
        runs.length += delta;
    }
    if (delta !== 0 && after < length)
    {
        runs.copyWithin(first + count, after, length);
    }
    if (delta < 0)
    {
        runs.length += delta;
    }
    if (value !== undefined)
    {
        runs[first++] = make(from, to, value);
    }
    if (right)
    {
        runs[first] = right;
    }
}

/** @template T @param {PageRun<T>} run */
const valueOfRun = run=>run.value;

/** @template T @param {number} from @param {number} to @param {T} value */
const makeRun = (from, to, value)=>({ from, to, value });

/** @template T */
class PageRuns {
    /** @type {PageRun<T>[]} */
    #runs;

    /** @param {PageRun<T>[]} [runs] */
    constructor(runs = []){
        this.#runs = runs;
    }

    /** @param {number} from @param {number} to @param {T} value */
    set(from, to, value){
        putPageRun(this.#runs, from, to, value, valueOfRun, makeRun);
    }

    /** @param {number} from @param {number} to */
    clear(from, to){
        putPageRun(this.#runs, from, to, undefined, valueOfRun, makeRun);
    }

    /** @param {number} address @returns {T | undefined} */
    get(address){
        const run = this.#runs[firstEndingAfter(this.#runs, address)];
        return run && run.from <= address ? run.value : undefined;
    }

    /**
     * Where the stretch from address with the same effective value ends.
     *
     * @param {number} address @param {number} limit @param {T} fallback
     */
    extent(address, limit, fallback){
        let index = firstEndingAfter(this.#runs, address);
        const first = this.#runs[index];
        const value = first && first.from <= address ? first.value : fallback;
        let at = address;
        while (at < limit)
        {
            const run = this.#runs[index];
            if (run && run.from <= at)
            {
                if (run.value !== value)
                {
                    return at;
                }
                at = run.to;
                index++;
            }
            else
            {
                if (fallback !== value)
                {
                    return at;
                }
                at = run ? run.from : limit;
            }
        }
        return Math.min(at, limit);
    }

    /** @param {number} from @param {number} to @returns {PageRun<T>[]} */
    within(from, to){
        /** @type {PageRun<T>[]} */
        const result = [];
        if (to > from)
        {
            for (let i = firstEndingAfter(this.#runs, from); i < this.size; i++)
            {
                const run = this.#runs[i];
                if (run.from >= to)
                {
                    break;
                }
                result.push(makeRun(Math.max(run.from, from), Math.min(run.to, to), run.value));
            }
        }
        return result;
    }

    /** @param {number} from @param {number} to @returns {PageRuns<T>} */
    cut(from, to){
        return new PageRuns(this.within(from, to));
    }

    /**
     * Visit clipped runs synchronously, without retaining them.
     *
     * @param {number} from @param {number} to
     * @param {(start: number, end: number, value: T) => void} visit
     */
    visit(from, to, visit){
        if (to <= from)
        {
            return;
        }
        for (let i = firstEndingAfter(this.#runs, from); i < this.size; i++)
        {
            const run = this.#runs[i];
            if (run.from >= to)
            {
                break;
            }
            visit(Math.max(run.from, from), Math.min(run.to, to), run.value);
        }
    }

    get size(){
        return this.#runs.length;
    }
}

/** @template T @returns {PageRuns<T>} */
export function createPageRuns(){
    return new PageRuns();
}
