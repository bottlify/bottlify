/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A texture level's own bytes - RGBA `texels`, a sized level's `data`, kept
 * S3TC blocks (`compressed`), each the only copy - handed to the texel store
 * while nothing needs them: by the device path before a draw uploads them
 * (`gpu.js` `spill`), by the processor path while no draw samples them
 * (`processor-levels.js`). The level's slot holds a `Waiting`: read, it takes
 * the bytes back as the level's own (a write in place meets them); set, it
 * lets them go; an upload reads them in place (`readLevel`). Bytes made or read
 * elsewhere (a sized level's RGBA, a view's) are not the level's own.
 * Taken back, the bytes are memory held in the run's cache (`holds`), the
 * level's own to write, let go of with them (`held-bytes.js`): handed to the
 * store again, or let go of by the device once it holds them.
 */

import { letGoOf, ownedBytes } from '../internal/held-bytes.js';
import { LEVEL_SLOTS, LevelBytes, ownBytes } from './objects.js';

/**
 * A kind of a level's bytes: `bytesOf` names the bytes a value holds and
 * `made` makes the value again from them; `names` the key a level's bytes
 * wait under.
 *
 * @typedef {{ property: 'texels' | 'compressed' | 'data',
 *     bytesOf: (value: any) => Uint8Array | null,
 *     made: (bytes: Uint8Array, format: number) => any,
 *     names: WeakMap<object, string> }} Spillable
 */

/** @param {Spillable['property']} property @returns {Spillable} */
const kindOf = property=>(property === 'compressed'
    ? { property, bytesOf: value=>(value?.bytes instanceof Uint8Array ? value.bytes : null),
        made: (bytes, format)=>({ format, bytes }), names: new WeakMap() }
    : { property, bytesOf: value=>(value instanceof Uint8Array ? value : null),
        made: bytes=>bytes, names: new WeakMap() });

/**
 * @param {import('./objects.js').Level} image @param {Spillable['property']} property
 * @param {any} value
 */
const plain = (image, property, value)=>{
    image[LEVEL_SLOTS[property]] = value;
};

/** A level's bytes of one kind waiting in the store under `key`: no reference to them. */
class Waiting extends LevelBytes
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

    /** @param {import('./objects.js').Level} level */
    read(level){
        return this.spill.takeBack(this.kind, level, this.key, this.format);
    }

    /** @param {import('./objects.js').Level} level @param {any} value */
    write(level, value){
        this.spill.letGo(this.kind, level, this.key, value);
    }
}

/**
 * @param {{ store: import('../internal/texel-store.js').TexelStore,
 *     kinds: readonly Spillable['property'][],
 *     holds?: (name: string, length: number) => import('../../cache/scratch.js').Held,
 *     lose?: (detail: string) => void }}
 *     options  `holds`: memory of the run's cache a level's bytes are taken back into;
 *     `lose`: where a level the cache has no room to take back is said lost (it reads as
 *     nothing and its bytes keep waiting), the refusal thrown without it
 */
