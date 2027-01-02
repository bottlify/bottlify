/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Surfaces and textures: how long they live, and what a lock does.
 *
 * Lifetime first, because it is the part that differs from ordinary COM and
 * therefore the part that gets recreated wrongly. Three rules that are not
 * derivable from the usual counting:
 *
 * - A texture and the surfaces of its levels share one count. Releasing the
 *   texture is visible on the surface and the other way round; they are one
 *   object with several faces, not a parent and its children.
 * - An implicit resource (the back buffer, the automatic depth stencil, the
 *   implicit swap chain) starts at zero and is never destroyed by reaching zero
 *   again. What its count actually drives is the *device's* count: the first
 *   reference takes one on the device, the last one gives it back. So `AddRef`
 *   on one whose count is zero is legal, and it increments the device.
 * - Binding is not owning. Setting a texture, an index buffer or a stream
 *   source changes no count, in either direction.
 *
 * The lock rules are in the same file because they are the other thing a
 * surface is for. The asymmetry of a double unlock cannot be derived: a surface
 * obtained from a texture forgives it, an offscreen plain surface and a cube
 * face do not.
 *
 * The reference-count methods are spelled `addRef`/`release` to match the COM
 * object model these are published through; everything else keeps its Direct3D
 * name, because that is the name the caller compiled against.
 */

import {
    D3DERR_INVALIDCALL, D3DFMT, D3DPOOL, D3DRTYPE, D3DUSAGE, D3D_OK, FORMAT_INFO, lockPitch,
    offsetOfRect, pitchedRows, pixelRowsTaken, surfaceBytes, surfacePitch,
} from './constants.js';
import { SURFACE_TYPE, surfaceIsLockable } from './validity.js';
import { halfToFraction, halvesToStored } from './half.js';
import { toHalf } from '../../../system/floats.js';

/**
 * D3DLOCK_READONLY, which is the same number in both versions of the API. Here
 * rather than imported because it decides which half of a lock's divergence is
 * being reported, and that is this file's own business.
 */
const D3DLOCK_READONLY = 0x00000010;

/**
 * D3DLOCK_NO_DIRTY_UPDATE: a lock whose writes the texture's dirty region does
 * not record, the same number in both versions.
 */
export const D3DLOCK_NO_DIRTY_UPDATE = 0x00008000;

/**
 * A word of guest memory a count is kept in, where guest code can take and
 * give back references itself (`bridge/internal/vtable.js`).
 *
 * @typedef {Object} CountCell
 * @property {number} address
 * @property {() => number} read
 * @property {(value: number) => void} write
 * @property {(expected: number, value: number) => number} [exchange]  `value` stored
 *           only if the word holds `expected`, indivisible against the guest's
 *           AddRef and Release on the process's other executors; answers what it held.
 */

/**
 * @typedef {Object} ReferenceCount
 * @property {number} value
 * @property {boolean} destroyed
 * @property {() => number} addRef
 * @property {() => number} release
 * @property {() => void} [hold]   The device's own reference, kept while the
 *           resource is bound and never counted in `value` (see below).
 * @property {() => void} [letGo]
 * @property {number} [held]  How many of those the device keeps now.
 * @property {(cell: CountCell | null) => void} place  Keeps the count in the
 *           cell from now on, or, given null, back on the host.
 * @property {number} placed  The address of the cell it is kept in, or 0.
 * @property {boolean} [shared]  Whether a texture and its levels are counted by it.
 * @property {ReferenceCount} [owner]  The count a first reference is one on:
 *           an implicit resource's device, whose count its crossings of zero
 *           move by one -- here, or in the guest's AddRef and Release when
 *           both counts are kept in cells.
 */

/**
 * A device's bindings of resources, each held (`hold`) while bound and let go when replaced, as
 * Windows keeps a bound resource alive past the program's last Release. Within a run of the
 * command ring (`begin`, `settle`) only what the run leaves bound is held and what it replaced
 * let go: no Release comes between a run's calls, as each plays the ring first.
 *
 * @extends {Map<number, any>}
 */
export class HeldBindings extends Map {
    /** Runs open, one within another. */
    #runs = 0;
    /** What the run found at each key it changed: the first `#changed` of each list. */
    #keys = /** @type {number[]} */ ([]);
    #found = /** @type {any[]} */ ([]);
    #changed = 0;
    /** How often a binding of it moved. */
    moves = 0;

    begin(){
        this.#runs++;
    }

