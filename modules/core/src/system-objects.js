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
 * An object goes by the number the run's table gave its name
 * (`object-names.js`), a wait by the word its result is written to
 * (`wait-words.js`).
 */

import { NameHolds } from './system/object-names.js';
import { KeyedRows } from './system/keyed-rows.js';
import { LENT_WORDS, waitEnder } from './system/wait-words.js';
import { WaitResult, createSyncObjects } from './layers/kernel/internal/sync.js';

/** What a process may ask for, kind by kind. */
const KINDS = new Set(['event', 'semaphore', 'mutex']);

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
 * @param {import('./system/object-names.js').RunNames} deps.table
 *     the run's named objects, every process's
 * @param {import('./system/slot-rows.js').Run} deps.run
 * @param {(threadId: number, token: number) => void} deps.wake
 *     tells the process that one of its waits ended
 * @param {Map<number, any>} [deps.processes]
 *     the run's processes by id, each with the event its exit sets
 */
export function objectHandlers({ table, run, wake, processes }){
    // Made only for what a process across a link names first.
    /** @type {ReturnType<typeof createSyncObjects> | undefined} */
    let local;
    const sync = ()=>local ??= createSyncObjects({ scheduler: NOBODY });
    /**
     * What the link has here: its references to the run's names, its waits
     * still queued, each by its token, and where the words lent to it lie.
     *
     * @type {{ holds: NameHolds, waits: KeyedRows, lent: number[] } | null}
     */
    let joined = null;
    const ours = ()=>{
        if (!joined)
        {
            throw new Error('objects: the link has not joined, or has gone');
        }
        return joined;
    };
    /** @param {number} id */
    const entryOf = id=>{
        const entry = table.numbered(id);
        if (!entry)
        {
            throw new Error(`objects: nothing is numbered ${id}`);
        }
        return entry;
    };
    /** @param {number} id */
    const objectOf = id=>entryOf(id).object;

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
    const end = waitEnder(run);
    const scheduler = {
        wake(/** @type {any} */ woken){
            const { id, token } = woken;
            ours().waits.remove(token);
            end(token, woken.waitResult);
            wake(id, token);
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

    /** @param {(thread: any) => boolean} leaving */
    const abandon = leaving=>{
        // The thread may still own a mutex after closing its handle.
        if (usedMutex)
        {
            for (const { kind, object } of table.values())
            {
                if (kind === 'mutex' && object.owner && leaving(object.owner))
                {
                    sync().forsake(object, leaving);
                }
            }
        }
    };

    return {
        /** Before the first call: the directory its worker reads the names in. */
        join(){
            const directory = table.join();
            joined = { holds: new NameHolds(table), waits: new KeyedRows(run, []),
                lent: [] };
            return directory;
        },
        /**
         * The process across the link has ended: what it waited on forgets it,
         * and a mutex one of its threads held is abandoned, as Windows
         * abandons a dead thread's -- the next waiter takes it and is told.
         */
        dispose(){
            if (!joined)
            {
                return;
            }
            const { holds, waits, lent } = joined;
            waits.forEach(row=>sync().stopWaiting(waits.objects[row]));
            waits.dispose();
            lent.forEach(at=>run.give(at));
            abandon(thread=>thread.scheduler === scheduler);
            holds.end();
            table.leave();
            local = undefined;
            usedMutex = false;
            joined = null;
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
             * @param {boolean} [probe]  only whether the name and kind match
             * @returns {{ id: number | undefined } | { taken: true } | true | null}
             */
            peek(kind, name, probe = false){
                const entry = held(name, kind);
                return entry === null ? null : entry === 'taken' ? { taken: true }
                    : probe ? true : { id: entry.id };
            },

            /**
             * Makes an object under a name, or finds the one already there.
             *
             * @param {string} kind @param {string} name
             * @param {{ manualReset?: boolean, signalled?: boolean, initial?: number,
             *     maximum?: number, owner?: number | null }} state
             * @returns {{ id: number | undefined, reused: boolean } | { taken: true }}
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
                    ours().holds.take(entry);
                    return { id: entry.id, reused: true };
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
                /** @type {import('./system/object-names.js').Named} */
                const made = { kind, object, refs: 0 };
                table.set(name, made);
                ours().holds.take(made);
                return { id: made.id, reused: false };
            },

            /**
             * One more handle onto it.
             *
             * @param {number} id
             * @returns {boolean} false where its last one closed since it was found
             */
            reference(id){
                const entry = table.numbered(id);
                if (entry)
                {
                    ours().holds.take(entry);
                }
                return entry !== undefined;
            },

            /** A handle onto it closed; the last frees the name. @param {number} id */
            close(id){
                const { holds } = ours();
                const entry = holds.held(id);
                if (entry)
                {
                    holds.drop(entry);
                }
            },

            /** `LENT_WORDS` more words for the link's waits: the first's index. */
            lend(){
                const at = run.place(LENT_WORDS * 4);
                ours().lent.push(at);
                return at / 4;
            },

            /**
             * Waits on behalf of a thread across the link for any of the
             * objects: ended now, as its word says - the object's place among
             * them over its own answer - or queued, to be told by `wake`. One
             * wait whatever their number, so the one that comes ends it for
             * all the others at once, as in one process.
             *
             * @param {number} threadId @param {number} token @param {number[]} ids
             */
            wait(threadId, token, ...ids){
                const objects = ids.map(waitable);
                for (let index = 0; index < objects.length; index++)
                {
                    const now = poll(objects[index], threadId);
                    if (now !== null)
                    {
                        end(token, now + index);
                        return;
                    }
                }
                const wait = { id: threadId, scheduler, token, suspendCount: 0,
                    queuedOn: objects[0], waitSet: objects.length > 1
                        ? { objects, all: false } : null, waitResult: null };
                ours().waits.add(token, wait);
                objects.forEach(object=>object.waiters.push(wait));
            },

            /**
             * A wait the process gave up on, its time out: queued no more, or
             * ended here already, as its word says -- the object is the
             * thread's then, whatever its clock said.
             *
             * @param {number} token
             */
            cancel(token){
                const wait = ours().waits.remove(token);
                if (wait)
                {
                    sync().stopWaiting(wait);
                }
            },

            /**
             * An object handed to a wait something in its own process had
             * ended first: as it was before, for the next waiter. Nobody's
             * wait where its last handle closed meanwhile.
             *
             * @param {number} id @param {number} threadId
             * @param {number} result  what the hand-over answered
             */
            giveBack(id, threadId, result){
                const object = table.numbered(id)?.object;
                if (object?.kind === 'event' && !object.manualReset)
                {
                    sync().setEvent(object);
                }
                else if (object?.kind === 'semaphore' && object.count < object.maximum)
                {
                    sync().releaseSemaphore(object);
                }
                else if (object?.kind === 'mutex' && oursById(object.owner, threadId))
                {
                    object.abandoned = result === WaitResult.ABANDONED;
                    sync().releaseMutex(object, object.owner);
                }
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
