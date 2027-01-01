/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bufferReaching, openTable, tableBytes } from '@bottlify/cellar';
import { SlotRows, localTable, slotLayout } from './slot-rows.js';

/** @typedef {import('@bottlify/cellar').MemoryHandle} Run */

// Process records also come from other workers and the system itself.
// Keep the exact object the caller updates. These accessors are shared
// by every record and preserve the ordinary enumerable Win32 fields.
const fields = slotLayout({
    threadId: 'number', suspended: 'boolean', completed: 'boolean', started: 'boolean',
    exitCode: 'number', handle: 'number', threadHandle: 'number', parentId: 'number',
    // Where its image's path lies, its length, and its id again once all of it is there.
    pathAt: 'number', pathLength: 'number', listed: 'number',
});
/** Each field's column in its row. */
const COLUMN = Object.fromEntries(['id', ...fields.columns].map((name, at)=>[name, at + 1]));
const ROWS = 16;
/** Pages of rows a run may list: 16,384 processes, none ever taken off before its end. */
const PAGES = 1024;

/** @param {Run} [run] */
export const processRows = run=>new SlotRows(run, fields.columns, ROWS);

export const { bind: bindProcess, release: releaseProcess } = fields;

/** The shape of a page of the directory's rows, which more threads than one read. */
const LISTED = { slots: true, columns: fields.columns, rows: ROWS };

/** A process's row there: each number is stored whole, and in the order they are written. */
class ListedRow {
    #table;
    #lease;

    /** @param {import('@bottlify/cellar').Table} table @param {number} type
     * @param {number} owner */
    constructor(table, type, owner){
        this.#table = table;
        this.#lease = table.claim(type, owner);
    }

    get fractions(){
        return null;
    }

    #row(){
        const row = this.#table.slot(this.#lease);
        if (row < 0)
        {
            throw new Error('Record already released');
        }
        return row;
    }

    /** @param {number} column */
    read(column){
        return this.#table.get(this.#row(), column);
    }

    /** @param {number} column @param {number} value */
    write(column, value){
        this.#table.set(this.#row(), column, value);
    }

    releaseRow(){
        this.#table.release(this.#lease);
    }
}

/** The directory's rows: any thread of the run reads them, so a page once shown stays. */
class ListedRows {
    /** @param {Run} run */
    constructor(run){
        this.run = run;
        /** @type {import('@bottlify/cellar').Table[]} */
        this.pages = [];
        const at = run.place(4 * PAGES, { name: 'kernel' });
        this.at = at;
        this.places = new Uint32Array(bufferReaching(run.memory, at + 4 * PAGES), at, PAGES);
        this.places.fill(0);
    }

    /** @param {number} type @param {number} owner */
    claim(type, owner){
        let page = this.pages.find(one=>one.used() < ROWS); // cold: a process starts.
        if (page === undefined)
        {
            if (this.pages.length >= PAGES)
            {
                throw new RangeError(`a run lists ${PAGES * ROWS} processes at most`);
            }
            page = localTable(this.run, { ...LISTED, local: false }); // cold: a page of them.
            Atomics.store(this.places, this.pages.length, page.memory.at ?? 0);
            this.pages.push(page);
        }
        return new ListedRow(page, type, owner);
    }

    dispose(){
        if (this.pages.some(page=>page.used() !== 0))
        {
            throw new Error('Rows still in use');
        }
        this.pages.splice(0).forEach(page=>this.run.give(page.memory.at ?? 0));
        if (this.at !== 0)
        {
            this.run.give(this.at);
            this.at = 0;
        }
    }
}

/**
 * The run's processes as any of its threads reads them, where the run's thread writes them.
 * A row is one process whole: `listed` is written last and cleared first, and an id is never
 * given twice in a run.
 */
