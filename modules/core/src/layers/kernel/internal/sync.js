/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Synchronisation objects: events, mutexes, semaphores, and waiting on them.
 *
 * Behaviour follows the documented Win32 contract rather than what is
 * convenient, because a program's correctness depends on the details: which
 * waiter is released, whether a wait consumes the signal, what an abandoned
 * mutex reports. Getting one of those subtly wrong produces a program that
 * mostly works, which is the worst kind.
 */

import { HANDLE_CHANGE } from './handles.js';

/**
 * A local thread or a stand-in on a link leaves the same queue.
 * The last waiter can outlive every handle to the object.
 * @param {any} thread @param {any} object
 */
export function unqueue(thread, object){
    if (object.remote)
    {
        return;
    }
    const queue = object.waiters;
    const at = queue.indexOf(thread);
    if (at >= 0)
    {
        queue.copyWithin(at, at + 1);
        queue.pop();
        if (object.handleRefs === 0)
        {
            object[HANDLE_CHANGE]?.(object, 0);
        }
    }
}

/** What a wait returns. The numeric values are the ones the guest expects. */
export const WaitResult = {
    OBJECT_0: 0x00000000,
    ABANDONED: 0x00000080,
    TIMEOUT: 0x00000102,
    FAILED: 0xffffffff,
};

/** Objects the kernel knows how to wait on. */
export const SyncKind = {
    EVENT: 'event',
    MUTEX: 'mutex',
    SEMAPHORE: 'semaphore',
    // Not created here and never taken: a thread becomes signalled when it
    // ends and stays so for ever. It is in this list because a program joins a
    // thread by waiting on its handle, and a wait that did not know about it
    // would fail on the one object every program waits on.
    THREAD: 'thread',
    // A waitable timer: an object whose signalled state the clock sets when
    // its due time arrives, with no thread having to be present. It carries
    // the due time and period; the scheduler holds the clock entry that
    // releases the waiters.
    TIMER: 'timer',
};

/** Canonical order for the five kinds in a wait statistic. */
const WAIT_KINDS = Object.values(SyncKind).sort();

/**
 * The run's named objects as a process across a link reaches them: the
 * operations of `system-objects.js`, each a blocking call.
 *
 * @typedef {Object} RemoteObjects
 * @property {(id: number, threadId: number, token: number) => number | null} wait
 * @property {(token: number) => number | null} cancel
 * @property {(threadId: number) => void} abandon
 * @property {(id: number, threadId: number) => number | null} poll
 * @property {(id: number) => void} set
 * @property {(id: number) => void} reset
 * @property {(id: number, count: number) => number} release
 * @property {(id: number, threadId: number) => boolean} releaseMutex
 * @property {(processId: number) => ({ id: number, threadId: number, imagePath: string,
 *     exitCode: number | null } | null)} [process]  a process of the run by id: the
 *     number of the event its exit sets, and its code once it has one
 * @property {() => number} [token]  the number the next wait is named by, unique on
 *     the link: the run keeps a link's queued waits by it, and every process on
 *     that link - a child beside its parent in one worker - hears every wake
 */

/**
 * Whether a wait on the object would be satisfied now.
 *
 * @param {any} object
 * @returns {boolean}
 */
export function signalledNow(object){
    switch (object.kind)
    {
        case SyncKind.EVENT:
            return object.signalled;
        case SyncKind.MUTEX:
            return object.owner === null;
        case SyncKind.SEMAPHORE:
            return object.count > 0;
        case SyncKind.THREAD:
            return object.exitCode !== null;
        case SyncKind.TIMER:
            return object.signalled === true;
        default:
            throw new Error(`Unknown sync object: ${object.kind}`);
    }
}

/**
 * @param {Object} options
 * @param {any} options.scheduler  Used to block and wake threads.
 * @param {RemoteObjects | null} [options.remote]
 *     The run's named objects, where this process reaches them across a link
 *     (`system-objects.js`): an object of this table that names one of those
 *     by `remote` is a stand-in, and every change and wait on it is asked there.
 * @param {(event: any) => void} [options.eventChanged]  told each time an
 *     event's signalled state is written, for the words the guest reads it by
 *     (`event-mirror.js`)
 * @param {{ made: (object: any) => void, settle: () => void,
 *     forget?: (object: any) => void,
 *     dispose?: () => void, detach?: () => void } | null} [options.words]
 *     The words the guest answers events, mutexes and semaphores by
 *     (`sync-words.js`): told of each object made, and asked after every call
 *     here and every wait run out to hand back to the guest the words of
 *     objects nobody is queued on
 */
