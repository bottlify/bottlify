/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bufferRules } from '../seam/buffer-rules.js';
import { D3DERR_INVALIDCALL, D3DLOCK, D3D_OK } from './constants.js';
import { D3DPOOL, D3DRTYPE } from '../d3d9/constants.js';
import { createReferenceCount } from '../d3d9/resources.js';
import { bufferKind } from '../internal/held-by.js';
import { BufferLocks } from './buffer-locks.js';
import { TURNED, forgetStrips, noStrips } from './drawn.js';

/** D3DUSAGE_DYNAMIC: a buffer the program may write while the GPU reads it. */
const DYNAMIC = 0x200;

/**
 * How many storages a dynamic buffer has at most: the one it is made with,
 * and the spares a DISCARD in the guest trades it for (`seam/shadow.js`,
 * `BUFFER.SPARES`).
 */
const STORAGES = 3;

/**
 * What a device's buffers have of it, one record for all of them: its `renderer` or null; its
 * heap, `spare` answering 0 where that has no room for another storage; `counts` of the bytes a
 * pool holds more, or less; `refers`, the program's first reference to a buffer or its last
 * gone; `gone`, the last of all; the format a vertex buffer says it has; and whether one only
 * bound is `reachable` by its pointer still.
 *
 * @typedef {BufferServices & BufferHeap & BufferCounts
 *     & { vertexFormat: number, reachable: boolean }} BufferHome
 */
/**
 * @typedef {{ renderer: any,
 *     left: ((address: number, length: number, buffer: any) => void) | undefined }} BufferServices
 *     `left`: told of a storage a DISCARD left
 */
/**
 * @typedef {{ allocate: (bytes: number, cleared: boolean, kind: string) => number,
 *     free: (address: number) => void, spare: (bytes: number, kind: string) => number }} BufferHeap
 * @typedef {{ counts: (pool: number, bytes: number) => void,
 *     refers: (buffer: DeviceBuffer, by: 1 | -1) => void,
 *     gone?: (buffer: DeviceBuffer) => void }} BufferCounts
 */

const PAGE = 4096;
const pageOf = (/** @type {number} */ address)=>Math.floor(address / PAGE) * PAGE;
/**
 * Where the first page written in a part of a buffer begins, or the last ends; the part's other end
 * where none was. Found by halves.
 *
 * @param {(address: number, length: number) => number | null} lastWrite @param {number} seen  the
 *     last write already known @param {number} base @param {number} low @param {number} high
 * @param {boolean} first
 */
function writtenIn(lastWrite, seen, base, low, high, first){
    if ((lastWrite(base + low, high - low) ?? 0) <= seen)
    {
        return first ? high : low;
    }
    for (;;)
    {
        const middle = pageOf(base + (low + high) / 2) - base;
        if (middle <= low || middle >= high)
        {
            return first ? low : high;
        }
        const inFirst = first ? (lastWrite(base + low, middle - low) ?? 0) > seen
            : (lastWrite(base + middle, high - middle) ?? 0) <= seen;
        low = inFirst ? low : middle;
        high = inFirst ? middle : high;
    }
}

/**
 * A vertex or index buffer of Direct3D 8 or 9. Its storage is guest memory at `base`, which is
 * what a lock hands back; the renderer reads the locked range from there on unlock, under the
 * flags the lock was taken with. A program may make thousands a second, so it is one record, its
 * calls the class's, and it answers its own count and its own locks.
 */
export class DeviceBuffer {
    #home;
    #priority = 0;

    /**
     * @param {BufferHome} home @param {number} type  D3DRTYPE @param {number} length
     * @param {number} usage @param {number} pool @param {number | undefined} fvf
     * @param {number | undefined} format  an index buffer's, by which it is told from a vertex one
     */
    constructor(home, type, length, usage, pool, fvf, format){
        this.#home = home;
        this.type = type;
        this.length = length;
        this.usage = usage;
        this.pool = pool;
        this.fvf = fvf;
        this.format = format;
        // Set after none, the field keeps the address as the object it is past 1 GiB and hands
        // on that one: kept as a number alone, it was made anew at each read, some a draw.
        this.base = /** @type {any} */ (null);
        this.base = home.allocate(length, true, bufferKind(pool, usage));
        /** Its first one and the spares (`AddStorage`). */
        this.storages = [this.base];
        // Where guest code may count its references (`ReferenceCount.place`).
        this.counter = createReferenceCount(this);
        /** Its locks, which nest. */
        this.locks = new BufferLocks(this);
        this.strips = noStrips();
        /** Told the storage a `Rename` left. @type {((left: number) => void) | undefined} */
        this.renamed = undefined;
        TURNED.times++;
        home.refers(this, 1);
        home.counts(pool, length);
    }

    get refCount(){
        return this.counter.value;
    }

    get destroyed(){
        return this.counter.destroyed;
    }

    /** How many of its locks are held. */
    get lockCount(){
        return this.locks.count;
    }

    reachable(){
        return this.#home.reachable && !this.counter.destroyed;
    }

    addRef(){
        return this.counter.addRef();
    }

    release(){
        const left = this.counter.release();
        if (left === 0)
        {
            this.#home.renderer?.bufferReleased(this);
        }
        return left;
    }

    /** The device binds it (see `createReferenceCount`). */
    hold(){
        this.counter.hold?.();
    }

