/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's named kernel objects, for a process across a link:
 * what it creates by name lives here, in the run's one namespace,
 * and what it opens by name is whichever process's object holds the name.
 * The process holds a stand-in and asks here for every change and every wait.
 *
 * A wait that cannot be answered at once queues a stand-in thread on the
 * object itself, among the threads of the processes here: the kernel hands
 * an object to the first waiter that can take it and wakes that waiter
 * through its own scheduler (`sync.js`), and a stand-in's scheduler is the
 * link -- the object is taken here, on the process's behalf, and the process
 * is told which of its waits ended and how. So who gets a signalled object is
 * decided once, by the same code for every process, whichever thread waits.
 *
 * With a shared directory, even numbers identify live Cellar slots and
 * odd numbers stay local to the link. A close releases the last holder.
 */

import { RunNames } from './system/object-names.js';
import { createSyncObjects, unqueue } from './layers/kernel/internal/sync.js';

/** What a process may ask for, kind by kind. */
const KINDS = new Set(['event', 'semaphore', 'mutex']);

/**
 * @typedef {{ object: any } | { result: number }} WaitEntry
 *
 * Pending deliveries can outlive a link. Capture only its token table and
 * the particular result being delivered, even when the token is reused.
 * @param {Map<number, WaitEntry>} waits @param {number} token
 * @param {{ result: number }} receipt
 */
const delivered = (waits, token, receipt)=>()=>{
    if (waits.get(token) === receipt)
    {
        waits.delete(token);
    }
};

/**
 * The scheduler of the objects made here, which never blocks anyone, since
 * nothing waits through it. Made once, out here: an object made for a link
 * reaches its maker's scheduler, and a scheduler made beside the link's
 * handlers would hold them - the link, its rings, its worker - for as long as
 * any process of the run held the object's name.
 */
const NOBODY = Object.freeze({
    block(){
        throw new Error('objects: a wait here is a stand-in\'s, never a block');
    },
    wake(){},
    onTimeout(){},
});

/**
 * @param {Object} deps
 * @param {Map<string, { kind: string, object: any, refs: number }>} deps.table
 *     the run's named objects, every process's
 * @param {(token: number, result: number) => Promise<unknown>} deps.wake
 *     tells the process across the link that one of its waits ended
 * @param {Map<number, any>} [deps.processes]
 *     the run's directory of processes by id, each with the event its exit
 *     sets: what a process across the link opens another by
 */
