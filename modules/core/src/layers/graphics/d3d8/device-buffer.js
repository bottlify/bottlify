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
import { spareStorages } from './spare-storages.js';
import { TURNED, forgetStrips, noStrips } from './drawn.js';

/** D3DUSAGE_DYNAMIC: a buffer the program may write while the GPU reads it. */
const DYNAMIC = 0x200;
/** D3DUSAGE_SOFTWAREPROCESSING, and D3DCREATE_SOFTWARE_VERTEXPROCESSING and _MIXED_. */
const SOFTWAREPROCESSING = 0x10, SOFTWARE = 0x20, MIXED = 0x80;

/**
 * How many storages a dynamic buffer has at most: the one it is made with, and the spares a DISCARD
 * trades it for (`seam/shadow.js`, `BUFFER.SPARES` and `moveOff`): three of any length, and as
 * many as eight while they are `SPARE_BYTES` together, and those beyond three of all a device's
 * buffers `MORE_BYTES`. One not needed for a while goes back (`DropStorage`).
 */
const STORAGES = 3;
const STORAGES_MOST = 8;
const SPARE_BYTES = 8 << 20;
const MORE_BYTES = 32 << 20;

/**
 * What a device's buffers have of it, one record for all of them: its `renderer` or null; its
 * heap, `spare` answering 0 where that has no room for another storage; `counts` of the bytes a
 * pool holds more, or less; `refers`, the program's first reference to a buffer or its last
 * gone; `gone`, the last of all; `more`, the bytes of its storages beyond three; the format a
 * vertex buffer says it has; whether one only bound is `reachable` by its pointer still; and the
 * device's D3DCREATE `flags`.
 *
 * @typedef {BufferServices & BufferHeap & BufferCounts
 *     & { vertexFormat: number, reachable: boolean, more: number, flags: number }} BufferHome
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
        const spare = this.storages.length - 1;
        const more = Math.max(0, this.storages.length - STORAGES) * this.length;
        home.more -= more;
        spare > 0 && spareStorages.took(-spare, -spare * this.length, -more);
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

    Unlock(){
        bufferRules.on && bufferRules.unlocked(this);
        return this.locks.release() ? D3D_OK : D3DERR_INVALIDCALL;
    }

    /**
     * Whether a DISCARD may hand out another place. Only the card's memory is traded so: a buffer
     * in the system's (its pool, or vertices processed in software) stays where it is, what it
     * held with it (Wine's d3d9ex test_pinned_buffers).
     */
    get moves(){
        const { flags } = this.#home;
        return (this.usage & DYNAMIC) !== 0 && this.pool === 0 && (flags & SOFTWARE) === 0
            && ((flags & MIXED) === 0 || (this.usage & SOFTWAREPROCESSING) === 0);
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
        const home = this.#home;
        const more = this.storages.length >= STORAGES ? this.length : 0;
        if (!this.moves || more > 0 && (home.more + more > MORE_BYTES
            || this.storages.length >= Math.min(STORAGES_MOST,
                Math.floor(SPARE_BYTES / this.length))))
        {
            return 0;
        }
        const address = home.spare(this.length, bufferKind(this.pool, this.usage));
        if (address !== 0)
        {
            this.storages.push(address);
            home.more += more;
            spareStorages.took(1, this.length, more);
        }
        return address;
    }

    /**
     * A storage nobody reads and the buffer is not on, given back to the heap: never the first,
     * which the recording knows the buffer itself by (`storageOf`).
     *
     * @param {number} address
     * @returns {boolean} whether it was given back
     */
    DropStorage(address){
        const at = this.storages.indexOf(address);
        if (at < 1 || address === this.base || this.destroyed)
        {
            return false;
        }
        const more = this.storages.length > STORAGES ? this.length : 0;
        this.#home.more -= more;
        spareStorages.took(-1, -this.length, -more);
        this.storages.splice(at, 1);
        this.#home.free(address);
        return true;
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
