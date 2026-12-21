/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Bind groups, their cache, and the per-draw uniform pool.
 *
 * Three separate failures live here, and they look nothing alike:
 *
 * - A cache that outlives the pass it was filled in rebinds groups the new pass
 *   never received, and the draws quietly do not appear -- with no validation
 *   error. So a cache is created per pass and thrown away with it; this module
 *   has no long-lived one to reset by mistake.
 * - An automatic bind-group layout drops a binding the generated shader did not
 *   use, the group then fails validation, and every textured draw disappears.
 *   A layout is a required argument here, and `'auto'` is refused by name.
 * - One uniform buffer rewritten between draws in a pass shows every draw the
 *   *last* write: the queue applies the writes before the encoded commands run.
 *   The draws render, with the wrong values, which is why this one survives so
 *   long. Each block therefore gets its own buffer, and the cache key includes
 *   buffer identity so a stale group cannot rebind the wrong one.
 */

import { fnv1aKey } from '../../../../system/hash.js';

/** @type {WeakMap<object, number>} */
const identities = new WeakMap();
let nextIdentity = 1;

/**
 * A stable per-object number, so a cache key can name a GPU object without
 * holding it alive or relying on how it prints.
 *
 * @param {object} resource
 * @returns {number}
 */
export function resourceId(resource){
    let id = identities.get(resource);
    if (id === undefined)
    {
        id = nextIdentity++;
        identities.set(resource, id);
    }
    return id;
}

/**
 * The dynamic offsets a group's buffer bindings are bound at, in binding
 * order, or nothing when no binding carries one.
 *
 * @param {any[]} entries
 * @param {number[][]} [arrays]
 *     Arrays by their length, kept by a caller that hands the offsets on at
 *     once -- setBindGroup copies them: the one of their count is written
 *     over, made the first time. A group's count is its layout's, so every
 *     draw writes the same array and none is resized: an array emptied and
 *     filled again was given new elements at nearly every draw. A fresh array
 *     when not given.
 * @returns {number[] | undefined}
 */
export function dynamicOffsetsOf(entries, arrays){
    // Every draw binds through here: counted in one pass and written in a
    // second when the entries already come in binding order, as a renderer
    // lays them out.
    let count = 0;
    let last = -Infinity;
    for (let i = 0; i < entries.length; i++)
    {
        const entry = entries[i];
        if (!isDynamic(entry.resource))
        {
            continue;
        }
        if (entry.binding < last)
        {
            const sorted = entries
                .filter(one=>isDynamic(one.resource))
                .sort((left, right)=>left.binding - right.binding)
                .map(one=>one.resource.dynamicOffset);
            if (arrays === undefined)
            {
                return sorted;
            }
            const into = arrays[sorted.length] ??= new Array(sorted.length).fill(0);
            for (let at = 0; at < sorted.length; at++)
            {
                into[at] = sorted[at];
            }
            return into;
        }
        last = entry.binding;
        count++;
    }
    if (count === 0)
    {
        return undefined;
    }
    const offsets = arrays === undefined ? new Array(count)
        : arrays[count] ??= new Array(count).fill(0);
    let at = 0;
    for (let i = 0; i < entries.length; i++)
    {
        const resource = entries[i].resource;
        if (isDynamic(resource))
        {
            offsets[at++] = resource.dynamicOffset;
        }
    }
    return offsets;
}

/** @param {any} resource  a buffer binding bound at a dynamic offset */
const isDynamic = resource=>resource !== null && typeof resource === 'object'
    && Boolean(resource.buffer) && resource.dynamicOffset !== undefined;

/** How many groups a generation of the bind-group cache makes before the next begins. */
export const GROUP_GENERATION = 4096;

/**
 * What a group binds that the cache met first in it, by kind: what made it a group of its
 * own. A GPU object of the browser's by its interface, a fake device's by its `kind`.
 *
 * @param {any} resource @returns {string}
 */
const kindOf = resource=>{
    const browser = /** @type {any} */ (globalThis);
    /** @param {string} name */
    const is = name=>typeof browser[name] === 'function' && resource instanceof browser[name];
    return is('GPUTextureView') ? 'view' : is('GPUSampler') ? 'sampler'
        : is('GPUExternalTexture') ? 'external'
            : typeof resource?.kind === 'string' ? resource.kind : 'other';
};

