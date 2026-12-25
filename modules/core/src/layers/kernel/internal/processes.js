/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Child processes, as records rather than as machines.
 *
 * A child is recorded here when its parent asks for it, and whoever drives the
 * machine starts it at once, beside its parent, on a machine of its own -- one
 * made suspended with its first thread waiting for ResumeThread. The record is
 * what the parent holds of it: the image, the command line the parent chose
 * for it, what the parent handed it, the event its exit sets, and an exit code
 * that stays STILL_ACTIVE until it has ended.
 *
 * Nothing here schedules or executes. That is deliberate -- this layer's job is
 * to hold the request so that the decision about when to honour it is made in
 * one place, by the caller that assembled the process.
 */

import { ProcessDirectory, bindProcess, processRows, releaseProcess }
    from '../../../system/process-directory.js';

/**
 * What GetExitCodeProcess reports for a process that has not exited.
 */
export const STILL_ACTIVE = 259;

/**
 * @typedef {Object} ProcessRecord
 * @property {number} id            The child's process id.
 * @property {number} threadId      Its initial thread's id.
 * @property {string} imagePath     Resolved against the volume by the caller.
 * @property {string} commandLine   What the child will believe it was started with.
 * @property {boolean} suspended    CREATE_SUSPENDED: its first thread waits for ResumeThread.
 * @property {boolean} completed
 *           The child already ran and exited, so the request is answered as
 *           though it had run and left exit code 0. It is never handed over.
 * @property {boolean} started      Its machine has been asked for; no longer pending.
 * @property {number} exitCode
 * @property {any} [exited]  The event its exit sets (the kernel module's `create`).
 * @property {{ thread: any, result: number }[]} [waiters]
 *           The parent's threads blocked on this child, each with what its
 *           wait answers when the child exits.
 * @property {number} handle        Zero until the caller opens one.
 * @property {number} threadHandle
 */

/**
 * Ids start above the running process's own and step by four, for the reason
 * handles do: an id that could be mistaken for a small integer, an index or a
 * handle hides a caller's confusion instead of exposing it.
 */
const FIRST_ID = 0x2000;
const ID_STRIDE = 4;

/**
 * Takes the next of the run's ids of a kind, moving it on by `step`. The run
 * keeps one counter for every process, and a process in a thread of its own
 * takes from it through `take`, which reads and moves it in one step; a
 * counter here is read and moved in place.
 *
 * @param {{ take?: (name: string, step: number) => number } & Record<string, any>} ids
 * @param {'thread' | 'process'} name @param {number} step
 * @returns {number}
 */
export function takeId(ids, name, step){
    if (typeof ids.take === 'function')
    {
        return ids.take(name, step);
    }
    const id = ids[name];
    ids[name] += step;
    return id;
}

/**
 * @param {{ process: number }} [ids]  the run's, where processes are started
 *     from more than one: a child's children are numbered on from its parent's
 * @param {import('@bottlify/cellar').MemoryHandle} [run]
 * @param {Map<number, any>} [directory]
 */
