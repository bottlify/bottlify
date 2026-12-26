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
 * writing it, but where it was asked `clean`.
 *
 * A hold (`hold`) is memory of one length kept for the life of what keeps
 * it - a Direct3D 10 resource's bytes - rather than between calls: held in
 * the cache at that length as the cache places it, and zero, as new memory is.
 *
 * Zeros are asked of the cache, which clears only what somebody had before: a room cleared by
 * hand is written whole, and costs the tab all of it whatever of it is used.
 */

import { bufferReaching, grainsOf, zero } from '@bottlify/cellar';

/*
 * A view keeps the buffer it was made on. A shared memory has another each time it grows, which an
 * engine counts at its whole length while a view lives on it: JavaScriptCore put its collections
 * off by gigabytes no one held. So once the memory has grown and then stood for a second, every
 * room held here has its view made anew on the buffer the memory has now (`onNow`), whether or not
 * its owner reads it again. An owner that keeps views made of a room's bytes makes them anew when
 * told (`renewed`); any other reads the room's `bytes` each time.
 */
/** How often a holder looks whether the memory grew, and so how long it stood at least. */
export const RENEW_MS = 1000;

/**
 * `view` on `buffer`, another of the same memory's: itself where it is that one's.
 *
 * @template {ArrayBufferView} V @param {V} view @param {ArrayBufferLike} buffer @returns {V}
 */
export const onNow = (view, buffer)=>{
    if (view.buffer === buffer)
    {
        return view;
    }
    const { length = view.byteLength, constructor } = /** @type {any} */ (view);
    return new constructor(buffer, view.byteOffset, length);
};

/**
 * The bytes a room for `length` takes: all the cache places for it, so a room
 * held is all of its room in the budget. A room of nothing is one all the same.
 *
 * @param {number} length
 */
export const roomFor = length=>grainsOf(Math.max(1, length));

/** How many frames shown a room is judged by: two seconds at 60 a second. */
export const SETTLE_FRAMES = 120;

/**
 * Whether what is kept from frame to frame is still of a size with its use: a room made for a
 * level's load stayed at that size as the game was played. Judged once in `SETTLE_FRAMES`, so
 * one used every frame, or grown by doubling, is never given back to be asked for again.
 */
export class Use {
    /** The most used in one go since it was last judged, and the frames since. */
    most = 0;
    frames = 0;

    /** @param {number} amount */
    took(amount){
        this.most = Math.max(this.most, amount);
    }

    /**
     * A frame shown: the most used of late where `kept` is over twice that, or -1 to keep it.
     *
     * @param {number} kept
     */
    settled(kept){
        if (++this.frames < SETTLE_FRAMES)
        {
            return -1;
        }
        const { most } = this;
        this.frames = this.most = 0;
        return kept > 2 * most ? most : -1;
    }
}

/**
 * Memory of `length` bytes held under `key`, or null (or the cache's `NoRoom`
 * thrown, where it was `urgent`) where there is none to hold: a `CacheSpace`'s `hold`.
 *
 * @typedef {(key: string, length: number, options?: { urgent?: boolean, zero?: boolean })
 *     => { bytes: Uint8Array, release: () => void, memory?: { buffer: ArrayBufferLike } } | null}
 *     Hold  `memory`: that it lies in, which may grow; none where it does not
 */

/**
 * Room a scratch or hold asks for: a call needs it now and its refusal is a
 * loss, so it is room that must be had (Cellar's urgent room - busy bodies
 * waited for, pages the guest's frames hold asked of their spaces).
 */
const URGENT = Object.freeze({ urgent: true });
const ZERO = Object.freeze({ zero: true });
const URGENT_ZERO = Object.freeze({ urgent: true, zero: true });

/**
 * @typedef {Object} Scratch
 * @property {(length: number, clean?: boolean) => Uint8Array} bytes  a view of `length` bytes,
 *     all zero with `clean`, valid until the next `bytes` of this scratch or its `release`;
 *     `NoRoom` thrown where the cache has none
 * @property {() => void} release  its room let go; a later `bytes` holds one anew
 * @property {Renewed} [renewed]
 * @property {() => void} shown  a frame was shown, said by a holder that reads no view past the
 *     call that asked for it: a room far larger than its use of late is let go of (`Use`)
 */

/**
 * Set by an owner that keeps views made of a room's `bytes`: told the buffer they lie on from now
 * on, for it to make its own anew (`onNow`). Between turns, never inside a call.
 *
 * @typedef {((buffer: ArrayBufferLike) => void) | null} Renewed
 */

