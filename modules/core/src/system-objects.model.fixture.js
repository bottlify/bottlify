/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What Windows answers of named events, mutexes and semaphores, written for
 * reading and for nothing else: one thread, plain objects, every operation
 * whole. The gate (`system-objects.gate.itest.js`) holds the run's to it.
 */

import { ownOf } from './system-objects.process.fixture.js';

/** @typedef {import('./system-objects.process.fixture.js').Step} Step */
/** @typedef {{ kind: string, refs: number, waiters: number[], manualReset?: boolean,
 *     signalled?: boolean, count?: number, maximum?: number, owner?: number | null,
 *     recursion?: number, abandoned?: boolean, own?: boolean }} Kept */

const ABANDONED = 0x80;

export class ObjectsModel {
    constructor(){
        /** By name, in the order the names were made. @type {Map<string, Kept>} */
        this.names = new Map();
        /** @type {Map<string, { threads: number[], handles: Map<string, number> }>} */
        this.processes = new Map();
        /** Each thread's wait, or how its last ended. @type {Map<number, { waits: string[] | null, result: number | null }>} */
        this.threads = new Map();
        this.choice = 0;
        this.choices = 1;
    }

    /** The same state, to try an order of things on. @returns {ObjectsModel} */
    copy(){
        return Object.assign(new ObjectsModel(), structuredClone({ ...this }));
    }

    /** @param {string} process @param {number[]} threads */
    start(process, threads){
        this.processes.set(process, { threads, handles: new Map([[ownOf(process), 1]]) });
        this.names.set(ownOf(process), { kind: 'event', refs: 1, waiters: [], own: true,
            manualReset: false, signalled: false });
        threads.forEach(id=>this.threads.set(id, { waits: null, result: null }));
    }

