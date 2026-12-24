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

/** E_OUTOFMEMORY, and DDERR_OUTOFMEMORY. */
export const E_OUTOFMEMORY = 0x8007000e;

/** The heap had no room: thrown by `allocate`, met by the call's `whole`. */
class NoRoom extends Error {}

/** Where the addresses of a device given no heap start: nothing lies there to write to. */
const NOWHERE = 0x40000000;
/** The most bytes a length says whole; a product of sizes past it is no length. */
const MOST = Number.MAX_SAFE_INTEGER;

/**
 * @param {Object} heap
 * @param {(bytes: number, cleared?: boolean) => number} [heap.allocate]  0 where it has no
 *     room; absent in a build with no guest memory, whose devices keep and answer state alone
 * @param {(address: number) => void} [heap.free]
 */
export function createRoom({ allocate: take, free: giveBack }){
    let nowhere = NOWHERE;
    /** What the call being made took, given back if it is refused. @type {number[] | null} */
    let taken = null;
    /** @param {number} address */
    const free = address=>{
        if (take && address !== 0)
        {
            giveBack?.(address);
        }
    };
    /** @param {number} bytes @param {boolean} [cleared] */
    const allocate = (bytes, cleared = true)=>{
        const length = Math.max(bytes, 1);
        if (!take)
        {
            const address = nowhere;
            nowhere += (length + 0x1fff) & ~0xfff;
            return address;
        }
        const address = length <= MOST ? take(length, cleared) : 0;
        if (address === 0)
        {
            throw new NoRoom(`no room for ${length} bytes`);
        }
        taken?.push(address);
        return address;
    };
    return {
        allocate,
        free,
        /**
         * What `make` answers, or `refused` where the heap has no room for all of it.
         *
         * @template T @template R
         * @param {() => T} make @param {R} refused @returns {T | R}
         */
        whole(make, refused){
            const outer = taken;
            /** @type {number[]} */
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
                mine.reverse().forEach(free);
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
            room.whole(()=>make.apply(device, args), E_OUTOFMEMORY);
    }
}