/**
 * Memory one object keeps for its life (`hold`): `bytes` until `release`, a method, or until
 * `until`'s object is collected. `again` returns the whole room, zeroed for
 * `length` bytes unless the caller writes them all (`whole`); null if released, too small or over
 * twice what this store and the `previous` need. `refit` swaps the room under the hold for one of
 * `length`, so its owner needs no other; `NoRoom` thrown, the room is as it was.
 * @typedef {{ bytes: Uint8Array, renewed?: Renewed, release: () => void, until: (owner: object)
 *     => void, again?: (length: number, previous?: number, whole?: boolean) => Uint8Array | null,
 *     refit?: (length: number, whole?: boolean) => Uint8Array | null }} Held
 */

/**
 * Rooms of holds let go, kept for the next (`SPARE_BYTES`); and by name the holds ever asked
 * and the rooms taken of the cache.
 * @typedef {{ rooms: number, bytes: number, asked: Record<string, number>,
 *     taken: Record<string, number> }} SpareFigures
 */

/**
 * @typedef {Object} ScratchFigures
 * @property {number} scratches  scratches made
 * @property {number} holds  holds made
 * @property {number} held  rooms held in the cache now
 * @property {number} heldBytes  their bytes
 * @property {number} grows  rooms made larger
 * @property {number} refused  rooms the cache had no room for (`NoRoom`)
 * @property {ByName} byName  held now, by name, and the most bytes each name came to
 */

/**
 * The rooms of holds let go that a holder keeps for its next ones of the same name: a program
 * that defines its buffers anew each frame, at sizes of its own, asked the cache's keeper for
 * a room and gave it back some 500 times a second, from the graphics worker across threads.
 * Bounded in bytes and number, each room short, and none kept past `SPARE_MS` without use.
 */
const SPARE_BYTES = 2 << 20;
const SPARE_MOST = 64;
const SPARE_ROOM = 256 << 10;
const SPARE_MS = 2000;

/**
 * A room of the cache, one record as long as it is held: under a hold, then spare since `since`.
 * `zero`: no byte of it written yet, till a hold has it. `cut`: the view of it last made for a
 * hold of fewer bytes, which the next as long takes again.
 *
 * @typedef {{ name: string, key: string, size: number, got: NonNullable<ReturnType<Hold>>,
 *     since: number, zero: boolean, cut: Uint8Array | null }} Room
 */

/**
 * The first `length` bytes of `room` zero: as it came of the cache, or cleared here where a hold
 * had it before - shared memory, so eight bytes a store (Cellar's `zero`).
 *
 * @param {Room} room @param {number} length
 */
const cleared = (room, length)=>{
    room.zero || zero(room.got.bytes, 0, length);
    room.zero = false;
};

/**
 * What holds a room, a hold or a scratch, in the list of its holder's.
 *
 * @typedef {{ before: Holding | null, after: Holding | null, release: () => void,
 *     renew: (buffer: ArrayBufferLike) => void }} Holding
 */
/** @param {HeldRooms} rooms @param {Holding} one */
const link = (rooms, one)=>{
    one.before = rooms.last;
    one.after = null;
    if (one.before !== null)
    {
        one.before.after = one;
    }
    rooms.last = one;
};
/** @param {HeldRooms} rooms @param {Holding} one */
const unlink = (rooms, one)=>{
    const { before, after } = one;
    if (before !== null)
    {
        before.after = after;
    }
    if (after !== null)
    {
        after.before = before;
    }
    else
    {
        rooms.last = before;
    }
    one.before = one.after = null;
};

/** How many views of a scratch's room are kept, each of a length of its own. */
const VIEWS_KEPT = 8;
/** No bytes: a scratch with no room. */
const NOTHING = new Uint8Array(0);

/**
 * A scratch: its room is a hold's, so one let go of serves the next of its name. A class, as a
 * buffer a program makes has one of its own.
 *
 * @implements {Scratch}
 */
class RunScratch {
    /** @param {HeldRooms} rooms @param {string} name */
    constructor(rooms, name){
        this.rooms = rooms;
        this.name = name;
        /** @type {Room | null} */
        this.room = null;
        /** The last view answered. @type {Uint8Array} */
        this.view = NOTHING;
        /** Those of the room answered of late, of other lengths (`viewOf`), and how many were made.
         * @type {Uint8Array[] | null} */
        this.views = null;
        this.viewsMade = 0;
        /** @type {Renewed} */
        this.renewed = null;
        /** The most asked for since it was last judged (`Use`), once a frame was shown it.
         * @type {Use} */
        this.use = new Use();
        /** @type {Holding | null} */
        this.before = null;
        /** @type {Holding | null} */
        this.after = null;
    }