export function createLevelSpill({ store, kinds, holds, lose }){
    const spillable = kinds.map(kindOf);
    // A key a level, never the texture's name and level: a name the program
    // deleted and made again would meet the bytes of the one before it until
    // the next `forget` let them go.
    let names = 0;
    const counts = { levels: 0, bytes: 0, blockBytes: 0, back: 0, backBytes: 0, inPlace: 0,
        forgotten: 0, deferred: 0, declined: 0 };
    /** The texture each key waiting in the store is a level of, for `forget`. @type {Map<string, object>} */
    const spilledOf = new Map();

    /**
     * A waiting level's bytes back as the level's own, not a view of the
     * cache: a reader through the property may write them in place.
     *
     * @param {Spillable} kind @param {import('./objects.js').Level} image @param {string} key
     * @param {number} format
     */
    const takeBack = (kind, image, key, format)=>{
        if (!holds)
        {
            throw new TypeError('a level spill is handed its holds in the run cache');
        }
        const length = store.lengthOf(key);
        /** @type {import('../../cache/scratch.js').Held} */
        let held;
        try
        {
            held = holds('gl/level', length);
        }
        catch (e){
            // The cache's refusal (`cache/scratch.js` NoRoom), known by its name.
            if (/** @type {any} */ (e)?.name !== 'NoRoom' || !lose)
            {
                throw e;
            }
            lose(`a level found no room in the run's cache for its ${length} bytes to be taken`
                + ' back: it reads as nothing');
            return null;
        }
        store.with(key, bytes=>held.bytes.set(bytes));
        store.drop(key);
        const value = kind.made(ownedBytes(held), format);
        plain(image, kind.property, value);
        kind.names.delete(image);
        spilledOf.delete(key);
        counts.back++;
        counts.backBytes += length;
        return value;
    };

    /** What a `Waiting` asks of its spill. */
    const owner = {
        takeBack,
        /**
         * The level's bytes of one kind set while they wait: those let go of.
         * @param {Spillable} kind @param {import('./objects.js').Level} image @param {string} key
         * @param {any} value
         */
        letGo(kind, image, key, value){
            plain(image, kind.property, value);
            kind.names.delete(image);
            spilledOf.delete(key);
            store.drop(key);
        },
    };

    /**
     * A level whose bytes of one kind wait in the store under `key`.
     *
     * @param {Spillable} kind @param {object} texture @param {import('./objects.js').Level} image
     * @param {string} key @param {number} format  an S3TC level's format
     */
    const waiting = (kind, texture, image, key, format)=>{
        kind.names.set(image, key);
        spilledOf.set(key, texture);
        plain(image, kind.property, new Waiting(owner, kind, key, format));
    };

    return {
        /** The kinds in the order asked, each with the keys its levels wait under. */
        kinds: spillable,

        /**
         * A level's bytes of every kind that is a plain value handed to the
         * store.
         *
         * @param {object} texture @param {import('./objects.js').TextureLevel} level  a `Level`
         * @returns {number}  the bytes handed over
         */
        spill(texture, level){
            const image = /** @type {import('./objects.js').Level} */ (level);
            let handed = 0;
            for (const kind of spillable)
            {
                const was = ownBytes(image, kind.property) ?? null;
                const bytes = kind.bytesOf(was);
                if (bytes === null)
                {
                    continue;
                }
                const key = String(++names);
                // Over the store's in-flight limit the level stays as it is and is
                // offered again at the next pass; the cache giving it no room hands
                // the bytes back, the level its own again.
                if (!store.offer(key, bytes, back=>{
                    plain(image, kind.property, kind.made(back, was?.format ?? 0));
                    kind.names.delete(image);
                    spilledOf.delete(key);
                    counts.declined++;
                }))
                {
                    counts.deferred++;
                    continue;
                }
                counts.levels++;
                counts.bytes += bytes.byteLength;
                counts.blockBytes += kind.property === 'compressed' ? bytes.byteLength : 0;
                handed += bytes.byteLength;
                waiting(kind, texture, image, key, was?.format ?? 0);
            }
            return handed;
        },

        /**
         * A level's bytes of one kind read: in place where they wait under
         * `waits`, else as the level holds them (`held`).
         *
         * @param {string | undefined} waits @param {() => any} held
         * @param {(bytes: any) => void} read
         */
        readLevel(waits, held, read){
            if (waits === undefined)
            {
                read(held());
                return;
            }
            store.with(waits, read);
            counts.inPlace++;
        },

        /**
         * A level's bytes of one kind replaced by `value`, those it had let go
         * of now: from the store where they wait (its accessor's set), their
         * hold where they were the level's own (`held-bytes.js`).
         *
         * @param {import('./objects.js').TextureLevel} image
         * @param {Spillable['property']} property @param {any} value
         */
        replace(image, property, value){
            const kind = /** @type {Spillable} */ (spillable.find(one=>one.property === property));
            const was = ownBytes(image, property);
            image[property] = value;
            if (was !== undefined)
            {
                letGoOf(kind.bytesOf(was));
            }
        },

        /** @param {object} image  whether any of its bytes wait in the store */
        waits: image=>spillable.some(kind=>kind.names.has(image)),

        /**
         * What waits of a texture not among `alive` (deleted) let go of.
         *
         * @param {Set<object>} alive
         */
        forget(alive){
            for (const [key, texture] of spilledOf)
            {
                if (!alive.has(texture))
                {
                    spilledOf.delete(key);
                    store.drop(key);
                    counts.forgotten++;
                }
            }
        },

        figures: ()=>({ ...counts }),
    };
}