export function createSyncObjects({ scheduler, remote = null, eventChanged, words = null }){
    // Objects owned by the run are plain. Only this process's own objects
    // need a local word and an entry to settle at process exit.
    /** @type {Set<any>} */
    const objects = new Set();

    // A mirror without a guest word must hear direct writes too. Share
    // these accessors until the word takes over the object's held state.
    const mirrored = {
        /** @this {any} */
        get(){
            return this.held;
        },
        /** @this {any} @param {boolean} value */
        set(value){
            this.held = value;
            eventChanged?.(this);
        },
    };
    /** How many of each kind were ever made; the cheap answer about the table. */
    const created = {
        [SyncKind.EVENT]: 0, [SyncKind.MUTEX]: 0, [SyncKind.SEMAPHORE]: 0, [SyncKind.TIMER]: 0,
    };
    /**
     * Sets of an event already set and resets of one already clear: calls
     * that change nothing, which the guest could answer by itself from the
     * event's word -- counted before anyone moves them there.
     */
    const unchanged = { sets: 0, setsOfSet: 0, resets: 0, resetsOfClear: 0 };
    /**
     * The waits the host answered, by what was waited on and how each ended:
     * `taken` at once, `blocked` (the thread queued), `timedOut` (a poll of
     * one not signalled); a set by its kind and the kinds in it. Which of them
     * guest code could answer, before anyone moves them there.
     *
     * @type {Record<string, { taken: number, blocked: number, timedOut: number }>}
     */
    const waits = {};
    /** @param {string} kind @param {'taken' | 'blocked' | 'timedOut'} how */
    const countWait = (kind, how)=>{
        if (quiet === 0)
        {
            (waits[kind] ??= { taken: 0, blocked: 0, timedOut: 0 })[how]++;
        }
    };
    /** Above zero while a set's objects are taken one by one, the set counted once. */
    let quiet = 0;
    /** One object of a set taken, uncounted. @param {any} object @param {any} thread */
    const takeOfSet = (object, thread)=>{
        quiet++;
        try
        {
            return api.wait(object, thread);
        }
        finally
        {
            quiet--;
        }
    };
    /** @param {string} how @param {any[]} set */
    const setKind = (how, set)=>{
        let kinds = 0;
        for (const one of set)
        {
            kinds |= 1 << WAIT_KINDS.indexOf(one.kind);
        }
        let label = how + ':';
        while (kinds)
        {
            const index = 31 - Math.clz32(kinds & -kinds);
            kinds &= kinds - 1;
            label += WAIT_KINDS[index] + (kinds ? '+' : '');
        }
        return label;
    };
    /** ReleaseSemaphore calls, and those that woke a queued thread. */
    const releases = { semaphoreReleases: 0, semaphoreWakes: 0 };

    // A thread whose wait ran out of time has stopped waiting, and a queue that
    // still holds it would hand it the object later -- signalling something
    // nobody is waiting for, and losing the signal for whoever was.
    // Only the queues it stood in are searched: a thread remembers them when
    // it is queued, and a scan of every object for every expiry was a cost
    // paid tens of thousands of times a second by a program that polls.
    /** Waits on another process's object, queued there, by their token. @type {Map<number, any>} */
    const remoteWaits = new Map();
    let nextToken = 1;
    /** A new wait's token: the link's own count where it keeps one, shared by
     * every process that waits across it. */
    const newToken = ()=>remote?.token?.() ?? nextToken++;
    /**
     * The wait being asked for across the link now, and the word that it
     * ended if that came first: the link answers what it is asked while it
     * waits for an answer of its own, so the wake can arrive before the
     * answer that the wait was queued.
     *
     * @type {{ token: number, result: number | null } | null}
     */
    let asking = null;
    /** What a wait on an object is said to be, made once for each. @param {any} object */
    const labelOf = object=>(object.label ??= `${object.kind} "${object.name}"`);
    /** @param {any} thread */
    const stopWaiting = thread=>{
        if (thread.remoteSet && remote)
        {
            // Every wait across the link taken back; one that was handed its
            // object already ends the wait with it, as a single wait's does.
            const granted = withdrawSet(thread, null);
            if (granted !== null)
            {
                thread.waitResult = (granted.result + granted.index) >>> 0;
            }
        }
        if (thread.remoteWait && remote)
        {
            // Taken off the queue there -- unless it was handed the object
            // already, in which case it has it, whatever its clock said.
            const token = thread.remoteWait;
            remoteWaits.delete(token);
            thread.remoteWait = null;
            const granted = remote.cancel(token);
            if (granted !== null)
            {
                thread.waitResult = granted;
            }
        }
        for (const object of thread.queuedOn ?? objects)
        {
            unqueue(thread, object);
        }
        thread.queuedOn = null;
        thread.waitSet = null;
        words?.settle();
    };
    scheduler.onTimeout?.(stopWaiting);

    const isSignalled = signalledNow;

    /** Settles what the host waits on an object for (`whenSignalled`). @param {any} object */
    const watched = object=>{
        const watchers = object.watchers;
        if (watchers !== undefined && watchers.length > 0)
        {
            object.watchers = [];
            for (const settle of watchers)
            {
                settle();
            }
        }
    };

    /**
     * Takes the object on behalf of a thread. Only called once the object is
     * known to be signalled, so this is where the state change lives.
     *
     * When the thread was waiting, the result is recorded on it: a thread woken
     * onto an abandoned mutex has to learn that it was abandoned, and there is
     * nowhere else for that to live between the wake and the thread's next turn.
     * Dropping it would silently turn "the state you are about to read was left
     * half-written" into "you got the mutex, carry on".
     *
     * @param {any} object
     * @param {any} thread
     * @returns {number} the wait result
     */
    const acquire = (object, thread)=>{
        switch (object.kind)
        {
            case SyncKind.EVENT:
            // An auto-reset event releases exactly one waiter and goes back to
            // unsignalled; a manual-reset one stays open until someone resets it.
                if (!object.manualReset)
                {
                    object.signalled = false;
                }
                return WaitResult.OBJECT_0;

            // A synchronisation timer is reset by the wait that takes it, a
            // manual-reset one stays signalled until it is armed again.
            case SyncKind.TIMER:
                if (!object.manualReset)
                {
                    object.signalled = false;
                }
                return WaitResult.OBJECT_0;

            case SyncKind.MUTEX: {
                const abandoned = object.abandoned;
                object.owner = thread;
                object.recursion = 1;
                object.abandoned = false;
                // A mutex whose owner died still hands over ownership, but says so:
                // whatever it was protecting was left in an unknown state.
                return abandoned ? WaitResult.ABANDONED : WaitResult.OBJECT_0;
            }

            case SyncKind.SEMAPHORE:
                object.count--;
                return WaitResult.OBJECT_0;

            // Nothing is taken from a thread. It ended, it stays ended, and
            // every waiter is entitled to see that -- taking it would make a
            // second join on the same thread wait for ever.
            case SyncKind.THREAD:
                return WaitResult.OBJECT_0;

            default:
                throw new Error(`Unknown sync object: ${object.kind}`);
        }
    };

    /** @param {any} object @param {any} thread */
    const owns = (object, thread)=>
        object.kind === SyncKind.MUTEX && object.owner === thread;

    /**
     * An ending process's threads out of the object's queue, and a mutex one
     * of them holds abandoned to the next waiter.
     *
     * @param {any} object @param {(thread: any) => boolean} ours
     */
    const forsake = (object, ours)=>{
        // A name is not always a sync object's: a section's has no queue.
        if (!Array.isArray(object?.waiters))
        {
            return;
        }
        const queue = object.waiters;
        let kept = 0;
        for (let i = 0; i < queue.length; i++)
        {
            if (!ours(queue[i]))
            {
                queue[kept++] = queue[i];
            }
        }
        queue.length = kept;
        if (object.handleRefs === 0)
        {
            object[HANDLE_CHANGE]?.(object, 0);
        }
        if (object.kind === SyncKind.MUTEX && object.owner && ours(object.owner))
        {
            object.owner = null;
            object.recursion = 0;
            object.abandoned = true;
            releaseTo(object);
        }
    };

    /**
     * The object's state as plain values, read once out of whatever kept it
     * (a word in this process's memory, the mirror of its handles), and
     * nothing of this process left on it: no word, no clock entry.
     *
     * @param {any} object
     */
    const settle = object=>{
        /** @param {string} key */
        const plain = key=>{
            const value = object[key];
            Object.defineProperty(object, key, { value, writable: true, enumerable: true,
                configurable: true });
        };
        switch (object.kind)
        {
            case SyncKind.EVENT:
                plain('signalled');
                break;
            case SyncKind.MUTEX:
                plain('owner');
                plain('recursion');
                break;
            case SyncKind.SEMAPHORE:
                plain('count');
                break;
            case SyncKind.TIMER:
                // Its clock was this process's: it comes due no more.
                object.fired = null;
                object.token = null;
                object.due = null;
                break;
            default:
                break;
        }
        delete object[HANDLE_CHANGE];
        delete object.handleRefs;
        delete object.word;
        delete object.held;
        delete object.hostOwner;
        delete object.hostDepth;
        delete object.hostKeeps;
    };

    // All tables holding the same object report to its maker, even
    // when the last close is in a child. A queued wait holds it too.
    /** @param {any} object @param {number} delta */
    const change = (object, delta)=>{
        object.handleRefs = (object.handleRefs ?? 0) + delta;
        if (object.handleRefs === 0 && !object.waiters.length)
        {
            words?.forget?.(object);
            settle(object);
            objects.delete(object);
        }
    };

    /** @param {any} object @param {boolean} handleOwned */
    const keepObject = (object, handleOwned)=>{
        objects.add(object);
        if (handleOwned)
        {
            object[HANDLE_CHANGE] = change;
        }
    };

    /** @param {any} thread @param {any} object  What woke it, when it waited alone. */
    const leaveQueues = (thread, object)=>{
        if (thread.waitSet)
        {
            for (const one of thread.waitSet.objects)
            {
                unqueue(thread, one);
            }
        }
        else
        {
            unqueue(thread, object);
        }
        thread.queuedOn = null;
        thread.waitSet = null;
    };

    /**
     * Hands a signalled object to the first waiter that can take it.
     *
     * Two things a queue of single waiters does not have to think about, and a
     * thread waiting on a set does:
     *
     * - **Which object released it is half the answer.** A wait on several
     *   objects reports the index of the one that came, and a thread told the
     *   first every time takes whatever branch belongs to whatever happens to
     *   be listed first -- which is how a program's own service thread reads a
     *   mutex it was handed as its shutdown signal and exits.
     * - **A thread waiting for *all* of a set cannot take one of them.**
     *   Nothing is taken until everything is available, so such a waiter is
     *   passed over and the object goes to whoever can use it.
     *
     * And whoever is released leaves the queues of the rest of its set: a queue
     * that still holds a thread that has stopped waiting hands the object to it
     * later, and whoever is still waiting never gets it.
     *
     * @param {any} object
     * @returns {any | null} the thread woken, if any
     */
    const releaseTo = object=>{
        // Arrival order. Windows does not promise FIFO, but choosing an order
        // and keeping it makes a multithreaded program reproducible. Only
        // hand removes a waiter here and we return immediately afterwards.
        for (const thread of object.waiters)
        {
            // A suspended waiter is not waiting while it is suspended: what it
            // took it could not use, and whoever else waits would starve for
            // as long as it stays suspended. It stays queued, and `retry`
            // looks again when it is resumed.
            if (thread.suspendCount > 0)
            {
                continue;
            }
            const set = thread.waitSet;
            const all = set?.all === true;
            if (all && !set.objects.every(
                (/** @type {any} */ one)=>isSignalled(one) || owns(one, thread)))
            {
                continue;
            }
            hand(thread, object);
            return thread;
        }
        return null;
    };

    /**
     * Ends a queued thread's wait with the object that satisfied it.
     *
     * @param {any} thread @param {any} object
     */
    const hand = (thread, object)=>{
        const set = thread.waitSet;
        // A directory event may be set by another machine. Only the
        // waiting machine has the tokens and the link that registered them.
        thread.remoteSet?.withdraw(thread, -1);
        leaveQueues(thread, object);
        if (set?.all === true)
        {
            let result = WaitResult.OBJECT_0;
            for (const one of set.objects)
            {
                if (takeOfSet(one, thread) === WaitResult.ABANDONED)
                {
                    result = WaitResult.ABANDONED;
                }
            }
            thread.waitResult = result;
        }
        else
        {
            // The base is what acquiring said -- OBJECT_0, or ABANDONED for
            // a mutex whose owner died -- and the index is added to it,
            // which is what makes both of them bases rather than values.
            const index = set ? set.objects.indexOf(object) : 0;
            thread.waitResult = (acquire(object, thread) + index) >>> 0;
        }
        // The thread's own scheduler, which is not this one's when the
        // object is a named one another process of the run made: a process
        // that signals it wakes a thread its own scheduler does not hold.
        (thread.scheduler ?? scheduler).wake(thread);
    };

    /** @param {any[]} objects_ */
    const describeSet = objects_=>{
        let result = '';
        for (const one of objects_)
        {
            result += `${result ? ', ' : ''}${one.kind} "${one.name}"`;
        }
        return result;
    };

    /**
     * A wait on all of a set holding another process's object is not carried
     * across a link yet: said, rather than answered as though the object
     * were here.
     *
     * @param {any[]} set
     */
    const refuseRemoteSet = set=>{
        if (remote && set.some(object=>object.remote))
        {
            throw new Error('a wait on a set of objects one of which is another process\'s,'
                + ' across a link, is not carried yet');
        }
    };

    /**
     * Gives back an object another process holds that a wait on a set was
     * handed after another of its objects had already ended the wait: an
     * event is set again, a semaphore's count and a mutex returned. Its
     * waiters there see it a moment later than they would have, which is all.
     *
     * @param {any} object @param {any} thread
     */
    const giveBack = (object, thread)=>{
        const across = /** @type {RemoteObjects} */ (remote);
        if (object.kind === SyncKind.EVENT)
        {
            across.set(object.remote);
        }
        else if (object.kind === SyncKind.SEMAPHORE)
        {
            across.release(object.remote, 1);
        }
        else if (object.kind === SyncKind.MUTEX)
        {
            across.releaseMutex(object.remote, thread.id);
        }
    };

    /**
     * @typedef {{ objects: any[], all: false, active: boolean, granted: boolean,
     *     withdraw: (thread: any, keep: number) => void,
     *     tokens: (number | { grant: number })[] }} RemoteSet
     */

    /**
     * Takes back a set wait's waits on other processes' objects, all but
     * `keep`'s. Each one that was handed its object meanwhile is given back,
     * except the first in the set's order when nothing has ended the wait
     * yet (`keep` null): that one ends it, and its answer is returned.
     *
     * @param {any} thread @param {number | null} keep
     * @returns {{ index: number, result: number } | null}
     */
    const withdrawSet = (thread, keep)=>{
        const set = /** @type {RemoteSet} */ (thread.remoteSet);
        // Link calls can deliver another signal during cancellation.
        // Leave the slots visible, but only the original wake may run.
        set.active = false;
        const { tokens } = set;
        let answer = null;
        try
        {
            for (let index = 0; index < tokens.length; index++)
            {
                const slot = tokens[index];
                if (slot === undefined || slot === keep)
                {
                    continue;
                }
                let granted;
                if (typeof slot === 'number')
                {
                    const result = /** @type {RemoteObjects} */ (remote).cancel(slot);
                    remoteWaits.delete(slot);
                    const after = tokens[index];
                    granted = typeof after === 'number' ? result : after.grant;
                }
                else
                {
                    granted = slot.grant;
                }
                if (granted !== null)
                {
                    if (keep === null && answer === null)
                    {
                        answer = { index, result: granted };
                    }
                    else
                    {
                        giveBack(set.objects[index], thread);
                    }
                }
            }
        }
        catch (e){
            // A broken link can refuse cancellation. No late delivery may
            // still reach this thread as a different, single-object wait.
            for (const slot of tokens)
            {
                if (typeof slot === 'number')
                {
                    remoteWaits.delete(slot);
                }
            }
            throw e;
        }
        finally
        {
            thread.remoteSet = null;
        }
        return answer;
    };

    /**
     * A wait for any of a set one of whose objects another process holds:
     * each such object asked for there, the rest queued on here. The first
     * to come ends the wait; the others are taken back, and an object of
     * another process handed over meanwhile is given back.
     *
     * @param {any[]} objects_ @param {any} thread @param {any} timed
     * @returns {{ index: number, result: number } | null}
     */
    const waitAnyAcross = (objects_, thread, timed)=>{
        const ready = api.pollAny(objects_, thread);
        if (ready !== null)
        {
            countWait(setKind('any', objects_), 'taken');
            return ready;
        }
        countWait(setKind('any', objects_), 'blocked');
        // Publish each slot before asking. A signal for this or an
        // earlier slot can arrive while the call is still on the stack.
        /** @type {RemoteSet} */
        const set = { objects: objects_, all: false, tokens: [], active: false, granted: false,
            withdraw: withdrawSet };
        thread.remoteSet = set;
        for (let index = 0; index < objects_.length; index++)
        {
            const object = objects_[index];
            if (!object.remote)
            {
                continue;
            }
            const token = newToken();
            set.tokens[index] = token;
            remoteWaits.set(token, thread);
            let now;
            try
            {
                now = /** @type {RemoteObjects} */ (remote).wait(object.remote, thread.id, token);
            }
            catch (e){
                withdrawSet(thread, -1);
                throw e;
            }
            if (now !== null)
            {
                remoteWaits.delete(token);
                set.tokens[index] = { grant: now };
            }
            if (now !== null || set.granted)
            {
                return withdrawSet(thread, null);
            }
        }
        set.active = true;
        thread.waitSet = set;
        thread.queuedOn = objects_;
        for (const object of objects_)
        {
            if (!object.remote)
            {
                object.waiters.push(thread);
            }
        }
        scheduler.block(thread, `any of ${describeSet(objects_)}`, timed);
        return null;
    };

    // A queued wait can take ownership before its wake gets here.
    // Remember the possibility, never a list of the objects or handles.
    /** @param {any} object @param {any} thread */
    const noteMutex = (object, thread)=>{
        if (object.kind === SyncKind.MUTEX)
        {
            thread.usedRemoteMutex = true;
        }
    };
    /** @param {any} thread */
    const abandonRemote = thread=>{
        if (remote && thread.usedRemoteMutex)
        {
            remote.abandon(thread.id);
            thread.usedRemoteMutex = false;
        }
    };

    const api = {
        /**
         * One of this process's waits on another process's object ended
         * there: the thread has the object, and runs on with the result.
         *
         * @param {number} token @param {number} result
         */
        wakeRemote(token, result){
            const thread = remoteWaits.get(token);
            if (!thread)
            {
                if (asking?.token === token)
                {
                    asking.result = result;
                }
                return;
            }
            if (thread.remoteSet)
            {
                // One of a set's objects came: the set's other waits go back,
                // and the thread leaves the queues of its objects here.
                const set = /** @type {RemoteSet} */ (thread.remoteSet);
                const index = set.tokens.indexOf(token);
                remoteWaits.delete(token);
                if (!set.active)
                {
                    set.tokens[index] = { grant: result };
                    set.granted = true;
                    return;
                }
                withdrawSet(thread, token);
                leaveQueues(thread, null);
                thread.waitResult = (result + index) >>> 0;
                (thread.scheduler ?? scheduler).wake(thread);
                return;
            }
            remoteWaits.delete(token);
            thread.remoteWait = null;
            thread.queuedOn = null;
            thread.waitResult = result;
            (thread.scheduler ?? scheduler).wake(thread);
        },

        /**
         * Wakes everything waiting on an object that has just become signalled
         * for good -- a thread that ended. Unlike a set event there is nothing
         * to take and nothing to reset, so every waiter goes at once.
         *
         * @param {any} object
         */
        releaseAll(object){
            // Everyone who can take it. A thread waiting for all of a set is
            // not released by this one alone, so it stays queued rather than
            // being woken with a wait it has not finished.
            while (releaseTo(object))
            {
                // Each release takes its thread out of the queue, so this ends.
            }
            watched(object);
        },

        /**
         * Settled once an event is set or a thread ends, taking nothing: what the host
         * waits on for a thread's own call that waits already (a custom action's
         * program). Null for another process's object, which only its wait reaches.
         *
         * @param {any} object
         * @returns {Promise<void> | null}
         */
        whenSignalled(object){
            if (object.remote)
            {
                return null;
            }
            if (isSignalled(object))
            {
                return Promise.resolve();
            }
            return new Promise(resolve=>{
                (object.watchers ??= []).push(resolve);
            });
        },

        /**
         * @param {Object} options
         * @param {boolean} [options.manualReset]
         * @param {boolean} [options.signalled]
         * @param {string} [options.name] @param {boolean} [options.runOwned]
         * @param {boolean} [options.handleOwned]
         */
        createEvent({ manualReset = false, signalled = false, name, runOwned = false,
            handleOwned = false } = {})
        {
            const object = {
                kind: SyncKind.EVENT, name: name ?? 'event',
                manualReset, waiters: [], signalled,
            };
            if (runOwned)
            {
                return object;
            }
            keepObject(object, handleOwned);
            created[SyncKind.EVENT]++;
            words?.made(object);
            if (eventChanged && !('word' in object))
            {
                Object.defineProperty(object, 'held', { value: signalled, writable: true,
                    configurable: true });
                Object.defineProperty(object, 'signalled', mirrored);
            }
            return object;
        },

        /**
         * @param {Object} [options]
         * @param {string} [options.name] @param {boolean} [options.runOwned]
         * @param {boolean} [options.handleOwned]
         */
        createMutex({ name, runOwned = false, handleOwned = false } = {}){
            const object = {
                kind: SyncKind.MUTEX, name: name ?? 'mutex',
                owner: null, recursion: 0, abandoned: false, waiters: [],
            };
            if (runOwned)
            {
                return object;
            }
            keepObject(object, handleOwned);
            created[SyncKind.MUTEX]++;
            words?.made(object);
            return object;
        },

        /**
         * @param {Object} options
         * @param {number} options.initial
         * @param {number} options.maximum
         * @param {string} [options.name] @param {boolean} [options.runOwned]
         * @param {boolean} [options.handleOwned]
         */
        createSemaphore({ initial, maximum, name, runOwned = false, handleOwned = false }){
            if (initial < 0 || initial > maximum)
            {
                throw new Error('Semaphore initial count must be within [0, maximum]');
            }
            const object = {
                kind: SyncKind.SEMAPHORE, name: name ?? 'semaphore',
                count: initial, maximum, waiters: [],
            };
            if (runOwned)
            {
                return object;
            }
            keepObject(object, handleOwned);
            created[SyncKind.SEMAPHORE]++;
            words?.made(object);
            return object;
        },

        /**
         * A waitable timer. Its signalled state is set by the clock, not by a
         * wait: arming registers the due time with the scheduler, which
         * signals the object when it comes round whether or not anyone is
         * waiting, and re-arms a periodic one on the same clock.
         *
         * @param {Object} [options]
         * @param {boolean} [options.manualReset]
         * @param {string} [options.name]
         */
        createTimer({ manualReset = false, name } = {}){
            const object = {
                kind: SyncKind.TIMER, name: name ?? 'timer',
                manualReset, signalled: false, waiters: [],
                due: null, period: 0, token: null,
                /** @type {((at: number) => void) | null} */
                fired: null,
            };
            objects.add(object);
            created[SyncKind.TIMER]++;
            return object;
        },

        /**
         * Sets when a timer comes due, replacing any due time it already had.
         * The signal belongs to the object and the clock from here: a waiter
         * that parked before this call is released at the due time just as one
         * that arrives after it.
         *
         * @param {any} object @param {number} due @param {number} period
         * @param {((at: number) => void) | null} [fired]  Told each time it
         *        comes due, with the guest time it came due at -- how a
         *        completion routine is queued, one call per expiry.
         */
        armTimer(object, due, period, fired = null){
            if (object.token !== null && object.token !== undefined)
            {
                scheduler.removeTimer(object.token);
            }
            object.signalled = false;
            object.due = due;
            object.period = Math.max(0, period);
            object.token = scheduler.addTimer(due, object.period, (/** @type {number} */ next)=>{
                // A periodic timer moves on to its next boundary; a one-shot
                // has fired for the last time, and its token is spent: the
                // scheduler may hand it to the next timer armed.
                const at = object.due;
                object.due = object.period > 0 ? next : null;
                if (object.period === 0)
                {
                    object.token = null;
                }
                api.setEvent(object);
                object.fired?.(at);
            });
            object.fired = fired;
            return true;
        },

        /**
         * Disarms a timer without signalling it. What is signalled stays
         * signalled; a waiter that is parked stays parked.
         *
         * @param {any} object
         */
        cancelTimer(object){
            if (object.token !== null && object.token !== undefined)
            {
                scheduler.removeTimer(object.token);
            }
            object.token = null;
            object.due = null;
            object.period = 0;
            object.fired = null;
        },

        /**
         * Takes a blocked thread off every queue it stands in, for a wait that
         * ends for a reason none of its objects gave -- an APC, here.
         *
         * @param {any} thread
         */
        stopWaiting,

        /**
         * Looks again at the wait a thread is queued in, for a thread that
         * could not be handed anything while it was suspended: an object
         * signalled in that time, and still signalled, ends the wait now, as
         * it would have had the thread been there to take it.
         *
         * @param {any} thread
         * @returns {boolean} whether the wait ended
         */
        retry(thread){
            if (thread.state !== 'blocked' || thread.suspendCount > 0)
            {
                return false;
            }
            // A stand-in's queue is on the other side of the link. Only
            // an object still holding this thread here can release it.
            const queued = thread.queuedOn;
            if (!queued)
            {
                return false;
            }
            if (thread.waitSet?.all === true)
            {
                for (const one of queued)
                {
                    if (!one.waiters.includes(thread) || !(isSignalled(one) || owns(one, thread)))
                    {
                        return false;
                    }
                }
                if (!queued.length)
                {
                    return false;
                }
                hand(thread, queued[0]);
                return true;
            }
            for (const one of queued)
            {
                if (!(one.remote && remote) && one.waiters.includes(thread)
                    && (isSignalled(one) || owns(one, thread)))
                {
                    hand(thread, one);
                    return true;
                }
            }
            return false;
        },

        /**
         * Waits for one object.
         *
         * Returns immediately when the object is available. Otherwise the thread
         * is blocked and the result is delivered when it is woken -- so a caller
         * gets `null` meaning "not yet", not a value it might mistake for success.
         *
         * @param {any} object
         * @param {any} thread
         * @param {Object} [timed]
         * @param {number} [timed.deadline]  Guest time after which it gives up.
         * @param {number} [timed.result]    What the call answers when it does.
         * @returns {number | null} the wait result, or null if the thread blocked
         */
        wait(object, thread, timed){
            if (object.remote && remote)
            {
                noteMutex(object, thread);
                const token = newToken();
                asking = { token, result: null };
                let now;
                try
                {
                    now = remote.wait(object.remote, thread.id, token) ?? asking.result;
                }
                finally
                {
                    asking = null;
                }
                if (now !== null)
                {
                    return now;
                }
                thread.waitSet = null;
                thread.queuedOn = [];
                thread.remoteWait = token;
                remoteWaits.set(token, thread);
                scheduler.block(thread, labelOf(object), timed);
                return null;
            }
            // A thread that already owns a mutex takes it again without waiting;
            // a recursive acquisition is not a deadlock, it is a counter.
            if (object.kind === SyncKind.MUTEX && object.owner === thread)
            {
                object.recursion++;
                return WaitResult.OBJECT_0;
            }

            if (isSignalled(object))
            {
                countWait(object.kind, 'taken');
                return acquire(object, thread);
            }

            countWait(object.kind, 'blocked');
            thread.waitSet = null;
            thread.queuedOn = [object];
            object.waiters.push(thread);
            scheduler.block(thread, labelOf(object), timed);
            return null;
        },

        /**
         * Asks whether an object is available now, taking it if it is, and
         * never queues the thread.
         *
         * Not a wait with a zero deadline. That queued the thread and answered
         * at once, and the entry outlived the question: the thread went on to
         * wait on something else, the polled object was signalled to nobody in
         * particular, and the stale entry handed it the thread -- woken with an
         * answer that named the wrong object, which a program reads as its
         * shutdown signal.
         *
         * @param {any} object
         * @param {any} thread
         * @returns {number | null} the wait result, or null if it is not ready
         */
        poll(object, thread){
            if (object.remote && remote)
            {
                noteMutex(object, thread);
                return remote.poll(object.remote, thread.id);
            }
            if (object.kind === SyncKind.MUTEX && object.owner === thread)
            {
                object.recursion++;
                return WaitResult.OBJECT_0;
            }
            countWait(object.kind, isSignalled(object) ? 'taken' : 'timedOut');
            return isSignalled(object) ? acquire(object, thread) : null;
        },

        /**
         * Asks whether any of several objects is available now, taking the
         * first that is, in the order given, and never queues the thread. An
         * object another process holds is asked there; this is how a set
         * holding one is waited on by a caller that asks again on every turn,
         * as a message wait does.
         *
         * @param {any[]} objects_
         * @param {any} thread
         * @returns {{ index: number, result: number } | null}
         */
        pollAny(objects_, thread){
            for (let i = 0; i < objects_.length; i++)
            {
                const result = api.poll(objects_[i], thread);
                if (result !== null)
                {
                    return { index: i, result };
                }
            }
            return null;
        },

        /**
         * Waits for all of several objects.
         *
         * Nothing is taken until everything is available. Acquiring what is ready
         * and waiting for the rest is how two threads take the same pair in
         * opposite orders and deadlock.
         *
         * @param {any[]} objects_
         * @param {any} thread
         * @param {{ deadline?: number, result?: number }} [timed]
         * @returns {number | null}
         */
        waitAll(objects_, thread, timed){
            refuseRemoteSet(objects_);
            const ready = objects_.every(object=>
                isSignalled(object) || (object.kind === SyncKind.MUTEX && object.owner === thread));
            countWait(setKind('all', objects_), ready ? 'taken' : 'blocked');
            if (!ready)
            {
                thread.waitSet = { objects: objects_, all: true };
                thread.queuedOn = objects_;
                for (const object of objects_)
                {
                    if (!object.waiters.includes(thread))
                    {
                        object.waiters.push(thread);
                    }
                }
                // Named rather than counted: "all of 2 objects" is the one thing
                // a report of a stalled thread cannot be read without.
                scheduler.block(thread, `all of ${describeSet(objects_)}`, timed);
                return null;
            }

            let result = WaitResult.OBJECT_0;
            for (const object of objects_)
            {
                const one = takeOfSet(object, thread);
                if (one === WaitResult.ABANDONED)
                {
                    result = WaitResult.ABANDONED;
                }
            }
            return result;
        },

        /**
         * Waits for any one of several objects.
         *
         * @param {any[]} objects_
         * @param {any} thread
         * @param {{ deadline?: number, result?: number }} [timed]
         * @returns {{ index: number, result: number } | null}
         */
        waitAny(objects_, thread, timed){
            if (remote && objects_.some(object=>object.remote))
            {
                return waitAnyAcross(objects_, thread, timed);
            }
            for (let i = 0; i < objects_.length; i++)
            {
                const object = objects_[i];
                const mine = object.kind === SyncKind.MUTEX && object.owner === thread;
                if (isSignalled(object) || mine)
                {
                    countWait(setKind('any', objects_), 'taken');
                    return { index: i, result: /** @type {number} */ (takeOfSet(object, thread)) };
                }
            }
            countWait(setKind('any', objects_), 'blocked');
            // Kept on the thread, because the answer to a wait on a set is the
            // index of the object that came -- and by the time one does, the
            // call that named the set has long since returned.
            thread.waitSet = { objects: objects_, all: false };
            thread.queuedOn = objects_;
            for (const object of objects_)
            {
                object.waiters.push(thread);
            }
            scheduler.block(thread, `any of ${describeSet(objects_)}`, timed);
            return null;
        },

        /**
         * Signals an event. A manual-reset event releases everyone waiting; an
         * auto-reset one releases a single waiter and closes again.
         *
         * @param {any} object
         * @returns {any[]} threads woken
         */
        setEvent(object){
            if (object.remote && remote)
            {
                remote.set(object.remote);
                return [];
            }
            unchanged.sets++;
            unchanged.setsOfSet += object.signalled ? 1 : 0;
            object.signalled = true;
            watched(object);
            const woken = [];
            if (object.manualReset)
            {
                for (let thread = releaseTo(object); thread; thread = releaseTo(object))
                {
                    woken.push(thread);
                }
            }
            else
            {
                const thread = releaseTo(object);
                if (thread)
                {
                    woken.push(thread);
                }
            }
            return woken;
        },

        /** @param {any} object */
        resetEvent(object){
            if (object.remote && remote)
            {
                remote.reset(object.remote);
                return;
            }
            unchanged.resets++;
            unchanged.resetsOfClear += object.signalled ? 0 : 1;
            object.signalled = false;
        },

        /**
         * Releases a mutex. Only the owner may, and only the outermost
         * acquisition actually frees it.
         *
         * @param {any} object
         * @param {any} thread
         * @returns {boolean} whether it was released
         */
        releaseMutex(object, thread){
            if (object.remote && remote)
            {
                return remote.releaseMutex(object.remote, thread.id);
            }
            if (object.owner !== thread)
            {
                return false;
            }
            object.recursion--;
            if (object.recursion > 0)
            {
                return true;
            }
            object.owner = null;
            releaseTo(object);
            return true;
        },

        /**
         * The owner died without releasing. The next waiter gets it, and is told
         * that what it protects may be inconsistent.
         *
         * @param {any} thread
         */
        abandonMutexesOwnedBy(thread){
            abandonRemote(thread);
            for (const object of objects)
            {
                if (object.kind === SyncKind.MUTEX && object.owner === thread)
                {
                    object.owner = null;
                    object.recursion = 0;
                    object.abandoned = true;
                    releaseTo(object);
                }
            }
        },

        /**
         * A process is ending and the object outlives it, held by another
         * process of the run: its threads leave the object's queue, and a
         * mutex one of them holds is abandoned to the next waiter, as Windows
         * does with a dead thread's. Whichever process made the object.
         *
         * @param {any} object
         * @param {(thread: any) => boolean} ours  whether a thread is the ending process's
         */
        forsake(object, ours){
            forsake(object, ours);
        },

        /**
         * This process is gone: every object it made is left as it stands,
         * an object of no process. Another process of the run may still hold
         * one (by name, or a handle duplicated into it), and an object kept
         * its state in this process's guest memory (`sync-words.js`)
         * and reached its threads and its scheduler: through it a gone
         * process's whole machine stayed alive, and its memory, handed to the
         * next process built, would have been written by the object. Its
         * threads also leave every queue they are in, another process's too.
         *
         * @param {(thread: any) => boolean} ours  whether a thread is this process's
         * @param {Iterable<any>} threads  this process's threads
         */
        settleAll(ours, threads){
            // Other machines can outlive this one on the same link. Drop
            // all its waits first so no dying thread inherits a mutex.
            for (const thread of remoteWaits.values())
            {
                stopWaiting(thread);
            }
            words?.detach?.();
            for (const thread of threads)
            {
                abandonRemote(thread);
                for (const object of thread.queuedOn ?? [])
                {
                    forsake(object, ours);
                }
                thread.queuedOn = null;
                thread.waitSet = null;
            }
            for (const object of objects)
            {
                forsake(object, ours);
                settle(object);
            }
            objects.clear();
            words?.dispose?.();
        },

        /**
         * @param {any} object
         * @param {number} [count]
         * @returns {number} the previous count
         */
        releaseSemaphore(object, count = 1){
            if (object.remote && remote)
            {
                return remote.release(object.remote, count);
            }
            if (object.count + count > object.maximum)
            {
                throw new Error('Semaphore released past its maximum');
            }
            const previous = object.count;
            object.count += count;
            releases.semaphoreReleases++;
            while (object.count > 0 && releaseTo(object))
            {
                // Each release takes one count and one waiter, so this ends.
                releases.semaphoreWakes++;
            }
            return previous;
        },

        /** The counts alone: what a snapshot taken often can afford. */
        summary(){
            return { objects: objects.size, ...created, ...unchanged, ...releases,
                // A string: a report keeps the flat metrics only.
                waits: JSON.stringify(waits) };
        },

        /**
         * Whether the object was made here: one another process on this
         * thread made is found here by its name, its words in that process's
         * memory.
         *
         * @param {any} object
         */
        owns(object){
            return objects.has(object);
        },

        /**
         * One row per object still held. Asked for on purpose, since a
         * program may have thousands of them.
         */
        diagnostics(){
            return Array.from(objects, object=>({
                kind: object.kind,
                name: object.name,
                waiters: object.waiters.length,
                state: object.kind === SyncKind.MUTEX
                    ? (object.owner ? `held by ${object.owner.name}` : 'free')
                    : object.kind === SyncKind.SEMAPHORE
                        ? `${object.count}/${object.maximum}`
                        : (object.signalled ? 'signalled' : 'unsignalled'),
            }));
        },
    };

    // Every call here may have taken a mutex's, an event's or a semaphore's word
    // for the host; each hands back those nobody waits for once it is done
    // (`sync-words.js`).
    if (words !== null)
    {
        for (const [name, call] of Object.entries(api))
        {
            // `owns` reads no state a word holds.
            if (typeof call === 'function' && name !== 'owns')
            {
                /** @type {any} */ (api)[name] = (/** @type {any[]} */ ...args)=>{
                    try
                    {
                        return call(...args);
                    }
                    finally
                    {
                        words?.settle();
                    }
                };
            }
        }
    }
    return api;
}