    /** @param {number} length @param {boolean} [clean] */
    bytes(length, clean = false){
        this.use.took(roomFor(length));
        if (this.room === null || length > this.room.got.bytes.length)
        {
            this.release();
            this.rooms.grew();
            this.room = this.rooms.roomOf(this.name, length, !clean);
            link(this.rooms, this);
            this.view = this.room.got.bytes;
            clean && cleared(this.room, length);
            this.room.zero = false;
        }
        else if (clean)
        {
            zero(this.room.got.bytes, 0, length);
        }
        if (this.view.length !== length)
        {
            this.view = this.viewOf(this.room.got.bytes, length);
        }
        return this.view;
    }

    /** The room's first `length` bytes: a frame's uploads take turns between a few lengths, and
     * one view kept was made again at each. @param {Uint8Array} bytes @param {number} length */
    viewOf(bytes, length){
        if (bytes.length === length)
        {
            return bytes;
        }
        const views = this.views ??= [this.view];
        for (let k = 0; k < views.length; k++)
        {
            if (views[k].length === length)
            {
                return views[k];
            }
        }
        return views[++this.viewsMade % VIEWS_KEPT] = bytes.subarray(0, length);
    }

    release(){
        const { room } = this;
        if (room !== null)
        {
            unlink(this.rooms, this);
            this.room = null;
            this.view = NOTHING;
            this.views = null;
            this.viewsMade = 0;
            this.rooms.leave(room);
        }
    }

    /** @param {ArrayBufferLike} buffer */
    renew(buffer){
        const { got } = /** @type {Room} */ (this.room);
        if (this.view.buffer !== buffer)
        {
            got.bytes = onNow(got.bytes, buffer);
            this.view = onNow(this.view, buffer);
            this.views = null;
            this.viewsMade = 0;
            this.renewed?.(buffer);
        }
    }

    shown(){
        if (this.use.settled(this.room === null ? 0 : this.room.got.bytes.length) >= 0)
        {
            this.release();
        }
    }
}

/**
 * A hold's room: one record with `until` and `again` on the class, where a hold made a
 * closure for each. `rooms` is its holder's (`createScratches`), whose holds lie in a list through
 * them: a set of them made its table anew every few holds.
 */
class HeldRoom {
    /**
     * @param {HeldRooms} rooms @param {Room} room @param {number} length @param {boolean} whole
     */
    constructor(rooms, room, length, whole){
        this.rooms = rooms;
        this.room = room;
        const { got } = room;
        whole || cleared(room, length);
        this.bytes = got.bytes.length === length ? got.bytes
            : room.cut?.length === length ? room.cut : (room.cut = got.bytes.subarray(0, length));
        /** @type {Renewed} */
        this.renewed = null;
        /** Whether it holds the room still. */
        this.held = true;
        /** The one that took a room before it and the one after, of those holding one.
         * @type {Holding | null} */
        this.before = null;
        /** @type {Holding | null} */
        this.after = null;
        link(rooms, this);
    }

    release(){
        this.rooms.letGo(this);
    }

    /** @param {ArrayBufferLike} buffer */
    renew(buffer){
        if (this.bytes.buffer !== buffer)
        {
            const { got } = this.room;
            got.bytes = onNow(got.bytes, buffer);
            this.room.cut &&= onNow(this.room.cut, buffer);
            this.bytes = onNow(this.bytes, buffer);
            this.renewed?.(buffer);
        }
    }

    /** @param {object} owner */
    until(owner){
        this.rooms.owned.register(owner, this, this);
    }

    /** @param {number} next @param {number} [previous] @param {boolean} [whole] */
    again(next, previous = 0, whole = false){
        const { size, got } = this.room;
        if (next > size || roomFor(Math.max(previous, next)) * 2 < size
            || !this.held)
        {
            return null;
        }
        whole || zero(got.bytes, 0, next);
        return got.bytes;
    }

    /** @param {number} next @param {boolean} [whole] */
    refit(next, whole = false){
        if (!this.held)
        {
            return null;
        }
        const before = this.room;
        this.room = this.rooms.roomOf(before.name, next, whole);
        this.rooms.leave(before);
        const { bytes } = this.room.got;
        whole || cleared(this.room, next);
        this.bytes = bytes;
        return bytes;
    }
}

