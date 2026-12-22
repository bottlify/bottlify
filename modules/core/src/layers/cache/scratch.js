/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Scratch memory a layer keeps between calls - the room a blit copies its
 * source into, a level decoded on its way to the GPU, a staging mirror of a
 * GPU ring - held in the run's cache, so that it is counted in the run's one
 * budget and its one report rather than kept as a heap of its own.
 *
 * A scratch grows when a call asks for more than it holds: a larger room is
 * held (`roomFor`) and the old one let go, and the room is kept for the
 * next call, which then makes nothing: a program that blits its whole screen
 * every frame asks for the same bytes every frame. A room the cache has none for is refused
 * (`NoRoom`, counted): no memory of another kind stands in for it.
 *
 * The view `bytes` answers is valid until the next `bytes` of the same
 * scratch, or its `release`: a caller that holds two views at once holds two
 * scratches. What the view holds is what was last written into it while the
 * scratch did not grow; a grown room holds nothing a caller may read before
 * writing it.
 *
 * A hold (`hold`) is memory of one length kept for the life of what keeps
 * it - a Direct3D 10 resource's bytes - rather than between calls: held in
 * the cache at that length as the cache places it, and zero, as new memory is.
 */

import { grainsOf, zero } from '@bottlify/cellar';

/**
 * The bytes a room for `length` takes: all the cache places for it, so a room
 * held is all of its room in the budget. A room of nothing is one all the same.
 *
 * @param {number} length
 */
export const roomFor = length=>grainsOf(Math.max(1, length));

/**
 * Memory of `length` bytes held under `key`, or null (or the cache's `NoRoom`
 * thrown, where it was `urgent`) where there is none to hold: a `CacheSpace`'s `hold`.
 *
 * @typedef {(key: string, length: number, options?: { urgent?: boolean })
 *     => { bytes: Uint8Array, release: () => void } | null} Hold
 */

/**
 * Room a scratch or hold asks for: a call needs it now and its refusal is a
 * loss, so it is room that must be had (Cellar's urgent room - busy bodies
 * waited for, pages the guest's frames hold asked of their spaces).
 */
const URGENT = Object.freeze({ urgent: true });

/**
 * @typedef {Object} Scratch
 * @property {(length: number) => Uint8Array} bytes  a view of `length` bytes, valid until the
 *     next `bytes` of this scratch or its `release`; `NoRoom` thrown where the cache has none
 * @property {() => void} release  its room let go; a later `bytes` holds one anew
 */

/**
 * Memory one object keeps for its life (`hold`): `bytes` until `release`,
 * after which it is not touched again, or until `until`'s object is collected.
 * `again` (a cache room only, still held) is the same room zeroed for a new
 * length it holds at most twice over, else null: memory remade at about its size
 * (a GL buffer's store, every frame) skips the cache, whose keeper may be busy.
 * `release` may be handed on alone; `until` and `again` are called on the hold.
 * @typedef {{ bytes: Uint8Array, release: () => void, until: (owner: object) => void,
 *     again?: (length: number) => Uint8Array | null }} Held
 */

/**
 * @typedef {Object} ScratchFigures
 * @property {number} scratches  scratches made
 * @property {number} holds  holds made
 * @property {number} held  rooms held in the cache now
 * @property {number} heldBytes  their bytes
 * @property {number} grows  rooms made larger
 * @property {number} refused  rooms the cache had no room for (`NoRoom`)
 * @property {Record<string, { held: number, bytes: number }>} byName  held now, by name
 */

/**
 * A hold's room: one record with `until` and `again` on the class, where a hold made a
 * closure for each. `rooms` is its holder's (`createScratches`).
 */
class HeldRoom {
    /**
     * @param {HeldRooms} rooms @param {string} name @param {string} key  the cache's name
     * @param {number} size @param {{ bytes: Uint8Array, release: () => void }} got
     * @param {number} length
     */
    constructor(rooms, name, key, size, got, length){
        this.rooms = rooms;
        this.name = name;
        this.key = key;
        this.size = size;
        this.got = got;
        // A block of the cache holds what its last holder left in it; shared memory, so
        // zeroed eight bytes a store (Cellar's `zero`), not a byte at a time.
        zero(got.bytes, 0, length);
        this.bytes = got.bytes.subarray(0, length);
        /** The view of the length it had before. @type {Uint8Array | null} */
        this.before = null;
        // Its own: holders hand it on alone, as a brush's or a frame's `free`.
        this.release = ()=>rooms.letGo(this);
    }

    /** @param {object} owner */
    until(owner){
        this.rooms.owned.register(owner, this, this);
    }

    /** @param {number} next */
    again(next){
        if (next > this.size || next * 2 < this.size || !this.rooms.holding.has(this))
        {
            return null;
        }
        zero(this.got.bytes, 0, next);
        // The view it has where the length is the same, as a buffer re-specified alike is.
        if (this.bytes.length !== next)
        {
            // And the one before: two buffers handed out by turns each take two sizes.
            const { before } = this;
            this.before = this.bytes;
            this.bytes = before?.length === next ? before : this.got.bytes.subarray(0, next);
        }
        return this.bytes;
    }
}

/**
 * What a holder's rooms answer to: the rooms held now, the holds let go of as their owners
 * are collected, and a hold's letting go.
 *
 * @typedef {{ holding: Set<{ release: () => void }>,
 *     owned: FinalizationRegistry<{ release: () => void }>,
 *     letGo: (held: HeldRoom) => void }} HeldRooms
 */

