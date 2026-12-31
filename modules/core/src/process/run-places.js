/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the run's memory holds beside the programs' frames and the cache's bodies: each range
 * placed there, its length and how much of it was ever written. A range nobody touches costs
 * the tab nothing, one a hash spreads over costs it whole, and only the bytes tell them apart.
 */

import { bufferReaching } from '@bottlify/cellar';

const PAGE = 65536;
/** What the system gives a tab at a time: a part of a range is touched by this much. */
const TOUCHED = 4096;
const MIB = 1 << 20;
/** A range this long says where in it the touched bytes lie, a MiB at a time. */
const MAPPED = 4 * MIB;

/**
 * @typedef {{ at: number, bytes: number, by: string, id: number, name?: string, touched: number,
 *     byMib?: number[] }} PlacedRange
 */

/** The bytes of `[at, at + bytes)` in parts holding anything but zeros. @param {ArrayBufferLike} buffer @param {number} at @param {number} bytes */
function touchedIn(buffer, at, bytes){
    const words = new Int32Array(buffer, at, bytes / 4);
    const part = TOUCHED / 4;
    let touched = 0;
    for (let from = 0; from < words.length; from += part)
    {
        let k = from;
        while (k < from + part && words[k] === 0)
        {
            k++;
        }
        touched += k < from + part ? TOUCHED : 0;
    }
    return touched;
}

/**
 * The run's pages by who holds them, and the ranges `taken` or `placed`, the longest first:
 * `touched`, bytes in 4 KiB parts not all zero; `name`, what they were placed as (a process's
 * tables), and `byName` those of each name together. `runs` the places of
 * whole pages, `above` what is no frame's past the memory's low part. Reads all placed.
 *
 * @param {Pick<import('@bottlify/cellar').MemoryHandle, 'memory' | 'pages' | 'figures'>} run
 * @returns {{ free: number, frames: number, cache: number, taken: number, placed: number,
 *     touched: number, runs: number, above: number, length: number, ranges: PlacedRange[],
 *     byName: Record<string, { bytes: number, touched: number, ranges: number }>,
 *     watched?: { given: number, looked: number, found: number } }} */
export function runPlaces({ memory, pages, figures }){
    const { places, pages: pagesNow } = figures();
    const held = { free: 0, frames: 0, cache: 0, taken: 0, placed: 0 };
    let above = 0;
    /** @type {{ at: number, bytes: number, by: string, id: number, name?: string }[]} */
    const ranges = [];
    for (let page = pages.first; page < pages.first + pages.count; page++)
    {
        const { by, id, name } = pages.holderOf(page);
        held[by] += PAGE;
        above += by !== 'free' && by !== 'frames' && page >= pages.homesAt ? PAGE : 0;
        if (by !== 'taken' && by !== 'placed')
        {
            continue;
        }
        const last = ranges.at(-1);
        if (last && last.by === by && last.id === id && last.name === name
            && last.at + last.bytes === page * PAGE)
        {
            last.bytes += PAGE;
        }
        else
        {
            ranges.push({ at: page * PAGE, bytes: PAGE, by, id,
                ...name === undefined ? {} : { name } });
        }
    }
    const placed = ranges.map(range=>{
        const { at, bytes } = range;
        const buffer = bufferReaching(memory, at + bytes);
        const byMib = bytes < MAPPED ? null : Array.from({ length: Math.ceil(bytes / MIB) },
            (_, k)=>touchedIn(buffer, at + k * MIB, Math.min(MIB, bytes - k * MIB)));
        return { ...range, touched: byMib === null ? touchedIn(buffer, at, bytes)
            : byMib.reduce((sum, one)=>sum + one, 0), ...byMib === null ? {} : { byMib } };
    });
    /** @type {Record<string, { bytes: number, touched: number, ranges: number }>} */
    const byName = {};
    for (const { name = 'unnamed', bytes, touched } of placed)
    {
        const own = byName[name] ??= { bytes: 0, touched: 0, ranges: 0 };
        own.bytes += bytes;
        own.touched += touched;
        own.ranges++;
    }
    return { ...held, byName, touched: placed.reduce((sum, one)=>sum + one.touched, 0),
        runs: places.runs, above, length: memory.buffer.byteLength,
        ...pagesNow.watched ? { watched: pagesNow.watched } : {},
        ranges: placed.sort((a, b)=>b.bytes - a.bytes) };
}
