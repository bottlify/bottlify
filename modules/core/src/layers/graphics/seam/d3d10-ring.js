/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A Direct3D 10 device's command ring, the host's side: the device's block
 * in guest memory (`shadow.js`'s layout, of which this uses the ring's words,
 * the host's flag and the lock), the ring after it, and the reader that
 * makes what the guest's routines (`d3d10-inguest.js`) wrote, in order, on
 * the device -- one call, `commands`, for a run, which a recording sends as
 * one call and its twin plays as the same calls.
 *
 * The host makes the ring's calls on its way into any method of its own
 * (`sync`): a call the program made after them then meets them made. And
 * before a count is read or lowered on the host, since a record may name the
 * object.
 */

import { createCommandReader, deviceLock, placeCommandRing } from './shadow.js';
import { COMMAND_RING_BYTES, FLAG_SLOW_PATH, SHADOW } from './block.js';
import { D3D10_COMMANDS } from '../d3d10/commands.js';

const PAGE = 4096;

/**
 * Byte offsets within a dynamic buffer's block (`d3d10-inguest.js`,
 * `BufferMap`): the host's flag, the device's block, the storage the buffer
 * is on, its length, the map the guest holds (its type, 0 for none), how
 * many storages it has, which of them the host has let go of (a bit each),
 * and their addresses.
 */
export const BUFFER10 = Object.freeze({
    FLAGS: 0, DEVICE: 4, CURRENT: 8, LENGTH: 12, MAPPED: 16, COUNT: 20, FREE: 24, STORAGES: 28,
    MOST: 32, SIZE: 28 + 32 * 4,
});

/**
 * The bytes of storages a buffer may be given in all: past it, its DISCARDs
 * trap. A buffer needs a storage for each DISCARD between two plays of the
 * ring; the count's cap (`BUFFER10.MOST`) is what a program that DISCARDs
 * one buffer more often than that meets first (roadmap/negative-results.md).
 */
const STORAGE_BYTES = 4 * 1024 * 1024;

/** D3D10_MAP_WRITE_DISCARD and D3D10_MAP_WRITE_NO_OVERWRITE. */
const MAP_WRITE_DISCARD = 4;
const MAP_WRITE_NO_OVERWRITE = 5;

/**
 * @typedef {Object} RingMemory
 * @property {() => number} [pumpMemory]  answer page requests of a lock holder
 * @property {import('../remote/read-back.js').Outside} [outsideFrames]  the memory layer's
 * @property {import('../../../system/port.js').Port} guest
 * @property {(address: number, length: number) => void} [unpinRun]  lets go of one placed
 * @property {(address: number, length: number) => number} [placedRun]  where a span
 *     lies whole in the shared RAM, or -1 (the frame table's place)
 * @property {() => Uint8Array | null} [sharedMemory]  the RAM shared, from address 0
 */

/**
 * What a ring counts: the plays of it on the host's way into its own
 * methods and their time, and why a dynamic buffer's maps reached the host
 * -- a map that is not a write the guest makes, a buffer mapped already, a
 * DISCARD (given one more storage, or at the count's cap or the bytes', the
 * largest buffer held at the latter: nearly always one that found none free),
 * or a NO_OVERWRITE otherwise (the ring full, the device held, the host's
 * flag).
 *
 * `left`: how a routine's finding the device's lock taken ended: it had it by waiting, or went to
 * the host, past a routine's hold or the host's.
 *
 * @typedef {{ syncs: number, syncMs: number, left: { held: number, host: number,
 *     waited: number }, maps: { type: number, mapped: number,
 *     added: number, capped: number, cappedBytes: number, largest: number,
 *     otherwise: number } }} RingCounters
 */

/**
 * @param {Object} deps
 * @param {(bytes: number) => number} deps.allocate  guest memory, 0 when there is none
 * @param {(address: number) => void} [deps.free]  where it goes back (`close`)
 * @param {RingMemory} deps.memory
 * @param {any} deps.device  the device whose calls the records are
 * @param {(pointer: number) => any} deps.objectAt  what a pointer the guest passed is
 * @param {(detail: string) => void} deps.refuse
 * @param {number} [deps.ringBytes]
 * @returns {{ address: () => number, slow: (raised: boolean) => void, sync: () => number,
 *     taken: () => number, counters: () => RingCounters,
 *     attachBuffer: (buffer: any, mapped: boolean) => number,
 *     hostMap: (buffer: any, type: number) => void,
 *     hostUnmap: (buffer: any) => boolean, released: (buffer: any) => void,
 *     close: () => void } | null}
 *     null where there is no memory for one
 */
export function createDeviceRing(deps){
    const { memory, device, objectAt, refuse } = deps;
    const { guest } = memory;
    const ringBytes = deps.ringBytes ?? COMMAND_RING_BYTES;
    // Pages of their own: a write near translated code drops what the
    // translator made of it, and the routines write the block every call.
    /** The heap's blocks, as the heap gave them (`close`). @type {number[]} */
    const spans = [];
    /** The device let go of, and its memory given back. */
    let over = false;
    let closed = false;
    let taking = false;
    /** @param {number} bytes */
    const pages = bytes=>{
        const span = deps.allocate(bytes + PAGE);
        if (span !== 0)
        {
            spans.push(span);
        }
        // Unsigned, as the guest reads it back: past 2 GB the alignment's
        // signed result is another number for the same page.
        return span === 0 ? 0 : ((span + PAGE - 1) & ~(PAGE - 1)) >>> 0;
    };
    const block = pages(SHADOW.SIZE);
    const ring = block === 0 ? 0 : pages(ringBytes);
    if (block === 0 || ring === 0)
    {
        spans.forEach(span=>deps.free?.(span));
        return null;
    }
    guest.fill(block, 0, SHADOW.SIZE);
    placeCommandRing(block, ring, guest, ringBytes);
    // The records where they lie: every call they hold is made before the
    // guest runs again and before the reader zeroes the ring, and what a call
    // keeps it copies (`kept` in the command set).
    /** The lists the objects each run names go into, the device's own (`commandObjects`). */
    const runObjects = /** @type {any[][]} */ ([]);
    const reader = createCommandReader({
        block,
        ring,
        bytes: ringBytes,
        guest: guest,
        shared: memory.sharedMemory, placedRun: memory.placedRun,
        unpinRun: memory.unpinRun,
        take: records=>device.commands(records,
            D3D10_COMMANDS.commandObjects(records, objectAt, noteUnmap, runObjects)),
        refuse,
    });

    /**
     * Each dynamic buffer's block, and the storage the host last took an
     * unmap of: the guest may move the buffer off the storages before it.
     *
     * @type {WeakMap<object, { block: number, last: number }>}
     */
    const buffers = new WeakMap();
    /**
     * Every buffer's block, those with no storage of their own included.
     *
     * @type {WeakMap<object, number>}
     */
    const blocks = new WeakMap();
    /** Blocks are carved out of pages of their own. */
    let pool = { at: 0, left: 0 };
    /** Those of buffers that went, for the next one's. @type {number[]} */
    const spare = [];
    /** Buffers let go of, their blocks given back once the ring is played. @type {any[]} */
    const leaving = [];
    /** @param {number} address */
    const read = guest.u32;
    const write = guest.set32;
    /** @param {number} at  a buffer's block @param {number} base  one of its storages */
    const indexOf = (at, base)=>{
        const count = read(at + BUFFER10.COUNT);
        for (let index = 0; index < count; index++)
        {
            if (read(at + BUFFER10.STORAGES + index * 4) === base)
            {
                return index;
            }
        }
        return -1;
    };
    /**
     * An unmap onto `storage` lets go of the storage the buffer was on before
     * (the guest moved off it, and nothing after the unmap reads it), which
     * a DISCARD in the guest may then take.
     *
     * @param {{ block: number, last: number }} held @param {number} storage
     */
    const moveOnto = (held, storage)=>{
        if (storage === held.last)
        {
            return;
        }
        const index = indexOf(held.block, held.last);
        if (index >= 0)
        {
            write(held.block + BUFFER10.FREE, read(held.block + BUFFER10.FREE) | (1 << index));
        }
        held.last = storage;
    };
    /** @param {any} buffer */
    const giveBack = buffer=>{
        const at = blocks.get(buffer);
        if (at !== undefined)
        {
            spare.push(at);
            blocks.delete(buffer);
            buffers.delete(buffer);
        }
    };
    const unmapSlot = D3D10_COMMANDS.commandSlot('Buffer.Unmap');
    /** @param {number} slot @param {(index: number) => number} arg  a record of a run */
    const noteUnmap = (slot, arg)=>{
        const held = slot === unmapSlot ? buffers.get(objectAt(arg(0))) : undefined;
        if (held)
        {
            moveOnto(held, arg(1));
        }
    };
    /** @type {RingCounters} */
    const counted = { syncs: 0, syncMs: 0, left: { held: 0, host: 0, waited: 0 },
        maps: { type: 0, mapped: 0, added: 0, capped: 0, cappedBytes: 0, largest: 0,
            otherwise: 0 } };
    // The device's lock, taken for the host while it reads the ring: a
    // routine on another executor may be writing a record.
    const { hold, letGo } = deviceLock(guest, ()=>(closed ? 0 : block + SHADOW.HELD), refuse,
        memory.pumpMemory, memory.outsideFrames);
    return {
        address: ()=>block,
        /**
         * The host's flag raised or lowered: raised, every routine leaves its
         * call to the host -- while a Direct3D 11 context draws as Direct3D
         * 10, whose calls of 11 are to do nothing.
         *
         * @param {boolean} raised
         */
        slow(raised){
            write(block + SHADOW.FLAGS, raised ? FLAG_SLOW_PATH : 0);
        },
        /**
         * A buffer's block, made before the buffer is published: for one
         * whose bytes live in guest memory (a dynamic buffer the program
         * writes) what the guest's map and unmap read and write, for any
         * other what its whole updates in the guest read (`updateBuffer`).
         *
         * @param {any} buffer
         * @param {boolean} mapped  whether the guest maps it (dynamic, written by the CPU)
         * @returns {number} the block, 0 for none
         */
        attachBuffer(buffer, mapped){
            // A buffer the guest does not map has a block for its updates
            // alone: no storage, so its maps stay the host's.
            const base = mapped ? buffer.base : 0;
            const length = mapped ? buffer.length : buffer.desc?.ByteWidth;
            const own = mapped && typeof base === 'number';
            if (typeof base !== 'number' || typeof length !== 'number')
            {
                return 0;
            }
            let at = spare.pop() ?? 0;
            if (at === 0 && pool.left < BUFFER10.SIZE)
            {
                const page = pages(PAGE);
                pool = { at: page, left: page === 0 ? 0 : PAGE };
                if (page === 0)
                {
                    return 0;
                }
            }
            if (at === 0)
            {
                at = pool.at;
                pool = { at: at + BUFFER10.SIZE, left: pool.left - BUFFER10.SIZE };
            }
            const words = new Uint32Array(BUFFER10.SIZE >>> 2);
            words[BUFFER10.DEVICE >>> 2] = block;
            words[BUFFER10.CURRENT >>> 2] = base;
            words[BUFFER10.LENGTH >>> 2] = length;
            words[BUFFER10.COUNT >>> 2] = own ? 1 : 0;
            words[BUFFER10.STORAGES >>> 2] = base;
            guest.setBytes(at, new Uint8Array(words.buffer));
            blocks.set(buffer, at);
            if (own)
            {
                buffers.set(buffer, { block: at, last: base });
            }
            return at;
        },
        /**
         * A buffer whose last reference went, the program's and the device's: what the ring
         * holds of it is made, and its block is the next one's.
         *
         * @param {any} buffer
         */
        released(buffer){
            if (closed || !blocks.has(buffer))
            {
                return;
            }
            leaving.push(buffer);
            if (!taking)
            {
                this.sync();
            }
        },
        /**
         * A map the host makes: a DISCARD the guest could not make, for want
         * of a storage let go of, gives the buffer one more, so the next can.
         * The ring was played first, so the buffer is on the storage it is --
         * and the storages its unmaps held are free again by now, which is
         * why their being free says nothing: the guest ran out of them before
         * the host played the ring, and a buffer of two storages would
         * otherwise trap every other DISCARD for good.
         *
         * @param {any} buffer @param {number} type
         */
        hostMap(buffer, type){
            const held = buffers.get(buffer);
            if (!held)
            {
                return;
            }
            // The ring was played before this, freeing what its unmaps let
            // go: a DISCARD here is counted as one that found nothing free.
            if (type !== MAP_WRITE_DISCARD && type !== MAP_WRITE_NO_OVERWRITE)
            {
                counted.maps.type++;
            }
            else if (read(held.block + BUFFER10.MAPPED) !== 0)
            {
                counted.maps.mapped++;
            }
            else if (type !== MAP_WRITE_DISCARD)
            {
                counted.maps.otherwise++;
            }
            if (type !== MAP_WRITE_DISCARD)
            {
                return;
            }
            hold();
            try
            {
                const count = read(held.block + BUFFER10.COUNT);
                const length = read(held.block + BUFFER10.LENGTH);
                if (count >= BUFFER10.MOST)
                {
                    counted.maps.capped++;
                    return;
                }
                if ((count + 1) * length > STORAGE_BYTES)
                {
                    counted.maps.cappedBytes++;
                    counted.maps.largest = Math.max(counted.maps.largest, length);
                    return;
                }
                counted.maps.added++;
                const base = buffer.AddStorage();
                if (base !== 0)
                {
                    write(held.block + BUFFER10.STORAGES + count * 4, base);
                    write(held.block + BUFFER10.COUNT, count + 1);
                    write(held.block + BUFFER10.FREE,
                        (read(held.block + BUFFER10.FREE) | (1 << count)) >>> 0);
                }
            }
            finally
            {
                letGo();
            }
        },
        /**
         * An unmap the host takes of a map the guest made, its ring full when
         * it unmapped: made here, as the ring's record would have made it.
         *
         * @param {any} buffer
         * @returns {boolean} whether it was the guest's map
         */
        hostUnmap(buffer){
            const held = buffers.get(buffer);
            const type = held ? read(held.block + BUFFER10.MAPPED) : 0;
            if (!held || type === 0)
            {
                return false;
            }
            hold();
            try
            {
                const storage = read(held.block + BUFFER10.CURRENT);
                write(held.block + BUFFER10.MAPPED, 0);
                moveOnto(held, storage);
                buffer.UnmapStorage(storage, type);
            }
            finally
            {
                letGo();
            }
            return true;
        },
        /** The guest's records made; how many milliseconds it took. @returns {number} */
        sync(){
            if (closed)
            {
                return 0;
            }
            const from = performance.now();
            const outer = !taking;
            hold();
            try
            {
                taking = true;
                reader.take();
            }
            finally
            {
                taking = !outer;
                if (outer)
                {
                    leaving.forEach(giveBack);
                    leaving.length = 0;
                }
                // A device let go of inside a take is over once that is.
                closed = over && outer;
                letGo();
                counted.syncs++;
            }
            const spent = performance.now() - from;
            counted.syncMs += spent;
            if (closed)
            {
                reader.close();
                spans.splice(0).forEach(span=>deps.free?.(span));
            }
            return spent;
        },
        /**
         * The device's last reference went: the ring is played to its end and its memory goes
         * back, a routine of another thread out of it by the lock.
         */
        close(){
            over = true;
            if (!taking)
            {
                this.sync();
            }
        },
        counters: ()=>({ ...counted, syncMs: Math.round(counted.syncMs),
            left: closed ? counted.left : { held: read(block + SHADOW.LEFT_HELD),
                host: read(block + SHADOW.LEFT_HOST), waited: read(block + SHADOW.HELD_WAITED) },
            maps: { ...counted.maps } }),
        taken: ()=>reader.taken(),
    };
}
