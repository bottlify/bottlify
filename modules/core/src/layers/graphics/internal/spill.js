/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Bytes a thing keeps for itself, handed to a store of the run's cache (`texel-store.js`) while
 * nothing needs them. The thing's slot holds a `Waiting` then: read, it takes the bytes back as
 * the thing's own, to read or write in place; set, it lets them go. What the things are, which
 * slots they have and when their bytes are handed over is the caller's (`opengl/level-spill.js`).
 *
 * Taken back, the bytes are memory held in the run's cache (`holds`), the thing's own, let go of
 * with them (`held-bytes.js`).
 */

import { roomDenied } from '../../../system/byte-range.js';
import { ownedBytes } from './held-bytes.js';

/**
 * Where the bytes of a slot are when they are not a plain value: waiting in a store, made from
 * others when read, or read through another thing. One object may serve many owners: it is
 * handed the owner.
 */
export class BytesElsewhere
{
    constructor(){
        /** Whether it is one for many owners, with nothing of any in it. */
        this.shared = false;
    }

    /** @param {any} owner @returns {any} */
    read(owner){
        void owner;
        return null;
    }

    /** @param {any} owner @param {any} value */
    write(owner, value){
        void owner;
        void value;
    }

    /**
     * The owner is done with the slot: what these bytes hold of its own let go of. Bytes made or
     * read elsewhere are nothing of the owner's.
     *
     * @param {any} owner
     */
    letGo(owner){
        void owner;
    }
}

/**
 * A slot's value where it is a plain one; undefined where it is elsewhere, which looking here
 * never starts to read.
 *
 * @param {any} owner @param {string} slot
 */
export const plainIn = (owner, slot)=>{
    const held = owner[slot];
    return held instanceof BytesElsewhere ? undefined : held;
};

/**
 * A slot that can wait: `bytesOf` the bytes a value of it holds, null for none; `made` the value
 * again of them, `format` a number kept beside them (`formatOf`); `names` the key an owner's
 * bytes wait under.
 *
 * @typedef {{ slot: string, bytesOf: (value: any) => Uint8Array | null,
 *     made: (bytes: Uint8Array, format: number) => any, formatOf?: (value: any) => number,
 *     names: WeakMap<object, string>, handed: number }} Spillable  `handed`: bytes so far
 */

/** A slot's bytes waiting in the store under `key`: no reference to them. */
class Waiting extends BytesElsewhere
{
    /**
     * @param {{ takeBack: Function, letGo: Function }} spill @param {Spillable} kind
     * @param {string} key @param {number} format
     */
    constructor(spill, kind, key, format){
        super();
        this.spill = spill;
        this.kind = kind;
        this.key = key;
        this.format = format;
    }

    /** @param {any} owner */
    read(owner){
        return this.spill.takeBack(this.kind, owner, this.key, this.format);
    }

    /** @param {any} owner @param {any} value */
    write(owner, value){
        this.spill.letGo(this.kind, owner, this.key, value);
    }

    /** @param {any} owner */
    letGo(owner){
        this.spill.letGo(this.kind, owner, this.key, null);
    }
}

/**
 * @param {{ store: import('./texel-store.js').TexelStore,
 *     kinds: readonly Omit<Spillable, 'names' | 'handed'>[], room: string, what: string,
 *     holds?: (name: string, length: number) => import('../../cache/scratch.js').Held,
 *     lose?: (detail: string) => void }}
 *     options  `holds`: memory of the run's cache the bytes are taken back into, under the name
 *     `room`; `lose`: where bytes the cache has no room to take back are said lost, `what` they
 *     are first (they read as nothing and keep waiting), the refusal thrown without it
 */