export function objectHandlers({ table, wake, processes }){
    // Made only for what a process across a link names first.
    /** @type {ReturnType<typeof createSyncObjects> | undefined} */
    let local;
    const sync = ()=>local ??= createSyncObjects({ scheduler: NOBODY });
    // Named objects live in the run's table alone. A peek or a close here
    // must not pin one when a different link drops its last reference.
    /** @type {Map<number, { name: string, refs: number }> | undefined} */
    let byId;
    /** @type {WeakMap<object, number> | undefined} */
    let ids;
    /** @type {import('./system/object-names.js').ObjectNames | null} */
    let directory = null;
    /** @type {import('./system/object-names.js').Run | undefined} */
    let nameRun;
    let next = 1;
    /** @param {any} object @param {string} name @param {number} [refs] */
    const numberOf = (object, name, refs = 0)=>{
        const slot = directory?.find(name);
        let id = slot ? slot * 2 : ids?.get(object);
        if (id === undefined)
        {
            id = next;
            next += directory ? 2 : 1;
            (ids ??= new WeakMap()).set(object, id);
        }
        const row = byId?.get(id);
        if (row)
        {
            row.refs += refs;
        }
        else if (!slot || refs)
        {
            (byId ??= new Map()).set(id, { name, refs });
        }
        return id;
    };
    /** @param {any} object @param {number} id */
    const current = (object, id)=>directory && id % 2 === 0
        ? directory.slots.slot(id / 2) >= 0 : ids?.get(object) === id;
    /** @param {number} id */
    const objectOf = id=>{
        const name = byId?.get(id)?.name ?? directory?.nameOf(id);
        const object = name != null ? table.get(name)?.object : undefined;
        if (!object || !current(object, id))
        {
            throw new Error(`objects: nothing is numbered ${id}`);
        }
        return object;
    };

    // Process ids are unique for the run. Their exits already have a
    // directory, so use negative numbers on the link for waits on them.
    // Named objects alone have positive ids and allow changes by id.
    /** @param {number} id */
    const waitable = id=>{
        if (id < 0)
        {
            const exited = processes?.get(-1 - id)?.exited;
            if (!exited)
            {
                throw new Error(`objects: no process for exit ${id}`);
            }
            return exited;
        }
        return objectOf(id);
    };
    /** @param {any} record */
    const code = record=>record?.completed ? (record.exitCode ?? 0) >>> 0 : null;

    // A thread can wait on several objects at once. The queued record
    // belongs to one token, while ownership lasts only on the mutex itself.
    let usedMutex = false;
    /** Queued waits and results awaiting delivery. @type {Map<number, WaitEntry> | undefined} */
    let waits;
    const scheduler = {
        wake(/** @type {any} */ woken){
            const { token } = woken;
            woken.object = null;
            const receipt = { result: woken.waitResult };
            (waits ??= new Map()).set(token, receipt);
            const finish = delivered(waits, token, receipt);
            // A process gone meanwhile hears nothing. Either outcome retires the result.
            try
            {
                wake(token, receipt.result).then(finish, finish);
            }
            catch (e){
                finish();
                throw e;
            }
        },
    };
    /** @param {any} owner @param {number} id */
    const oursById = (owner, id)=>owner?.scheduler === scheduler && owner.id === id;

    /** @param {any} object @param {number} id */
    const poll = (object, id)=>{
        if (object.kind !== 'mutex')
        {
            // Events and semaphores never keep the thread that polled.
            return sync().poll(object, NOBODY);
        }
        usedMutex = true;
        const owner = object.owner;
        if (owner)
        {
            return oursById(owner, id) ? sync().poll(object, owner) : null;
        }
        return sync().poll(object, { id, scheduler });
    };

    /** @param {string} name @param {string} kind */
    const held = (name, kind)=>{
        const entry = table.get(name);
        return !entry ? null : entry.kind === kind ? entry : 'taken';
    };

    /** @param {(thread: any) => boolean} ours */
    const abandon = ours=>{
        // The thread may still own a mutex after closing its handle.
        if (usedMutex)
        {
            for (const { kind, object } of table.values())
            {
                if (kind === 'mutex' && object.owner && ours(object.owner))
                {
                    sync().forsake(object, ours);
                }
            }
        }
    };

    return {
        /** Before the first call, once the worker is ready to attach.
         * @param {import('./system/object-names.js').Run} run */
        shareNames(run){
            if (table instanceof RunNames && !directory && next === 1 && !byId?.size)
            {
                directory = table.join(run);
                if (directory)
                {
                    nameRun = run;
                }
            }
            return directory?.memory ?? null;
        },
        /**
         * The process across the link has ended: what it waited on forgets it,
         * and a mutex one of its threads held is abandoned, as Windows
         * abandons a dead thread's -- the next waiter takes it and is told.
         */
        dispose(){
            /** @param {any} thread */
            const ours = thread=>{
                if (thread.scheduler !== scheduler)
                {
                    return false;
                }
                // One pass over this queue removes all of this link's
                // waits. Do not visit it again for each removed token.
                if (waits && waits.get(thread.token) === thread)
                {
                    waits.delete(thread.token);
                }
                return true;
            };
            if (waits)
            {
                for (const wait of waits.values())
                {
                    if ('object' in wait)
                    {
                        sync().forsake(wait.object, ours);
                    }
                }
                waits.clear();
                waits = undefined;
            }
            abandon(ours);
            if (byId)
            {
                for (const [id, { name, refs }] of byId)
                {
                    if (!refs)
                    {
                        continue;
                    }
                    const entry = table.get(name);
                    if (entry && current(entry.object, id))
                    {
                        entry.refs -= refs;
                        if (entry.refs <= 0)
                        {
                            table.delete(name);
                        }
                    }
                }
                byId = undefined;
            }
            local = undefined;
            ids = undefined;
            usedMutex = false;
            if (nameRun && table instanceof RunNames)
            {
                table.leave(nameRun);
                nameRun = undefined;
                directory = null;
            }
        },
        objects: {
            /** One thread ended while its link lives on. @param {number} threadId */
            abandon(threadId){
                abandon(owner=>oursById(owner, threadId));
            },

            /**
             * The object a name stands for, without taking a reference: what a
             * create looks at before deciding to make one.
             *
             * @param {string} kind @param {string} name
             * @param {boolean} [probe]  report a match without numbering it
             * @returns {{ id: number } | { taken: true } | true | null}
             */
            peek(kind, name, probe = false){
                const entry = held(name, kind);
                return entry === null ? null : entry === 'taken' ? { taken: true }
                    : probe ? true : { id: numberOf(entry.object, name) };
            },

            /**
             * Makes an object under a name, or finds the one already there.
             *
             * @param {string} kind @param {string} name
             * @param {{ manualReset?: boolean, signalled?: boolean, initial?: number,
             *     maximum?: number, owner?: number | null }} state
             * @returns {{ id: number, reused: boolean } | { taken: true }}
             */
            create(kind, name, state){
                if (!KINDS.has(kind))
                {
                    throw new Error(`objects: a ${kind} is not made across a link`);
                }
                const entry = held(name, kind);
                if (entry === 'taken')
                {
                    return { taken: true };
                }
                if (entry)
                {
                    entry.refs++;
                    return { id: numberOf(entry.object, name, 1), reused: true };
                }
                const object = kind === 'event'
                    ? sync().createEvent({ manualReset: state.manualReset === true,
                        signalled: state.signalled === true, name, runOwned: true })
                    : kind === 'semaphore'
                        ? sync().createSemaphore({ initial: state.initial ?? 0,
                            maximum: state.maximum ?? 1, name, runOwned: true })
                        : sync().createMutex({ name, runOwned: true });
                if (kind === 'mutex' && state.owner !== null && state.owner !== undefined)
                {
                    poll(object, state.owner);
                }
                table.set(name, { kind, object, refs: 1 });
                return { id: numberOf(object, name, 1), reused: false };
            },

            /** One more handle onto it. @param {number} id */
            reference(id){
                const row = byId?.get(id);
                const name = row?.name ?? directory?.nameOf(id);
                const entry = name != null ? table.get(name) : null;
                if (!entry || name == null || !current(entry.object, id))
                {
                    throw new Error(`objects: nothing is numbered ${id}`);
                }
                if (row)
                {
                    row.refs++;
                }
                else
                {
                    (byId ??= new Map()).set(id, { name, refs: 1 });
                }
                entry.refs++;
            },

            /** A handle onto it closed; the last frees the name. @param {number} id */
            close(id){
                const row = byId?.get(id);
                if (!row || !row.refs)
                {
                    return;
                }
                const entry = table.get(row.name);
                if (entry && current(entry.object, id) && --entry.refs <= 0)
                {
                    table.delete(row.name);
                }
                if (--row.refs === 0)
                {
                    byId?.delete(id);
                }
            },

            /**
             * Waits on behalf of a thread across the link: the answer now, or
             * null and the thread is queued, to be told by `wake` with the
             * token it named the wait by.
             *
             * @param {number} id @param {number} threadId @param {number} token
             * @returns {number | null}
             */
            wait(id, threadId, token){
                const object = waitable(id);
                const now = poll(object, threadId);
                if (now !== null)
                {
                    return now;
                }
                const wait = { id: threadId, scheduler, object, token, suspendCount: 0,
                    waitSet: null, waitResult: null };
                object.waiters.push(wait);
                (waits ??= new Map()).set(token, wait);
                return null;
            },

            /**
             * A wait the process gave up on, its time out. Null when it was
             * still queued and is not any more; the result when it had ended
             * here already -- the object is the thread's, whatever its clock
             * said, and the process answers with that.
             *
             * @param {number} token @returns {number | null}
             */
            cancel(token){
                if (!waits)
                {
                    return null;
                }
                const wait = waits.get(token);
                if (wait && 'object' in wait)
                {
                    waits.delete(token);
                    unqueue(wait, wait.object);
                    return null;
                }
                return wait?.result ?? null;
            },

            /**
             * A process of the run by its id, wherever it runs: the number of
             * the event its exit sets, which the process across the link waits
             * on as on any object of the run's, and its exit code once it has
             * one. Null for an id no process of the run has.
             *
             * @param {number} processId
             * @returns {{ id: number, threadId: number, imagePath: string,
             *     exitCode: number | null } | null}
             */
            process(processId){
                const record = processes?.get(processId >>> 0);
                if (!record?.exited)
                {
                    return null;
                }
                return { id: -1 - (processId >>> 0), threadId: record.threadId ?? 0,
                    imagePath: String(record.imagePath ?? ''),
                    exitCode: code(record) };
            },

            /** No image path or descriptor in a status poll. @param {number} processId */
            exitCode(processId){
                return code(processes?.get(processId >>> 0));
            },

            /** @param {number} id @param {number} threadId @returns {number | null} */
            poll: (id, threadId)=>poll(waitable(id), threadId),
            /** @param {number} id */
            set: id=>void sync().setEvent(objectOf(id)),
            /** @param {number} id */
            reset: id=>sync().resetEvent(objectOf(id)),
            /** @param {number} id @param {number} count @returns {number} */
            release: (id, count)=>sync().releaseSemaphore(objectOf(id), count),
            /** @param {number} id @param {number} threadId @returns {boolean} */
            releaseMutex(id, threadId){
                const object = objectOf(id);
                const owner = object.owner;
                return oursById(owner, threadId) && sync().releaseMutex(object, owner);
            },
        },
    };
}