    letGo(){
        this.counter.letGo?.();
    }

    /** Its count's (`CountOptions`), as are the two below. */
    onFirstRef(){
        this.#home.refers(this, 1);
    }

    onZero(){
        this.#home.refers(this, -1);
    }

    /** Its storages go back when the last reference does, the program's or the device's binding,
     * whichever is later. */
    onLastRef(){
        const home = this.#home;
        home.gone?.(this);
        home.counts(this.pool, -this.length);
        for (let index = 0; index < this.storages.length; index++)
        {
            home.free(this.storages[index]);
        }
    }

    /** Its locks' (`BufferLocks`). @param {number} offset @param {number} length @param {number} flags */
    locked(offset, length, flags){
        this.#home.renderer?.lockBuffer(this, offset, length, flags);
    }

    unlocked(){
        this.#home.renderer?.unlockBuffer(this);
    }

    /**
     * A managed resource alone keeps a priority (`createPriority`).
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
     * What the buffer was made as. The vertex a vertex buffer holds is the FVF it was made with,
     * zero for none.
     *
     * @param {{ desc?: any }} out
     */
    GetDesc(out){
        out.desc = {
            Format: this.type === D3DRTYPE.INDEXBUFFER ? this.format : this.#home.vertexFormat,
            Type: this.type,
            Usage: this.usage,
            Pool: this.pool,
            Size: this.length,
            FVF: this.fvf ?? 0,
        };
        return D3D_OK;
    }

    /**
     * A size of zero means "to the end", which is the only way a program asks for the whole.
     *
     * @param {number} offset @param {number} size @param {{ pBits?: number } | null} out  null on
     *     replay of a guest lock; left alone when the lock fails, as callers read it back
     *     unconditionally and would write through an address the failed call invented
     * @param {number} [flags] D3DLOCK
     */
    Lock(offset, size, out, flags = 0){
        if (this.locks.take(offset, size, flags) === null)
        {
            return D3DERR_INVALIDCALL;
        }
        bufferRules.on && bufferRules.locked(this, flags);
        if ((flags & D3DLOCK.READONLY) === 0)
        {
            forgetStrips(this, offset, size);
        }
        if (out)
        {
            // The storage it is on now: a move in the guest changes it.
            out.pBits = this.base + offset;
        }
        return D3D_OK;
    }

    /** What the unlock to come lets go of: where it begins and ends (`reach`). */
    from = 0;
    to = 0;
    /** The last write to its pages an unlock has seen. */
    #seen = 0;

    /**
     * Takes what the program wrote since its last unlock into `from` and `to`: what it locked, and
     * past that what Windows takes as well, which hands out the buffer's own memory (Wine's
     * test_map_partial_range, and a game it names). Of a managed one only what was locked goes up,
     * and a dynamic one is read by each draw. Written is told by the page, so the rest of those the
     * lock touches goes along.
     *
     * @param {((address: number, length: number) => number | null) | null | undefined} lastWrite
     */
    reach(lastWrite){
        this.from = this.locks.writtenFrom;
        this.to = this.locks.writtenTo;
        const { base, length } = this;
        if (!lastWrite || this.to === 0 || this.pool === D3DPOOL.MANAGED
            || (this.usage & DYNAMIC) !== 0)
        {
            return;
        }
        const near = pageOf(base + this.from) - base;
        const end = pageOf(base + this.to + PAGE - 1) - base;
        this.from = near <= 0 ? 0 : writtenIn(lastWrite, this.#seen, base, 0, near, true);
        this.to = end >= length ? length
            : writtenIn(lastWrite, this.#seen, base, end, length, false);
        this.#seen = lastWrite(base, length) ?? 0;
    }

    Unlock(){
        bufferRules.on && bufferRules.unlocked(this);
        return this.locks.release() ? D3D_OK : D3DERR_INVALIDCALL;
    }

    /**
     * One storage more of its length for a dynamic buffer, once a DISCARD of it has come to the
     * host under draws the command ring held: what a driver does when a DISCARD meets a buffer
     * the GPU still reads is to hand out other memory, and the draws made before read what they
     * were made with. Memory only for a buffer a program discards that way.
     *
     * @returns {number} the storage's address, or 0 for none
     */
    AddStorage(){
        if ((this.usage & DYNAMIC) === 0 || this.storages.length >= STORAGES)
        {
            return 0;
        }
        const address = this.#home.spare(this.length, bufferKind(this.pool, this.usage));
        if (address !== 0)
        {
            this.storages.push(address);
        }
        return address;
    }

    /**
     * The buffer moved onto one of its storages, by the guest's lock routine through the command
     * ring: after the draws before the DISCARD and before any after. The renderer renames its
     * own copy, the recording claims what was lent of the storage left (`left`), and the
     * device's block is told it may hand that storage out again (`renamed`).
     *
     * @param {number} address
     */
    Rename(address){
        if (!this.storages.includes(address >>> 0))
        {
            return D3DERR_INVALIDCALL;
        }
        const left = this.base;
        if (left === address >>> 0)
        {
            return 0;
        }
        this.base = address >>> 0;
        this.#home.renderer?.renameBuffer?.(this);
        this.#home.left?.(left, this.length, this);
        this.renamed?.(left);
        return 0;
    }
}
