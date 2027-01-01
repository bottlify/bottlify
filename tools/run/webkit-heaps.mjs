#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The JavaScript heaps of a running WebKit tab, one a worker, and what is alive in each by
 * class: read from the tab's own pages (/proc/PID/mem, Linux), so nothing is asked of the
 * engine, no switch is set and the run is not changed. A heap's 16 KB blocks each name their
 * machine; an object's class is its structure's, by the engine's debug symbols.
 *
 *     node tools/run/webkit-heaps.mjs --pid N [--symbols FILE.debug] [--top 12]
 *
 * `--symbols` is the .debug file of this very libjavascriptcoregtk; without it blocks are
 * counted and classes are not. Written for the 2.52 series' block header: another that lays
 * it out otherwise finds no heap, which is said and is an error.
 */

import { execFileSync } from 'node:child_process';
import { closeSync, openSync, readFileSync, readSync } from 'node:fs';
import { endianness } from 'node:os';
import { isMain, number, option } from '../lib/common.mjs';

const PAGE = 4096;
const BLOCK = 16384;
/** The bytes of a block's handle. */
const HANDLE = 96;
const MB = 1048576;
const ATOMS = BLOCK / 16;
/** Where in a structure its class is named. */
const CLASS_AT = 80;
/** The first atom past a block's header. */
const FIRST_ATOM = 18;
/** A heap's full collections so far, which each block repeats: more is no block's header. */
const MOST_FULLS = 2 ** 20;
const [MARKS, FRESH] = [5, 21];

/**
 * `pages`: of its four, those there.
 *
 * @typedef {{ words: Uint32Array, pages: number, address?: number }} Block
 */

const high = (/** @type {Uint32Array} */ words, /** @type {number} */ at)=>words[at * 2 + 1];
const quad = (/** @type {Uint32Array} */ words, /** @type {number} */ at)=>
    words[at * 2 + 1] * 2 ** 32 + words[at * 2];
const mapped = (/** @type {number} */ value)=>value > 0x550000000000 && value < 0x7fffffffffff;

/**
 * The machine a block is of, or null where the 16 KB are no block. Its count of marks begins at
 * less than none, down to a thousand of the smallest cells; the full collection that last marked
 * it is none for a block made since, and those are most of a heap that is let grow.
 *
 * @param {Uint32Array} words
 * @returns {number | null}
 */
export function machineOf(words){
    const [handle, machine] = [quad(words, 0), quad(words, 1)];
    const cycle = words[8];
    return mapped(handle) && mapped(machine) && machine % 16 === 0
        && high(words, 3) >>> 26 === 0x3f && cycle < MOST_FULLS ? machine : null;
}

/** The atoms a block's bitmap from word `from` has set. */
const atomsSet = (/** @type {Uint32Array} */ words, /** @type {number} */ from)=>{
    const set = [];
    for (let atom = 0; atom < ATOMS; atom++)
    {
        if (words[from * 2 + (atom >> 5)] >>> (atom & 31) & 1)
        {
            set.push(atom);
        }
    }
    return set;
};

/**
 * A machine's heap: its blocks, the bytes of them that are resident, and by class the cells
 * alive and those the last collection did not mark. A cell is alive where the last collection
 * marked it or it is new since; `fields` are cells alive with no structure of their own, the
 * arrays and properties of others.
 *
 * @param {Block[]} blocks @param {Map<number, string>} classes  by a structure's 32-bit id
 */