/**
 * What a holder's rooms answer to: the hold made last of those held, the holds let go of as their
 * owners are collected, and a hold's letting go.
 *
 * @typedef {{ last: Holding | null, grew: () => void,
 *     owned: FinalizationRegistry<{ release: () => void }>,
 *     letGo: (held: HeldRoom) => void, leave: (room: Room) => void,
 *     roomOf: (name: string, length: number, whole: boolean, least?: number) => Room }} HeldRooms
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

/** @typedef {Record<string, { held: number, bytes: number, most: number }>} ByName */

/**
 * What several holders hold by name, the most bytes first: one line, which a report keeps where
 * it drops a deeper structure.
 *
 * @param {ByName[]} holders
 */
export const heldLine = holders=>{
    /** @type {ByName} */
    const all = {};
    for (const [name, { held, bytes, most }] of holders.flatMap(Object.entries))
    {
        const one = all[name] ??= { held: 0, bytes: 0, most: 0 };
        one.held += held;
        one.bytes += bytes;
        one.most += most;
    }
    const mib = (/** @type {number} */ bytes)=>(bytes / (1 << 20)).toFixed(2);
    return Object.entries(all).sort(([, one], [, two])=>two.bytes - one.bytes)
        .map(([name, { held, bytes, most }])=>
            `${name} ${held}: ${mib(bytes)} MiB (most ${mib(most)})`).join('; ') || 'nothing';
};

/** The bytes of a reserve: as much as the largest room a frame asks for in one piece. */
export const RESERVE_BYTES = 1 << 20;
/** How long after a wait for room that brought none another may be made: doubled by each. */
const WAIT_AGAIN_MS = { first: 1000, most: 16000 };

/**
 * Room held for the moment the cache refuses some, which in the middle of a frame costs a draw,
 * or an upload nobody sends again. The one refused has its place at once, and it is held anew
 * when there is room. One a thread, for every holder: it says too who may wait for others' room,
 * so that a cache that stays full stops it for a second ever more seldom, not for each room.
 *
 * @param {Hold} hold  under names of its holder's
 * @param {number} [bytes] @param {() => number} [now]
 */
export function createReserve(hold, bytes = RESERVE_BYTES, now = ()=>performance.now()){
    /** @type {{ release: () => void } | null} */
    let held = null;
    const counts = { given: 0, waits: 0 };
    /** From when the next wait may be made, and how long after it the one after that. */
    let waitFrom = -Infinity;
    let pause = WAIT_AGAIN_MS.first;
    /** Others have room again: the next wait is as the first. */
    const eased = ()=>{
        waitFrom = -Infinity;
        pause = WAIT_AGAIN_MS.first;
    };
    return {
        bytes,
        /** Whether a room refused may be waited for. */
        mayWait: ()=>now() >= waitFrom,
        /** One was. @param {boolean} brought  room */
        waited(brought){
            if (brought)
            {
                eased();
                return;
            }
            counts.waits++;
            waitFrom = now() + pause;
            pause = Math.min(pause * 2, WAIT_AGAIN_MS.most);
        },
        /** Holds it where it is not, if there is room without waiting. */
        keep(){
            if (held !== null)
            {
                return;
            }
            try
            {
                // Not its view, which nothing reads.
                const got = hold('reserve', bytes) ?? null;
                held = got && { release: got.release };
                held && eased();
            }
            catch (e){
                if (/** @type {any} */ (e)?.name !== 'NoRoom')
                {
                    throw e;
                }
            }
        },
        /** Gives its place up for a room of `size`: whether that may help. @param {number} size */
        give(size){
            if (held === null || size > bytes)
            {
                return false;
            }
            held.release();
            held = null;
            counts.given++;
            return true;
        },
        release(){
            held?.release();
            held = null;
        },
        figures: ()=>({ ...counts, held: held !== null }),
        /** As a report's line has it, beside the rooms (`heldLine`). */
        line: ()=>`reserve ${held === null ? 'none' : `${(bytes / (1 << 20)).toFixed(2)} MiB`}`
            + ` (given up ${counts.given} times, ${counts.waits} waits for nothing)`,
    };
}

/** @typedef {ReturnType<typeof createReserve>} Reserve */

/**
 * The scratches of one holder of the run's cache, held through `hold`; with
 * none (no cache under the holder), every room refused.
 *
 * @param {Hold | null} hold
 * @param {Reserve | null} [reserve]  the thread's, given up for a room refused
 */
