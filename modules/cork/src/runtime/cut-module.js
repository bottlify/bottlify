/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Regions cut out of a batch's module, for an executor that wants a few of a stored batch:
 * their functions as they were emitted, in a module of their own. What it rests on is the order
 * a batch is written in (`emitBatch`): the functions its regions share, then each region's own,
 * its copies' right after it, and a region calls those alone (`cut-module.test.js`).
 */

import { Bytes, CODE, ELEMENTS, EXPORTS, FUNCTION, FUNCTIONS, HINTS, IMPORTS, TYPES, exportsAt,
    importedAt, isRegion, sectionsOf } from './module-bytes.js';

/** What stands where a function was left out: unreachable, with no locals. */
const STUB = Uint8Array.of(3, 0, 0x00, 0x0b);

/** @param {number} value @returns {number[]} */
function leb(value){
    const bytes = [];
    for (let left = value; ; left = Math.floor(left / 128))
    {
        bytes.push(left % 128 + (left >= 128 ? 128 : 0));
        if (left < 128)
        {
            return bytes;
        }
    }
}

/** @param {(ArrayLike<number>)[]} parts */
function joined(parts){
    const bytes = new Uint8Array(parts.reduce((sum, part)=>sum + part.length, 0));
    let at = 0;
    for (const part of parts)
    {
        bytes.set(part, at);
        at += part.length;
    }
    return bytes;
}

/**
 * Which function goes where: `from[k]` is the one at index k, null for a stub. A region without
 * copies calls the shared functions alone, whose indices stay, so it goes to the first free
 * place; one with copies stays where it was, and what is before it is filled. A module whose
 * shared functions name every region's (`arms`, a placed one's transfer) keeps every place.
 *
 * @param {number[]} starts  each region's function @param {number} imported
 * @param {number} end  past the last function @param {(at: number) => boolean} wanted
 * @param {boolean} placed
 */
function placesOf(starts, imported, end, wanted, placed){
    const [first] = starts;
    /** @type {(number | null)[]} */
    const from = Array.from({ length: first }, (_, i)=>i);
    const loose = [];
    for (let i = 0; i < starts.length; i++)
    {
        const next = starts[i + 1] ?? end;
        if (!wanted(starts[i]))
        {
            continue;
        }
        if (!placed && next === starts[i] + 1)
        {
            loose.push(starts[i]);
            continue;
        }
        for (let at = starts[i]; at < next; at++)
        {
            from[at] = at;
        }
    }
    from.length = placed ? end : from.length;
    for (let at = first; at < from.length || loose.length > 0; at++)
    {
        from[at] ??= loose.shift() ?? null;
    }
    return from;
}

/**
 * The regions `names` of a batch's module as a module of their own, under the names they had.
 *
 * @param {Uint8Array} wasm  the batch's @param {Set<string>} names  the exports wanted
 * @returns {Uint8Array | null}  null for a module this cannot cut
 */