export function createProcessTable(ids = { process: FIRST_ID }, run, directory){
    const rows = directory instanceof ProcessDirectory ? directory.rows : processRows(run);
    /** @type {ProcessRecord[]} */
    const records = [];
    return {
        /**
         * @param {Object} options
         * @param {string} options.imagePath
         * @param {string} options.commandLine
         * @param {boolean} [options.suspended]
         * @param {boolean} [options.completed]
         *        The child has already run and exited 0: a process
         *        that is over, not a replacement.
         * @returns {ProcessRecord}
         */
        create({ imagePath, commandLine, suspended = false, completed = false }){
            const id = takeId(ids, 'process', ID_STRIDE * 2);
            const record = {
                id,
                threadId: id + 1,
                imagePath,
                commandLine,
                suspended,
                completed,
                exitCode: completed ? 0 : STILL_ACTIVE,
                started: false,
                handle: 0,
                threadHandle: 0,
            };
            bindProcess(rows, record);
            directory?.set(id, record);
            records.push(record);
            return record;
        },

        /**
         * The child asked for and not started yet, if any: started at the
         * parent's next turn, a suspended one too, whose first thread waits
         * for its parent's ResumeThread.
         *
         * @returns {ProcessRecord | null}
         */
        pending(){
            return records.find(record=>!record.completed && !record.started) ?? null;
        },

        /**
         * The child runs now, beside this process, rather than waiting to take
         * its place: it is no longer pending.
         *
         * @param {ProcessRecord} record
         */
        started(record){
            record.started = true;
        },

        /**
         * Whether a record is finished, for a wait or an exit-code query.
         *
         * @param {ProcessRecord} record
         * @returns {boolean}
         */
        finished: record=>record.exitCode !== STILL_ACTIVE,

        /** @param {number} id */
        find(id){
            for (const record of records)
            {
                if (record.id === id)
                {
                    return record;
                }
            }
            return null;
        },

        dispose(){
            // The directory, when present, stays live through parent exit.
            if (!directory)
            {
                for (const record of records)
                {
                    releaseProcess(record);
                }
                rows.dispose();
            }
            records.length = 0;
        },

        count: ()=>records.length,

        /** @returns {ProcessRecord[]} */
        all: ()=>[...records],
        walk: ()=>records.values(),

        diagnostics(){
            return {
                created: records.length,
                suspended: records.filter(record=>record.suspended).length,
                completed: records.filter(record=>record.completed).length,
                pending: records.find(record=>!record.suspended && !record.completed)
                    ?.imagePath ?? null,
            };
        },
    };
}

/** @param {{ completed: boolean, exitCode: number } | null} row  its exit code, null before */
const codeOf = row=>(row?.completed ? row.exitCode : null);

/**
 * A process of another worker's machine. Getters are shared by all records
 * and keep only the reader of its row until the exit code is known.
 */
class ObservedProcess {
    /** @param {number} id @param {any} found @param {any} exited
     * @param {(id: number) => number | null} read */
    constructor(id, found, exited, read){
        this.kind = 'process';
        this.id = id;
        this.threadId = found.threadId;
        this.imagePath = found.imagePath;
        this.commandLine = '';
        this.suspended = false;
        this.started = true;
        this.exited = exited;
        this.#code = codeOf(found);
        this.#read = this.#code === null ? read : null;
    }

    /** @type {number | null} */
    #code;
    /** @type {((id: number) => number | null) | null} */
    #read;

    get completed(){
        if (this.#read)
        {
            this.#code = this.#read(this.id);
            if (this.#code !== null)
            {
                this.#read = null;
            }
        }
        return this.#code !== null;
    }

    get exitCode(){
        return this.completed ? this.#code : STILL_ACTIVE;
    }
}

/**
 * Handles and callers own the records. The index supplies identity across
 * repeated opens, including a lookup before the first handle is created.
 *
 * @param {Pick<import('../../../system/process-directory.js').ListedProcesses, 'process'>} listed
 * @param {any} sync
 */
export function observedProcesses(listed, sync){
    /** @type {Map<number, WeakRef<ObservedProcess>>} */
    const known = new Map();
    const collected = new FinalizationRegistry((/** @type {number} */ id)=>{
        // A caller can reopen before collection of the previous record
        // is announced. That announcement must not forget a live one.
        if (!known.get(id)?.deref())
        {
            known.delete(id);
        }
    });
    return (/** @type {number} */ id)=>{
        const current = known.get(id)?.deref();
        if (current)
        {
            return current;
        }
        const found = listed.process(id);
        if (!found)
        {
            return null;
        }
        const exited = sync.createEvent({ runOwned: true, manualReset: true,
            signalled: found.completed, name: `process ${id}` });
        // The run's own event of its exit, by the number its link answers waits under.
        exited.remote = -1 - id;
        const record = new ObservedProcess(id, found, exited,
            wanted=>codeOf(listed.process(wanted)));
        known.set(id, new WeakRef(record));
        collected.register(record, id);
        return record;
    };
}