    /** The run is over: its bindings held, then what they replaced let go. */
    settle(){
        if (--this.#runs > 0 || this.#changed === 0)
        {
            return;
        }
        const changed = this.#changed;
        for (let at = 0; at < changed; at++)
        {
            const now = super.get(this.#keys[at]);
            if (now !== this.#found[at])
            {
                now?.hold?.();
            }
        }
        this.#changed = 0;
        for (let at = 0; at < changed; at++)
        {
            const was = this.#found[at];
            this.#found[at] = null;
            if (super.get(this.#keys[at]) !== was)
            {
                was?.letGo?.();
            }
        }
    }

    /**
     * A key's value replaced: counted now, or at the run's end.
     * @param {number} key @param {any} was @param {any} value
     */
    #replace(key, was, value){
        if (was === value)
        {
            return;
        }
        this.moves++;
        if (this.#runs === 0)
        {
            value?.hold?.();
            was?.letGo?.();
            return;
        }
        for (let at = 0; at < this.#changed; at++)
        {
            if (this.#keys[at] === key)
            {
                return;
            }
        }
        this.#keys[this.#changed] = key;
        this.#found[this.#changed++] = was;
    }

    /** @param {number} key @param {any} value */
    set(key, value){
        this.#replace(key, super.get(key), value);
        return super.set(key, value);
    }

    /**
     * Unbound, and its place kept with nothing in it: a table emptied and filled again is made
     * anew by Safari, and a program unbinds its samplers at every pass.
     *
     * @param {number} key
     */
    delete(key){
        const was = super.get(key);
        this.#replace(key, was, undefined);
        if (was !== undefined)
        {
            super.set(key, undefined);
        }
        return was !== undefined;
    }

    clear(){
        // cold: at a Reset and at the device's or a state block's end.
        for (const [key, value] of super.entries())
        {
            this.#replace(key, value, undefined);
        }
        super.clear(); // cold: with the walk above
    }
}

/**
 * A binding's move from one resource to another: the device holds what it
 * binds, so a resource the program released to nothing while bound lives on
 * until it is unbound, as Windows keeps it (Wine's d3d9ex test_reset_ex).
 *
 * @param {any} previous @param {any} next
 * @returns {any} next
 */
export function rebound(previous, next){
    if (previous !== next)
    {
        next?.hold?.();
        previous?.letGo?.();
    }
    return next;
}

/**
 * The device's streams, whose records carry the binding's hold with them:
 * a record set over another moves it, and clearing them lets every one go. A state block's are
 * held the same.
 *
 * @template {{ buffer: any }} Binding
 * @extends {Map<number, Binding>}
 */
export class BindingMap extends Map {
    /** How often a stream was set here; one whose record is written in place is its device's. */
    moves = 0;

    /** @param {number} index @param {Binding} record */
    set(index, record){
        this.moves++;
        rebound(this.get(index)?.buffer ?? null, record.buffer);
        return super.set(index, record);
    }

    clear(){
        this.moves++;
        // cold: at a Reset and at the device's or a state block's end.
        for (const record of this.values())
        {
            record.buffer?.letGo?.();
        }
        super.clear(); // cold: with the walk above
    }
}

/**
 * A resource's count, kept in a class of its own: a texture's count is
 * reached at every SetTexture that binds or unbinds it, thousands of times a
 * frame on both sides of a graphics worker, and an object made by a literal
 * with getters of its own is one V8 keeps as a dictionary -- each look a hash
 * probe through memory long out of the cache.
 */
class Count {
    /** @type {CountOptions} */
    #options;
    #implicit;
    /** The program's count while no cell keeps it. */
    #kept;
    /** @type {CountCell | null} */
    #cell = null;
    #destroyed = false;
    /**
     * Told where the last of it goes by an unbinding and not a Release: whoever published it
     * takes its pointers back then. @type {(() => void) | null}
     */
    whenUnbound = null;
    /**
     * The device's references to it while bound. Windows keeps a bound
     * resource alive past the program's last Release, with a count of zero,
     * and hands the same object back when asked for what is bound; it goes
     * once it is unbound too.
     */
    #held = 0;

    /** @param {CountOptions} options */
    constructor(options){
        this.#options = options;
        this.#implicit = options.implicit === true;
        this.#kept = this.#implicit ? 0 : 1;
    }

    /** Read where it is kept: guest code may have moved it since. */
    get value(){
        return this.#cell ? this.#cell.read() : this.#kept;
    }

    /** @param {number} value */
    #store(value){
        if (this.#cell)
        {
            this.#cell.write(value);
        }
        else
        {
            this.#kept = value;
        }
    }

    /**
     * The count moved by `step` from what it holds, unless that is 0 and the
     * step down: the guest's AddRef and Release, on another executor, move a
     * placed count with `lock cmpxchg` meanwhile, and a read then a write of
     * it lost theirs -- a reference too many and the object never freed, or
     * one too few and freed while a thread still held it.
     *
     * @param {number} step  1 or -1
     * @returns {number}  what it was
     */
    #move(step){
        for (;;)
        {
            const was = this.value >>> 0;
            if (was === 0 && step < 0)
            {
                return 0;
            }
            const now = (was + step) >>> 0;
            const cell = this.#cell;
            if (cell?.exchange === undefined)
            {
                this.#store(now);
                return was;
            }
            if ((cell.exchange(was, now) >>> 0) === was)
            {
                return was;
            }
        }
    }

    #gone(){
        this.#options.onLastRef?.();
        this.#options.owner?.release();
        this.#destroyed = !this.#implicit;
    }

    get owner(){
        return this.#options.owner;
    }

    /**
     * Whether the last reference has gone for good. An implicit resource
     * never reaches this: the device owns it and hands out the same pointer
     * for as long as it lives, so its storage must not be reclaimed.
     */
    get destroyed(){
        return this.#destroyed;
    }

    addRef(){
        if (this.#destroyed)
        {
            throw new Error('AddRef on a resource whose last reference was released');
        }
        // The first reference is whoever's step took the count from 0: the
        // guest's AddRef takes it too for a count with an owner, and moves
        // the owner's as this does, once for the one crossing.
        const was = this.#move(1);
        if (was === 0)
        {
            this.#options.onFirstRef?.();
            this.#options.owner?.addRef();
        }
        return (was + 1) >>> 0;
    }

    release(){
        const was = this.#move(-1);
        if (was === 0)
        {
            return 0;
        }
        const left = was - 1;
        if (left === 0)
        {
            this.#options.onZero?.();
        }
        // An implicit resource outlives its own count: the device owns
        // it, so the pointer a program kept stays the same one. The program's
        // last reference may be the device's too, whose end unbound this and
        // ended it already.
        if (left === 0 && this.#held === 0 && !this.#destroyed)
        {
            this.#gone();
        }
        return left;
    }

    /** @param {CountCell | null} next */
    place(next){
        const value = this.value;
        this.#cell = next;
        this.#store(value);
    }

    get placed(){
        return this.#cell?.address ?? 0;
    }

    /** How many bindings of the device keep it: a ring that may unbind it is played first. */
    get held(){
        return this.#held;
    }

    // An implicit resource is the device's own for as long as the device
    // lives, so a binding has nothing to keep alive.
    hold(){
        if (!this.#implicit)
        {
            this.#held++;
        }
    }

    letGo(){
        if (this.#held === 0)
        {
            return;
        }
        this.#held--;
        if (this.#held === 0 && this.value === 0 && !this.#destroyed)
        {
            this.#gone();
            this.whenUnbound?.();
        }
    }
}

/**
 * @typedef {{ implicit?: boolean, owner?: ReferenceCount, onFirstRef?: () => void,
 *     onLastRef?: () => void, onZero?: () => void }} CountOptions
 */

/**
 * @param {CountOptions} [options]
 *        `onZero`: the program's count reached zero, whether or not the device
 *        still holds the resource bound. `owner`: the count the first
 *        reference takes one on and the last gives it back to
 *        (`ReferenceCount.owner`).
 * @returns {ReferenceCount}
 */
export function createReferenceCount(options = {}){
    return new Count(options);
}

/**
 * A container's count as its levels share it, with what the container gives
 * back when the count is over. A level holds a reference on its container, so
 * the last one can go through a level -- a program releases the texture and
 * then the surface it asked for -- and the storage has to go whichever it is.
 */
class SharedCount {
    /** Whoever keeps something by an object ends it for all of them (`seam/com.js`). */
    shared = true;
    /** @type {ReferenceCount} */
    #count;
    /** @type {{ retire: () => void }} */
    #container;
    /** `Count.whenUnbound`, told once the container has retired. @type {(() => void) | null} */
    #unbound = null;
    /** Told as the program's count reaches zero, through the container or a level: a renderer
     * drops what it keeps of it. @type {(() => void) | null} */
    whenZero = null;
    /** Told as the last binding or state block lets it go, the program's count at zero already.
     * @type {(() => void) | null} */
    whenLetGo = null;

    /** @param {ReferenceCount} count @param {{ retire: () => void }} container */
    constructor(count, container){
        this.#count = count;
        this.#container = container;
    }

    get value(){
        return this.#count.value;
    }

    get held(){
        return this.#count.held;
    }

    /** @param {(() => void) | null} told */
    set whenUnbound(told){
        this.#unbound = told;
    }

    hold(){
        this.#count.hold?.();
    }

    // The binding was the last thing keeping it: its storage goes now.
    letGo(){
        const was = this.#count.destroyed;
        this.#count.letGo?.();
        if (!was && this.#count.destroyed)
        {
            this.#container.retire();
            this.#unbound?.();
            this.whenLetGo?.();
        }
    }

    get destroyed(){
        return this.#count.destroyed;
    }

    addRef(){
        return this.#count.addRef();
    }

    release(){
        const left = this.#count.release();
        if (this.#count.destroyed)
        {
            this.#container.retire();
        }
        if (left === 0)
        {
            this.whenZero?.();
        }
        return left;
    }

    /** @param {CountCell | null} cell */
    place(cell){
        this.#count.place(cell);
    }

    get placed(){
        return this.#count.placed;
    }

    get owner(){
        return this.#count.owner;
    }
}

/**
 * What a resource answers of its count, read through its `counter`: getters
 * of one object, which every resource takes as its prototype. A literal's own
 * getters are closures each resource makes, and V8 keeps every object of such
 * a literal after the first as a dictionary -- the look at a bound texture's
 * `hold` at each SetTexture was a hash probe through memory long out of the
 * cache.
 */
const COUNTED = {
    /** @this {{ counter: { value: number } }} */
    get refCount(){
        return this.counter.value;
    },
    /**
     * Whether the last reference has gone for good: a resource its device or
     * chain owns outlives a count of zero, and the pointer a program kept
     * must still reach it (Wine's d3d8 and d3d9 test_refcount).
     *
     * @this {{ counter: { destroyed: boolean } }}
     */
    get destroyed(){
        return this.counter.destroyed;
    },
};

/**
 * A resource with `refCount` and `destroyed` read off its `counter`
 * (`COUNTED`), made with no getters of its own.
 *
 * @template T
 * @param {T} body
 * @returns {NoInfer<T> & { readonly refCount: number, readonly destroyed: boolean }}
 */
const counted = body=>Object.setPrototypeOf(body, COUNTED);

/**
 * The video memory a device reports as available: what it starts with, less
 * the bytes of the default-pool resources the program holds. A program that
 * sizes its pools by what is left is told less as it allocates, where a
 * number that never moved told it to keep allocating. (Wine's
 * test_vidmem_accounting, Direct3D 8 and 9: the answer falls by at least half
 * of what a run of default-pool render targets holds.) Nothing is refused for
 * it, as neither version refuses.
 *
 * @param {number} total
 */
export function createVideoMemory(total){
    let used = 0;
    /** The textures alive, by pool and whether the program may lock them. @type {Map<string, { count: number, bytes: number }>} */
    const textures = new Map();
    return {
        /**
         * A resource made in `pool`, holding `bytes`, or, once its last reference has gone, as
         * many less.
         *
         * @param {number} pool @param {number} bytes
         */
        counts(pool, bytes){
            used += pool === D3DPOOL.DEFAULT ? bytes : 0;
        },
        /**
         * A texture's bytes in the program's memory, where every pool's lie, counted for a
         * report until what it answers is called. One of the default pool not made dynamic is
         * never locked.
         *
         * @param {number} pool @param {number} usage @param {number} bytes
         * @returns {() => void}
         */
        takeTexture(pool, usage, bytes){
            const name = pool !== D3DPOOL.DEFAULT ? pool === D3DPOOL.MANAGED ? 'managed' : 'system'
                : (usage & D3DUSAGE.DYNAMIC) !== 0 ? 'default, dynamic'
                    : (usage & (D3DUSAGE.RENDERTARGET | D3DUSAGE.DEPTHSTENCIL)) !== 0
                        ? 'default, drawn into' : 'default, never locked';
            const held = textures.get(name) ?? { count: 0, bytes: 0 };
            textures.set(name, held);
            held.count++;
            held.bytes += bytes;
            return ()=>{
                held.count--;
                held.bytes -= bytes;
            };
        },
        /** `takeTexture`'s, for a report. */
        textures: ()=>Object.fromEntries([...textures].map(([name, held])=>[name, { ...held }])),
        /** In whole megabytes, as drivers answer, and never below nothing. */
        available: ()=>Math.max(0, total - used) & ~0xfffff,
    };
}

/**
 * The bytes of a mip chain, `levels` of them from the top, each half the one
 * above down to one texel.
 *
 * @param {number} format @param {number} width @param {number} height
 * @param {number} depth @param {number} levels
 */
export function chainBytes(format, width, height, depth, levels){
    let bytes = 0;
    for (let level = 0; level < Math.max(1, levels); level++)
    {
        bytes += surfaceBytes(format, Math.max(1, width >> level), Math.max(1, height >> level))
            * Math.max(1, depth >> level);
    }
    return bytes;
}

/**
 * A resource's priority, which a managed resource alone keeps: it is a hint
 * to the manager that evicts, and nothing else is ever evicted, so every
 * other pool reads back zero whatever it was told (Wine's d3d8 and d3d9
 * test_resource_priority). Setting answers the priority before.
 *
 * @param {number} pool  D3DPOOL
 */
function createPriority(pool){
    let priority = 0;
    return {
        /** @param {number} next @returns {number} */
        SetPriority(next){
            const was = priority;
            if (pool === D3DPOOL.MANAGED)
            {
                priority = next >>> 0;
            }
            return was;
        },
        /** @returns {number} */
        GetPriority: ()=>priority,
    };
}

/**
 * The filter a texture's generated levels are made with (Wine's d3d9
 * test_mipmap_gen): linear until told otherwise, and D3DTEXF_NONE refused,
 * since a level has to be made somehow. GenerateMipSubLevels and
 * PreLoad are the renderer's to answer; here they do nothing.
 */
function createAutoGenFilter(){
    let filter = D3DTEXF_LINEAR;
    return {
        /** @param {number} next @returns {number} */
        SetAutoGenFilterType(next){
            if (next === D3DTEXF_NONE)
            {
                return D3DERR_INVALIDCALL;
            }
            filter = next;
            return D3D_OK;
        },
        /** @returns {number} */
        GetAutoGenFilterType: ()=>filter,
        GenerateMipSubLevels(){},
        PreLoad(){},
    };
}

/** D3DTEXF_NONE and D3DTEXF_LINEAR, the same numbers in both versions. */
const D3DTEXF_NONE = 0;
const D3DTEXF_LINEAR = 2;

/**
 * @typedef {Object} LockedRect
 * @property {number} pBits   Byte address of the first pixel of the locked area.
 * @property {number} Pitch   Bytes between two rows, unchanged by a partial lock.
 */

/**
 * @typedef {Object} LockRectangle
 * @property {number} left
 * @property {number} top
 * @property {number} right
 * @property {number} bottom
 */

/**
 * A surface's description, complete.
 *
 * Every field either version of the structure has a slot for, whether or not
 * anything here varies it, because a descriptor is written into memory the
 * program supplied -- usually a local -- and a field nobody fills keeps
 * whatever was on that stack. The program then reads a number we never gave
 * it. `Size` is the dangerous one: it is the surface's length in bytes, D3D8's
 * structure has a slot for it, and a program sizing a copy from it was sizing
 * it from its own stack garbage.
 *
 * @typedef {Object} SurfaceDesc
 * @property {number} Type
 * @property {number} Format
 * @property {number} Usage
 * @property {number} Pool
 * @property {number} Size    In bytes. D3D8's structure only; D3D9 dropped it.
 * @property {number} MultiSampleType
 * @property {number} MultiSampleQuality  D3D9's structure only; D3D8 has no slot.
 * @property {number} Width
 * @property {number} Height
 */

/**
 * @typedef {Object} Surface
 * @property {number} base            Byte address the surface's own storage starts at.
 * @property {number} pitch           The bytes from one row to the next.
 * @property {string} kind            A SURFACE_TYPE.
 * @property {number} refCount
 * @property {boolean} destroyed      Whether its last reference has gone for good.
 * @property {() => boolean} reachable  Whether a pointer to it still reaches it at a count
 *           of zero: while its device or chain owns it.
 * @property {{ place: (cell: CountCell | null) => void, placed: number }} counter
 * @property {() => number} addRef
 * @property {() => number} release
 * @property {() => void} hold     The device binds it as a target.
 * @property {() => void} letGo
 * @property {(out: LockedRect, rect?: LockRectangle | null, flags?: number)
 *            => number | Promise<number>} LockRect
 *           A promise when the surface is a render target whose pixels are
 *           read back first; the bridge suspends the caller on it.
 * @property {() => number} UnlockRect
 * @property {(out: { desc?: SurfaceDesc }) => number} GetDesc
 * @property {number} lockFlags   The flags of the lock in force, if one is.
 * @property {LockRectangle | null} lockRect  The rectangle the lock in force
 *           names; null for the whole surface.
 * @property {boolean} locked      Whether the program holds a lock on it.
 * @property {any} [container]    The texture a level belongs to; absent for a surface of its own.
 * @property {(rect: LockRectangle | null) => void} noteWritten
 * @property {(gdi: SurfaceGdi, out: { dc?: number }) => number | Promise<number>} GetDC
 * @property {(handle: number, gdi: SurfaceGdi) => number} ReleaseDC
 */

/**
 * @typedef {Object} SurfaceGdi  How a device context over guest pixels is made and unmade.
 * @property {(attributes: { width: number, height: number, pitch: number, bitCount: number,
 *   bits: number, palette: null, format: '565' | '555', sizeImage?: number,
 *   compression?: number, bitfields?: number[], target?: boolean }) => number} createSurfaceDc
 * @property {(handle: number) => void} deleteSurfaceDc
 */

/**
 * The formats a device context is handed out for (Wine's d3d9 test_getdc):
 * the bit count GDI is told, and for sixteen bits which layout. R8G8B8 is on
 * that list too, and no surface here is made in it.
 *
 * @type {Readonly<Record<number, { bitCount: number, format: '565' | '555',
 *     bitfields?: number[] }>>}
 */
const DC_FORMATS = Object.freeze({
    [D3DFMT.A8R8G8B8]: { bitCount: 32, format: '555' },
    [D3DFMT.X8R8G8B8]: { bitCount: 32, format: '555' },
    [D3DFMT.R5G6B5]: { bitCount: 16, format: '565', bitfields: [0xf800, 0x07e0, 0x001f] },
    [D3DFMT.X1R5G5B5]: { bitCount: 16, format: '555', bitfields: [0x7c00, 0x03e0, 0x001f] },
    [D3DFMT.A1R5G5B5]: { bitCount: 16, format: '555', bitfields: [0x7c00, 0x03e0, 0x001f] },
});

/** BI_BITFIELDS: what GetObject says a 16-bit surface's section is laid out as. */
const BI_BITFIELDS = 3;

/**
 * @typedef {Object} SurfaceOptions  What a surface is, and what a texture's all are.
 * @property {string} type            A SURFACE_TYPE.
 * @property {number} format
 * @property {number} pool
 * @property {number} usage
 * @property {ReferenceCount} count
 * @property {boolean} [lockable]     Only a render target is asked this at creation.
 * @property {boolean} [tight]        Rows with no gap between them, as in memory a Direct3D
 *           9Ex program hands over for the surface (Wine's d3d9ex test_user_memory: an
 *           L8 row of 33 pixels is 33 bytes), where a surface of the runtime's own starts
 *           each row on four bytes.
 * @property {boolean} [forgivesDoubleUnlock]
 * @property {boolean} [rejectsMalformedRects]
 *           Whether a lock rectangle outside the surface, or with its edges
 *           the wrong way round, is refused. The later runtime refuses it;
 *           the earlier accepted it and programs relied on that, so which
 *           applies is the device's to say.
 * @property {boolean} [checksRectsInEveryPool]
 *           Such a rectangle is refused in every pool, not only video
 *           memory: Direct3D 8's image surfaces and cube faces.
 * @property {boolean} [clearsFailedLock]
 *           A lock refused hands back a null address and a pitch of zero:
 *           Direct3D 8's image surfaces and cube faces (Wine's d3d8
 *           test_lockrect_invalid).
 * @property {number} [resourceType]  D3DRTYPE_SURFACE unless a texture level says otherwise.
 * @property {((api: string, detail: string, severity?: 'loss') => void) | null} [divergence]
 *           Where "this call succeeded and did not do all of what it promises"
 *           goes. A render target lives on the GPU; without `pixels` its bytes
 *           are not read back into the guest's copy, so a lock of one hands out
 *           somewhere to read that holds something other than what was drawn.
 * @property {TargetPixels} [pixels]
 *           How a render target's pixels cross between the GPU and its guest
 *           bytes. Given, a lock reads them back first and the caller waits;
 *           an unlock after a write hands the bytes over.
 * @property {SurfaceLocks} [locks]  Shared by the surfaces of one texture.
 * @property {(place: number, rect: LockRectangle | null) => void} [dirtied]
 *           Told at an unlock what the lock may have written -- its
 *           rectangle, or null for all of it -- unless the lock was read-only
 *           or asked for no dirty update.
 * @property {UnlockNotice} [unlocked]  Told of every unlock that is not refused.
 */

/**
 * @typedef {Object} TargetPixels
 * @property {(surface: Surface) => Promise<void> | null} readBack
 *           Settles once its guest bytes are what the GPU holds; null where they are, or where
 *           the played device answers.
 * @property {(surface: Surface) => boolean} asked  whether the last `readBack` had to ask
 * @property {(surface: Surface) => void} lost  what was asked for did not come
 * @property {(surface: Surface) => void} written  the guest bytes are newer than the GPU's now
 */

/**
 * Which of a resource's surfaces was unlocked, the flags of its lock, and the rectangle it
 * named, null for all of it or where no lock was held.
 *
 * @typedef {(place: number, flags: number, rect: LockRectangle | null) => void} UnlockNotice
 */

/**
 * The locks of a resource's surfaces, by place, whether a surface was ever asked for or not:
 * a lock taken through a texture is its level's surface's too.
 */
class SurfaceLocks {
    /** How many are held. */
    count = 0;
    /** The surface a context is held on: the resource's one lock then. @type {object | null} */
    dc = null;
    /** Each place's last lock: its flags, twice, and one while it is held. @type {number[]} */
    #said = [];
    /** @type {(LockRectangle | null)[]} */
    #rects = [];

    /** @param {number} place */
    held(place){
        return (this.#said[place] ?? 0) % 2 === 1;
    }

    /** @param {number} place @returns {number} the flags of its last lock */
    flags(place){
        return Math.floor((this.#said[place] ?? 0) / 2);
    }

    /** @param {number} place @returns {LockRectangle | null} */
    rect(place){
        return this.#rects[place] ?? null;
    }

    /** @param {number} place @param {number} flags @param {LockRectangle | null} rect */
    take(place, flags, rect){
        while (this.#said.length <= place)
        {
            this.#said.push(0);
            this.#rects.push(null);
        }
        this.#said[place] = (flags >>> 0) * 2 + 1;
        this.#rects[place] = rect;
        this.count++;
    }

    /** @param {number} place */
    give(place){
        this.#said[place]--;
        this.count--;
    }
}

/**
 * The distance between a surface's rows: `surfacePitch`, or tight in the program's memory.
 *
 * @param {{ format: number, tight?: boolean }} how @param {number} width
 */
const pitchFor = (how, width)=>(how.tight === true
    ? width * (FORMAT_INFO[how.format]?.bytesPerPixel ?? 0) || surfacePitch(how.format, width)
    : surfacePitch(how.format, width));

/**
 * A lock of the surface at a place of its resource, made or not yet: `surface` is null then,
 * and only a surface of its own has pixels to read back.
 *
 * @param {SurfaceOptions} how @param {SurfaceLocks} locks @param {number} place
 * @param {number} width @param {number} height @param {number} base
 * @param {object | null} surface @param {LockedRect} out
 * @param {LockRectangle | null} rect @param {number} flags
 */
function lockSurface(how, locks, place, width, height, base, surface, out, rect, flags){
    if (locks.held(place) || !surfaceIsLockable(how) || locks.dc !== null)
    {
        return D3DERR_INVALIDCALL;
    }
    // Only video memory checks the rectangle: a lock of system,
    // scratch or managed memory takes any, as Windows does
    // (test_surface_blocks, test_lockrect_invalid).
    if (rect && ((how.rejectsMalformedRects === true && how.pool === D3DPOOL.DEFAULT)
        || how.checksRectsInEveryPool === true)
        && !(rect.left >= 0 && rect.top >= 0 && rect.left < rect.right
            && rect.top < rect.bottom && rect.right <= width
            && rect.bottom <= height))
    {
        return D3DERR_INVALIDCALL;
    }
    // A compressed surface in video memory locks whole blocks: a
    // rectangle that cuts one is refused there, and taken in every
    // other pool (test_surface_blocks).
    const block = FORMAT_INFO[how.format]?.blockSize ?? 1;
    if (rect && block > 1 && how.pool === D3DPOOL.DEFAULT
        && how.format !== D3DFMT.ATI1 && how.format !== D3DFMT.ATI2
        && ((rect.left | rect.top) % block !== 0
            || (rect.right % block !== 0 && rect.right !== width)
            || (rect.bottom % block !== 0 && rect.bottom !== height)))
    {
        return D3DERR_INVALIDCALL;
    }
    // A surface that lives on the GPU is not copied back into the
    // guest's own bytes, and the guest's bytes are not copied onto the
    // GPU when the lock ends. The lock is right to succeed -- refusing
    // it sends a program that asked for a lockable surface down a path
    // it was not written for -- but it is two different wrongs
    // depending on which way the program means to use it, and only one
    // of them is a lost picture.
    //
    // Said apart because a read-only lock discards nothing, and warning
    // that it does would be a false report of the more serious fault. A
    // texture level is neither: its unlock uploads what was written.
    const target = how.type === SURFACE_TYPE.RENDER_TARGET;
    if (target || how.type === SURFACE_TYPE.DEPTH_STENCIL)
    {
        if (!(target && how.pixels))
        {
            how.divergence?.('Direct3D', (flags & D3DLOCK_READONLY) !== 0
                ? `a read of a ${how.type} surface is accepted and hands out guest`
                    + ' memory that the rendered pixels are never copied into'
                : `a write to a ${how.type} surface is accepted and goes into guest`
                    + ' memory that the unlock never copies to the surface, so what the'
                    + ' program draws by hand is discarded');
        }
    }
    locks.take(place, flags, rect);
    // The width for ATI1 and ATI2 (`pixelRowsTaken`).
    const pitch = how.tight === true ? pitchFor(how, width) : lockPitch(how.format, width);
    out.Pitch = pitch;
    out.pBits = base
        + (rect ? offsetOfRect(how.format, pitch, rect) : 0);
    // The pointer is handed out only once the bytes behind it are the
    // target's pixels; the caller is suspended until then.
    const coming = target ? how.pixels?.readBack(/** @type {Surface} */ (surface)) : null;
    return coming ? coming.then(()=>D3D_OK) : D3D_OK;
}

/**
 * @param {SurfaceOptions} how @param {SurfaceLocks} locks @param {number} place
 * @param {object | null} surface  as `lockSurface`'s
 */
function unlockSurface(how, locks, place, surface){
    if (!locks.held(place))
    {
        // A context held on another surface of the resource is the
        // resource's lock, and this is one of its surfaces.
        // Only a level that could have been locked forgives: one in
        // video memory that never could refuses (test_resource_access).
        const forgiven = (how.forgivesDoubleUnlock === true && surfaceIsLockable(how))
            || (locks.dc !== null && locks.dc !== surface);
        if (forgiven)
        {
            how.unlocked?.(place, locks.flags(place), null);
        }
        return forgiven ? D3D_OK : D3DERR_INVALIDCALL;
    }
    const flags = locks.flags(place);
    const rect = locks.rect(place);
    locks.give(place);
    if (how.type === SURFACE_TYPE.RENDER_TARGET && how.pixels
        && (flags & D3DLOCK_READONLY) === 0)
    {
        how.pixels.written(/** @type {Surface} */ (surface));
    }
    if ((flags & (D3DLOCK_READONLY | D3DLOCK_NO_DIRTY_UPDATE)) === 0)
    {
        how.dirtied?.(place, rect);
    }
    how.unlocked?.(place, flags, rect);
    return D3D_OK;
}

/**
 * A surface. A class, its methods the prototype's and what a texture's surfaces share kept
 * once (`SurfaceOptions`): a program holds these by the ten thousand, one a level, and a
 * literal with its closures was four kilobytes each on every thread.
 *
 * @implements {Surface}
 */
class ResourceSurface {
    #how;
    #width;
    #height;
    #locks;
    /** @type {number | null} */
    #dc = null;
    /** @type {SurfaceDesc | null} */
    #desc = null;
    /** @type {number | null} */
    #base;

    /**
     * @param {SurfaceOptions} how @param {number} width @param {number} height
     * @param {number | null} base  null where its texture has no storage yet (`unkept`)
     * @param {any} container @param {number} place
     */
    constructor(how, width, height, base, container, place){
        this.#how = how;
        this.#width = width;
        this.#height = height;
        this.#locks = how.locks ?? new SurfaceLocks();
        this.#base = base;
        this.pitch = pitchFor(how, width);
        /** As a texture's. */
        this.lines = pixelRowsTaken(how.format) ? 1 : FORMAT_INFO[how.format]?.blockSize ?? 1;
        // Where guest code may count its references (`ReferenceCount.place`).
        this.counter = how.count;
        if (container)
        {
            this.container = container;
        }
        /** Which of its container's it is. */
        this.place = place;
    }

    get refCount(){
        return this.counter.value;
    }

    get destroyed(){
        return this.counter.destroyed;
    }

    /** Where its texels lie: a texture with no storage makes it for this. */
    get base(){
        return this.#base ??= /** @type {number} */ (this.container.levelBase(
            Math.floor(this.place / this.container.levels), this.place % this.container.levels));
    }

    /** Which of the five shapes this is: what a copy or a fill may do depends on it. */
    get kind(){
        return this.#how.type;
    }

    /** A refused lock hands back a null address and a zero pitch (`clearsFailedLock`). */
    get clearsFailedLock(){
        return this.#how.clearsFailedLock === true;
    }

    /** Whether the program holds a lock on it: a copy from it is refused then. */
    get locked(){
        return this.#locks.held(this.place);
    }

    /** Only meaningful while the surface is locked. */
    get lockFlags(){
        return this.#locks.flags(this.place);
    }

    /** Only meaningful while the surface is locked. */
    get lockRect(){
        return this.#locks.rect(this.place);
    }

    reachable(){
        return !this.counter.destroyed;
    }

    addRef(){
        return this.counter.addRef();
    }

    release(){
        return this.counter.release();
    }

    /** The device binds it as a target (see `createReferenceCount`). */
    hold(){
        this.counter.hold?.();
    }

    letGo(){
        this.counter.letGo?.();
    }

    /** @param {{ desc?: SurfaceDesc }} out */
    GetDesc(out){
        const how = this.#how;
        // Kept once asked for: a renderer asks at every draw, a program most often never.
        out.desc = this.#desc ??= {
            Type: how.resourceType ?? D3DRTYPE.SURFACE,
            Format: how.format,
            Usage: how.usage,
            Pool: how.pool,
            // The same arithmetic the storage was allocated with, so a program that
            // reads the surface by this length reads inside it.
            Size: surfaceBytes(how.format, this.#width, this.#height),
            // Nothing here creates a multisampled surface. Said rather than left
            // unwritten: D3DMULTISAMPLE_NONE is zero, and a program reading a
            // stack-garbage sample type off its own frame concludes anything.
            MultiSampleType: 0,
            MultiSampleQuality: 0,
            Width: this.#width,
            Height: this.#height,
        };
        return D3D_OK;
    }

    /**
     * A rectangle outside the surface, or with its edges the wrong way
     * round, is accepted unless the device says otherwise: the later
     * runtime rejects it, the earlier did not, and programs were written
     * against each.
     *
     * @param {LockedRect} out
     *        Left exactly as it was when the lock fails -- callers read it
     *        back unconditionally and would otherwise follow a pointer the
     *        failed call invented.
     * @param {LockRectangle | null} [rect]
     * @param {number} [flags]
     */
    LockRect(out, rect = null, flags = 0){
        return lockSurface(this.#how, this.#locks, this.place, this.#width, this.#height,
            this.base, this, out, rect, flags);
    }

    UnlockRect(){
        return unlockSurface(this.#how, this.#locks, this.place, this);
    }

    /**
     * Something other than a lock wrote a rectangle of the surface -- a
     * copy into it -- which a texture's dirty region records as a lock's
     * write would be.
     *
     * @param {LockRectangle | null} rect
     */
    noteWritten(rect){
        this.#how.dirtied?.(this.place, rect);
    }

    /**
     * A device context over the surface's own bytes. A render target's
     * pixels are read back first, as a lock's are, and the caller waits.
     *
     * @param {SurfaceGdi} gdi @param {{ dc?: number }} out  Written only on success.
     */
    GetDC(gdi, out){
        const how = this.#how;
        const layout = DC_FORMATS[how.format];
        // A surface that cannot be locked has no DC either: a back buffer
        // made without D3DPRESENTFLAG_LOCKABLE_BACKBUFFER (Wine's
        // test_lockable_backbuffer).
        if (!layout || !surfaceIsLockable(how) || this.locked || this.#locks.dc !== null
            || this.#locks.count > 0)
        {
            return D3DERR_INVALIDCALL;
        }
        const handle = gdi.createSurfaceDc({
            width: this.#width, height: this.#height, pitch: this.pitch,
            bitCount: layout.bitCount, bits: this.base, palette: null,
            format: layout.format,
            // The section GetObject describes says no image size, and a
            // 16-bit one its masks (Wine's test_getdc).
            sizeImage: 0,
            target: how.type === SURFACE_TYPE.RENDER_TARGET,
            ...(layout.bitfields ? { compression: BI_BITFIELDS, bitfields: layout.bitfields }
                : {}),
        });
        if (handle === 0)
        {
            return D3DERR_INVALIDCALL;
        }
        this.#dc = handle;
        this.#locks.dc = this;
        const answer = ()=>{
            out.dc = handle;
            return D3D_OK;
        };
        const coming = how.type === SURFACE_TYPE.RENDER_TARGET
            ? how.pixels?.readBack(this) : null;
        return coming ? coming.then(answer) : answer();
    }

    /** Whether the last lock or context waited for the GPU's pixels, where one is a target's. */
    get pixelsAsked(){
        return this.#how.pixels?.asked(this) ?? true;
    }

    /** They were asked for and did not come. */
    pixelsLost(){
        this.#how.pixels?.lost(this);
    }

    /**
     * Whatever was drawn through the context is taken up the way an
     * unlock after a write takes it up, through whichever unlock the
     * surface has now -- a renderer tracking a texture level puts its own
     * in place.
     *
     * @param {number} handle @param {SurfaceGdi} gdi
     */
    ReleaseDC(handle, gdi){
        if (this.#locks.dc !== this || handle !== this.#dc)
        {
            return D3DERR_INVALIDCALL;
        }
        gdi.deleteSurfaceDc(handle);
        this.#dc = null;
        this.#locks.dc = null;
        this.#locks.take(this.place, 0, null);
        return this.UnlockRect();
    }
}

/**
 * A surface of its own.
 *
 * @param {SurfaceOptions & { width: number, height: number, base: number }} options
 * @returns {Surface}
 */
export const createSurface = options=>
    new ResourceSurface(options, options.width, options.height, options.base, null, 0);

/**
 * @typedef {Object} SurfaceMove
 *     One rectangle of one copy, as addresses in the guest's own memory.
 * @property {number} from
 * @property {number} to
 * @property {number} rowBytes
 * @property {number} rows
 * @property {number} fromPitch
 * @property {number} toPitch
 */

/** What a surface answers of itself, read before the next is asked. @type {{ desc?: SurfaceDesc }} */
const DESCRIBED = {};
/** @returns {SurfaceMove} */
const blankMove = ()=>({ from: 0, to: 0, rowBytes: 0, rows: 0, fromPitch: 0, toPitch: 0 });

/**
 * One rectangle of one surface moved to a point of another, as addresses. A
 * compressed format moves whole blocks: the rectangle is taken outward to them.
 *
 * @param {Surface} source @param {LockRectangle} rect
 * @param {Surface} destination @param {{ x: number, y: number }} point
 * @param {SurfaceMove} [move]  filled, one of its own if absent
 * @param {boolean} [placed]  false where the destination has no storage: `to` is then 0
 * @returns {SurfaceMove}
 */
export function rectMoveOf(source, rect, destination, point, move = blankMove(), placed = true){
    source.GetDesc(DESCRIBED);
    const from = /** @type {SurfaceDesc} */ (DESCRIBED.desc);
    destination.GetDesc(DESCRIBED);
    const to = /** @type {SurfaceDesc} */ (DESCRIBED.desc);
    const info = FORMAT_INFO[from.Format];
    const block = info.blockSize ?? 1;
    const blockBytes = info.blockBytes ?? info.bytesPerPixel;
    const fromPitch = source.pitch ?? surfacePitch(from.Format, from.Width);
    const toPitch = destination.pitch ?? surfacePitch(to.Format, to.Width);
    move.from = source.base + Math.floor(rect.top / block) * fromPitch
        + Math.floor(rect.left / block) * blockBytes;
    move.to = placed ? destination.base + Math.floor(point.y / block) * toPitch
        + Math.floor(point.x / block) * blockBytes : 0;
    // From the block the left edge falls in to the one the right edge
    // ends in: a rectangle that starts inside a block covers one more
    // than its width alone says.
    move.rowBytes = (Math.ceil(rect.right / block) - Math.floor(rect.left / block)) * blockBytes;
    move.rows = Math.ceil(rect.bottom / block) - Math.floor(rect.top / block);
    move.fromPitch = fromPitch;
    move.toPitch = toPitch;
    return move;
}

/**
 * A texture's dirty region, a rectangle of its top level, as it covers one
 * level: shrunk with the level and taken outward to whole texels.
 *
 * @param {LockRectangle} region @param {number} level
 * @param {number} width @param {number} height  The level's own extent.
 * @param {LockRectangle} into
 */
function regionAtLevel(region, level, width, height, into){
    into.left = Math.min(region.left >>> level, width - 1);
    into.top = Math.min(region.top >>> level, height - 1);
    into.right = Math.max(1, Math.min(width, outward(region.right, level)));
    into.bottom = Math.max(1, Math.min(height, outward(region.bottom, level)));
}

/**
 * One pixel of a D3DCOLOR in a format's own layout, as the little-endian
 * number its bytes spell: the format's width decides how many of them count.
 *
 * @param {number} format @param {number} colour
 * @returns {number}
 */
export function packBits(format, colour){
    return packerOf(format)(colour);
}

/** @param {number} c */
const packR5G6B5 = c=>((c >>> 8) & 0xf800) | ((c >>> 5) & 0x07e0) | ((c >>> 3) & 0x001f);
/** @param {number} c */
const packA1R5G5B5 = c=>((c >>> 16) & 0x8000) | ((c >>> 9) & 0x7c00) | ((c >>> 6) & 0x03e0)
    | ((c >>> 3) & 0x001f);
/** @param {number} c */
const packA4R4G4B4 = c=>((c >>> 16) & 0xf000) | ((c >>> 12) & 0x0f00) | ((c >>> 8) & 0x00f0)
    | ((c >>> 4) & 0x000f);
/** @param {number} c */
const packA8 = c=>c >>> 24;
// Luminance is the colour: the red byte stands in for it, the same way a
// sample replicates it into the channels it fills.
/** @param {number} c */
const packL8 = c=>(c >>> 16) & 0xff;
/** @param {number} c */
const packA8L8 = c=>((c >>> 16) & 0xff) | ((c >>> 16) & 0xff00);
/** @param {number} c */
const packA4L4 = c=>((c >>> 24) & 0xf0) | ((c >>> 20) & 0x0f);
// The 32-bit layouts, and a format with no layout here, which still gets a
// pixel of its own width so that a row packed from it is the row's length.
/** @param {number} c */
const packWhole = c=>c >>> 0;

/**
 * `packBits` for one format, chosen once: a loop over a surface's pixels
 * calls it rather than finding the format again for each of them.
 *
 * @param {number} format
 * @returns {(colour: number) => number}
 */
export function packerOf(format){
    switch (format)
    {
        case D3DFMT.R5G6B5:
            return packR5G6B5;
        case D3DFMT.X1R5G5B5:
        case D3DFMT.A1R5G5B5:
            return packA1R5G5B5;
        case D3DFMT.A4R4G4B4:
        case D3DFMT.X4R4G4B4:
            return packA4R4G4B4;
        case D3DFMT.A8:
            return packA8;
        case D3DFMT.L8:
            return packL8;
        case D3DFMT.A8L8:
            return packA8L8;
        case D3DFMT.A4L4:
            return packA4L4;
        default:
            return packWhole;
    }
}

/**
 * `count` pixels of four bytes, blue first, at `from` in `bgra`, packed in
 * the format's own layout into `into` at `to`. `into` may be `bgra` itself
 * with `to` at or before `from`: a pixel is read before its bytes are
 * written, and those never reach the next pixel's.
 *
 * @param {number} format @param {Uint8Array} bgra @param {number} from
 * @param {Uint8Array} into @param {number} to @param {number} count
 */
export function packPixels(format, bgra, from, into, to, count){
    const pack = packerOf(format);
    const width = FORMAT_INFO[format]?.bytesPerPixel ?? 4;
    for (let x = 0; x < count; x++)
    {
        const at = from + x * 4;
        const bits = pack(((bgra[at + 3] << 24) | (bgra[at + 2] << 16) | (bgra[at + 1] << 8)
            | bgra[at]) >>> 0);
        const out = to + x * width;
        into[out] = bits;
        if (width > 1)
        {
            into[out + 1] = bits >>> 8;
            if (width > 2)
            {
                into[out + 2] = bits >>> 16;
                if (width > 3)
                {
                    into[out + 3] = bits >>> 24;
                }
            }
        }
    }
}

/**
 * One pixel of a D3DCOLOR in a format's own layout, little-endian.
 *
 * @param {number} format @param {number} colour
 * @returns {Uint8Array}
 */
export function packColour(format, colour){
    const wide = FORMAT_INFO[format]?.wide;
    if (wide)
    {
        // Each channel the colour's fraction of 255, red first, as many as the
        // format has, in the format's own precision: a 32-bit float keeps all
        // of it and a 16-bit fraction spreads the byte over both of its bytes
        // (Wine's d3d9 test_colorfill), where through a half each lost bits.
        const channels = [16, 8, 0, 24].slice(0, wide.channels)
            .map(shift=>(colour >>> shift) & 0xff);
        if (wide.stored === 'float')
        {
            return new Uint8Array(Float32Array.from(channels, byte=>byte / 0xff).buffer);
        }
        if (wide.stored === 'unorm16')
        {
            return new Uint8Array(Uint16Array.from(channels, byte=>byte * 0x101).buffer);
        }
        return new Uint8Array(Uint16Array.from(channels, byte=>toHalf(byte / 0xff)).buffer);
    }
    const width = FORMAT_INFO[format]?.bytesPerPixel ?? 4;
    const bits = packBits(format, colour);
    return Uint8Array.from({ length: width }, (_, index)=>(bits >>> (index * 8)) & 0xff);
}

/**
 * Pixels read back off the GPU -- four bytes each, blue first, or a wide
 * format's half floats or 32-bit floats, the surface's whole extent -- into
 * the surface's guest bytes, packed the way its format lays a pixel out.
 * The read-back is the caller's to give up: it is packed where it lies.
 *
 * @param {Surface} surface
 * @param {Uint8Array} pixels
 * @param {import('../../../system/port.js').Port} guest
 */
export function writePixels(surface, pixels, guest){
    /** @type {{ desc?: SurfaceDesc }} */
    const out = {};
    surface.GetDesc(out);
    const desc = /** @type {SurfaceDesc} */ (out.desc);
    const bytesPerPixel = FORMAT_INFO[desc.Format].bytesPerPixel;
    const pitch = surfacePitch(desc.Format, desc.Width);
    const wide = FORMAT_INFO[desc.Format].wide;
    if (wide)
    {
        const count = desc.Width * desc.Height * wide.channels;
        if (wide.stored === 'unorm16')
        {
            // L16 takes just red from each RGBA texel. Even with padding
            // the packed row fits inside the row we have just consumed.
            const view = new DataView(pixels.buffer, pixels.byteOffset, pixels.byteLength);
            const step = wide.luminance ? 8 : 2;
            const channels = desc.Width * wide.channels;
            let source = 0;
            for (let y = 0; y < desc.Height; y++)
            {
                let to = y * pitch;
                for (let x = 0; x < channels; x++, source += step, to += 2)
                {
                    view.setUint16(to, halfToFraction(view.getUint16(source, true)), true);
                }
                pixels.fill(0, to, (y + 1) * pitch);
            }
            pixels = pixels.subarray(0, pitch * desc.Height);
        }
        else
        {
            // Half floats and native floats already have the stored precision.
            const stored = wide.stored === 'half' ? pixels.subarray(0, count * 2)
                : pixels.length === count * 4 ? pixels : halvesToStored('float', pixels, count);
            pixels = pitchedRows(stored, desc.Format, desc.Width, desc.Height);
        }
    }
    else if (bytesPerPixel !== 4 || pitch !== desc.Width * 4)
    {
        // A packed row at its pitch never reaches an unread BGRA row.
        const rowBytes = desc.Width * bytesPerPixel;
        for (let y = 0; y < desc.Height; y++)
        {
            packPixels(desc.Format, pixels, y * desc.Width * 4, pixels, y * pitch, desc.Width);
            pixels.fill(0, y * pitch + rowBytes, (y + 1) * pitch);
        }
        pixels = pixels.subarray(0, pitch * desc.Height);
    }
    writePackedRows(guest, surface.base, pitch, pixels);
}

/**
 * Where `writePixels` puts a surface's pixels, in one write: all of its bytes.
 *
 * @param {Surface} surface @returns {{ address: number, length: number }}
 */
export function pixelsWritten(surface){
    /** @type {{ desc?: SurfaceDesc }} */
    const out = {};
    surface.GetDesc(out);
    const { Format, Width, Height } = /** @type {SurfaceDesc} */ (out.desc);
    // cold: a whole picture read back, for which the program waits.
    return { address: surface.base, length: surfaceBytes(Format, Width, Height) };
}

/**
 * A surface's pixels as the renderer has them now, into the guest bytes of `into`: settled once
 * they are there, or once the renderer has said that it has none to give.
 *
 * @param {any} renderer @param {any} surface @param {any} into  a surface of the same shape
 * @param {import('../../../system/port.js').Port} guest @returns {Promise<any>}
 */
export function pixelsInto(renderer, surface, into, guest){
    // cold: a whole picture read back, for which the program waits.
    return renderer.readSurface(surface, (/** @type {Uint8Array} */ pixels)=>
        writePixels(into, pixels, guest));
}

/**
 * @param {Pick<import('../../../system/port.js').Port, 'setBytes'>} guest
 * @param {number} address @param {number} pitch @param {number} row
 * @param {Uint8Array} bytes
 * @param {number} [row]  bytes supplied per row, excluding any gaps to preserve
 */
export function writePackedRows(guest, address, pitch, bytes, row = pitch){
    if (pitch === row || bytes.length === row)
    {
        guest.setBytes(address, bytes);
        return;
    }
    for (let at = 0; at < bytes.length; at += row, address += pitch)
    {
        guest.setBytes(address, bytes.subarray(at, at + row));
    }
}

/**
 * The front buffer -- four bytes a pixel, blue first, as a read-back hands it
 * over -- into an A8R8G8B8 surface's guest bytes from its top-left corner,
 * as much of it as the surface holds. What is shown is opaque, whatever the
 * back buffer's own alpha bytes held; with nothing shown yet the surface is
 * black.
 *
 * @param {Surface} surface
 * @param {{ width: number, height: number, data: Uint8Array } | null} image
 * @param {import('../../../system/port.js').Port} guest
 */
export function writeFrontBuffer(surface, image, guest){
    /** @type {{ desc?: SurfaceDesc }} */
    const out = {};
    surface.GetDesc(out);
    const desc = /** @type {SurfaceDesc} */ (out.desc);
    const pitch = surfacePitch(desc.Format, desc.Width);
    const row = new Uint8Array(desc.Width * 4);
    for (let y = 0; y < desc.Height; y++)
    {
        row.fill(0);
        const within = image && y < image.height ? Math.min(desc.Width, image.width) : 0;
        if (image && within > 0)
        {
            row.set(image.data.subarray(y * image.width * 4, (y * image.width + within) * 4));
        }
        for (let x = 0; x < desc.Width; x++)
        {
            row[x * 4 + 3] = 0xff;
        }
        guest.setBytes(surface.base + y * pitch, row);
    }
    surface.noteWritten(null);
}

/**
 * @param {number} size
 * @param {number} level
 * @returns {number} the extent of a mip level, never smaller than one texel
 */
export function levelExtent(size, level){
    return Math.max(1, size >>> level);
}

/**
 * @typedef {Object} TextureOptions
 * @property {number} width
 * @property {number} height
 * @property {number} levels
 * @property {number} format
 * @property {number} pool
 * @property {number} usage
 * @property {() => ReferenceCount} count  made once it has room for its bytes
 * @property {(bytes: number) => number} allocate
 * @property {(address: number) => void} [free]
 *     Gives a level's storage back when the last reference goes. Absent in a
 *     build whose storage is a fabricated address rather than guest memory.
 * @property {boolean} [tight]  Its one level is the program's memory, its rows tight.
 * @property {boolean} [unkept]  Made without storage (`kept`).
 * @property {(texture: any, base: number) => void} [redirtied]  Told of a dirty region the
 *     program added, by where the chain of levels it is of lies.
 * @property {boolean} [cube]
 * @property {boolean} [rejectsMalformedRects]  Passed to every level's surface.
 * @property {boolean} [strictFaces]  A cube's faces refuse a malformed rectangle in
 *     every pool and clear a refused lock's answer, as Direct3D 8's do.
 * @property {boolean} [faceForgivesUnlock]  A cube's UnlockRect of a face not
 *     locked answers D3D_OK, as Direct3D 9's does (Wine's
 *     test_lockrect_invalid); its face's own surface still refuses one.
 */

/** A dirty region that is all of a face: what a texture starts with. */
const ALL = Symbol('all of it');

/**
 * Optional played-device implementation. A negative level marks an
 * explicit AddDirty call. A null result refuses it without changing held.
 * @template T
 * @typedef {(width: number, height: number, depth: number, faces: number, face: number,
 *     level: number, held: T | null, area: T | null,
 *     spare?: T | null) => T | null} DirtyMerger
 */

/** @param {LockRectangle} rect @param {number} width @param {number} height */
const rectWithin = (rect, width, height)=>rect.left >= 0 && rect.top >= 0
    && rect.left < rect.right && rect.top < rect.bottom
    && rect.right <= width && rect.bottom <= height;

/**
 * A texture and its levels, sharing one count.
 *
 * Locking through the texture and locking through the level's surface are the
 * same lock: a program that holds one and takes the other is asking twice for
 * the same storage, and gets told so.
 *
 * A class for the reason `ResourceSurface` is one.
 */
class ResourceTexture {
    #how;
    /** Its surfaces made so far, by face and level. @type {(Surface | undefined)[]} */
    #surfaces = [];
    /** What its surfaces are, one for all of them. @type {SurfaceOptions | null} */
    #surfaceHow = null;
    /** Who takes its bytes up. @type {UnlockNotice | null} */
    #unlocked = null;
    #block = 0;
    #faceBytes;
    #past;
    /**
     * Per face, what UpdateTexture carries from this texture, in texels of
     * the top level: all of it at first, then what locks and AddDirtyRect
     * add, until an update takes it (Wine's d3d8 and d3d9 add_dirty_rect_test).
     *
     * @type {(LockRectangle | typeof ALL | null)[]}
     */
    #dirty;
    /** @type {DirtyMerger<LockRectangle | typeof ALL> | undefined} */
    #mergeDirty;
    /** By face, the region last carried. @type {(LockRectangle | null)[]} */
    #carried = [];

    /** @param {DirtyMerger<LockRectangle | typeof ALL>} merge */
    useDirtyMerger(merge){
        this.#mergeDirty = merge;
    }
    #priority = 0;
    /** The most detailed level a managed texture lets a sample reach. */
    #lod = 0;
    #filter = D3DTEXF_LINEAR;

    /** @param {TextureOptions} how */
    constructor(how){
        this.#how = how;
        this.levels = how.levels;
        this.cube = how.cube === true;
        this.pool = how.pool;
        this.type = this.cube ? D3DRTYPE.CUBETEXTURE : D3DRTYPE.TEXTURE;
        this.#dirty = new Array(this.#faces).fill(ALL);
        const chain = this.#offsetOf(how.levels);
        this.#faceBytes = this.cube ? Math.ceil(chain / 16) * 16 : chain;
        // The last level's blocks may reach past its rows -- a 1x1 ATI2 level is
        // a block of sixteen bytes in one row of one -- and are read whole.
        const last = how.levels - 1;
        this.#past = Math.max(0, this.#offsetOf(last) + surfaceBytes(how.format,
            levelExtent(how.width, last), levelExtent(how.height, last)) - this.#faceBytes);
        // Every face's block as the texture is made. A renderer takes the top
        // level's at once and the others at the first draw that samples them; a
        // device made without one would place them later, and elsewhere, than its
        // twin with one (`remote/replay.js`) is given them. One `unkept` has none.
        how.unkept === true || this.#chainOf(0);
        // Where guest code may count its references (`ReferenceCount.place`): its device's from
        // now on, as one with no room for its bytes is no resource.
        this.counter = new SharedCount(how.count(), this);
    }

    get refCount(){
        return this.counter.value;
    }

    get destroyed(){
        return this.counter.destroyed;
    }

    /** The lines a row of its levels, `levelPitch` to the next, is of: a block's in one of them. */
    get lines(){
        return pixelRowsTaken(this.#how.format) ? 1
            : FORMAT_INFO[this.#how.format]?.blockSize ?? 1;
    }

    /** Its top level's width, height and depth; null for a cube, whose faces are given whole. */
    get extent(){
        return this.cube ? null : [this.#how.width, this.#how.height, 1];
    }

    /** Its lower levels are the device's to make, and the program sees the top one alone. */
    /** Its D3DFORMAT. */
    get format(){
        return this.#how.format;
    }

    get autoGen(){
        return (this.#how.usage & D3DUSAGE.AUTOGENMIPMAP) !== 0;
    }

    get #faces(){
        return this.cube ? 6 : 1;
    }

    /**
     * Each face's levels lie one after another, and a cube's faces one after
     * another, each from a 16-byte boundary, in one block, as Windows lays a
     * texture out: a program that locks the top level and writes on past its
     * end writes the next levels (Wine's d3d8 test_mipmap_upload, d3d9
     * test_miptree_layout). ATI1 and ATI2, which the runtime does not know as
     * blocks, take a pitch -- their width -- for every row of pixels.
     *
     * @param {number} level @returns {number} bytes before it in its face's chain
     */
    #offsetOf(level){
        const { format, width, height } = this.#how;
        const rowsTaken = pixelRowsTaken(format);
        let bytes = 0;
        for (let before = 0; before < level; before++)
        {
            const across = levelExtent(width, before);
            const down = levelExtent(height, before);
            bytes += rowsTaken ? lockPitch(format, across) * down
                : surfaceBytes(format, across, down);
        }
        return bytes;
    }

    /** @param {number} face @returns {number} where its chain starts */
    #chainOf(face){
        this.#block ||= this.#how.allocate(this.#faceBytes * this.#faces + this.#past);
        return this.#block + face * this.#faceBytes;
    }

    /**
     * Its storage given back as the last reference goes, here or through a
     * level (`SharedCount`).
     *
     * A texture's pixels come out of the one arena everything the guest is
     * handed comes out of, and a program sizes its own asset cache from
     * what that arena reports free. Keeping the pixels of a texture nobody
     * holds does not merely leak address space -- it tells the program it
     * is running out of memory, and a program told that evicts what it has
     * and loads it again, for ever.
     */
    retire(){
        this.#resume();
        if (this.#block)
        {
            this.#how.free?.(this.#block);
        }
        this.#block = 0;
        this.#surfaces.length = 0;
    }

    /** Its top level whole, once an update asked for it. @type {LockRectangle | null} */
    #all = null;
    /** Told once it is written again, or goes (`carried`). @type {((bytes: number) => void) | null} */
    #resumed = null;
    /**
     * An update carried it, and unless the program writes it again it is a copy of what the
     * GPU has.
     *
     * @param {(bytes: number) => void} idle  told its bytes, once until it is written again
     * @param {(bytes: number) => void} resumed  told them then, or as it goes
     */
    carried(idle, resumed){
        if (this.#resumed === null)
        {
            this.#resumed = resumed;
            idle(this.#faceBytes * this.#faces);
        }
    }

    #resume(){
        const told = this.#resumed;
        this.#resumed = null;
        told?.(this.#faceBytes * this.#faces);
    }

    /** @returns {LockRectangle} the whole top level */
    #whole(){
        return this.#all ??= Object.freeze({ left: 0, top: 0, right: this.#how.width,
            bottom: this.#how.height });
    }

    /** @param {number} face @param {LockRectangle | null} rect  null for all of it */
    #addDirty(face, rect){
        const held = this.#dirty[face];
        if (held === ALL)
        {
            return;
        }
        this.#dirty[face] = rect === null ? ALL : held ? {
            left: Math.min(held.left, rect.left), top: Math.min(held.top, rect.top),
            right: Math.max(held.right, rect.right),
            bottom: Math.max(held.bottom, rect.bottom),
        } : { ...rect };
    }

    /**
     * What a lock of a level wrote, or a copy into it: a region of the top level
     * scaled up; a rectangle that is not one of the level is all of it.
     *
     * @param {number} place @param {LockRectangle | null} rect
     */
    #levelWritten(place, rect){
        const { width, height } = this.#how;
        const face = Math.floor(place / this.levels);
        const level = place % this.levels;
        if (this.#mergeDirty)
        {
            const held = this.#dirty[face];
            if (held !== ALL)
            {
                this.#dirty[face] = this.#mergeDirty(width, height, 0, this.#faces, face,
                    level, held, rect, this.#carried[face]);
            }
            return;
        }
        const part = rect && rectWithin(rect, levelExtent(width, level),
            levelExtent(height, level)) ? rect : null;
        this.#addDirty(face, part && {
            left: part.left << level, top: part.top << level,
            right: Math.min(width, part.right << level),
            bottom: Math.min(height, part.bottom << level),
        });
    }

    /** @returns {SurfaceOptions} */
    #surfaceOptions(){
        const how = this.#how;
        const strict = this.cube && how.strictFaces === true;
        return {
            type: this.cube ? SURFACE_TYPE.CUBE : SURFACE_TYPE.TEXTURE_2D,
            format: how.format,
            pool: how.pool,
            usage: how.usage,
            count: this.counter,
            tight: how.tight,
            // Only a surface reached through a 2D texture forgives an unlock it
            // does not owe; a cube face does not, and that difference is
            // measured rather than reasoned about.
            forgivesDoubleUnlock: !this.cube,
            rejectsMalformedRects: how.rejectsMalformedRects,
            checksRectsInEveryPool: strict,
            clearsFailedLock: strict,
            locks: new SurfaceLocks(),
            dirtied: (place, rect)=>{
                this.#resume();
                this.#levelWritten(place, rect);
            },
            unlocked: (place, flags, rect)=>this.#unlocked?.(place, flags, rect),
        };
    }

    /** @param {number} face @param {number} level @returns {number} its place, or -1 */
    #placeOf(face, level){
        return face < 0 || face >= this.#faces || level < 0 || level >= this.levels ? -1
            : face * this.levels + level;
    }

    /**
     * A level's surface, made as the program asks for it: a lock of a level, or a renderer
     * reading it, does without.
     *
     * @param {number} face
     * @param {number} level
     * @returns {Surface | null}
     */
    #surfaceFor(face, level){
        const place = this.#placeOf(face, level);
        return place < 0 ? null : this.#surfaces[place] ??= new ResourceSurface(
            this.#surfaceHow ??= this.#surfaceOptions(), levelExtent(this.#how.width, level),
            levelExtent(this.#how.height, level), this.kept ? this.levelBase(face, level) : null,
            this, place);
    }

    /**
     * Where a level it has lies.
     *
     * @param {number} face @param {number} level @returns {number}
     */
    levelBase(face, level){
        return this.#chainOf(face) + this.#offsetOf(level);
    }

    /**
     * Whether it has storage. A texture of video memory nobody can lock is given its texels
     * by updates alone, which the renderer takes from where they come from: it is made
     * without, and has some only once an address in it is asked for.
     */
    get kept(){
        return this.#block !== 0;
    }

    /** @param {number} level @returns {number} the distance between a level's rows */
    levelPitch(level){
        return pitchFor(this.#how, levelExtent(this.#how.width, level));
    }

    /**
     * Has every unlock of a level told, whichever way it was locked.
     *
     * @param {UnlockNotice} told  given a place, `face * levels + level`
     */
    watchUnlocks(told){
        this.#unlocked = told;
    }

    /**
     * @param {number} face @param {number} level @param {LockedRect} out
     * @param {LockRectangle | null} rect @param {number} flags
     */
    #lock(face, level, out, rect, flags){
        const place = this.#placeOf(face, level);
        if (place < 0)
        {
            return D3DERR_INVALIDCALL;
        }
        const how = this.#surfaceHow ??= this.#surfaceOptions();
        if (!this.kept && !surfaceIsLockable(how))
        {
            return D3DERR_INVALIDCALL;
        }
        return lockSurface(how, /** @type {SurfaceLocks} */ (how.locks), place,
            levelExtent(this.#how.width, level), levelExtent(this.#how.height, level),
            this.levelBase(face, level), this.#surfaces[place] ?? null, out, rect, flags);
    }

    /** @param {number} face @param {number} level */
    #unlock(face, level){
        const place = this.#placeOf(face, level);
        if (place < 0)
        {
            return D3DERR_INVALIDCALL;
        }
        const how = this.#surfaceHow ??= this.#surfaceOptions();
        return unlockSurface(how, /** @type {SurfaceLocks} */ (how.locks), place,
            this.#surfaces[place] ?? null);
    }

    /**
     * A managed texture alone keeps a priority (`createPriority`).
     *
     * @param {number} next @returns {number}
     */
    SetPriority(next){
        const was = this.#priority;
        if (this.pool === D3DPOOL.MANAGED)
        {
            this.#priority = next >>> 0;
        }
        return was;
    }

    /** @returns {number} */
    GetPriority(){
        return this.#priority;
    }

    /**
     * The filter its generated levels are made with (`createAutoGenFilter`).
     *
     * @param {number} next @returns {number}
     */
    SetAutoGenFilterType(next){
        if (next === D3DTEXF_NONE)
        {
            return D3DERR_INVALIDCALL;
        }
        this.#filter = next;
        return D3D_OK;
    }

    /** @returns {number} */
    GetAutoGenFilterType(){
        return this.#filter;
    }

    GenerateMipSubLevels(){}

    /** The renderer's to answer as well: what was written of it goes to the GPU now. */
    PreLoad(){}

    /**
     * Only a managed texture keeps its level of detail; the call returns
     * no HRESULT, so for any other pool it is ignored and reads back as
     * zero (Wine's d3d9 test_lod). A level past the last is the last.
     *
     * @param {number} next
     * @returns {number} the level before
     */
    SetLOD(next){
        const was = this.#lod;
        if (this.pool === D3DPOOL.MANAGED)
        {
            this.#lod = Math.min(next >>> 0, this.levels - 1);
        }
        return was;
    }

    /** @returns {number} */
    GetLOD(){
        return this.#lod;
    }

    /**
     * Adds to what UpdateTexture carries from this texture: a rectangle
     * of the top level, or all of it for none. One that is empty or leaves
     * the level is refused.
     *
     * @param {LockRectangle | null} rect
     * @param {number} [face]
     */
    AddDirtyRect(rect, face = 0){
        if (this.#mergeDirty)
        {
            const held = this.#dirty[face];
            const next = this.#mergeDirty(this.#how.width, this.#how.height, 0, this.#faces,
                face, -1, held, rect, this.#carried[face]);
            if (!next)
            {
                return D3DERR_INVALIDCALL;
            }
            this.#dirty[face] = next;
            return D3D_OK;
        }
        if (face < 0 || face >= this.#faces
            || (rect && !rectWithin(rect, this.#how.width, this.#how.height)))
        {
            return D3DERR_INVALIDCALL;
        }
        this.#addDirty(face, rect);
        this.kept && this.#how.redirtied?.(this, this.#chainOf(face));
        return D3D_OK;
    }

    /**
     * What an update carries from one face, which it then no longer
     * holds; null when nothing was written since the last.
     *
     * @param {number} [face]
     * @returns {LockRectangle | null}
     */
    takeDirtyRegion(face = 0){
        const region = this.#dirty[face] ?? null;
        this.#dirty[face] = null;
        // Read by this update alone: the next mark is made in it.
        this.#carried[face] = region === ALL ? null : region;
        return region === ALL ? this.#whole() : region;
    }

    addRef(){
        return this.counter.addRef();
    }

    release(){
        return this.counter.release();
    }

    // Kept while a stage binds it (`HeldBindings`).
    hold(){
        this.counter.hold();
    }

    letGo(){
        this.counter.letGo();
    }

    /**
     * @param {number} level
     * @param {{ surface?: Surface }} out
     */
    GetSurfaceLevel(level, out){
        const surface = this.cube ? null : this.#surfaceFor(0, level);
        if (!surface)
        {
            return D3DERR_INVALIDCALL;
        }
        surface.addRef();
        out.surface = surface;
        return D3D_OK;
    }

    /**
     * @param {number} face
     * @param {number} level
     * @param {{ surface?: Surface }} out
     */
    GetCubeMapSurface(face, level, out){
        const surface = this.cube ? this.#surfaceFor(face, level) : null;
        if (!surface)
        {
            return D3DERR_INVALIDCALL;
        }
        surface.addRef();
        out.surface = surface;
        return D3D_OK;
    }

    /**
     * @param {number} level
     * @param {LockedRect} out
     * @param {LockRectangle | null} [rect]
     * @param {number} [flags]
     */
    LockRect(level, out, rect = null, flags = 0){
        return this.#lock(0, level, out, rect, flags);
    }

    /** @param {number} level */
    UnlockRect(level){
        return this.#unlock(0, level);
    }

    /**
     * @param {number} face
     * @param {number} level
     * @param {LockedRect} out
     * @param {LockRectangle | null} [rect]
     * @param {number} [flags]
     */
    LockCubeRect(face, level, out, rect = null, flags = 0){
        return this.#lock(face, level, out, rect, flags);
    }

    /**
     * @param {number} face
     * @param {number} level
     */
    UnlockCubeRect(face, level){
        const hr = this.#unlock(face, level);
        if (hr === D3D_OK || this.#how.faceForgivesUnlock !== true
            || this.#placeOf(face, level) < 0)
        {
            return hr;
        }
        const place = this.#placeOf(face, level);
        this.#unlocked?.(place, this.#surfaceHow?.locks?.flags(place) ?? 0, null);
        return D3D_OK;
    }
}

/** @param {TextureOptions} options */
export const createTexture = options=>new ResourceTexture(options);

/**
 * @typedef {Object} LockBox  A box of a volume in texels, its far edges exclusive.
 * @property {number} left
 * @property {number} top
 * @property {number} right
 * @property {number} bottom
 * @property {number} front
 * @property {number} back
 */

/**
 * @typedef {Object} LockedBox
 * @property {number} RowPitch    Bytes between two rows of a slice.
 * @property {number} SlicePitch  Bytes between two slices.
 * @property {number} pBits       Byte address of the first texel of the locked box.
 */

/**
 * A volume's description, every field either version's structure has.
 *
 * @typedef {Object} VolumeDesc
 * @property {number} Format
 * @property {number} Type    D3DRTYPE_VOLUME.
 * @property {number} Usage
 * @property {number} Pool
 * @property {number} Size    In bytes. D3D8's structure only.
 * @property {number} Width
 * @property {number} Height
 * @property {number} Depth
 */

/**
 * Whether a box lies inside a volume of this extent and is not empty along
 * any axis. A volume checks every box it is handed, in both versions (Wine's
 * d3d8 and d3d9 test_lockbox_invalid), where a surface's rectangle is checked
 * only by the later runtime.
 *
 * @param {LockBox} box @param {number} width @param {number} height @param {number} depth
 */
function boxWithin(box, width, height, depth){
    return box.left < box.right && box.top < box.bottom && box.front < box.back
        && box.right <= width && box.bottom <= height && box.back <= depth;
}

/**
 * @typedef {Object} VolumeOptions
 * @property {number} width
 * @property {number} height
 * @property {number} depth
 * @property {number} format   Uncompressed: a volume in blocks is never made here.
 * @property {number} pool
 * @property {number} usage
 * @property {number} base
 * @property {ReferenceCount} count  The texture's: a level is not counted apart from it.
 * @property {(box: LockBox | null) => void} [dirtied]
 *           Told at an unlock what the lock may have written, unless it was
 *           read-only or asked for no dirty update.
 */

/**
 * One level of a volume texture: slices of rows, each slice a surface's
 * worth, one after another.
 *
 * @param {VolumeOptions} options
 */
function createVolume(options){
    const rowPitch = surfacePitch(options.format, options.width);
    const slicePitch = surfaceBytes(options.format, options.width, options.height);
    const texelBytes = FORMAT_INFO[options.format]?.bytesPerPixel ?? 4;
    // A compressed volume is rows of blocks: a box is whole blocks across, or
    // reaches the edge, and is found by blocks.
    const block = FORMAT_INFO[options.format]?.blockSize ?? 1;
    const blockBytes = FORMAT_INFO[options.format]?.blockBytes ?? texelBytes;
    /** @param {LockBox} box */
    const blockAlignedBox = box=>block === 1
        || (box.left % block === 0 && box.top % block === 0
            && (box.right % block === 0 || box.right === options.width)
            && (box.bottom % block === 0 || box.bottom === options.height));
    // Wine's d3d8 and d3d9 test_volume_locking: a default-pool volume locks
    // only when it was made dynamic; every other pool's always does.
    const lockable = options.pool !== D3DPOOL.DEFAULT
        || (options.usage & D3DUSAGE.DYNAMIC) !== 0;
    let locked = false;
    let lockFlags = 0;
    /** @type {LockBox | null} */
    let lockBox = null;
    /** @type {VolumeDesc} */
    const desc = {
        Format: options.format,
        Type: D3DRTYPE.VOLUME,
        Usage: options.usage,
        Pool: options.pool,
        Size: slicePitch * options.depth,
        Width: options.width,
        Height: options.height,
        Depth: options.depth,
    };
    return counted({
        base: options.base,
        width: options.width,
        height: options.height,
        depth: options.depth,
        rowPitch,
        slicePitch,
        texelBytes,
        /** @type {any} the volume texture this is a level of */
        container: null,
        reachable: ()=>!options.count.destroyed,
        // Where guest code may count its references (`ReferenceCount.place`).
        counter: options.count,
        addRef: ()=>options.count.addRef(),
        release: ()=>options.count.release(),

        /** @param {{ desc?: VolumeDesc }} out */
        GetDesc(out){
            out.desc = desc;
            return D3D_OK;
        },

        /**
         * @param {LockedBox} out  Written only when the lock succeeds.
         * @param {LockBox | null} [box]
         * @param {number} [flags]
         */
        LockBox(out, box = null, flags = 0){
            if (locked || !lockable
                || (box && (!boxWithin(box, options.width, options.height, options.depth)
                    || !blockAlignedBox(box))))
            {
                return D3DERR_INVALIDCALL;
            }
            locked = true;
            lockFlags = flags;
            lockBox = box;
            out.RowPitch = rowPitch;
            out.SlicePitch = slicePitch;
            out.pBits = options.base + (box
                ? box.front * slicePitch + box.top / block * rowPitch
                    + box.left / block * blockBytes
                : 0);
            return D3D_OK;
        },

        UnlockBox(){
            if (!locked)
            {
                return D3DERR_INVALIDCALL;
            }
            locked = false;
            if ((lockFlags & (D3DLOCK_READONLY | D3DLOCK_NO_DIRTY_UPDATE)) === 0)
            {
                options.dirtied?.(lockBox);
            }
            return D3D_OK;
        },

        /** Only meaningful while the volume is locked. */
        get lockFlags(){
            return lockFlags;
        },
    });
}

/**
 * @typedef {Object} VolumeTextureOptions
 * @property {number} width
 * @property {number} height
 * @property {number} depth
 * @property {number} levels
 * @property {number} format
 * @property {number} pool
 * @property {number} usage
 * @property {() => ReferenceCount} count  made once it has room for its bytes
 * @property {(texture: any, base: number) => void} [redirtied]  As `TextureOptions`'.
 * @property {(bytes: number) => number} allocate
 * @property {(address: number) => void} [free]
 */

/**
 * A volume texture and its levels, sharing one count as a texture and its
 * surfaces do.
 *
 * @param {VolumeTextureOptions} options
 */
export function createVolumeTexture(options){
    /** @type {Map<number, ReturnType<typeof createVolume>>} */
    const volumes = new Map();
    // Every level's bytes as the texture is made, as a texture's are (`ResourceTexture`).
    const bases = Array.from({ length: options.levels }, (_, level)=>
        options.allocate(surfaceBytes(options.format, levelExtent(options.width, level),
            levelExtent(options.height, level)) * levelExtent(options.depth, level)));
    const count = new SharedCount(options.count(), { retire(){
        bases.forEach(base=>options.free?.(base));
        volumes.clear();
    } });
    /** @returns {LockBox} the whole top level */
    const whole = ()=>({
        left: 0, top: 0, front: 0,
        right: options.width, bottom: options.height, back: options.depth,
    });
    /**
     * What UpdateTexture carries from this texture, in texels of the top
     * level: all of it at first, then what locks and AddDirtyBox add.
     *
     * @type {LockBox | null}
     */
    let dirty = whole();
    /** @type {DirtyMerger<LockBox> | undefined} */
    let mergeDirty;
    /** @param {LockBox} box */
    const addDirty = box=>{
        dirty = dirty
            ? {
                left: Math.min(dirty.left, box.left), top: Math.min(dirty.top, box.top),
                front: Math.min(dirty.front, box.front),
                right: Math.max(dirty.right, box.right),
                bottom: Math.max(dirty.bottom, box.bottom),
                back: Math.max(dirty.back, box.back),
            }
            : { ...box };
    };

    /** @param {number} level */
    const volumeFor = level=>{
        if (level < 0 || level >= options.levels)
        {
            return null;
        }
        const existing = volumes.get(level);
        if (existing)
        {
            return existing;
        }
        const width = levelExtent(options.width, level);
        const height = levelExtent(options.height, level);
        const depth = levelExtent(options.depth, level);
        const volume = createVolume({
            width,
            height,
            depth,
            format: options.format,
            pool: options.pool,
            usage: options.usage,
            base: bases[level],
            count,
            // A level's box is a box of the top level scaled up.
            dirtied: box=>{
                if (mergeDirty)
                {
                    dirty = mergeDirty(options.width, options.height, options.depth, 1, 0,
                        level, dirty, box);
                    return;
                }
                addDirty(box ? {
                    left: box.left << level, top: box.top << level, front: box.front << level,
                    right: Math.min(options.width, box.right << level),
                    bottom: Math.min(options.height, box.bottom << level),
                    back: Math.min(options.depth, box.back << level),
                } : whole());
            },
        });
        volume.container = texture;
        volumes.set(level, volume);
        return volume;
    };

    let lod = 0;

    const texture = counted({
        levels: options.levels,
        volume: true,
        format: options.format,
        pool: options.pool,
        width: options.width,
        height: options.height,
        depth: options.depth,
        extent: [options.width, options.height, options.depth],
        type: D3DRTYPE.VOLUMETEXTURE,
        ...createPriority(options.pool),
        ...createAutoGenFilter(),
        /** @param {DirtyMerger<LockBox>} merge */
        useDirtyMerger(merge){
            mergeDirty = merge;
        },

        /**
         * As a texture's: a managed texture's alone, the last level at most.
         *
         * @param {number} next
         * @returns {number} the level before
         */
        SetLOD(next){
            const was = lod;
            if (options.pool === D3DPOOL.MANAGED)
            {
                lod = Math.min(next >>> 0, options.levels - 1);
            }
            return was;
        },

        /** @returns {number} */
        GetLOD: ()=>lod,

        /**
         * Adds a box of the top level, or all of it for none, to what
         * UpdateTexture carries; one that is empty or leaves the level is
         * refused.
         *
         * @param {LockBox | null} box
         */
        AddDirtyBox(box){
            if (mergeDirty)
            {
                const next = mergeDirty(options.width, options.height, options.depth, 1, 0,
                    -1, dirty, box);
                if (!next)
                {
                    return D3DERR_INVALIDCALL;
                }
                dirty = next;
                return D3D_OK;
            }
            if (box && !boxWithin(box, options.width, options.height, options.depth))
            {
                return D3DERR_INVALIDCALL;
            }
            addDirty(box ?? whole());
            for (let level = 0; options.redirtied && level < bases.length; level++)
            {
                options.redirtied(texture, bases[level]);
            }
            return D3D_OK;
        },

        /**
         * What an update carries, which the texture then no longer holds;
         * null when nothing was written since the last.
         *
         * @returns {LockBox | null}
         */
        takeDirtyRegion(){
            const region = dirty;
            dirty = null;
            return region;
        },

        // Where guest code may count its references (`ReferenceCount.place`).
        counter: count,
        addRef: ()=>count.addRef(),

        /** Gives the levels' storage back when the last reference goes, here or through one. */
        release: ()=>count.release(),
        // Kept while a stage binds it (`HeldBindings`).
        hold: ()=>count.hold(),
        letGo: ()=>count.letGo(),

        /**
         * @param {number} level
         * @param {{ volume?: ReturnType<typeof createVolume> }} out
         */
        GetVolumeLevel(level, out){
            const volume = volumeFor(level);
            if (!volume)
            {
                return D3DERR_INVALIDCALL;
            }
            volume.addRef();
            out.volume = volume;
            return D3D_OK;
        },

        /**
         * @param {number} level
         * @param {LockedBox} out
         * @param {LockBox | null} [box]
         * @param {number} [flags]
         */
        LockBox(level, out, box = null, flags = 0){
            const volume = volumeFor(level);
            return volume ? volume.LockBox(out, box, flags) : D3DERR_INVALIDCALL;
        },

        /** @param {number} level */
        UnlockBox(level){
            const volume = volumeFor(level);
            return volume ? volume.UnlockBox() : D3DERR_INVALIDCALL;
        },
    });
    // Every level's block as the texture is made, as a texture's chains are.
    for (let level = 0; level < options.levels; level++)
    {
        volumeFor(level);
    }
    return texture;
}

/** The level's volume, whose texture keeps it. @param {any} texture @param {number} level */
const volumeOf = (texture, level)=>{
    if (texture.GetVolumeLevel(level, HELD_VOLUME) !== D3D_OK || !HELD_VOLUME.volume)
    {
        return null;
    }
    const { volume } = HELD_VOLUME;
    HELD_VOLUME.volume = null;
    volume.release();
    return volume;
};
const HELD_VOLUME = { volume: /** @type {any} */ (null) };
/** @param {any} volume */
const largestSide = volume=>Math.max(volume.width, volume.height, volume.depth);
/** An edge of the top level, taken outward. @param {number} edge @param {number} level */
const outward = (edge, level)=>(edge + (1 << level) - 1) >>> level;

/** A list as long as what was written into it. @param {any[]} list @param {number} length */
const cutTo = (list, length)=>{
    if (list.length > length)
    {
        list.length = length;
    }
};

/**
 * What UpdateTexture moves from the levels of one flat or cube texture into another's: as much of
 * each as a face's dirty region covers. A device's, filled again by the next as `VolumeUpdate` is:
 * a game brings its textures in as it goes, a dozen a frame of ten levels each.
 */
export class LevelsUpdate {
    /** What to move, a level each. @type {SurfaceMove[]} */
    moves = [];
    /** The destination's levels written, and the part of each. @type {any[]} */
    written = [];
    /** @type {LockRectangle[]} */
    parts = [];
    /** How many. */
    count = 0;
    /** @type {SurfaceMove[]} */
    #kept = [];

    begin(){
        this.count = 0;
    }

    /**
     * @param {any} one @param {any} other  the two levels
     * @param {LockRectangle} region  of the source's top level
     * @param {number} level  the source's
     * @param {boolean} [placed]  as `rectMoveOf`'s
     */
    carry(one, other, region, level, placed = true){
        one.GetDesc(DESCRIBED);
        const from = /** @type {SurfaceDesc} */ (DESCRIBED.desc);
        other.GetDesc(DESCRIBED);
        const to = /** @type {SurfaceDesc} */ (DESCRIBED.desc);
        const at = this.count++;
        const part = this.parts[at] ??= { left: 0, top: 0, right: 0, bottom: 0 };
        regionAtLevel(region, level, Math.min(from.Width, to.Width),
            Math.min(from.Height, to.Height), part);
        CORNER.x = part.left;
        CORNER.y = part.top;
        this.moves[at] = rectMoveOf(one, part, other, CORNER, this.#kept[at] ??= blankMove(),
            placed);
        this.written[at] = other;
    }

    /**
     * UpdateSurface's: a rectangle of one level into another with no storage.
     *
     * @param {any} one @param {LockRectangle} rect @param {any} other
     * @param {{ x: number, y: number }} point
     */
    carryPart(one, rect, other, point){
        const at = this.count++;
        const part = this.parts[at] ??= { left: 0, top: 0, right: 0, bottom: 0 };
        part.left = point.x;
        part.top = point.y;
        part.right = point.x + rect.right - rect.left;
        part.bottom = point.y + rect.bottom - rect.top;
        this.moves[at] = rectMoveOf(one, rect, other, point, this.#kept[at] ??= blankMove(), false);
        this.written[at] = other;
    }

    /** All are carried: the lists are as long as what they hold. */
    end(){
        cutTo(this.moves, this.count);
        cutTo(this.written, this.count);
    }
}
/** Where a level's part goes: where it came from. */
const CORNER = { x: 0, y: 0 };

/**
 * What UpdateTexture moves from one volume texture into another: each level the destination
 * has, from the source's matching one - its levels larger than the destination skipped by
 * size - as much of each as the source's dirty box covers, a slice at a time.
 *
 * A device's, its lists filled again by the next: a game that lights its models out of a small
 * volume updates it in every frame, and a volume of 32 has 63 slices by its levels. No copy of
 * these waits for a picture, as a render target's do (`remote/replay.js` askCopy).
 */
export class VolumeUpdate {
    /** What to move, a slice each. @type {SurfaceMove[]} */
    moves = [];
    /** The destination's levels written. @type {any[]} */
    written = [];
    /** Levels of two sizes were matched: they carry where they overlap. */
    overlapped = false;
    /** The formats have texels of two sizes: nothing is carried. */
    converted = false;
    /** @type {SurfaceMove[]} */
    #kept = [];
    /** @type {any[]} */
    #from = [];

    /**
     * False when a level is not to be had; the source's dirty box is taken only otherwise. A
     * format of the same texel size is carried as bytes.
     *
     * @param {any} source @param {any} destination  Both volume textures.
     */
    between(source, destination){
        this.overlapped = false;
        const skipped = this.#larger(source, destination);
        const levels = Math.min(source.levels - skipped, destination.levels);
        let carried = true;
        for (let level = 0; level < levels; level++)
        {
            const one = volumeOf(source, level + skipped);
            const other = volumeOf(destination, level);
            if (!one || !other)
            {
                return false;
            }
            this.overlapped ||= one.width !== other.width || one.height !== other.height
                || one.depth !== other.depth;
            carried &&= source.format === destination.format
                || one.texelBytes === other.texelBytes;
            this.#from[level] = one;
            this.written[level] = other;
        }
        const region = source.takeDirtyRegion();
        this.converted = !carried;
        const moved = region && carried ? levels : 0;
        let moves = 0;
        for (let level = 0; level < moved; level++)
        {
            moves = this.#moveLevel(this.#from[level], this.written[level], region,
                level + skipped, moves);
        }
        cutTo(this.moves, moves);
        cutTo(this.written, moved);
        this.#from.fill(null);
        return true;
    }

    /** How many of the source's top levels are larger than the destination.
     * @param {any} source @param {any} destination */
    #larger(source, destination){
        const top = largestSide(volumeOf(destination, 0));
        let skipped = 0;
        while (skipped < source.levels - 1 && largestSide(volumeOf(source, skipped)) > top)
        {
            skipped++;
        }
        return skipped;
    }

    /**
     * A level's part of the box, a slice at a time, after the first `count` moves.
     *
     * @param {any} one @param {any} other @param {LockBox} box  of the source's top level
     * @param {number} level @param {number} count
     */
    #moveLevel(one, other, box, level, count){
        const width = Math.min(one.width, other.width);
        const height = Math.min(one.height, other.height);
        const depth = Math.min(one.depth, other.depth);
        const left = Math.min(box.left >>> level, width - 1);
        const top = Math.min(box.top >>> level, height - 1);
        const front = Math.min(box.front >>> level, depth - 1);
        const right = Math.max(1, Math.min(width, outward(box.right, level)));
        const bottom = Math.max(1, Math.min(height, outward(box.bottom, level)));
        const back = Math.max(1, Math.min(depth, outward(box.back, level)));
        for (let slice = front; slice < back; slice++)
        {
            const move = this.moves[count] = this.#kept[count] ??= blankMove();
            move.from = one.base + slice * one.slicePitch + top * one.rowPitch
                + left * one.texelBytes;
            move.to = other.base + slice * other.slicePitch + top * other.rowPitch
                + left * other.texelBytes;
            move.rowBytes = (right - left) * one.texelBytes;
            move.rows = bottom - top;
            move.fromPitch = one.rowPitch;
            move.toPitch = other.rowPitch;
            count++;
        }
        return count;
    }
}