export class ListedProcesses {
    /** @param {{ at: number }} place  what `ProcessDirectory.join` answers
     * @param {Pick<Run, 'memory'>} run */
    constructor({ at }, run){
        this.run = run;
        this.places = new Uint32Array(bufferReaching(run.memory, at + 4 * PAGES), at, PAGES);
        /** @type {import('@bottlify/cellar').Table[]} */
        this.pages = [];
    }

    /** @param {number} at */
    #page(at){
        const place = at < PAGES ? Atomics.load(this.places, at) : 0;
        return place === 0 ? null : this.pages[at] ??= openTable({ ...LISTED, at: place,
            buffer: /** @type {SharedArrayBuffer} */ (
                bufferReaching(this.run.memory, place + tableBytes(LISTED))) });
    }

    /**
     * @param {import('@bottlify/cellar').Table} table @param {number} row
     */
    #read(table, row){
        const id = table.get(row, COLUMN.listed);
        if (id === 0)
        {
            return null;
        }
        const at = table.get(row, COLUMN.pathAt);
        const length = table.get(row, COLUMN.pathLength);
        const path = String.fromCharCode(...new Uint16Array(
            bufferReaching(this.run.memory, at + 2 * length), at, length));
        const read = { id, threadId: table.get(row, COLUMN.threadId),
            parentId: table.get(row, COLUMN.parentId), imagePath: path,
            // Said ended after its code is written: read the other way round.
            completed: table.get(row, COLUMN.completed) !== 0,
            exitCode: table.get(row, COLUMN.exitCode) };
        return table.get(row, COLUMN.listed) === id ? read : null;
    }

    /** Every process listed, those ended among them. */
    *walk(){
        for (let at = 0, table = this.#page(0); table; table = this.#page(++at))
        {
            for (let row = 0; row < ROWS; row++)
            {
                const read = this.#read(table, row);
                if (read)
                {
                    yield read;
                }
            }
        }
    }

    /** @param {number} id */
    process(id){
        for (let at = 0, table = this.#page(0); table; table = this.#page(++at))
        {
            for (let row = 0; row < ROWS; row++)
            {
                if (table.get(row, COLUMN.listed) === id)
                {
                    return this.#read(table, row);
                }
            }
        }
        return null;
    }
}

/**
 * A child and its waitable exit outlive the machine that created them.
 * The run's thread owns the slots, including those for workers it lists,
 * which read them where they lie (`ListedProcesses`).
 * @extends {Map<number, any>}
 */
export class ProcessDirectory extends Map {
    /** @param {Run} run */
    constructor(run){
        super();
        this.run = run;
        this.rows = new ListedRows(run);
    }

    /** What a thread of the run opens `ListedProcesses` with. */
    join(){
        return { at: this.rows.at };
    }

    /** @param {number} id @param {any} record */
    set(id, record){
        const previous = this.get(id);
        if (previous !== record)
        {
            bindProcess(this.rows, record);
            this.#show(record);
            if (previous)
            {
                this.#hide(previous);
            }
        }
        return super.set(id, record);
    }

    /** @param {any} record */
    #show(record){
        const path = String(record.imagePath ?? '');
        const at = this.run.place(2 * Math.max(1, path.length), { name: 'kernel' });
        const units = new Uint16Array(bufferReaching(this.run.memory, at + 2 * path.length), at,
            path.length);
        for (let i = 0; i < path.length; i++)
        {
            units[i] = path.charCodeAt(i);
        }
        record.pathAt = at;
        record.pathLength = path.length;
        record.listed = record.id;
    }

    /** @param {any} record */
    #hide(record){
        if (record.listed)
        {
            record.listed = 0;
            this.run.give(record.pathAt);
        }
        releaseProcess(record);
    }

    /** @param {number} id */
    delete(id){
        const record = this.get(id);
        if (record)
        {
            this.#hide(record);
        }
        return super.delete(id);
    }

    clear(){
        for (const record of this.values())
        {
            this.#hide(record);
        }
        super.clear();
        this.rows.dispose();
    }
}
