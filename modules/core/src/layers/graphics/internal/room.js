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
     * @type {(number | (() => void))[] | null}
     */
    let taken = null;
    /** The kinds a refusal was told of. @type {Set<string>} */
    const told = new Set();
    /** What the bytes given out are for, for the report. */
    const by = createHeldBy();
    /** @type {Map<number, { kind: string, bytes: number }>} */
    const kinds = new Map();
    /** @param {number} address */
    const free = address=>{
        const one = kinds.get(address);
        if (one)
        {
            kinds.delete(address);
            by.gave(one.kind, one.bytes);
        }
        const at = taken === null ? -1 : taken.lastIndexOf(address);
        if (at >= 0)
        {
            taken?.splice(at, 1);
        }
        if (take && address !== 0)
        {
            giveBack?.(address);
        }
    };
    /** @param {number} address @param {string} kind @param {number} bytes */
    const counted = (address, kind, bytes)=>{
        kinds.set(address, { kind, bytes });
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
        /** Has `letGo` called if the call being made is refused after this. @param {() => void} letGo */
        ifRefused(letGo){
            taken?.push(letGo);
        },
        /**
         * What `make` answers, or `refused` where the heap has no room for all of it.
         *
         * @template T @template R
         * @param {() => T} make @param {R} refused
         * @param {string} [what]  what the program asked for and does without, for the report
         * @returns {T | R}
         */
        whole(make, refused, what){
            const outer = taken;
            /** @type {NonNullable<typeof taken>} */
            const mine = [];
            taken = mine;
            try
            {
                const made = make();
                outer?.push(...mine);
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
            room.whole(()=>make.apply(device, args), E_OUTOFMEMORY, name);
    }
}