/**
 * The bind groups made, in two generations: one asked for again from the older moves to
 * the newer, and when the newer has made `generation` the older goes. One over a texture
 * or buffer let go of goes within two: keeping all held each one's GPU objects for the run.
 * A group is found by the identity of what it binds (`resourceId`): a destroyed texture
 * or buffer is never handed to bind again, and its successor is another object.
 *
 * @param {{ device: import('../contract.js').GpuDeviceLike, generation?: number }} options
 * @returns {any}
 */
export function createBindingCache(options){
    const generation = options.generation ?? GROUP_GENERATION;
    /**
     * The groups by an FNV-1a hash of their keys as words -- the layout, then each
     * entry's binding and what it binds -- a hit compared in full: a key is asked for on
     * every draw, and a string for it was most of what a draw left on the heap.
     *
     * @type {Map<number, { words: Int32Array, group: any }[]>}
     */
    let young = new Map();
    /** @type {Map<number, { words: Int32Array, group: any }[]>} */
    let old = new Map();
    let youngCount = 0;
    let oldCount = 0;
    const stats = { created: 0, reused: 0, letGo: 0, generations: 0,
        /** @type {Record<string, number>} what the misses met first, by kind */
        missedFor: /** @type {Record<string, number>} */ ({}) };
    let words = new Int32Array(64);
    /** The kind of the first object met for the first time in the key being made. */
    let fresh = '';

    /** @param {any} resource @param {string} [kind] */
    const idOf = (resource, kind)=>{
        if (fresh === '' && !identities.has(resource))
        {
            fresh = kind ?? kindOf(resource);
        }
        return resourceId(resource);
    };

    /**
     * The key's words for `layout` and `entries`, how many.
     * @param {any} layout @param {any[]} entries @returns {number}
     */
    const wordsOf = (layout, entries)=>{
        const needed = 1 + entries.length * 5;
        if (needed > words.length)
        {
            words = new Int32Array(Math.max(needed, words.length * 2));
        }
        let at = 0;
        fresh = '';
        words[at++] = idOf(layout, 'layout');
        for (let i = 0; i < entries.length; i++)
        {
            const resource = entries[i].resource;
            words[at++] = entries[i].binding;
            if (resource && typeof resource === 'object' && resource.buffer)
            {
                // The dynamic offset is not part of the group: it is given at
                // bind time, which is what lets one group serve every draw.
                words[at++] = 1;
                words[at++] = idOf(resource.buffer, 'buffer');
                words[at++] = resource.offset === undefined ? 0 : resource.offset;
                words[at++] = resource.size === undefined ? -1 : resource.size;
            }
            else
            {
                words[at++] = 0;
                words[at++] = idOf(resource);
            }
        }
        return at;
    };

    /**
     * The index of the entry in `bucket` keyed by the words, or -1.
     * @param {{ words: Int32Array }[] | undefined} bucket @param {number} count
     */
    const found = (bucket, count)=>{
        if (bucket !== undefined)
        {
            for (let i = 0; i < bucket.length; i++)
            {
                if (sameWords(bucket[i].words, words, count))
                {
                    return i;
                }
            }
        }
        return -1;
    };

    /**
     * @param {Map<number, { words: Int32Array, group: any }[]>} into @param {number} hash
     * @param {{ words: Int32Array, group: any }} entry
     */
    const put = (into, hash, entry)=>{
        const bucket = into.get(hash);
        if (bucket !== undefined)
        {
            bucket.push(entry);
        }
        else
        {
            into.set(hash, [entry]);
        }
    };

    /** The older generation goes, the newer becomes it. */
    const turn = ()=>{
        stats.letGo += oldCount;
        stats.generations++;
        old = young;
        oldCount = youngCount;
        young = new Map();
        youngCount = 0;
    };

    return {
        /**
         * @param {any} layout an explicit bind-group layout, never 'auto'
         * @param {any[]} entries
         * @param {string} [label]
         */
        get(layout, entries, label){
            if (!layout || typeof layout !== 'object')
            {
                throw new Error('A bind group needs an explicit layout object');
            }
            const count = wordsOf(layout, entries);
            const hash = fnv1aKey(words, count);
            const bucket = young.get(hash);
            const at = found(bucket, count);
            if (at >= 0)
            {
                stats.reused++;
                return /** @type {any[]} */ (bucket)[at].group;
            }
            const older = old.get(hash);
            const before = found(older, count);
            if (before >= 0)
            {
                const list = /** @type {{ words: Int32Array, group: any }[]} */ (older);
                const entry = list[before];
                list[before] = list[list.length - 1];
                list.pop();
                if (list.length === 0)
                {
                    old.delete(hash);
                }
                oldCount--;
                put(young, hash, entry);
                youngCount++;
                stats.reused++;
                return entry.group;
            }
            const kind = fresh === '' ? 'combination' : fresh;
            stats.missedFor[kind] = (stats.missedFor[kind] ?? 0) + 1;
            // The entries are the caller's, and may be written over for its
            // next draw, a buffer binding's too: the group is made from a copy
            // of them as they are.
            const group = options.device.createBindGroup({
                label,
                layout,
                entries: entries.map(entry=>({
                    binding: entry.binding,
                    resource: entry.resource && typeof entry.resource === 'object'
                        && entry.resource.buffer ? { ...entry.resource } : entry.resource,
                })),
            });
            if (youngCount >= generation)
            {
                turn();
            }
            put(young, hash, { words: words.slice(0, count), group });
            youngCount++;
            stats.created++;
            return group;
        },

        /**
         * Groups made and found again, held now and let go of, the generations turned,
         * and what each miss met first, by kind (`kindOf`; `combination` where every
         * object was met before).
         */
        stats(){
            return { ...stats, held: youngCount + oldCount, missedFor: { ...stats.missedFor } };
        },

        /** Groups built so far: a number, read around every draw's `get`. */
        created: ()=>stats.created,
    };
}

