/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where a device keeps the bytes of what a program makes: the guest's heap, which may have no
 * room. A call that makes something takes all it needs or answers that there is no memory, and
 * keeps nothing (`whole`): an object with an address that is nobody's, or none, was written
 * through by the program all the same.
 */

import { createHeldBy } from './held-by.js';

/** E_OUTOFMEMORY, and DDERR_OUTOFMEMORY. */
export const E_OUTOFMEMORY = 0x8007000e;

/** The heap had no room: thrown by `allocate`, met by the call's `whole`. */
class NoRoom extends Error {
    /** @param {number} bytes */
    constructor(bytes){
        super(`no room for ${bytes} bytes`);
        this.bytes = bytes;
    }
}

/** @type {any[]} */
const NOTHING = [];

/** What a call took, its list never shortened: one emptied and filled again makes its store anew. */
class Taken {
    /** @type {(number | (() => void) | undefined)[]} */
    #all = [];
    #count = 0;

    /** @param {number | (() => void)} one */
    push(one){
        this.#all[this.#count++] = one;
    }

    pop(){
        return this.#count === 0 ? undefined : this.#all[--this.#count];
    }

    /** @param {Taken} others */
    all(others){
        for (let index = 0; index < others.#count; index++)
        {
            this.push(/** @type {number | (() => void)} */ (others.#all[index]));
        }
    }

    /** One given back within its call. @param {number} address */
    drop(address){
        for (let at = this.#count - 1; at >= 0; at--)
        {
            if (this.#all[at] === address)
            {
                this.#all.copyWithin(at, at + 1, this.#count--);
                return;
            }
        }
    }

    empty(){
        this.#all.fill(undefined, 0, this.#count);
        this.#count = 0;
    }
}

/** More than the kinds there are (`held-by.js`). */
const KINDS = 32;

/** Where the addresses of a device given no heap start: nothing lies there to write to. */
const NOWHERE = 0x40000000;
/** The most bytes a length says whole; a product of sizes past it is no length. */
const MOST = Number.MAX_SAFE_INTEGER;

/**
 * @param {Object} heap
 * @param {(bytes: number, cleared?: boolean) => number} [heap.allocate]  0 where it has no
 *     room; absent in a build with no guest memory, whose devices keep and answer state alone
 * @param {(address: number) => void} [heap.free]
 * @param {(detail: string) => void} [heap.lost]  told of what a program was refused, the first
 *     of each kind
 */
export function createRoom({ allocate: take, free: giveBack, lost }){
    let nowhere = NOWHERE;
    /**
     * What the call being made took, given back if it is refused: an address, or how to give
     * back what is none.
     *
     * @type {Taken | null}
     */
    let taken = null;
    /** Its list, and one for each call made inside another. @type {Taken[]} */
    const lists = [];
    let depth = 0;
    /** The kinds a refusal was told of. @type {Set<string>} */
    const told = new Set();
    /** What the bytes given out are for, for the report. */
    const by = createHeldBy();
    /**
     * Each block given out: its bytes, and its kind's place in `named` below them. One number,
     * as a program may take and give back thousands a second.
     *
     * @type {Map<number, number>}
     */
    const kinds = new Map();
    /** @type {string[]} */
    const named = [];
    /** @param {number} address */
    const free = address=>{
        const one = kinds.get(address);
        if (one !== undefined)
        {
            kinds.delete(address);
            by.gave(named[one % KINDS], Math.floor(one / KINDS));
        }
        taken?.drop(address);
        if (take && address !== 0)
        {
            giveBack?.(address);
        }
    };
    /** @param {number} address @param {string} kind @param {number} bytes */
    const counted = (address, kind, bytes)=>{
        let place = named.indexOf(kind);
        if (place < 0)
        {
            place = named.push(kind) - 1;
        }
        kinds.set(address, bytes * KINDS + place);
        by.took(kind, bytes);
        return address;
    };
    /** @param {number} bytes @param {boolean} [cleared] @param {string} [kind] */
    const allocate = (bytes, cleared = true, kind = 'surface')=>{
        const length = Math.max(bytes, 1);
        if (!take)
        {
            const address = nowhere;
            // Not in 32 bits: a length may be past them.
            nowhere += Math.ceil(length / 0x1000) * 0x1000 + 0x1000;
            return counted(address, kind, length);
        }
        const address = length <= MOST ? take(length, cleared) : 0;
        if (address === 0)
        {
            throw new NoRoom(length);
        }
        taken?.push(address);
        return counted(address, kind, length);
    };
    return {
        allocate,
        free,
        /** What is given out now, by kind, and the most of each: one line. */
        held: by.line,
        /** A kind of its own in that line, of bytes given out as another. */
        took: by.took,
        gave: by.gave,
        /** Has `letGo` called if the call being made is refused after this. @param {() => void} letGo */
        ifRefused(letGo){
            taken?.push(letGo);
        },
        /**
         * What `make` answers, or `refused` where the heap has no room for all of it.
         *
         * @template T @template R
         * @param {(...given: any[]) => T} make @param {R} refused
         * @param {string} [what]  what the program asked for and does without, for the report
         * @param {any} [on] @param {any[]} [given]  what `make` is called on and with
         * @returns {T | R}
         */
        whole(make, refused, what, on, given = NOTHING){
            const outer = taken;
            const mine = lists[depth] ??= new Taken();
            depth++;
            taken = mine;
            try
            {
                const made = make.apply(on, given);
                outer?.all(mine);
                return made;
            }
            catch (e){
                if (!(e instanceof NoRoom))
                {
                    throw e;
                }
                // Each off the list first: giving one back may give others of it back.
                for (let last = mine.pop(); last !== undefined; last = mine.pop())
                {
                    if (typeof last === 'function')
                    {
                        last();
                        continue;
                    }
                    free(last);
                }
                if (what && !told.has(what))
                {
                    told.add(what);
                    lost?.(`${what} refused: the program's memory has no room for ${e.bytes}`
                        + ' bytes of it');
                }
                return refused;
            }
            finally
            {
                mine.empty();
                depth--;
                taken = outer;
            }
        },
    };
}

/**
 * The methods of a device that make something, each of which makes all of it or answers
 * E_OUTOFMEMORY.
 *
 * @param {ReturnType<typeof createRoom>} room @param {any} device @param {readonly string[]} names
 */
export function makeWhole(room, device, names){
    for (const name of names)
    {
        const make = device[name];
        device[name] = (/** @type {any[]} */ ...args)=>
            room.whole(make, E_OUTOFMEMORY, name, device, args);
    }
}
