/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every method of an interface called with each address argument in a part of the program's
 * memory of its own, past 4 GiB or in a 32-bit process above 2: which arguments were read,
 * written or looked up whole, and which 4 GiB below, as the bridge hands them to a method by
 * its table (`bridge/internal/vtable.js`).
 */

import { createVtables } from '../../bridge/internal/vtable.js';
import { withPointers } from '../../memory/pointers.fixture.js';
import { stagingRun } from './staging.fixture.js';
import { declarationOf, parametersOf, partsOf } from '../../../system/signature.js';
import { createPublisher } from './com.js';

/** One argument's part of the program's memory, and how many there are. */
const PART = 0x8000;
const PARTS = 16;
/** After them, the program's heap: an object's pointer, and what an answer is allocated in. */
const HEAP = 1 << 20;
/** The process's own memory: what a seam allocates, and what a device's resources lie in. */
const LOW = 2 << 20;

/**
 * A process whose program's memory starts at `base`.
 *
 * @param {4 | 8} pointerSize @param {number} base
 */
export function processAt(pointerSize, base){
    const low = new Uint8Array(LOW);
    const far = new Uint8Array(PART * PARTS + HEAP);
    /** Every address asked of the memory or of the publisher. @type {Set<number>} */
    const seen = new Set();
    let next = 0x10000;
    let farNext = base + PART * PARTS;
    /** @param {number} address @param {number} length */
    const at = (address, length)=>{
        seen.add(address);
        if (address >= base && address + length <= base + far.length)
        {
            return far.subarray(address - base, address - base + length);
        }
        if (address >= 0x1000 && address + length <= LOW)
        {
            return low.subarray(address, address + length);
        }
        throw new RangeError(`no memory at 0x${address.toString(16)}`);
    };
    /** What the seam put its structures together in, given back at the end. @type {Set<number>} */
    const placed = new Set();
    const run = { memory: stagingRun.memory, place: (/** @type {number} */ bytes)=>{
        const place = stagingRun.place(bytes);
        placed.add(place);
        return place;
    }, give: (/** @type {number} */ place)=>{
        placed.delete(place);
        stagingRun.give(place);
    } };
    const access = {
        run,
        readMemory: (/** @type {number} */ address, /** @type {number} */ length)=>
            at(address, length).slice(),
        writeMemory: (/** @type {number} */ address, /** @type {Uint8Array} */ bytes)=>
            at(address, bytes.length).set(bytes),
    };
    const memory = withPointers({ ...access }, pointerSize);
    const allocate = (/** @type {number} */ bytes)=>(next += bytes + 15 & ~15) - (bytes + 15 & ~15);
    /** A block of the program's heap. @param {number} bytes */
    const allocateFar = bytes=>{
        const block = farNext;
        farNext += bytes + 15 & ~15;
        return block;
    };
    /** @type {Map<number, any>} */
    const registered = new Map();
    const vtables = createVtables({
        memory: withPointers({ ...access }, pointerSize),
        register: (name, fn)=>{
            registered.set(registered.size + 1, fn);
            return registered.size;
        },
        heap: { allocate: allocateFar },
        long: ()=>pointerSize === 8,
    });
    const published = createPublisher({
        publishInterface: (object, id)=>vtables.publish(object, id) });
    const publisher = { ...published, objectAt: (/** @type {number} */ pointer)=>{
        seen.add(pointer);
        return published.objectAt(pointer);
    } };
    return {
        base,
        memory,
        publisher,
        /** For an object that is no seam's: published as the engine publishes it. */
        vtables,
        allocate,
        allocateFar,
        far,
        seen,
        end: ()=>placed.forEach(place=>run.give(place)),
        /**
         * A method called as the bridge calls it: an argument its table says is an address
         * whole, any other by its low dword.
         *
         * @param {number} pointer @param {number} slot @param {number[]} args
         */
        call(pointer, slot, args){
            const table = memory.guest.ptr(pointer);
            const fn = registered.get(memory.guest.ptr(table + slot * pointerSize));
            return fn.handler([pointer, ...args].map((value, word)=>(fn.numbers?.[word]
                || (fn.addresses?.includes(word) && value >= 2 ** 32) ? value : value | 0)));
        },
    };
}

/** @typedef {ReturnType<typeof processAt>} WideProcess */

/**
 * @typedef {Object} WideInterface
 * @property {string} name
 * @property {readonly [name: string, words: number, sig?: string][]} slots  after IUnknown's
 * @property {(process: WideProcess) => number | Promise<number>} make
 *     its pointer, in a process just made
 * @property {Record<string, (number | null)[][]>} [given]  What a method is called with where
 *     ones and zeros do not get it to its pointers, a value for each parameter, an address
 *     where null is: some ways each.
 * @property {Record<string, (process: WideProcess, pointer: number,
 *     part: (word: number) => number) => unknown>} [before]  What a method needs done first, and
 *     the memory its arguments are to lie in, by the parameter.
 * @property {readonly string[]} [only]  The methods to call, of those of `slots`.
 */

/** A pointer-sized integer that is no number JavaScript holds exactly: a hash, a double's bits. */
const HASH = 0x7ff8_1234_5678_9abdn;