/**
 * @param {Int32Array} stored @param {Int32Array} words @param {number} count
 * @returns {boolean}
 */
function sameWords(stored, words, count){
    if (stored.length !== count)
    {
        return false;
    }
    for (let i = 0; i < count; i++)
    {
        if (stored[i] !== words[i])
        {
            return false;
        }
    }
    return true;
}

/** Uniform buffer offsets and sizes are quantised to this in WebGPU. */
const UNIFORM_ALIGNMENT = 256;

/**
 * @typedef {ReturnType<ReturnType<typeof createUniformPool>['recording']>} UniformRecording
 */

/**
 * @typedef {{ buffer: any, floats: Float32Array, bytes: Uint8Array, holders: number,
 *     generation: number,
 *     room: import('../../../cache/scratch.js').Scratch, busy: boolean }} UniformPage
 */

/** A queued command keeps the GPU address even when another recording fills the ring. */
export class UniformSlot {
    /** @param {UniformPage} page @param {number} at @param {number} size */
    constructor(page, at, size){
        this.page = page;
        this.generation = page.generation;
        this.buffer = page.buffer;
        this.offset = 0;
        this.dynamicOffset = at;
        this.size = size;
    }

    /**
     * This slot made the one given: a holder that keeps its own record fills it again.
     * @param {UniformSlot} slot
     */
    take(slot){
        this.page = slot.page;
        this.generation = slot.generation;
        this.buffer = slot.buffer;
        this.dynamicOffset = slot.dynamicOffset;
        this.size = slot.size;
        return this;
    }

    /** Whether it names the same place as `slot`, of the same generation. @param {UniformSlot} slot */
    same(slot){
        return this === slot || (this.page === slot.page && this.generation === slot.generation
            && this.dynamicOffset === slot.dynamicOffset && this.size === slot.size);
    }

    floats(){
        const start = this.dynamicOffset >>> 2;
        return this.page.floats.subarray(start, start + (this.size >>> 2));
    }
}

/**
 * The queue orders writes after earlier submits. A recorded command may still be
 * waiting for its pipeline at wrap, so its page stays pinned until submission.
 *
 * @param {Object} options
 * @param {import('../contract.js').GpuDeviceLike} options.device
 * @param {import('../contract.js').GpuQueueLike} options.queue
 * @param {number} [options.capacity]  Bytes in the ring.
 * @param {number} [options.usage]
 * @param {import('../../../cache/scratch.js').Scratch | undefined} options.staging  where the copy of
 *     the ring is laid, held in the run's cache, required
 * @param {() => import('../../../cache/scratch.js').Scratch} [options.nextPage]
 */