export function heapOf(blocks, classes){
    const cycle = blocks.reduce((most, { words })=>Math.max(most, words[8]), 0);
    /** @type {Map<string, { bytes: number, count: number, left: number }>} */
    const byClass = new Map();
    let [resident, fields, untold] = [0, 0, 0];
    for (const { words, pages } of blocks)
    {
        resident += pages * PAGE;
        const alive = new Set([...words[8] === cycle ? atomsSet(words, MARKS) : [],
            ...atomsSet(words, FRESH)]);
        const starts = new Set(alive);
        for (let atom = FIRST_ATOM; atom < ATOMS; atom++)
        {
            if (classes.has(words[atom * 4]))
            {
                starts.add(atom);
            }
        }
        const size = cellAtoms([...starts].sort((a, b)=>a - b));
        if (size === null)
        {
            untold += BLOCK;
            continue;
        }
        for (const atom of starts)
        {
            const name = classes.get(words[atom * 4]);
            if (name === undefined)
            {
                fields += size * 16;
                continue;
            }
            const row = byClass.get(name) ?? { bytes: 0, count: 0, left: 0 };
            byClass.set(name, row);
            if (alive.has(atom))
            {
                row.bytes += size * 16;
                row.count++;
            }
            else row.left += size * 16;
        }
    }
    return { blocks: blocks.length, resident, fields, untold, byClass };
}

/**
 * The atoms a cell of a block takes: the least step between cells met more than by chance.
 * Null where fewer than two are known.
 *
 * @param {number[]} starts
 */
export function cellAtoms(starts){
    /** @type {Map<number, number>} */
    const steps = new Map();
    for (let i = 1; i < starts.length; i++)
    {
        const step = starts[i] - starts[i - 1];
        steps.set(step, (steps.get(step) ?? 0) + 1);
    }
    const often = [...steps].filter(([, count])=>count >= Math.max(1, 0.08 * starts.length));
    return often.length === 0 ? null : Math.min(...often.map(([step])=>step));
}

/**
 * The structures among a process's pages: a structure names its class at `CLASS_AT`, and a
 * cell names its structure by the low 32 bits of its address.
 *
 * @param {Iterable<[number, Uint32Array]>} pages  each page's address and words
 * @param {Map<number, string>} infos  a class's address and name
 */
export function structuresOf(pages, infos){
    /** @type {Map<number, string>} */
    const classes = new Map();
    for (const [address, words] of pages)
    {
        for (let at = 0; at < PAGE / 8; at++)
        {
            const name = words[at * 2 + 1] === 0 ? undefined : infos.get(quad(words, at));
            const structure = address + at * 8 - CLASS_AT;
            if (name !== undefined && structure % 16 === 0)
            {
                classes.set(structure % 2 ** 32, name);
            }
        }
    }
    return classes;
}

/**
 * Where each class of the engine is, from `nm -C` of its symbols.
 *
 * @param {string} symbols @param {number} base  where the library is mapped
 */
export function classesIn(symbols, base){
    /** @type {Map<number, string>} */
    const infos = new Map();
    for (const [, at, name] of symbols.matchAll(/^([0-9a-f]+) \w (.+)::s_info$/gm))
    {
        infos.set(base + parseInt(at, 16), name.replace(/^JSC::/, ''));
    }
    return infos;
}

/**
 * The resident pages of a process that no file backs, by address.
 *
 * @param {number} pid
 */
export function readProcess(pid){
    /** @type {Map<number, Uint32Array>} */
    const pages = new Map();
    let library = 0;
    const [memory, present] = [openSync(`/proc/${pid}/mem`, 'r'),
        openSync(`/proc/${pid}/pagemap`, 'r')];
    for (const line of readFileSync(`/proc/${pid}/maps`, 'utf8').split('\n'))
    {
        const row = /^([0-9a-f]+)-([0-9a-f]+) (\S+) \S+ \S+ \d+\s*(.*)$/.exec(line);
        if (row === null)
        {
            continue;
        }
        const [from, to] = [parseInt(row[1], 16), parseInt(row[2], 16)];
        if (library === 0 && row[4].includes('libjavascriptcoregtk'))
        {
            library = from;
        }
        if (row[4] !== '' && row[4] !== '[heap]' || !row[3].startsWith('rw'))
        {
            continue;
        }
        const flags = Buffer.alloc(Math.min((to - from) / PAGE, 1 << 16) * 8);
        for (let at = from; at < to; at += flags.length / 8 * PAGE)
        {
            const read = readSync(present, flags, 0, flags.length, at / PAGE * 8);
            for (let i = 0; i < read / 8 && at + i * PAGE < to; i++)
            {
                if (flags[i * 8 + 7] & 0x80)
                {
                    const words = new Uint32Array(PAGE / 4);
                    readSync(memory, words, 0, PAGE, at + i * PAGE);
                    pages.set(at + i * PAGE, words);
                }
            }
        }
    }
    closeSync(memory);
    closeSync(present);
    return { pages, library };
}

