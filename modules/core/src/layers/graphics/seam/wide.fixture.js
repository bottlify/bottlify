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

import assert from 'node:assert/strict';
import { createVtables } from '../../bridge/internal/vtable.js';
import { withPointers } from '../../memory/pointers.fixture.js';
import { stagingRun } from './staging.fixture.js';
import { guidBytes } from '../../../system/guid.js';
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
 * One argument of a way of calling: its value, null for the address of its own part, or
 * what makes it in the process, of the object the method is called on.
 *
 * @typedef {number | null | ((process: WideProcess, pointer: number) => number)} Argument
 */

/**
 * @typedef {Object} WideInterface
 * @property {string} name
 * @property {readonly [name: string, words: number, sig?: string][]} slots  after IUnknown's
 * @property {(process: WideProcess) => number | Promise<number>} make  its pointer, in a
 *     process just made
 * @property {Record<string, Argument[][]>} [given]  What a method is called with where ones
 *     and zeros do not get it to its pointers, some ways each.
 * @property {Record<string, (process: WideProcess, pointer: number,
 *     part: (word: number) => number) => any>} [before]  What a method needs
 *     done first, and the memory its arguments are to lie in, by the argument's word.
 * @property {number} [first]  The slot of its first method: 0 for one that is no IUnknown.
 * @property {readonly string[]} [only]  The methods to call, of those of `slots`.
 */

/**
 * The dwords one way of calling hands over: a parameter wider than one is its low dword, the
 * rest zeros.
 *
 * @param {Argument[]} way @param {{ words: number }[]} parameters
 * @param {WideProcess} process @param {number} pointer
 * @param {(word: number) => number} part  the address of a parameter's own part
 * @returns {number[]}
 */
const argumentsOf = (way, parameters, process, pointer, part)=>way.flatMap((value, word)=>[
    typeof value === 'function' ? value(process, pointer) : value ?? part(word),
    ...Array(parameters[word].words - 1).fill(0)]);

/** A pointer-sized integer that is no number JavaScript holds exactly: a hash, a double's bits. */
const HASH = 0x7ff8_1234_5678_9abdn;

/**
 * Whether a method cuts a LONG_PTR or a WPARAM it is given to a dword: called with one that only
 * a bigint holds, `>>> 0` and `| 0` throw.
 *
 * @param {number} base @param {string} sig @param {Argument[][]} ways
 * @param {WideInterface['make']} make
 * @param {NonNullable<WideInterface['before']>[string] | undefined} before @param {number} slot
 */
async function cutsNumber(base, sig, ways, make, before, slot){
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
        const args = argumentsOf(way, parameters, process, object, part);
        for (const at of Object.keys(numbers))
        {
            args[Number(at) - 1] = /** @type {any} */ (HASH);
        }
        try
        {
            await process.call(object, slot, args);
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
    for (const { name, slots, make, given = {}, before = {}, only, first = 3 } of interfaces)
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
            if (size === 8 && await cutsNumber(base, sig, ways, make, before[method],
                first + index))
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
                    const args = argumentsOf(way, parameters, process, object, word=>
                        at + (word + 1) * PART);
                    process.seen.clear();
                    try
                    {
                        // A method may read what it was given after a wait.
                        await process.call(object, first + index, args);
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

/** In a way of calling (`WideInterface`), an address in the argument's own part. */
export const P = null;
/**
 * What a call writes to its last argument. @param {WideProcess} process
 * @param {readonly (readonly [string, number, string?])[]} slots @param {number} pointer
 * @param {string} name @param {number[]} args  `OUT` where the interface goes
 */
export function made(process, slots, pointer, name, ...args){
    const out = process.allocate(8);
    const slot = 3 + slots.findIndex(([one])=>one === name);
    const hr = process.call(pointer, slot, args.map(value=>(value === OUT ? out : value)));
    assert.equal(hr, 0, `${name} answered 0x${(hr >>> 0).toString(16)}`);
    return process.memory.guest.ptr(out);
}
/** In `made`'s arguments, where the interface goes. */
export const OUT = -7;

/** @param {WideProcess} process @param {number[]} words */
export const placed = (process, words)=>{
    const at = process.allocate(words.length * 4);
    process.memory.guest.setBytes(at, new Uint8Array(new Uint32Array(words).buffer));
    return at;
};

/**
 * A method called first, on the object the one after it is.
 *
 * @param {readonly (readonly [string, number, string?])[]} slots @param {string} name
 * @param {(process: WideProcess, part: (word: number) => number) => number[]} args
 * @returns {NonNullable<WideInterface['before']>[string]}
 */
export const after = (slots, name, args)=>(process, pointer, part)=>{
    process.call(pointer, 3 + slots.findIndex(([one])=>one === name), args(process, part));
};
/** Room said in the count a getter reads. @param {number} word @param {number} [bytes] */
export const room = (word, bytes = 256)=>(/** @type {WideProcess} */ process, /** @type {number} */ _,
    /** @type {(word: number) => number} */ part)=>
    process.memory.guest.set32(part(word), bytes);
/** A resource's data under a GUID of zeros, and room to read it back. */
export const PRIVATE = {
    GetPrivateData: (/** @type {WideProcess} */ process, /** @type {number} */ pointer,
        /** @type {(word: number) => number} */ part)=>
    {
        process.call(pointer, 4, [part(0), placed(process, [1]), 4, 0]);
        room(2)(process, pointer, part);
    },
};
/** @param {string} why @param {string[]} names @returns {Record<string, string>} */
export const because = (why, ...names)=>Object.fromEntries(names.map(name=>[name, why]));
/** @param {string} method @param {string[]} names */
export const of = (method, ...names)=>names.map(name=>`${method} ${name}`);

/**
 * An object's interface of an id, by its QueryInterface.
 *
 * @param {WideProcess} process @param {number} pointer @param {string} id
 */
export const asked = (process, pointer, id)=>{
    const at = process.allocate(16);
    process.memory.guest.setBytes(at, guidBytes(id));
    const out = process.allocate(8);
    assert.equal(process.call(pointer, 0, [at, out]), 0, `${id} is answered for`);
    return process.memory.guest.ptr(out);
};

/** The words at an argument. @param {[word: number, words: number[]][]} given */
export const holding = (...given)=>(/** @type {WideProcess} */ { memory }, /** @type {number} */ _,
    /** @type {(word: number) => number} */ part)=>given.forEach(([word, words])=>
    memory.guest.setBytes(part(word), new Uint8Array(new Uint32Array(words).buffer)));