export function createUniformPool(options){
    let capacity = options.capacity === undefined ? 1 << 22 : options.capacity;
    let cursor = 0;
    // The pool's counts, as an object's fields: a count in a closure's variable was a
    // number made at every step once past 2^30, which the bytes laid in a long run are.
    // `written` and `laid` are the bytes the writes carried and of them the blocks' own:
    // the rest is the alignment each block is laid at, which travels with them.
    const counts = { created: 0, reused: 0, writes: 0, written: 0, laid: 0, shared: 0 };
    /** @type {any} */
    let ring = null;
    if (!options.staging)
    {
        throw new TypeError('a uniform pool is handed its staging room in the run cache');
    }
    /** @type {UniformPage[]} */
    const pages = [];
    /** Rings the open frame outgrew and may still read, destroyed once it is submitted. @type {any[]} */
    const outgrown = [];
    /** @type {UniformPage} */
    let page;
    /** @type {Uint8Array} */
    let staging;
    /** The laid bytes not yet written: [pendingFrom, pendingTo). */
    let pendingFrom = 0;
    let pendingTo = 0;
    /** Ring bytes the frame being recorded has used, a wrap's skipped tail included. */
    let frameUsed = 0;
    /**
     * The last blocks laid and where, by the frame and ring they were laid
     * in (`laying`): the same block handed again in that frame -- a stage's
     * integer and boolean registers, kept while they hold still -- binds the
     * slot it already has, with nothing copied or written again.
     */
    const RECENT = 8;
    const recentBlocks = /** @type {(ArrayBufferView | null)[]} */ (new Array(RECENT).fill(null));
    const recentAt = new Int32Array(RECENT);
    const recentLaying = new Int32Array(RECENT);
    let recentNext = 0;
    /** Raised at each frame's end and each new ring: a slot kept from before is not reused. */
    let laying = 1;

    const flush = ()=>{
        if (ring && pendingTo > pendingFrom)
        {
            options.queue.writeBuffer(ring, pendingFrom, staging, pendingFrom,
                pendingTo - pendingFrom);
            counts.writes++;
            counts.written += pendingTo - pendingFrom;
        }
        pendingFrom = cursor;
        pendingTo = cursor;
    };

    /** @param {number} size */
    const make = size=>{
        flush();
        let free = null;
        for (let k = 0; k < pages.length && free === null; k++)
        {
            const p = pages[k];
            free = !p.holders && !p.busy && p.bytes.byteLength >= size ? p : null;
        }
        if (free !== null)
        {
            page = free;
            page.generation++;
            staging = page.bytes;
        }
        else
        {
            // A GPU buffer outgrown by immediate bindings needs no more staging.
            const replace = ring && !page.holders;
            const room = replace ? page.room
                : pages.length ? options.nextPage?.() : options.staging;
            if (!room)
            {
                throw new Error('a queued uniform page needs its own staging room');
            }
            if (replace)
            {
                page.generation++;
                pages.splice(pages.indexOf(page), 1);
                outgrown.push(ring);
                ring = null;
            }
            staging = room.bytes(size).fill(0);
            const buffer = options.device.createBuffer({
                label: `uniforms#${counts.created++}`, size, usage: options.usage,
            });
            page = { buffer, room, holders: 0, busy: false, generation: 1,
                floats: new Float32Array(staging.buffer, staging.byteOffset, size >>> 2),
                bytes: staging };
            pages.push(page);
        }
        capacity = staging.byteLength;
        ring = page.buffer;
        laying++;
        frameUsed = cursor = pendingFrom = pendingTo = 0;
    };

    /** @param {number} size */
    const reserve = size=>{
        const needed = Math.ceil(size / UNIFORM_ALIGNMENT) * UNIFORM_ALIGNMENT;
        const tail = cursor + needed > capacity ? capacity - cursor : 0;
        if (ring && cursor + needed > capacity && page.holders)
        {
            make(Math.max(capacity, needed));
        }
        else if (needed > capacity || (ring && frameUsed + tail + needed > capacity))
        {
            make(Math.max(capacity * 2, needed));
        }
        else if (!ring)
        {
            make(capacity);
        }
        else if (cursor + needed > capacity)
        {
            flush();
            page.generation++;
            frameUsed += capacity - cursor;
            cursor = pendingFrom = pendingTo = 0;
        }
        const at = cursor;
        cursor += needed;
        frameUsed += needed;
        counts.reused++;
        pendingTo = at + size;
        counts.laid += size;
        return at;
    };

    /**
     * The binding of a block laid at `at`: the slot covers one block at offset
     * zero, and the offset the draw reads from travels beside it, for
     * setBindGroup.
     *
     * @param {ArrayBufferView} block @param {number} at
     * @param {{ buffer: any, offset: number, size: number, dynamicOffset: number }} [into]
     */
    const slotOf = (block, at, into)=>{
        if (into)
        {
            into.buffer = ring;
            into.offset = 0;
            into.size = block.byteLength;
            into.dynamicOffset = at;
            return into;
        }
        return { buffer: ring, offset: 0, size: block.byteLength, dynamicOffset: at };
    };

    /** What `address` answers. */
    const addressNow = { gpu: /** @type {any} */ (null), offset: 0 };

    return {
        /**
         * A compute pass binds the address of its staged view as a static offset, answered
         * in one record the next call fills again. Several pages may share the same guest
         * buffer.
         *
         * @param {ArrayBufferView} view
         */
        address(view){
            for (const target of pages)
            {
                const offset = view.byteOffset - target.floats.byteOffset;
                if (target.holders && view.buffer === target.floats.buffer && offset >= 0
                    && offset + view.byteLength <= target.floats.byteLength)
                {
                    addressNow.gpu = target.buffer;
                    addressNow.offset = offset;
                    return addressNow;
                }
            }
            throw new RangeError('a compute uniform must belong to a live recording');
        },

        recording(){
            /** @type {Set<UniformPage>} */
            const held = new Set();
            /** @param {UniformPage} target */
            const pin = target=>{
                if (!held.has(target))
                {
                    held.add(target);
                    target.holders++;
                }
            };
            return {
                /**
                 * @param {number} count
                 * @param {UniformSlot | null} [into]  filled and answered, a record its
                 *     holder keeps rather than one made for each reservation
                 */
                reserve(count, into = null){
                    const at = reserve(count * 4);
                    pin(page);
                    page.floats.fill(0, at >>> 2, (at >>> 2) + count);
                    if (!into)
                    {
                        return new UniformSlot(page, at, count * 4);
                    }
                    into.page = page;
                    into.generation = page.generation;
                    into.buffer = page.buffer;
                    into.dynamicOffset = at;
                    into.size = count * 4;
                    return into;
                },
                /** @param {UniformSlot} slot */
                reuse(slot){
                    if (slot.generation !== slot.page.generation)
                    {
                        return false;
                    }
                    pin(slot.page);
                    counts.shared++;
                    return true;
                },
                release(){
                    for (const target of held)
                    {
                        target.holders--;
                    }
                    held.clear();
                },
            };
        },

        /**
         * @param {ArrayBufferView | UniformSlot} block
         * @param {{ buffer: any, offset: number, size: number, dynamicOffset: number }} [into]
         *     Where the slot is written, rather than an object made for it: a
         *     caller that binds it at once and keeps nothing.
         * @returns {{ buffer: any, offset: number, size: number, dynamicOffset: number }}
         */
        allocate(block, into){
            if (block instanceof UniformSlot)
            {
                if (!into)
                {
                    return block;
                }
                into.buffer = block.buffer;
                into.offset = 0;
                into.size = block.size;
                into.dynamicOffset = block.dynamicOffset;
                return into;
            }
            for (let index = 0; index < RECENT; index++)
            {
                if (recentBlocks[index] === block && recentLaying[index] === laying)
                {
                    counts.shared++;
                    return slotOf(block, recentAt[index], into);
                }
            }
            const at = reserve(block.byteLength);
            page.busy = true;
            // A block of floats is copied as floats -- the same type, which
            // copies bits -- rather than through a byte view made for it.
            if (block instanceof Float32Array)
            {
                page.floats.set(block, at >>> 2);
            }
            else
            {
                staging.set(block instanceof Uint8Array
                    ? block
                    : new Uint8Array(block.buffer, block.byteOffset, block.byteLength), at);
            }
            recentBlocks[recentNext] = block;
            recentAt[recentNext] = at;
            recentLaying[recentNext] = laying;
            recentNext = (recentNext + 1) % RECENT;
            return slotOf(block, at, into);
        },

        /** Writes what was laid since the last write; before every submit. */
        flush,

        /** The frame is submitted: the next may wrap onto its blocks. */
        endFrame(){
            for (let index = 0; index < pages.length; index++)
            {
                pages[index].busy = false;
            }
            outgrown.forEach(buffer=>buffer.destroy());
            outgrown.length = 0;
            frameUsed = 0;
            laying++;
        },

        stats(){
            return { ...counts };
        },

        /** The ring's copy let go of, with its backend: a later block makes the ring anew. */
        release(){
            for (const target of pages)
            {
                target.generation++;
                target.room.release();
                target.buffer.destroy();
            }
            pages.length = 0;
            outgrown.forEach(buffer=>buffer.destroy());
            outgrown.length = 0;
            laying++;
            frameUsed = cursor = pendingFrom = pendingTo = 0;
            ring = null;
        },
    };
}
