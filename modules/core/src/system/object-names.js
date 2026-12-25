/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's names: one table of what each stands for, a number for each that
 * is never another's, and who holds how many references (`NameHolds`). The
 * object stays with the thread the table is on; to the processes in workers
 * of their own it publishes a directory of names, kinds and numbers in the
 * run's memory. A name the directory has no place for - a miss, a long name,
 * a full directory - is looked up across the link.
 */

import { createTableMemory, openTable, tableBytes } from '@bottlify/cellar';
import { KeyedRows } from './keyed-rows.js';

// One run page: the slot table, bucket handles and exact UTF-16 keys.
const SHAPE = { rows: 128, slots: true, columns: ['length', 'number'] };
const TABLE = tableBytes(SHAPE);
const BUCKETS = 512;
const PROBES = 8;
const UNITS = 224;
const BYTES = TABLE + BUCKETS * 4 + SHAPE.rows * UNITS * 2;
const LENGTH = 2;
const NUMBER = 3;

/** @typedef {ReturnType<typeof createTableMemory>} NameMemory */
/** @typedef {import('./slot-rows.js').Run} Run */

/**
 * What a name stands for. `id` and `name` are the table's to set.
 *
 * @typedef {{ kind: string, object: any, refs: number, id?: number, name?: string }} Named
 */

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
    /** @param {NameMemory} place */
    constructor(place){
        this.memory = place;
        this.slots = openTable(place);
        const start = (place.at ?? 0) + TABLE;
        this.buckets = new Int32Array(place.buffer, start, BUCKETS);
        this.keys = new Uint16Array(place.buffer, start + BUCKETS * 4, SHAPE.rows * UNITS);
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

    /**
     * The bucket of a name, or -1. Only the run's thread writes buckets, and
     * no name is accepted by its hash.
     *
     * @param {string} name
     */
    #bucket(name){
        const start = bucketOf(name);
        for (let i = 0; i < PROBES && name.length <= UNITS; i++)
        {
            const bucket = (start + i) & (BUCKETS - 1);
            const row = this.slots.slot(Atomics.load(this.buckets, bucket));
            if (row >= 0 && this.matches(row, name))
            {
                return bucket;
            }
        }
        return -1;
    }

    /**
     * What the run's `peek` answers, or undefined where it has to be asked.
     *
     * @param {string} kind @param {string} name @param {boolean} probe
     */
    peek(kind, name, probe){
        const bucket = typeOf(kind) ? this.#bucket(name) : -1;
        if (bucket < 0)
        {
            return undefined;
        }
        const handle = Atomics.load(this.buckets, bucket);
        const row = this.slots.slot(handle);
        if (row < 0 || !this.matches(row, name))
        {
            return undefined;
        }
        const taken = this.slots.get(row, 0) !== typeOf(kind);
        const id = this.slots.get(row, NUMBER);
        // The generation covers the spelling, the kind and the number read.
        return this.slots.slot(handle) !== row ? undefined
            : taken ? { taken: true } : probe ? true : { id };
    }

    /** @param {string} name @param {string} kind @param {number} id */
    publish(name, kind, id){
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
            if (handle > 0x7fffffff)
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
            this.slots.set(row, NUMBER, id);
            Atomics.store(this.buckets, bucket, handle);
            return;
        }
    }

    /** @param {string} name */
    remove(name){
        const bucket = this.#bucket(name);
        if (bucket >= 0)
        {
            this.slots.release(Atomics.exchange(this.buckets, bucket, 0));
        }
    }
}

/** @extends {Map<string, Named>} */
export class RunNames extends Map {
    /** @type {ObjectNames | null} */
    #directory = null;
    /** Each name by its number, while a link asks by it. @type {KeyedRows | null} */
    #numbered = null;
    #readers = 0;
    #next = 1;
    /** The name each object has, the first where it has several: asked at every handle's end.
     * @type {WeakMap<object, Named>} */
    #named = new WeakMap();

    /** @param {Run} [run] */
    constructor(run){
        super();
        this.run = run;
    }