export function cutModule(wasm, names){
    const sections = sectionsOf(wasm);
    const at = (/** @type {number} */ id)=>sections.find(one=>one.id === id);
    const [imports, functions, exported, code] = [IMPORTS, FUNCTIONS, EXPORTS, CODE].map(at);
    const elements = at(ELEMENTS);
    if (!functions || !exported || !code || at(TYPES) === undefined
        || elements !== undefined && wasm[elements.from] !== 0)
    {
        return null;
    }
    const imported = imports === undefined ? 0 : importedAt(wasm, imports.from);
    const all = exportsAt(wasm, exported.from);
    const regions = all.filter(one=>one.kind === FUNCTION && isRegion(one.name));
    const wanted = new Set(regions.filter(one=>names.has(one.name)).map(one=>one.index));
    if (wanted.size !== names.size)
    {
        return null;
    }
    const typed = new Bytes(wasm, functions.from);
    const types = Array.from({ length: typed.number() }, ()=>typed.number());
    const written = new Bytes(wasm, code.from);
    const bodies = Array.from({ length: written.number() }, ()=>{
        const start = written.at;
        written.skip();
        return wasm.subarray(start, written.at);
    });
    const from = placesOf(regions.map(one=>one.index).sort((a, b)=>a - b), imported,
        imported + bodies.length, index=>wanted.has(index),
        all.some(one=>one.name === 'arms'));
    /** Where each function kept went. @type {Map<number, number>} */
    const places = new Map();
    from.forEach((index, place)=>index !== null && places.set(index, place));
    const own = from.slice(imported);

    /** @param {number} id @param {ArrayLike<number>[]} parts */
    const section = (id, parts)=>[[id, ...leb(parts.reduce((sum, part)=>sum + part.length, 0))],
        ...parts];
    /**
     * A custom section's entries of the functions kept, by where each went.
     * @param {Bytes} bytes  at how many there are @param {() => void} pass  past one's contents
     */
    const moved = (bytes, pass)=>{
        const entries = [];
        for (let count = bytes.number(); count > 0; count--)
        {
            const place = places.get(bytes.number());
            const start = bytes.at;
            pass();
            if (place !== undefined)
            {
                entries.push({ place, bytes: wasm.subarray(start, bytes.at) });
            }
        }
        entries.sort((a, b)=>a.place - b.place);
        return [leb(entries.length), ...entries.flatMap(one=>[leb(one.place), one.bytes])];
    };
    return joined([wasm.subarray(0, 8), ...sections.flatMap(({ id, start, from: inside, end })=>{
        if (id === FUNCTIONS)
        {
            return section(id, [leb(own.length), ...own.map((index, i)=>
                leb(types[(index ?? i + imported) - imported]))]);
        }
        if (id === EXPORTS)
        {
            const kept = all.filter(one=>one.kind !== FUNCTION || places.has(one.index));
            return section(id, [leb(kept.length), ...kept.flatMap(one=>(one.kind === FUNCTION
                ? [wasm.subarray(one.start, one.end - leb(one.index).length),
                    leb(/** @type {number} */ (places.get(one.index)))]
                : [wasm.subarray(one.start, one.end)]))]);
        }
        if (id === CODE)
        {
            return section(id, [leb(own.length),
                ...own.map(index=>(index === null ? STUB : bodies[index - imported]))]);
        }
        if (id !== 0)
        {
            return [wasm.subarray(start, end)];
        }
        const bytes = new Bytes(wasm, inside);
        const name = bytes.text();
        const title = wasm.subarray(inside, bytes.at);
        if (name === HINTS)
        {
            return section(id, [title, ...moved(bytes, ()=>{
                for (let count = bytes.number(); count > 0; count--)
                {
                    bytes.number();
                    bytes.skip();
                }
            })]);
        }
        if (name === 'name' && wasm[bytes.at] === 1)
        {
            // The functions' names: the one part a batch writes.
            bytes.at++;
            bytes.number();
            return section(id, [title, ...section(1, moved(bytes, ()=>bytes.skip()))]);
        }
        return [];
    })]);
}

/**
 * A stored batch's regions cut out for a step, null where the cuts have cost what the batch
 * would. Nobody can tell at the first whether the run wants a few regions or all by steps; so
 * it costs twice the better at most.
 * @param {Uint8Array} module @param {Set<string>} names  the exports wanted
 * @param {number} spent  bytes, on the cuts before this one and on a module of its own
 */
export function cutWorth(module, names, spent){
    const cut = spent >= module.length ? null : cutModule(module, names);
    return cut !== null && spent + cut.length < module.length ? cut : null;
}

/** What a step took of a stored batch: a module's bytes, or what makes one (`Compiling`), and
 * its instance once its first region is published. A cut is known by no key, as its batch's
 * names a module with every region of it. */
export class Cut {
    /** @param {Uint8Array | import('./state.js').Compiling} bytes */
    constructor(bytes){
        this.bytes = bytes;
        /** The batch's key where it turned out to be the whole batch. @type {string | undefined} */
        this.key = undefined;
        /** The batch it is of and the names of its regions there, by which another executor of the
         * process asks for it (`takeCompiled`). @type {{ key: string, names: string[] } | null} */
        this.of = null;
        /** @type {WebAssembly.Instance | null} */
        this.instance = null;
    }
}