/**
 * A room the run's cache could not give: the budget spent on memory held, or
 * a process with no cache under it. Thrown where the room was asked for, so
 * the call that needed it fails where it is seen, never handed memory of
 * another kind.
 */
export class NoRoom extends RangeError {
    /** @param {string} name @param {number} length @param {string} [why]  the cache's words */
    constructor(name, length, why){
        super(`no room in the run's cache for ${length} bytes of ${name}`
            + `${why === undefined ? '' : `: ${why}`}`);
        this.name = 'NoRoom';
    }
}

/**
 * The scratches of one holder of the run's cache, held through `hold`; with
 * none (no cache under the holder), every room refused.
 *
 * @param {Hold | null} hold
 */
export function createScratches(hold){
    const counts = { scratches: 0, holds: 0, held: 0, heldBytes: 0, grows: 0, refused: 0 };
    /** Rooms held now by the name asked. @type {Map<string, { held: number, bytes: number }>} */
    const byName = new Map();
    /**
     * A room of `name` held (`sign` 1) or let go of (-1).
     *
     * @param {string} name @param {number} size @param {1 | -1} sign
     */
    const counted = (name, size, sign)=>{
        counts.held += sign;
        counts.heldBytes += sign * size;
        let one = byName.get(name);
        if (one === undefined)
        {
            one = { held: 0, bytes: 0 };
            byName.set(name, one);
        }
        one.held += sign;
        one.bytes += sign * size;
    };
    /**
     * The scratches and holds holding a room now, for `releaseAll`.
     * @type {Set<{ release: () => void }>}
     */
    const holding = new Set();
    /**
     * Holds let go of as their owners are collected (`Held.until`). This holder's own,
     * so it goes with the run: one a module kept would hold every run's cache.
     */
    const owned = new FinalizationRegistry((/** @type {{ release: () => void }} */ held)=>
        held.release());
    /**
     * The cache's names of holds let go, by a hold's name: the next hold takes one again,
     * a hold a frame making no name of its own, as the cache has none held under it.
     * @type {Map<string, string[]>}
     */
    const freeKeys = new Map();
    /** @type {HeldRooms} */
    const rooms = {
        holding,
        owned,
        letGo(held){
            if (holding.delete(held))
            {
                owned.unregister(held);
                counted(held.name, held.size, -1);
                held.got.release();
                let free = freeKeys.get(held.name);
                if (free === undefined)
                {
                    free = [];
                    freeKeys.set(held.name, free);
                }
                free.push(held.key);
            }
        },
    };
    /** @param {string} name @param {string} key @param {number} size */
    const take = (name, key, size)=>{
        /** @type {ReturnType<Hold>} */
        let got;
        try
        {
            got = hold?.(key, size, URGENT) ?? null;
        }
        catch (e){
            // The cache's own refusal, which says why (Cellar's `NoRoom`).
            if (/** @type {any} */ (e)?.name !== 'NoRoom')
            {
                throw e;
            }
            counts.refused++;
            throw new NoRoom(key, size, /** @type {Error} */ (e).message);
        }
        if (got === null)
        {
            counts.refused++;
            throw new NoRoom(key, size);
        }
        counted(name, size, 1);
        return got;
    };
    return {
        /**
         * A scratch named `name` within this holder's names; two of one name
         * are two scratches.
         *
         * @param {string} name @returns {Scratch}
         */
        scratch(name){
            const number = ++counts.scratches;
            /** All of the room, as held. @type {Uint8Array} */
            let room = new Uint8Array(0);
            /** The last view answered, made again only when the length asked changes. */
            let view = room;
            /** @type {(() => void) | null} */
            let letGo = null;
            let grows = 0;
            const release = ()=>{
                if (letGo !== null)
                {
                    counted(name, room.length, -1);
                    letGo();
                }
                letGo = null;
                room = new Uint8Array(0);
                view = room;
                holding.delete(scratch);
            };
            /** @type {Scratch} */
            const scratch = {
                bytes(length){
                    if (length > room.length)
                    {
                        const size = roomFor(length);
                        release();
                        counts.grows++;
                        const got = take(name, `${name}/${number}/${++grows}`, size);
                        room = got.bytes;
                        view = room;
                        letGo = got.release;
                        holding.add(scratch);
                    }
                    if (view.length !== length)
                    {
                        view = room.subarray(0, length);
                    }
                    return view;
                },
                release,
            };
            return scratch;
        },
        /**
         * Memory of `length` bytes, zero, kept until `release`: held in the
         * cache under `name` (its pages, which the figures count, placed as
         * the cache places any body). Every hold is one of its own, two of
         * one name included.
         *
         * @param {string} name @param {number} length @returns {Held}
         */
        hold(name, length){
            const number = ++counts.holds;
            const size = roomFor(length);
            const key = freeKeys.get(name)?.pop() ?? `${name}/${number}`;
            const held = new HeldRoom(rooms, name, key, size, take(name, key, size), length);
            holding.add(held);
            return held;
        },
        /** @returns {ScratchFigures} */
        figures: ()=>({ ...counts, byName: Object.fromEntries([...byName]
            .filter(([, one])=>one.held > 0).map(([name, one])=>[name, { ...one }])) }),
        /** Every room still held let go: the holder goes. */
        releaseAll(){
            for (const one of [...holding])
            {
                one.release();
            }
        },
    };
}