export function createScratches(hold, reserve = null){
    const counts = { scratches: 0, holds: 0, held: 0, heldBytes: 0, grows: 0, refused: 0 };
    /** @type {SpareFigures} */
    const spare = { rooms: 0, bytes: 0, asked: {}, taken: {} };
    /** Rooms held now by the name asked. @type {Map<string, ByName[string]>} */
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
            one = { held: 0, bytes: 0, most: 0 };
            byName.set(name, one);
        }
        one.held += sign;
        one.bytes += sign * size;
        one.most = Math.max(one.most, one.bytes);
    };
    /** The memory the rooms lie in, once one was held. @type {{ buffer: ArrayBufferLike } | null} */
    let memory = null;
    /** Its length at the last look, and the length whose buffer the views were last made on. */
    let seen = 0;
    let renewed = 0;
    /** @type {ReturnType<typeof setInterval> | null} */
    let looking = null;
    /** The rooms' views on the memory's buffer, once it grew and stood since the last look. */
    const look = ()=>{
        if (rooms.last === null && spare.rooms === 0)
        {
            clearInterval(/** @type {any} */ (looking));
            looking = null;
            return;
        }
        const byteLength = memory === null ? 0 : memory.buffer.byteLength;
        const stood = byteLength === seen;
        seen = byteLength;
        if (stood && byteLength !== renewed)
        {
            renewed = byteLength;
            // Asked of Cellar, which then knows a view on it for its memory's.
            const buffer = bufferReaching(/** @type {any} */ (memory), byteLength);
            for (let one = rooms.last; one !== null; one = one.before)
            {
                one.renew(buffer);
            }
            for (let at = 0; at < spare.rooms; at++)
            {
                const one = /** @type {Room} */ (spares[at]);
                one.got.bytes = onNow(one.got.bytes, buffer);
                one.cut &&= onNow(one.cut, buffer);
            }
        }
    };
    /**
     * By a timer, not at a frame shown: a thread that shows none holds rooms as well, and one
     * growth after another makes no view.
     *
     * @param {{ memory?: { buffer: ArrayBufferLike } }} got
     */
    const lookFrom = got=>{
        if (looking === null && got.memory !== undefined)
        {
            memory = got.memory;
            looking = setInterval(look, RENEW_MS);
            // A node process ends without it.
            /** @type {any} */ (looking).unref?.();
        }
    };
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
        last: null,
        grew(){
            counts.grows++;
        },
        owned,
        letGo(held){
            if (!held.held)
            {
                return;
            }
            held.held = false;
            unlink(rooms, held);
            owned.unregister(held);
            rooms.leave(held.room);
        },
        leave(room){
            counted(room.name, room.size, -1);
            keep(room);
        },
        roomOf(name, length, whole, least = length){
            spare.asked[name] = (spare.asked[name] ?? 0) + 1;
            const kept = spareFor(name, roomFor(length));
            if (kept !== null)
            {
                counted(name, kept.size, 1);
                return kept;
            }
            const key = freeKeys.get(name)?.pop() ?? `${name}/${++keys}`;
            // Half as much for as long as less will do, nobody waited for yet.
            for (let pieces = Math.floor(length / least); pieces > 1; pieces >>= 1)
            {
                const size = roomFor(pieces * least);
                const got = ask(key, size, whole ? undefined : ZERO);
                if (got !== null)
                {
                    spare.taken[name] = (spare.taken[name] ?? 0) + 1;
                    counted(name, size, 1);
                    return { name, key, size, got, since: 0, zero: !whole, cut: null };
                }
            }
            const size = roomFor(least);
            return { name, key, size, got: take(name, key, size, !whole), since: 0,
                zero: !whole, cut: null };
        },
    };
    /** Names of the cache's made for holds. */
    let keys = 0;
    /**
     * Rooms let go and kept, `spare.rooms` of them, the one let go first ahead: never shortened, as
     * a list emptied and filled again makes its store anew. @type {(Room | null)[]}
     */
    const spares = [];
    /** The spare room at `at` no spare any more. @param {number} at */
    const unspare = at=>{
        const one = /** @type {Room} */ (spares[at]);
        for (let i = at + 1; i < spare.rooms; i++)
        {
            spares[i - 1] = spares[i];
        }
        spares[--spare.rooms] = null;
        spare.bytes -= one.size;
        return one;
    };
    /** A room back to the cache, its name there free for another. @param {Room} one */
    const giveBack = one=>{
        one.got.release();
        let free = freeKeys.get(one.name);
        if (free === undefined)
        {
            free = [];
            freeKeys.set(one.name, free);
        }
        free.push(one.key);
    };
    /**
     * Those past the bounds, or unused too long, given back: all of them with `now` Infinity.
     *
     * @param {number} now
     */
    const trimSpares = now=>{
        while (spare.rooms > 0 && (spare.bytes > SPARE_BYTES || spare.rooms > SPARE_MOST
            || now - /** @type {Room} */ (spares[0]).since > SPARE_MS))
        {
            giveBack(unspare(0));
        }
    };
    /** A room a hold let go of, kept or given back. @param {Room} one */
    const keep = one=>{
        if (one.size > SPARE_ROOM || going)
        {
            giveBack(one);
            return;
        }
        one.since = performance.now();
        spares[spare.rooms++] = one;
        spare.bytes += one.size;
        trimSpares(one.since);
    };
    /** Whether the holder goes: it keeps nothing then. */
    let going = false;
    /**
     * A spare room of `name` for `size` bytes, the smallest that is not over twice them.
     *
     * @param {string} name @param {number} size
     */
    const spareFor = (name, size)=>{
        let best = -1;
        let least = Infinity;
        for (let at = 0; at < spare.rooms; at++)
        {
            const one = /** @type {Room} */ (spares[at]);
            if (one.size >= size && one.size <= size * 2 && one.name === name && one.size < least)
            {
                best = at;
                least = one.size;
            }
        }
        return best < 0 ? null : unspare(best);
    };
    /** Why the cache refused a room last, in its own words. @type {string | undefined} */
    let why;
    /**
     * @param {string} key @param {number} size
     * @param {{ urgent?: boolean, zero?: boolean }} [asked]
     * @returns {ReturnType<Hold>}  null where it is refused
     */
    const ask = (key, size, asked)=>{
        try
        {
            return hold?.(key, size, asked) ?? null;
        }
        catch (e){
            // The cache's own refusal, which says why (Cellar's `NoRoom`).
            if (/** @type {any} */ (e)?.name !== 'NoRoom')
            {
                throw e;
            }
            why = /** @type {Error} */ (e).message;
            return null;
        }
    };
    /** @param {string} name @param {string} key @param {number} size @param {boolean} clean */
    const take = (name, key, size, clean)=>{
        spare.taken[name] = (spare.taken[name] ?? 0) + 1;
        why = undefined;
        const plain = clean ? ZERO : undefined;
        let got = ask(key, size, plain);
        if (got !== null)
        {
            reserve?.keep();
        }
        else
        {
            // What this thread can give is given before others are waited for: the wait is up to
            // a second, and what it itself holds never comes of waiting.
            const kept = spare.rooms > 0;
            trimSpares(Infinity);
            got = kept ? ask(key, size, plain) : null;
            got ??= reserve?.give(size) ? ask(key, size, plain) : null;
            if (got === null && (reserve === null || reserve.mayWait()))
            {
                got = ask(key, size, clean ? URGENT_ZERO : URGENT);
                reserve?.waited(got !== null);
            }
        }
        if (got === null)
        {
            counts.refused++;
            throw new NoRoom(key, size, why);
        }
        counted(name, size, 1);
        lookFrom(got);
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
            counts.scratches++;
            return new RunScratch(rooms, name);
        },
        /**
         * Memory of `length` bytes, zero - but with `whole`, whose caller writes all of it
         * next - kept until `release`: held in the cache under `name`, as any body is placed.
         * With `least`, which `length` is a multiple of, as many times that as there is room for.
         *
         * @param {string} name @param {number} length @param {boolean} [whole]
         * @param {number} [least]
         * @returns {Held}
         */
        hold(name, length, whole = false, least = length){
            counts.holds++;
            const room = rooms.roomOf(name, length, whole, least);
            return new HeldRoom(rooms, room, room.size >= length ? length
                : Math.floor(room.size / least) * least, whole);
        },
        /** @returns {ScratchFigures & { spare: SpareFigures }} */
        figures: ()=>({ ...counts, byName: Object.fromEntries([...byName]
            .filter(([, one])=>one.held > 0).map(([name, one])=>[name, { ...one }])),
        spare: { ...spare, asked: { ...spare.asked }, taken: { ...spare.taken } } }),
        /** Every room still held let go: the holder goes. */
        releaseAll(){
            going = true;
            while (rooms.last !== null)
            {
                rooms.last.release();
            }
            trimSpares(Infinity);
            going = false;
            looking !== null && clearInterval(looking);
            looking = null;
        },
    };
}
