/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { SlotRows, slotLayout } from './slot-rows.js';

/** @typedef {import('@bottlify/cellar').MemoryHandle} Run */

// Process records also come from other workers and the system itself.
// Keep the exact object the caller updates. These accessors are shared
// by every record and preserve the ordinary enumerable Win32 fields.
const fields = slotLayout({
    threadId: 'number', suspended: 'boolean', completed: 'boolean', started: 'boolean',
    exitCode: 'number', handle: 'number', threadHandle: 'number',
});

/** @param {Run} [run] */
export const processRows = run=>new SlotRows(run, fields.columns, 16);

export const { bind: bindProcess, release: releaseProcess } = fields;

/**
 * A child and its waitable exit outlive the machine that created them.
 * The run's thread owns the slots, including those for workers it lists.
 * No table is published on a link.
 * @extends {Map<number, any>}
 */
export class ProcessDirectory extends Map {
    /** @param {Run} run */
    constructor(run){
        super();
        this.rows = processRows(run);
    }

    /** @param {number} id @param {any} record */
    set(id, record){
        const previous = this.get(id);
        if (previous !== record)
        {
            bindProcess(this.rows, record);
            if (previous)
            {
                releaseProcess(previous);
            }
        }
        return super.set(id, record);
    }

    /** @param {number} id */
    delete(id){
        const record = this.get(id);
        if (record)
        {
            releaseProcess(record);
        }
        return super.delete(id);
    }

    clear(){
        for (const record of this.values())
        {
            releaseProcess(record);
        }
        super.clear();
        this.rows.dispose();
    }
}