    /** @param {string} process @returns {{ threads: number[], handles: Map<string, number> }} */
    #process(process){
        return /** @type {any} */ (this.processes.get(process));
    }

    /** @param {string} process */
    threadsOf(process){
        return this.#process(process).threads;
    }

    /** @param {string} process */
    openBy(process){
        return [...this.#process(process).handles.keys()];
    }

    /** @param {string} name */
    kindOf(name){
        return this.#object(name).kind;
    }

    /** Whether the thread has a mutex, whoever made it. @param {number} id */
    holds(id){
        return [...this.names.values()].some(({ owner })=>owner === id);
    }

    /** @param {string} name */
    ownerOf(name){
        return this.#object(name).owner;
    }

    /** @param {number} id @returns {{ waits: string[] | null, result: number | null }} */
    #thread(id){
        return /** @type {any} */ (this.threads.get(id));
    }

    /** @param {string} name */
    #object(name){
        return /** @type {Kept} */ (this.names.get(name));
    }

    /** @param {number} id */
    blocked(id){
        return this.#thread(id).waits !== null;
    }

    /** @param {number} id @param {string} name */
    waitsOn(id, name){
        return this.#thread(id).waits?.includes(name) ?? false;
    }

    look(){
        /** @type {any} */
        const names = {};
        for (const [name, object] of this.names)
        {
            if (!object.own)
            {
                names[name] = { ...object };
                // What it was made as, which nothing changes.
                delete names[name].manualReset;
                delete names[name].maximum;
            }
        }
        return { names, threads: [...this.threads].map(([id, { waits, result }])=>
            [id, waits ? 'blocked' : result]).sort(([one], [other])=>
            /** @type {number} */ (one) - /** @type {number} */ (other)) };
    }

    /** @param {Kept} object @param {number} thread */
    #ready(object, thread){
        return object.kind === 'event' ? object.signalled
            : object.kind === 'semaphore' ? /** @type {number} */ (object.count) > 0
                : object.owner === null || object.owner === thread;
    }

    /** @param {Kept} object @param {number} thread */
    #take(object, thread){
        if (object.kind === 'event')
        {
            object.signalled = object.manualReset;
            return 0;
        }
        if (object.kind === 'semaphore')
        {
            object.count = /** @type {number} */ (object.count) - 1;
            return 0;
        }
        const result = object.abandoned ? ABANDONED : 0;
        object.recursion = /** @type {number} */ (object.recursion) + 1;
        object.owner = thread;
        object.abandoned = false;
        return result;
    }

    /** @param {number} id */
    #leave(id){
        const thread = this.#thread(id);
        for (const name of thread.waits ?? [])
        {
            const object = this.#object(name);
            object.waiters = object.waiters.filter(one=>one !== id);
        }
        thread.waits = null;
    }

    /** Hands the object to who waits, in the order they came. @param {string} name */
    #hand(name){
        const object = this.#object(name);
        while (object.waiters.length && this.#ready(object, object.waiters[0]))
        {
            const id = object.waiters[0];
            const index = /** @type {string[]} */ (this.#thread(id).waits).indexOf(name);
            this.#leave(id);
            this.#thread(id).result = this.#take(object, id) + index;
        }
    }

    /**
     * What ended threads held, one mutex after another: no order of them is
     * promised, so `choice` says which, among `choices`.
     *
     * @param {number[]} gone
     */
    #abandon(gone){
        const held = [...this.names].filter(([, { owner }])=>owner && gone.includes(owner));
        let { choice } = this;
        this.choices = 1;
        for (let left = held.length; left > 0; left--)
        {
            const [[name, object]] = held.splice(choice % left, 1);
            choice = Math.floor(choice / left);
            this.choices *= left;
            Object.assign(object, { owner: null, recursion: 0, abandoned: true });
            this.#hand(name);
        }
    }

    /** @param {string} name @param {number} by */
    #less(name, by){
        const object = this.#object(name);
        object.refs -= by;
        if (object.refs === 0)
        {
            this.names.delete(name);
        }
    }

    /** Processes ended at once: none of their threads is handed what another let go. @param {string[]} gone */
    end(...gone){
        const threads = gone.flatMap(process=>this.threadsOf(process));
        threads.forEach(id=>this.#leave(id));
        for (const process of gone)
        {
            this.#process(process).handles.forEach((count, name)=>this.#less(name, count));
        }
        this.#abandon(threads);
        threads.forEach(id=>this.threads.delete(id));
        gone.forEach(process=>this.processes.delete(process));
    }

    /** @param {Step} step @returns {any} */
    do(step){
        const { handles, threads } = this.#process(step.process);
        const id = /** @type {number} */ (step.thread);
        const name = /** @type {string} */ (step.name);
        const object = this.#object(name);
        switch (step.op)
        {
            case 'create': {
                const { kind, state } = /** @type {any} */ (step);
                if (object && object.kind !== kind)
                {
                    return 'taken';
                }
                if (!object)
                {
                    this.names.set(name, { kind, refs: 0, waiters: [],
                        ...kind === 'event' ? state
                            : kind === 'semaphore'
                                ? { count: state.initial, maximum: state.maximum }
                                : { owner: state.owned ? id : null, recursion: state.owned ? 1 : 0,
                                    abandoned: false } });
                }
                this.#object(name).refs++;
                handles.set(name, (handles.get(name) ?? 0) + 1);
                return object ? 'reused' : 'made';
            }
            case 'close': {
                const left = /** @type {number} */ (handles.get(name)) - 1;
                handles.set(name, left);
                if (left === 0)
                {
                    handles.delete(name);
                }
                this.#less(name, 1);
                return null;
            }
            case 'wait': {
                const names = /** @type {string[]} */ (step.names);
                const index = names.findIndex(one=>this.#ready(this.#object(one), id));
                if (index >= 0)
                {
                    this.#thread(id).result = this.#take(this.#object(names[index]), id) + index;
                }
                else
                {
                    this.#thread(id).waits = names;
                    names.forEach(one=>this.#object(one).waiters.push(id));
                }
                return null;
            }
            case 'poll':
                this.#thread(id).result = this.#ready(object, id) ? this.#take(object, id) : null;
                return null;
            case 'expire':
                if (this.blocked(id))
                {
                    this.#leave(id);
                    this.#thread(id).result = null;
                }
                return null;
            case 'set':
                object.signalled = true;
                this.#hand(name);
                return null;
            case 'reset':
                object.signalled = false;
                return null;
            case 'release': {
                const previous = /** @type {number} */ (object.count);
                const next = previous + /** @type {number} */ (step.count);
                if (next > /** @type {number} */ (object.maximum))
                {
                    return 'over';
                }
                object.count = next;
                this.#hand(name);
                return previous;
            }
            case 'unlock':
                if (object.owner !== id)
                {
                    return false;
                }
                object.recursion = /** @type {number} */ (object.recursion) - 1;
                if (object.recursion === 0)
                {
                    object.owner = null;
                    this.#hand(name);
                }
                return true;
            case 'exit':
                this.#leave(id);
                threads[threads.indexOf(id)] = /** @type {number} */ (step.next);
                this.#abandon([id]);
                this.threads.delete(id);
                this.threads.set(/** @type {number} */ (step.next), { waits: null, result: null });
                return null;
            default:
                throw new Error(`no operation ${step.op}`);
        }
    }
}