export function createSpill({ store, kinds: described, room, what, holds, lose }){
    /** @type {Spillable[]} */
    const kinds = described.map(kind=>({ ...kind, names: new WeakMap(), handed: 0 }));
    // A key a thing, never its name: a name the program deleted and made again would meet the
    // bytes of the one before it until the next `forget` let them go.
    let names = 0;
    const counts = { handed: 0, bytes: 0, back: 0, backBytes: 0, inPlace: 0, forgotten: 0,
        deferred: 0, declined: 0 };
    /** What each key waiting in the store belongs to, for `forget`. @type {Map<string, object>} */
    const belongs = new Map();

    /** Memory of the run's cache to take bytes back into; null, and said, where there is none.
     * @param {number} length */
    const roomFor = length=>{
        if (!holds)
        {
            throw new TypeError(`${what} waiting is taken back with no holds in the run cache`);
        }
        try
        {
            return holds(room, length);
        }
        catch (e){
            // Its own refusal is a class of the cache's (`cache/scratch.js`), known by its name.
            if (!lose || !(roomDenied(e) || /** @type {any} */ (e)?.name === 'NoRoom'))
            {
                throw e;
            }
            lose(`${what} found no room in the run's cache for its ${length} bytes to be taken`
                + ' back: it reads as nothing');
            return null;
        }
    };

    /** The slot its own again, with `value`. @param {Spillable} kind @param {any} owner
     * @param {string} key @param {any} value */
    const settle = (kind, owner, key, value)=>{
        owner[kind.slot] = value;
        kind.names.delete(owner);
        belongs.delete(key);
    };

    /**
     * @param {import('../../cache/scratch.js').Held} held @param {Spillable} kind
     * @param {any} owner @param {string} key @param {number} format
     */
    const moveInto = (held, kind, owner, key, format)=>{
        const { length } = held.bytes;
        store.with(key, bytes=>held.bytes.set(bytes));
        store.drop(key);
        const value = kind.made(ownedBytes(held), format);
        settle(kind, owner, key, value);
        counts.back++;
        counts.backBytes += length;
        return value;
    };

    /** What a `Waiting` asks of its spill. */
    const spill = {
        /**
         * Waiting bytes back as the owner's own, not a view of the cache: a reader through the
         * slot may write them in place.
         *
         * @param {Spillable} kind @param {any} owner @param {string} key @param {number} format
         */
        takeBack(kind, owner, key, format){
            const held = roomFor(store.lengthOf(key));
            return held === null ? null : moveInto(held, kind, owner, key, format);
        },

        /**
         * The slot set while its bytes wait: those let go of.
         * @param {Spillable} kind @param {any} owner @param {string} key @param {any} value
         */
        letGo(kind, owner, key, value){
            settle(kind, owner, key, value);
            store.drop(key);
        },
    };

    return {
        /** The kinds in the order given, each with the keys its owners' bytes wait under. */
        kinds,

        /**
         * An owner's bytes of every kind that is a plain value handed to the store.
         *
         * @param {object} of  what `forget` asks after: the owner, or what it is a part of
         * @param {any} owner @returns {number}  the bytes handed over
         */
        spill(of, owner){
            let handed = 0;
            for (const kind of kinds)
            {
                const was = plainIn(owner, kind.slot) ?? null;
                const bytes = kind.bytesOf(was);
                if (bytes === null)
                {
                    continue;
                }
                const key = String(++names);
                const format = kind.formatOf?.(was) ?? 0;
                // Over the store's in-flight limit the owner stays as it is and is offered again
                // at the next pass; the cache giving it no room hands the bytes back, the
                // owner's own again.
                if (!store.offer(key, bytes, back=>{
                    settle(kind, owner, key, kind.made(back, format));
                    counts.declined++;
                }))
                {
                    counts.deferred++;
                    continue;
                }
                counts.handed++;
                counts.bytes += bytes.byteLength;
                kind.handed += bytes.byteLength;
                handed += bytes.byteLength;
                kind.names.set(owner, key);
                belongs.set(key, of);
                owner[kind.slot] = new Waiting(spill, kind, key, format);
            }
            return handed;
        },

        /**
         * Bytes of one kind read: in place where they wait under `waits`, else as the owner has
         * them (`held`).
         *
         * @param {string | undefined} waits @param {() => any} held
         * @param {(bytes: any) => void} read
         */
        readIn(waits, held, read){
            if (waits === undefined)
            {
                read(held());
                return;
            }
            store.with(waits, read);
            counts.inPlace++;
        },

        /** @param {object} owner  whether any of its bytes wait in the store */
        waits: owner=>kinds.some(kind=>kind.names.has(owner)),

        /**
         * What waits of a thing not among `alive` (deleted) let go of.
         *
         * @param {Pick<Set<object>, 'has'>} alive
         */
        forget(alive){
            for (const [key, of] of belongs)
            {
                if (!alive.has(of))
                {
                    belongs.delete(key);
                    store.drop(key);
                    counts.forgotten++;
                }
            }
        },

        figures: ()=>({ ...counts }),
    };
}