/**
 * Whether a block's handle names it back. A block given to the allocator keeps its bytes till
 * another takes them, its handle does not.
 *
 * @param {Map<number, Uint32Array>} pages @param {number} handle @param {number} block
 */
function isHeld(pages, handle, block){
    for (let at = handle; at < handle + HANDLE; at += 8)
    {
        const words = pages.get(Math.floor(at / PAGE) * PAGE);
        if (words !== undefined && quad(words, at % PAGE / 8) === block)
        {
            return true;
        }
    }
    return false;
}

/**
 * The blocks among a process's pages, by machine.
 *
 * @param {Map<number, Uint32Array>} pages
 */
export function blocksIn(pages){
    /** @type {Map<number, Block[]>} */
    const machines = new Map();
    for (const [address, first] of pages)
    {
        const machine = address % BLOCK === 0 ? machineOf(first) : null;
        if (machine === null || !isHeld(pages, quad(first, 0), address))
        {
            continue;
        }
        const words = new Uint32Array(BLOCK / 4);
        let there = 0;
        for (let page = 0; page < BLOCK / PAGE; page++)
        {
            const own = pages.get(address + page * PAGE);
            if (own !== undefined)
            {
                words.set(own, page * PAGE / 4);
                there++;
            }
        }
        machines.set(machine, [...machines.get(machine) ?? [], { words, pages: there, address }]);
    }
    return machines;
}

function main(){
    const args = process.argv.slice(2);
    const pid = number(args, '--pid', 0);
    if (!pid || process.platform !== 'linux' || endianness() !== 'LE')
    {
        throw new Error('--pid of a WebKit tab on this Linux machine is needed');
    }
    const { pages, library } = readProcess(pid);
    const machines = [...blocksIn(pages)].sort((a, b)=>b[1].length - a[1].length);
    if (machines.length === 0)
    {
        throw new Error(`process ${pid} has no heap block this reads`);
    }
    const symbols = option(args, '--symbols');
    const classes = symbols === undefined ? new Map() : structuresOf(pages, classesIn(
        execFileSync('nm', ['-C', symbols], { encoding: 'utf8', maxBuffer: 1 << 28 }), library));
    if (symbols !== undefined && classes.size === 0)
    {
        throw new Error(`${symbols} names no class of process ${pid}: not its build's symbols`);
    }
    const mb = (/** @type {number} */ bytes)=>(bytes / MB).toFixed(1).padStart(6);
    for (const [machine, blocks] of machines)
    {
        const heap = heapOf(blocks, classes);
        const rows = [...heap.byClass].sort((a, b)=>b[1].bytes - a[1].bytes);
        const sum = (/** @type {'bytes' | 'left'} */ key)=>
            rows.reduce((all, [, row])=>all + row[key], 0);
        console.log(`heap ${machine.toString(16)}  ${heap.blocks} blocks, ${mb(heap.resident)
            .trim()} MB resident` + (classes.size === 0 ? '; classes not measured (--symbols)'
            : `; alive: objects ${mb(sum('bytes')).trim()}, their fields ${mb(heap.fields).trim()}`
                + `; not marked: objects ${mb(sum('left')).trim()}; blocks with nothing told `
                + mb(heap.untold).trim()));
        for (const [name, row] of rows.slice(0, number(args, '--top', 12)))
        {
            console.log(`${mb(row.bytes)} MB ${String(row.count).padStart(7)}  ${name}`);
        }
    }
}

if (isMain(import.meta.url))
{
    try
    {
        main();
    }
    catch (e){
        console.error(`not measured: ${/** @type {Error} */ (e).message}`);
        process.exitCode = 1;
    }
}
