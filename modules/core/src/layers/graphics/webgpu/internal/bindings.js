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

import { FNV_OFFSET, fnv1a } from '../../../../system/hash.js';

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

/**
 * A bind-group cache with the lifetime of one render pass.
 *
 * @param {{ device: import('../contract.js').GpuDeviceLike }} options
 * @returns {any}
 */
export function createBindingCache(options){
    /** @type {Map<number, any>} */
    const groups = new Map();
    let created = 0;
    let reused = 0;
    /**
     * The groups' keys as words -- the layout, then each entry's binding and
     * what it binds -- numbered by an FNV-1a hash of them, a hit compared in
     * full: a key is asked for on every draw, and a string for it was most of
     * what a draw left on the heap.
     *
     * @type {Map<number, { words: Int32Array, key: number }[]>}
     */
    const keys = new Map();
    let nextKey = 0;
    let words = new Int32Array(64);

    /** @param {any} layout @param {any[]} entries @returns {number} */
    const keyOf = (layout, entries)=>{
        const needed = 1 + entries.length * 5;
        if (needed > words.length)
        {
            words = new Int32Array(Math.max(needed, words.length * 2));
        }
        let at = 0;
        words[at++] = resourceId(layout);
        for (let i = 0; i < entries.length; i++)
        {
            const resource = entries[i].resource;
            words[at++] = entries[i].binding;
            if (resource && typeof resource === 'object' && resource.buffer)
            {
                // The dynamic offset is not part of the group: it is given at
                // bind time, which is what lets one group serve every draw.
                words[at++] = 1;
                words[at++] = resourceId(resource.buffer);
                words[at++] = resource.offset === undefined ? 0 : resource.offset;
                words[at++] = resource.size === undefined ? -1 : resource.size;
            }
            else
            {
                words[at++] = 0;
                words[at++] = resourceId(resource);
            }
        }
        // A small integer, as a map's key: a full 32-bit hash was a number made each draw.
        const hash = fnv1a(words, FNV_OFFSET, at) & 0x3fffffff;
        const bucket = keys.get(hash);
        if (bucket !== undefined)
        {
            for (let i = 0; i < bucket.length; i++)
            {
                if (sameWords(bucket[i].words, words, at))
                {
                    return bucket[i].key;
                }
            }
        }
        const entry = { words: words.slice(0, at), key: nextKey++ };
        if (bucket !== undefined)
        {
            bucket.push(entry);
        }
        else
        {
            keys.set(hash, [entry]);
        }
        return entry.key;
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
            const key = keyOf(layout, entries);
            const cached = groups.get(key);
            if (cached)
            {
                reused++;
                return cached;
            }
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
            groups.set(key, group);
            created++;
            return group;
        },

        stats(){
            return { created, reused };
        },

        /** Groups built so far: a number, read around every draw's `get`. */
        created: ()=>created,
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
    let created = 0;
    let reused = 0;
    let writes = 0;
    // Bytes the writes carried, and of them the blocks' own: the rest is the
    // alignment each block is laid at, which travels with them.
    let written = 0;
    let laid = 0;
    /** @type {any} */
    let ring = null;
    if (!options.staging)
    {
        throw new TypeError('a uniform pool is handed its staging room in the run cache');
    }
    /** @type {UniformPage[]} */
    const pages = [];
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
    let shared = 0;

    const flush = ()=>{
        if (ring && pendingTo > pendingFrom)
        {
            options.queue.writeBuffer(ring, pendingFrom, staging, pendingFrom,
                pendingTo - pendingFrom);
            writes++;
            written += pendingTo - pendingFrom;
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
                ring = null;
            }
            staging = room.bytes(size).fill(0);
            const buffer = options.device.createBuffer({
                label: `uniforms#${created++}`, size, usage: options.usage,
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
        reused++;
        pendingTo = at + size;
        laid += size;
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
                    shared++;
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
                    shared++;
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
            for (const target of pages)
            {
                target.busy = false;
            }
            frameUsed = 0;
            laying++;
        },

        stats(){
            return { created, reused, writes, shared, written, laid };
        },

        /** The ring's copy let go of, with its backend: a later block makes the ring anew. */
        release(){
            for (const target of pages)
            {
                target.generation++;
                target.room.release();
            }
            pages.length = 0;
            laying++;
            frameUsed = cursor = pendingFrom = pendingTo = 0;
            ring = null;
        },
    };
}