    /** A link that asks by number and reads the directory, until it leaves. */
    join(){
        const { run } = this;
        if (!run)
        {
            throw new Error('The names of no run cannot be shared');
        }
        if (!this.#directory)
        {
            const at = run.place(BYTES);
            const directory = new ObjectNames(
                createTableMemory({ ...SHAPE, memory: run.memory, at }));
            directory.buckets.fill(0);
            this.#directory = directory;
            try
            {
                this.#numbered = new KeyedRows(run, []);
                for (const entry of this.values())
                {
                    this.#show(entry);
                }
            }
            catch (e){
                this.#hide();
                throw e;
            }
        }
        this.#readers++;
        return this.#directory.memory;
    }

    leave(){
        if (--this.#readers === 0)
        {
            this.#hide();
        }
    }

    /** @param {Named} entry */
    #show(entry){
        const { id, name, kind } = /** @type {Required<Named>} */ (entry);
        this.#numbered?.add(id, entry);
        this.#directory?.publish(name, kind, id);
    }

    #hide(){
        this.#numbered?.dispose();
        this.run?.give(this.#directory?.memory.at ?? 0);
        this.#numbered = null;
        this.#directory = null;
    }

    /** @param {number} id @returns {Named | undefined} */
    numbered(id){
        const row = this.#numbered?.find(id) ?? -1;
        return row < 0 ? undefined : this.#numbered?.objects[row];
    }

    /** @param {string} name @param {Named} entry */
    set(name, entry){
        this.delete(name);
        entry.id = this.#next++;
        entry.name = name;
        this.#show(entry);
        super.set(name, entry);
        if (entry.object && !this.#named.has(entry.object))
        {
            this.#named.set(entry.object, entry);
        }
        return this;
    }

    /** What an object is named by, the first where it has several. @param {any} object
     * @returns {Named | null} */
    entryOf(object){
        return this.#named.get(object) ?? null;
    }

    /** An entry is gone: its object goes by the next name it has. @param {Named} entry */
    #unname(entry){
        this.#named.delete(entry.object);
        for (const other of this.values())
        {
            if (other.object === entry.object)
            {
                this.#named.set(entry.object, other);
                return;
            }
        }
    }

    /** @param {string} name */
    delete(name){
        const entry = this.get(name);
        if (entry)
        {
            this.#numbered?.remove(/** @type {number} */ (entry.id));
            this.#directory?.remove(name);
        }
        const gone = super.delete(name);
        if (entry?.object && this.#named.get(entry.object) === entry)
        {
            this.#unname(entry);
        }
        return gone;
    }

    clear(){
        for (const name of this.keys())
        {
            this.delete(name);
        }
    }
}

/** The column of how many references a holder has. */
const REFS = 1;

/**
 * What one holder - a process, or a link to some - holds of the run's names:
 * its end takes back all of it, as a process's exit closes every handle.
 * A name goes with its last reference, whoever holds it.
 */
export class NameHolds {
    /** @param {RunNames} names */
    constructor(names){
        this.names = names;
        this.rows = new KeyedRows(names.run, ['refs']);
    }

    /** The name a number stands for among those held. @param {number} id @returns {Named | undefined} */
    held(id){
        return this.rows.objects[this.rows.find(id)];
    }

    /**
     * One more reference. Refused for want of room, a name this was to be the
     * first holder of goes: nobody would ever drop it.
     *
     * @param {Named} entry
     */
    take(entry){
        const id = /** @type {number} */ (entry.id);
        const { rows } = this;
        let row = rows.find(id);
        const refs = row < 0 ? 0 : rows.get(row, REFS);
        if (row < 0)
        {
            try
            {
                row = rows.add(id, entry);
            }
            catch (e){
                this.#less(entry, 0);
                throw e;
            }
        }
        rows.set(row, REFS, refs + 1);
        entry.refs++;
    }

    /** @param {Named} entry */
    drop(entry){
        const id = /** @type {number} */ (entry.id);
        const { rows } = this;
        const row = rows.find(id);
        if (row >= 0)
        {
            const left = rows.get(row, REFS) - 1;
            rows.set(row, REFS, left);
            if (left === 0)
            {
                rows.remove(id);
            }
        }
        this.#less(entry, 1);
    }

    /** @param {Named} entry @param {number} by */
    #less(entry, by){
        entry.refs -= by;
        const name = /** @type {string} */ (entry.name);
        if (entry.refs <= 0 && this.names.get(name) === entry)
        {
            this.names.delete(name);
        }
    }

    end(){
        this.rows.forEach(row=>this.#less(this.rows.objects[row], this.rows.get(row, REFS)));
        this.rows.dispose();
    }
}
