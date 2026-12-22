/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One writer (the run) publishes existing synchronization objects to its
 * workers. The object and its reference count stay with the owner. A miss,
 * a long name or a full directory uses the regular link lookup.
 */

import { bufferReaching, createTableMemory, openTable, RoomRefused, tableBytes }
    from '@bottlify/cellar';

// One run page including the slot table, bucket handles and exact UTF-16 keys.
const SHAPE = { rows: 128, slots: true, columns: ['length'] };
const TABLE = tableBytes(SHAPE);
const BUCKETS = 512;
const PROBES = 8;
const UNITS = 224;
const BYTES = TABLE + BUCKETS * 4 + SHAPE.rows * UNITS * 2;
const LENGTH = 2;

/** @typedef {ReturnType<typeof createTableMemory>} NameMemory */
/** @typedef {Pick<import('@bottlify/cellar').MemoryHandle, 'place' | 'give' | 'memory'>} Run */

/** @param {string} kind */
const typeOf = kind=>kind === 'event' ? 1 : kind === 'semaphore' ? 2 : kind === 'mutex' ? 3 : 0;

/** @param {string} name */
function bucketOf(name){
    let hash = 0x811c9dc5;
    for (let i = 0; i < name.length; i++)
    {
        hash = Math.imul(hash ^ name.charCodeAt(i), 0x01000193);
    }
    return hash & (BUCKETS - 1);
}

export class ObjectNames {
    /** @param {NameMemory} memory */
    constructor(memory){
        this.memory = memory;
        this.slots = openTable(memory);
        const start = (memory.at ?? 0) + TABLE;
        const keys = start + BUCKETS * 4;
        const buffer = bufferReaching(memory, keys + SHAPE.rows * UNITS * 2);
        this.buckets = new Int32Array(buffer, start, BUCKETS);
        this.keys = new Uint16Array(buffer, keys, SHAPE.rows * UNITS);
    }

    /** @param {number} row @param {string} name */
    matches(row, name){
        if (this.slots.get(row, LENGTH) !== name.length)
        {
            return false;
        }
        for (let i = 0; i < name.length; i++)
        {
            if (Atomics.load(this.keys, row * UNITS + i) !== name.charCodeAt(i))
            {
                return false;
            }
        }
        return true;
    }

    // Only the owner writes buckets. The generation must cover both the
    // spelling and the kind read by a worker. No name is accepted by hash.
    /** @param {string} name @param {number} [type] */
    find(name, type = 0){
        if (name.length > UNITS)
        {
            return 0;
        }
        const start = bucketOf(name);
        for (let i = 0; i < PROBES; i++)
        {
            const handle = Atomics.load(this.buckets, (start + i) & (BUCKETS - 1));
            if (!handle)
            {
                continue;
            }
            const row = this.slots.slot(handle);
            if (row >= 0 && this.matches(row, name))
            {
                const taken = type && this.slots.get(row, 0) !== type;
                if (this.slots.slot(handle) === row)
                {
                    return taken ? -1 : handle;
                }
            }
        }
        return 0;
    }

    /** @param {string} kind @param {string} name @param {boolean} probe */
    peek(kind, name, probe){
        const type = typeOf(kind);
        const handle = type && this.find(name, type);
        return !handle ? undefined : handle < 0 ? { taken: true }
            : probe ? true : { id: handle * 2 };
    }

    /** Resolve once on the run when the worker takes its first reference.
     * @param {number} id */
    nameOf(id){
        const row = this.slots.slot(id / 2);
        if (row < 0)
        {
            return null;
        }
        const start = row * UNITS;
        const end = start + this.slots.get(row, LENGTH);
        return String.fromCharCode(...this.keys.subarray(start, end));
    }

    /** @param {string} name @param {string} kind */
    publish(name, kind){
        const type = typeOf(kind);
        if (!type || name.length > UNITS)
        {
            return;
        }
        const start = bucketOf(name);
        for (let i = 0; i < PROBES; i++)
        {
            const bucket = (start + i) & (BUCKETS - 1);
            if (Atomics.load(this.buckets, bucket))
            {
                continue;
            }
            // A slot belongs to the run until the last process closes the name.
            const handle = this.slots.claim(type, 0);
            if (handle < 0)
            {
                return;
            }
            if (handle > 0x3fffffff)
            {
                this.slots.release(handle);
                return;
            }
            const row = this.slots.slot(handle);
            for (let j = 0; j < name.length; j++)
            {
                Atomics.store(this.keys, row * UNITS + j, name.charCodeAt(j));
            }
            this.slots.set(row, LENGTH, name.length);
            Atomics.store(this.buckets, bucket, handle);
            return;
        }
    }

    /** @param {string} name */
    remove(name){
        const handle = this.find(name);
        if (handle)
        {
            const start = bucketOf(name);
            for (let i = 0; i < PROBES; i++)
            {
                const bucket = (start + i) & (BUCKETS - 1);
                if (Atomics.load(this.buckets, bucket) === handle)
                {
                    Atomics.store(this.buckets, bucket, 0);
                    this.slots.release(handle);
                    return;
                }
            }
        }
    }
}

/** @extends {Map<string, { kind: string, object: any, refs: number }>} */
export class RunNames extends Map {
    /** @type {ObjectNames | null} */
    #directory = null;
    #readers = 0;

    /** @param {Run} run */
    join(run){
        if (!this.#directory)
        {
            let at;
            try
            {
                at = run.place(BYTES);
                const memory = createTableMemory({ ...SHAPE, memory: run.memory, at });
                const directory = new ObjectNames(memory);
                directory.buckets.fill(0);
                for (const [name, entry] of this)
                {
                    directory.publish(name, entry.kind);
                }
                this.#directory = directory;
            }
            catch (e){
                if (at !== undefined)
                {
                    run.give(at);
                }
                if (e instanceof RoomRefused)
                {
                    return null;
                }
                throw e;
            }
        }
        this.#readers++;
        return this.#directory;
    }

    /** @param {Run} run */
    leave(run){
        if (this.#directory && --this.#readers === 0)
        {
            const at = this.#directory.memory.at ?? 0;
            this.#directory = null;
            run.give(at);
        }
    }

    /** @param {string} name @param {{ kind: string, object: any, refs: number }} entry */
    set(name, entry){
        if (this.#directory)
        {
            const old = this.get(name);
            if (old?.object !== entry.object || old?.kind !== entry.kind)
            {
                if (old)
                {
                    this.#directory.remove(name);
                }
                this.#directory.publish(name, entry.kind);
            }
        }
        return super.set(name, entry);
    }

    /** @param {string} name */
    delete(name){
        this.#directory?.remove(name);
        return super.delete(name);
    }

    clear(){
        if (this.#directory)
        {
            for (const name of this.keys())
            {
                this.#directory.remove(name);
            }
        }
        super.clear();
    }
}
