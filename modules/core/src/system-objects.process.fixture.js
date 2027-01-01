/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A process as far as named kernel objects go, told what to do one operation
 * at a time: its kernel's objects, its side of the run's names and its
 * threads, none of which blocks the thread it is on - a wait that has to wait
 * leaves its thread `blocked` until something ends it. The gate
 * (`system-objects.gate.itest.js`) runs the same one beside the run's table
 * and across a link.
 */

import { testRun } from './system/byte-run.fixture.js';
import { createSyncObjects } from './layers/kernel/internal/sync.js';
import { TAKEN } from './layers/win32/kernel32/named-objects.js';

/** @typedef {{ op: string, process: string, name?: string, names?: string[], kind?: string,
 *     thread?: number, next?: number, count?: number, state?: any }} Step */

/** An event of the process's own, which no other can reach. @param {string} process */
export const ownOf = process=>`own of ${process}`;

export class GateProcess {
    /**
     * @param {string} process @param {number[]} threads  their ids, no other thread's in the run
     * @param {(sync: any) => any} names  its side of the names
     * @param {any} [remote]  the link's objects
     */
    constructor(process, threads, names, remote){
        /** @type {Map<number, any>} */
        this.threads = new Map();
        /** Its handles, as far as they matter here: by name, how many. @type {Map<string, { object: any, handles: number }>} */
        this.open = new Map();
        const { threads: mine } = this;
        /** @type {(thread: any) => void} */
        let expire = ()=>{};
        const scheduler = {
            block(/** @type {any} */ thread){ thread.blocked = true; },
            wake(/** @type {any} */ thread){ thread.blocked = false; },
            onTimeout(/** @type {any} */ stop){ expire = stop; },
            liveThread: (/** @type {number} */ id)=>mine.get(id) ?? null,
        };
        this.scheduler = scheduler;
        this.sync = createSyncObjects({ run: testRun, scheduler, remote });
        this.stopWaiting = (/** @type {any} */ thread)=>expire(thread);
        this.names = names(this.sync);
        this.unwake = remote?.onWake(this.sync.wakeRemote);
        threads.forEach(id=>this.#start(id));
        this.open.set(ownOf(process), { object: this.sync.createEvent(), handles: 1 });
    }

    /** @param {number} id */
    #start(id){
        this.threads.set(id, { id, name: `thread ${id}`, scheduler: this.scheduler,
            suspendCount: 0, waitResult: null, blocked: false, across: null, waitSet: null,
            queuedOn: null });
    }

    /** What each thread sees: its wait goes on, or how its last one ended. */
    look(){
        return [...this.threads.values()].map(({ id, blocked, waitResult })=>
            [id, blocked ? 'blocked' : waitResult]);
    }

    /** One operation, as kernel32 does it. @param {Step} step @returns {any} */
    do(step){
        const { sync, names } = this;
        const thread = this.threads.get(/** @type {number} */ (step.thread));
        const name = /** @type {string} */ (step.name);
        const open = this.open.get(name);
        switch (step.op)
        {
            case 'create': {
                const { kind, state } = /** @type {any} */ (step);
                const options = { ...state, name, runOwned: names.runOwned,
                    owner: state.owned ? thread : null };
                const made = names.create(name, kind, ()=>(kind === 'event'
                    ? sync.createEvent(options) : kind === 'semaphore'
                        ? sync.createSemaphore(options) : sync.createMutex(options)));
                if (made === TAKEN)
                {
                    return 'taken';
                }
                this.open.set(name, { object: made.object, handles: (open?.handles ?? 0) + 1 });
                return made.reused ? 'reused' : 'made';
            }
            case 'close':
                names.forget(open?.object);
                if (open && --open.handles === 0)
                {
                    this.open.delete(name);
                }
                return null;
            case 'wait': {
                const objects = /** @type {string[]} */ (step.names).map(one=>
                    this.open.get(one)?.object);
                const now = objects.length === 1 ? sync.wait(objects[0], thread)
                    : sync.waitAny(objects, thread);
                if (now !== null)
                {
                    thread.waitResult = typeof now === 'number' ? now : now.result + now.index;
                }
                return null;
            }
            case 'poll':
                thread.waitResult = sync.poll(open?.object, thread);
                return null;
            case 'expire':
                if (thread.blocked)
                {
                    thread.waitResult = null;
                    this.stopWaiting(thread);
                    thread.blocked = false;
                }
                return null;
            case 'set':
                sync.setEvent(open?.object);
                return null;
            case 'reset':
                sync.resetEvent(open?.object);
                return null;
            case 'release':
                try
                {
                    return sync.releaseSemaphore(open?.object, step.count);
                }
                catch (e){
                    if (!/past its maximum/.test(String(e)))
                    {
                        throw e;
                    }
                    return 'over';
                }
            case 'unlock':
                return sync.releaseMutex(open?.object, thread);
            case 'exit':
                this.stopWaiting(thread);
                sync.abandonMutexesOwnedBy(thread);
                this.threads.delete(thread.id);
                this.#start(/** @type {number} */ (step.next));
                return null;
            default:
                throw new Error(`no operation ${step.op}`);
        }
    }

    end(){
        const ours = (/** @type {any} */ thread)=>thread?.scheduler === this.scheduler;
        this.names.ended((/** @type {any} */ object)=>this.sync.forsake(object, ours));
        this.sync.settleAll(ours, [...this.threads.values()]);
        this.unwake?.();
        this.threads.clear();
    }
}