/**
 * Whether a method cuts a LONG_PTR or a WPARAM it is given to a dword: called with one that only
 * a bigint holds, `>>> 0` and `| 0` throw.
 *
 * @param {number} base @param {string} sig @param {(number | null)[][]} ways
 * @param {WideInterface['make']} make
 * @param {NonNullable<WideInterface['before']>[string] | undefined} before @param {number} index
 */
async function cutsNumber(base, sig, ways, make, before, index){
    const { numbers } = declarationOf(sig, { method: true });
    if (Object.keys(numbers).length === 0)
    {
        return false;
    }
    const parameters = parametersOf(partsOf(sig).params);
    for (const way of ways)
    {
        const process = processAt(8, base);
        const object = await make(process);
        const part = (/** @type {number} */ word)=>base + (word + 1) * PART;
        await before?.(process, object, part);
        const args = way.flatMap((value, word)=>[value ?? part(word),
            ...Array(parameters[word].words - 1).fill(0)]);
        for (const at of Object.keys(numbers))
        {
            args[Number(at) - 1] = /** @type {any} */ (HASH);
        }
        try
        {
            await process.call(object, 3 + index, args);
        }
        catch (e){
            if (e instanceof TypeError && /BigInt/.test(e.message))
            {
                return true;
            }
        }
        finally
        {
            process.end();
        }
    }
    return false;
}

/**
 * What is wrong with the addresses `interfaces`' methods are given in a process of `size`-byte
 * pointers: those cut, those no way of calling reached, and those listed in `unread` that are.
 *
 * @param {readonly WideInterface[]} interfaces @param {Record<string, string>} unread
 *     `Interface.Method argument` for one that reaches nothing, and why
 * @param {4 | 8} size @param {number} base
 * @returns {Promise<{ wrong: string[], reached: number }>}
 */
export async function wrongAddresses(interfaces, unread, size, base){
    /** @type {string[]} */
    const wrong = [];
    const listed = new Set(Object.keys(unread));
    let reached = 0;
    for (const { name, slots, make, given = {}, before = {}, only } of interfaces)
    {
        for (const [index, [method, , sig]] of slots.entries())
        {
            if (only && !only.includes(method))
            {
                continue;
            }
            if (sig === undefined)
            {
                wrong.push(`${name}.${method} declares no signature`);
                continue;
            }
            const parameters = parametersOf(partsOf(sig).params);
            const pointers = parameters.flatMap(({ kind }, word)=>(kind === 'ptr' ? [word] : []));
            const ways = given[method]
                ?? [1, 0].map(value=>parameters.map(({ kind })=>(kind === 'ptr' ? null : value)));
            if (size === 8 && await cutsNumber(base, sig, ways, make, before[method], index))
            {
                wrong.push(`${name}.${method} takes a pointer-sized number for a dword`);
            }
            if (pointers.length === 0)
            {
                continue;
            }
            /** @param {number} at  the first address of the program's memory */
            const reach = async at=>{
                /** @type {Set<number>} */
                const whole = new Set();
                /** @type {Set<number>} */
                const cut = new Set();
                for (const way of ways)
                {
                    const process = processAt(size, at);
                    const object = await make(process);
                    await before[method]?.(process, object, word=>at + (word + 1) * PART);
                    process.seen.clear();
                    try
                    {
                        // A method may read what it was given after a wait.
                        await process.call(object, 3 + index, way.flatMap((value, word)=>[
                            value ?? at + (word + 1) * PART,
                            ...Array(parameters[word].words - 1).fill(0)]));
                    }
                    catch {
                        // What lies there is no structure of the method's: it was read.
                    }
                    process.end();
                    for (const word of pointers.filter(pointer=>way[pointer] === null))
                    {
                        const from = at + (word + 1) * PART;
                        for (const address of process.seen)
                        {
                            const past = (address - from) % 2 ** 32;
                            if (past >= 0 && past < PART && address >= from)
                            {
                                whole.add(word);
                            }
                            else if (address === (from | 0) || address === from % 2 ** 32)
                            {
                                cut.add(word);
                            }
                        }
                    }
                }
                return { whole, cut };
            };
            const { whole, cut } = await reach(base);
            for (const word of pointers)
            {
                const argument = `${name}.${method} ${parameters[word].written.split(/[\s*]+/).at(-1)}`;
                if (cut.has(word))
                {
                    wrong.push(`${argument} is cut`);
                }
                if (whole.has(word) === listed.has(argument))
                {
                    wrong.push(`${argument} ${whole.has(word) ? 'is read, and is listed as not'
                        : 'reached nothing'}`);
                }
                listed.delete(argument);
                reached += whole.has(word) ? 1 : 0;
                // An address whose low dword is zero is no null pointer.
                if (size === 8 && whole.has(word)
                    && !(await reach(2 ** 33 - (word + 1) * PART)).whole.has(word))
                {
                    wrong.push(`${argument} is taken for null at 2^33`);
                }
            }
        }
    }
    return { wrong: [...wrong, ...[...listed].map(one=>`${one} is listed and is no argument`)],
        reached };
}
