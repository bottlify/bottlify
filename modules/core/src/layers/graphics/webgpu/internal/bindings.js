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

import { liesIn } from '../../../../system/buffer-now.js';
import { fnv1aKey } from '../../../../system/hash.js';
import { Use, onNow } from '../../../cache/scratch.js';
import { UniformBlock } from './kept-block.js';
import { ObjectCache, generationOf } from './object-cache.js';

/** Under which an object has its number: on the object itself, as a draw asks a dozen of them,
 * and a WeakMap's look was most of what finding a bind group took. */
const NUMBER = Symbol('resource number');
let nextIdentity = 1;

/** On a view, the texture it is of; on a texture, the numbers of its views that were bound, one
 * or a list. */
const TEXTURE = Symbol('texture of a view');
const BOUND_VIEWS = Symbol('numbers of the views bound');
const CREATE_VIEW = Symbol('the createView it had');
/** What a property out of sight is set by, written over for each. */
const HIDDEN = { value: /** @type {any} */ (undefined), writable: true };
/** @param {any} on @param {symbol | string} name @param {any} value */
const hide = (on, name, value)=>{
    HIDDEN.value = value;
    Object.defineProperty(on, name, HIDDEN);
    HIDDEN.value = undefined;
};

/** @this {any} @param {any} descriptor */
function viewOfOwn(descriptor){
    const view = this[CREATE_VIEW](descriptor);
    hide(view, TEXTURE, this);
    return view;
}
/** A texture whose views are known for its own, so that what names them goes with it
 * (`createGoneResources`). @param {any} texture */
export const ownsItsViews = texture=>{
    hide(texture, CREATE_VIEW, texture.createView);
    hide(texture, 'createView', viewOfOwn);
    return texture;
};

/** @param {any} resource @returns {number} */
const numbered = resource=>{
    const id = nextIdentity++;
    hide(resource, NUMBER, id);
    const texture = resource[TEXTURE];
    if (texture !== undefined)
    {
        const others = texture[BOUND_VIEWS];
        if (others === undefined)
        {
            hide(texture, BOUND_VIEWS, id);
        }
        else if (typeof others === 'number')
        {
            texture[BOUND_VIEWS] = [others, id];
        }
        else
        {
            others.push(id);
        }
    }
    return id;
};

/** The fewest resources gone that a look through what names them is made for. */
const GONE_AT_ONCE = 64;

/**
 * What was bound and is destroyed: the groups that name it can be bound no more, and each holds
 * some kilobytes in the GPU's process until its generation turns - a level's, after the next is
 * loaded. They are looked for once an eighth as many resources are gone as there are groups kept,
 * so a texture's end costs eight groups' look, however many are kept.
 *
 * @param {{ held: () => number, dropNaming: (gone: ReadonlySet<number>) => void }[]} caches
 */
export function createGoneResources(caches){
    /** Their numbers. @type {Set<number>} */
    const gone = new Set();
    /** @param {number} id */
    const add = id=>{
        gone.add(id);
    };
    return {
        /** @param {any} resource  a texture or a buffer, destroyed now */
        add(resource){
            const views = resource[BOUND_VIEWS] ?? resource[NUMBER];
            if (views === undefined)
            {
                return;
            }
            typeof views === 'number' ? add(views) : views.forEach(add);
            let held = 0;
            for (const cache of caches)
            {
                held += cache.held();
            }
            if (gone.size >= Math.max(GONE_AT_ONCE, held >> 3))
            {
                for (const cache of caches)
                {
                    cache.dropNaming(gone);
                }
                gone.clear();
            }
        },
    };
}

/** On a binding's word, that a buffer's three follow: its number, the offset and the size. */
const OF_BUFFER = 1 << 30;

/** Whether a group's key names one of them. @param {Int32Array} words @param {ReadonlySet<number>} gone */
const namesGone = (words, gone)=>{
    for (let at = 1; at < words.length; at += (words[at] & OF_BUFFER) !== 0 ? 4 : 2)
    {
        if (gone.has(words[at + 1]))
        {
            return true;
        }
    }
    return false;
};

/**
 * A stable per-object number, so a cache key can name a GPU object without
 * holding it alive or relying on how it prints.
 *
 * @param {object} resource
 * @returns {number}
 */
export const resourceId = resource=>/** @type {any} */ (resource)[NUMBER] ?? numbered(resource);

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
    let last = -1;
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
export const GROUP_GENERATION = generationOf('bind group');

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
 * @typedef {{ words: Int32Array, group: any, next: KeptGroup | undefined }} KeptGroup  a group
 *     and its key's words, with the next whose key has the same hash
 */

/**
 * The bind groups made (`object-cache.js`), found by the identity of what they bind
 * (`resourceId`): a destroyed texture or buffer is never handed to bind again, and its
 * successor is another object.
 *
 * @param {{ device: import('../contract.js').GpuDeviceLike, generation?: number,
 *     frames?: import('./scope.js').Cuts }} options
 * @returns {any}
 */
export function createBindingCache(options){
    const stats = { created: 0, reused: 0, letGo: 0,
        /** @type {Record<string, number>} what the misses met first, by kind */
        missedFor: /** @type {Record<string, number>} */ ({}) };
    /**
     * By an FNV-1a hash of their keys as words -- the layout, then each
     * entry's binding and what it binds -- a hit compared in full: a key is asked for on
     * every draw, and a string for it was most of what a draw left on the heap.
     *
     * @type {ObjectCache<number, KeptGroup>}
     */
    const groups = new ObjectCache('bind group', { generation: options.generation,
        frames: options.frames,
        letGo: first=>{
            for (let one = /** @type {KeptGroup | undefined} */ (first); one; one = one.next)
            {
                stats.letGo++;
            }
        } });
    let words = new Int32Array(64);
    const DESCRIPTOR = { label: /** @type {string | undefined} */ (undefined),
        layout: /** @type {any} */ (null), entries: /** @type {any} */ (null) };
    /** The first of the entries, handed on at once. @type {any[]} */
    const some = [];
    /** @param {any[]} entries @param {number} length */
    const firstOf = (entries, length)=>{
        if (entries.length === length)
        {
            return entries;
        }
        if (some.length !== length)
        {
            some.length = length;
        }
        for (let index = 0; index < length; index++)
        {
            some[index] = entries[index];
        }
        return some;
    };
    /** The kind of the first object met for the first time in the key being made. */
    let fresh = '';

    /** @param {any} resource @param {string} [kind] */
    const idOf = (resource, kind)=>{
        const id = resource[NUMBER];
        if (id !== undefined)
        {
            return id;
        }
        fresh = fresh === '' ? kind ?? kindOf(resource) : fresh;
        return numbered(resource);
    };

    /**
     * The key's words for `layout` and `entries`, how many.
     * @param {any} layout @param {any[]} entries @param {number} length @returns {number}
     */
    const wordsOf = (layout, entries, length)=>{
        const needed = 1 + length * 4;
        if (needed > words.length)
        {
            words = new Int32Array(Math.max(needed, words.length * 2));
        }
        let at = 0;
        fresh = '';
        words[at++] = idOf(layout, 'layout');
        for (let i = 0; i < length; i++)
        {
            const resource = entries[i].resource;
            const buffer = resource.buffer;
            words[at++] = buffer ? entries[i].binding | OF_BUFFER : entries[i].binding;
            if (buffer)
            {
                // The dynamic offset is not part of the group: it is given at
                // bind time, which is what lets one group serve every draw.
                // Its number tells a buffer from all else, so no kind is said.
                words[at++] = idOf(buffer, 'buffer');
                words[at++] = resource.offset === undefined ? 0 : resource.offset;
                words[at++] = resource.size === undefined ? -1 : resource.size;
            }
            else
            {
                words[at++] = idOf(resource);
            }
        }
        return at;
    };

    /** The group found last for each place, most often the next draw's too. @type {KeptGroup[]} */
    const lastAt = [];

    return {
        /**
         * @param {any} layout an explicit bind-group layout, never 'auto'
         * @param {any[]} entries
         * @param {string} [label]
         * @param {number} [place]  where it is bound: what was found there last is tried first
         * @param {number} [length]  how many of the entries it is of, the first
         */
        get(layout, entries, label, place = 0, length = entries.length){
            if (!layout || typeof layout !== 'object')
            {
                throw new Error('A bind group needs an explicit layout object');
            }
            const count = wordsOf(layout, entries, length);
            const last = lastAt[place];
            if (last !== undefined && sameWords(last.words, words, count))
            {
                stats.reused++;
                return last.group;
            }
            const hash = fnv1aKey(words, count);
            const first = groups.get(hash);
            for (let one = first; one !== undefined; one = one.next)
            {
                if (sameWords(one.words, words, count))
                {
                    stats.reused++;
                    lastAt[place] = one;
                    return one.group;
                }
            }
            const kind = fresh === '' ? 'combination' : fresh;
            stats.missedFor[kind] = (stats.missedFor[kind] ?? 0) + 1;
            // The browser reads them at the call, and keeps none.
            DESCRIPTOR.label = label;
            DESCRIPTOR.layout = layout;
            DESCRIPTOR.entries = firstOf(entries, length);
            const group = options.device.createBindGroup(DESCRIPTOR);
            DESCRIPTOR.layout = DESCRIPTOR.entries = null;
            const made = { words: words.slice(0, count), group, next: undefined };
            if (first === undefined)
            {
                groups.set(hash, made);
            }
            else
            {
                /** @type {KeptGroup} */ (made).next = first.next;
                first.next = made;
            }
            stats.created++;
            lastAt[place] = made;
            return group;
        },

        /**
         * Groups made and found again, held now and let go of, the generations turned,
         * and what each miss met first, by kind (`kindOf`; `combination` where every
         * object was met before).
         */
        stats(){
            return { ...stats, held: stats.created - stats.letGo, generations: groups.turns,
                missedFor: { ...stats.missedFor } };
        },

        held: ()=>stats.created - stats.letGo,

        /** Groups that name what is gone go. @param {ReadonlySet<number>} gone */
        dropNaming(gone){
            lastAt.length = 0;
            groups.cut(one=>{
                const names = namesGone(one.words, gone);
                stats.letGo += names ? 1 : 0;
                return names;
            });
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
 * A page of the ring: a frame that needs more takes several, so that no room is asked for
 * larger than the reserve a refused one falls back on (`cache/scratch.js` `RESERVE_BYTES`).
 */
const PAGE_BYTES = 1 << 20;
/**
 * The pages of one GPU buffer. A bind group names the buffer: a buffer a page made every group
 * a draw needs anew for each page, thousands in a game, and a group is given back by the
 * browser's collector alone.
 */
const PAGES_A_BUFFER = 4;
/** A whole number throughout: rounded as a fraction it was one on the heap. @param {number} size */
const alignTo = size=>(size + UNIFORM_ALIGNMENT - 1) & -UNIFORM_ALIGNMENT;

/**
 * @typedef {ReturnType<ReturnType<typeof createUniformPool>['recording']>} UniformRecording
 */

/**
 * @typedef {{ gpu: any, taken: boolean[] }} SharedBuffer  `taken`: its places, a page each
 * @typedef {{ buffer: any, base: number, shared: SharedBuffer | null, floats: Float32Array,
 *     words: Uint32Array, bytes: Uint8Array, holders: number, generation: number,
 *     room: import('../../../cache/scratch.js').Scratch, busy: boolean,
 *     use: Use }} UniformPage  `base`: where in the buffer it begins, whose `shared` place that
 *     is; `use`: of the frames of late, the most of it one took
 */

/** A queued command keeps the GPU address even when another recording fills the ring. */
export class UniformSlot {
    /** @param {UniformPage} page @param {number} at @param {number} size */
    constructor(page, at, size){
        this.page = page;
        this.generation = page.generation;
        this.buffer = page.buffer;
        this.offset = 0;
        this.dynamicOffset = page.base + at;
        this.size = size;
    }

    /** Where in its page it lies, in bytes. */
    get at(){
        return this.dynamicOffset - this.page.base;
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
        const start = this.at >>> 2;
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
    const least = options.capacity === undefined ? PAGE_BYTES : options.capacity;
    let capacity = least;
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
    /** Rings the open frame outgrew and may still read, let go of once it is submitted.
     * @type {UniformPage[]} */
    const outgrown = [];
    const releaseOutgrown = ()=>{
        for (let at = 0; at < outgrown.length; at++)
        {
            dropPage(outgrown[at]);
        }
        outgrown.length = 0;
    };
    /** @type {SharedBuffer[]} */
    const buffers = [];
    /** @param {number} size */
    const newBuffer = size=>options.device.createBuffer({
        label: `uniforms#${counts.created++}`, size, usage: options.usage });
    /**
     * Where a page's bytes lie on the GPU: a free place of a buffer several share, or, of
     * another size, a buffer of its own.
     *
     * @param {number} size
     */
    const placeOf = size=>{
        if (size !== PAGE_BYTES)
        {
            return { buffer: newBuffer(size), base: 0, shared: null };
        }
        let shared = buffers.find(one=>one.taken.includes(false));
        if (!shared)
        {
            shared = { gpu: newBuffer(PAGE_BYTES * PAGES_A_BUFFER),
                taken: new Array(PAGES_A_BUFFER).fill(false) };
            buffers.push(shared);
        }
        const place = shared.taken.indexOf(false);
        shared.taken[place] = true;
        return { buffer: shared.gpu, base: place * PAGE_BYTES, shared };
    };
    /** The first shared buffer stays: another in its place is every group made again. @param {UniformPage} one */
    const dropPage = one=>{
        const { shared } = one;
        if (shared === null)
        {
            one.buffer.destroy();
            return;
        }
        shared.taken[one.base / PAGE_BYTES] = false;
        if (shared !== buffers[0] && !shared.taken.includes(true))
        {
            buffers.splice(buffers.indexOf(shared), 1);
            shared.gpu.destroy();
        }
    };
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
     * Raised at each frame's end and each new ring: a block says the one it was laid in, and
     * handed again in that one binds the slot it has, with nothing copied or written again.
     */
    let laying = 1;

    const flush = ()=>{
        if (ring && pendingTo > pendingFrom)
        {
            options.queue.writeBuffer(ring, page.base + pendingFrom, staging, pendingFrom,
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
        ring && page.use.took(frameUsed);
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
            // With no room for another page, one outgrown by immediate bindings gives its own.
            const replace = ring && !page.holders && !options.nextPage;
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
                outgrown.push(page);
                ring = null;
            }
            staging = room.bytes(size, true);
            page = { ...placeOf(size), room, holders: 0, busy: false, generation: 1, use: new Use(),
                floats: new Float32Array(staging.buffer, staging.byteOffset, size >>> 2),
                words: new Uint32Array(staging.buffer, staging.byteOffset, size >>> 2),
                bytes: staging };
            pages.push(page);
            const mine = page;
            room.renewed = buffer=>{
                mine.floats = onNow(mine.floats, buffer);
                mine.bytes = onNow(mine.bytes, buffer);
                staging = page.bytes;
            };
        }
        capacity = staging.byteLength;
        ring = page.buffer;
        laying++;
        frameUsed = cursor = pendingFrom = pendingTo = 0;
    };

    /** @param {number} size */
    const reserve = size=>{
        const needed = alignTo(size);
        const tail = cursor + needed > capacity ? capacity - cursor : 0;
        if (ring && cursor + needed > capacity && page.holders)
        {
            make(Math.max(options.nextPage ? least : capacity, needed));
        }
        else if (needed > capacity || (ring && frameUsed + tail + needed > capacity))
        {
            // Another page beside it: room for one twice as large is what a full cache has not.
            make(Math.max(options.nextPage ? least : capacity * 2, needed));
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
            into.dynamicOffset = page.base + at;
            return into;
        }
        return { buffer: ring, offset: 0, size: block.byteLength, dynamicOffset: page.base + at };
    };

    /** Those given back, for the recordings to come: one a frame, and its list, were garbage.
     * @type {Recorded[]} */
    const spareRecorded = [];
    /** How many of them wait: the list is never shortened, or it makes its store anew each time. */
    let spareCount = 0;
    /** The uniforms of one recording, whose pages are held until it is replayed. */
    class Recorded {
        /** Whether it is a recording's; given back, it is another's to come. */
        open = false;
        /** The bytes reserved in it. */
        bytes = 0;
        /** The pages it holds, few: the first `pages` of the list, which is not cut short
         * as they are given back, or it would be made anew. @type {(UniformPage | null)[]} */
        held = [];
        pages = 0;

        /** @param {UniformPage} target */
        pin(target){
            for (let k = 0; k < this.pages; k++)
            {
                if (this.held[k] === target)
                {
                    return;
                }
            }
            this.held[this.pages++] = target;
            target.holders++;
        }

        /**
         * @param {number} count
         * @param {UniformSlot | null} [into]  filled and answered, a record its
         *     holder keeps rather than one made for each reservation
         */
        reserve(count, into = null){
            const at = reserve(count * 4);
            this.bytes += Math.max(count * 4, UNIFORM_ALIGNMENT);
            this.pin(page);
            page.floats.fill(0, at >>> 2, (at >>> 2) + count);
            if (!into)
            {
                return new UniformSlot(page, at, count * 4);
            }
            into.page = page;
            into.generation = page.generation;
            into.buffer = page.buffer;
            into.dynamicOffset = page.base + at;
            into.size = count * 4;
            return into;
        }

        /** @param {UniformSlot} slot */
        reuse(slot){
            if (slot.generation !== slot.page.generation)
            {
                return false;
            }
            this.pin(slot.page);
            counts.shared++;
            return true;
        }

        release(){
            for (let k = 0; k < this.pages; k++)
            {
                /** @type {UniformPage} */ (this.held[k]).holders--;
                this.held[k] = null;
            }
            this.pages = 0;
            if (this.open)
            {
                this.open = false;
                this.bytes = 0;
                spareRecorded[spareCount++] = this;
            }
        }
    }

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
                if (target.holders && liesIn(view, target.floats) && offset >= 0
                    && offset + view.byteLength <= target.floats.byteLength)
                {
                    addressNow.gpu = target.buffer;
                    addressNow.offset = target.base + offset;
                    return addressNow;
                }
            }
            throw new RangeError('a compute uniform must belong to a live recording');
        },

        recording(){
            const made = spareCount > 0 ? spareRecorded[--spareCount] : new Recorded();
            made.open = true;
            return made;
        },

        /**
         * @param {ArrayBufferView | UniformSlot | UniformBlock} given
         * @param {{ buffer: any, offset: number, size: number, dynamicOffset: number }} [into]
         *     Where the slot is written, rather than an object made for it: a
         *     caller that binds it at once and keeps nothing.
         * @returns {{ buffer: any, offset: number, size: number, dynamicOffset: number }}
         */
        allocate(given, into){
            if (given instanceof UniformSlot)
            {
                if (!into)
                {
                    return given;
                }
                into.buffer = given.buffer;
                into.offset = 0;
                into.size = given.size;
                into.dynamicOffset = given.dynamicOffset;
                return into;
            }
            const kept = given instanceof UniformBlock ? given : null;
            const block = kept ? kept.floats : /** @type {ArrayBufferView} */ (given);
            if (kept !== null && kept.laying === laying)
            {
                counts.shared++;
                return slotOf(block, kept.at, into);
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
            if (kept !== null)
            {
                kept.laying = laying;
                kept.at = at;
            }
            return slotOf(block, at, into);
        },

        /** Writes what was laid since the last write; before every submit. */
        flush,

        /**
         * A frame was shown, and submitted: the pages no recording holds that are far larger
         * than their use of late go, the ring made anew for it at the next block.
         */
        shown(){
            for (let at = pages.length - 1; at >= 0; at--)
            {
                const one = pages[at];
                const most = one.use.settled(one.bytes.byteLength);
                const isRing = ring !== null && one === page;
                // A page beside the ring's is all in use or not at all.
                if (most < 0 || one.holders || one.busy || (!isRing && most > 0
                    && one.bytes.byteLength <= least)
                    || (isRing && (pendingTo > pendingFrom || one.bytes.byteLength <= least)))
                {
                    continue;
                }
                pages.splice(at, 1);
                one.generation++;
                one.room.release();
                dropPage(one);
                if (isRing)
                {
                    ring = null;
                    capacity = Math.max(least, alignTo(most));
                    frameUsed = cursor = pendingFrom = pendingTo = 0;
                }
            }
        },

        /** The frame is submitted: the next may wrap onto its blocks. */
        endFrame(){
            for (let index = 0; index < pages.length; index++)
            {
                pages[index].busy = false;
            }
            releaseOutgrown();
            ring && page.use.took(frameUsed);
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
                dropPage(target);
            }
            pages.length = 0;
            releaseOutgrown();
            buffers.forEach(({ gpu })=>gpu.destroy());
            buffers.length = 0;
            laying++;
            frameUsed = cursor = pendingFrom = pendingTo = 0;
            ring = null;
        },
    };
}
