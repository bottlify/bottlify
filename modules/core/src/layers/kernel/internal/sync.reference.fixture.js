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
import { createContention } from './contention.js';
import { KeptList } from '../../../system/kept-list.js';

/**
 * The queue of every object no thread has waited on yet: one for all, which takes nobody.
 * @extends {KeptList<any>}
 */
class Nobody extends KeptList {
    push(){
        throw new Error('kernel: a thread queues for an object by enqueue()');
    }
}
export const NOBODY = /** @type {KeptList<any>} */ (new Nobody());

/** A thread, or another process's stand-in, stands in an object's queue.
 * @param {any} object @param {any} thread */
export const enqueue = (object, thread)=>{
    if (object.waiters === NOBODY)
    {
        object.waiters = new KeptList();
    }
    object.waiters.push(thread);
};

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
    if (object.waiters.remove(thread) && object.handleRefs === 0)
    {
        object[HANDLE_CHANGE]?.(object, 0);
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
/** What a set of these kinds is counted as, by the bits of its kinds.
 * @type {{ any: string[], all: string[] }} */
const SET_LABELS = { any: [], all: [] };

/**
 * An answer to a wait on a set, one for each place and result: a program that waits every frame
 * is answered with no pair made.
 *
 * @param {number} index @param {number} result
 * @returns {{ readonly index: number, readonly result: number }}
 */
function answerAt(index, result){
    const at = result === WaitResult.OBJECT_0 ? 2 * index
        : result === WaitResult.ABANDONED ? 2 * index + 1 : -1;
    return at < 0 ? { index, result } : ANSWERS[at] ??= Object.freeze({ index, result });
}
/** @type {{ readonly index: number, readonly result: number }[]} */
const ANSWERS = [];

/**
 * The run's named objects as a process across a link reaches them: the
 * operations of `system-objects.js`, each a blocking call.
 *
 * @typedef {Object} RemoteObjects
 * @property {() => number} newWait  a wait's token (`wait-words.js`)
 * @property {(token: number) => void} endWait
 * @property {(token: number) => number | null} resultOf  null while it is queued there
 * @property {(threadId: number, token: number, ...ids: number[]) => void} wait
 *     for any of the objects, one wait however many they are
 * @property {(token: number) => void} cancel
 * @property {(id: number, threadId: number, result: number) => void} giveBack
 *     what a wait was handed after something else had ended it
 * @property {(threadId: number) => void} abandon
 * @property {(id: number, threadId: number) => number | null} poll
 * @property {(id: number) => void} set
 * @property {(id: number) => void} reset
 * @property {(id: number, count: number) => number} release
 * @property {(id: number, threadId: number) => boolean} releaseMutex
 * @property {(processId: number) => ({ id: number, threadId: number, imagePath: string,
 *     exitCode: number | null } | null)} [process]  a process of the run by id: the
 *     number of the event its exit sets, and its code once it has one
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
 * @param {{ made: (object: any) => void, settle: () => void,
 *     forget?: (object: any) => void, called?: (object: any) => void,
 *     dispose?: () => void, detach?: () => void } | null} [options.words]
 *     The words the guest answers events, mutexes and semaphores by
 *     (`sync-words.js`): told of each object made, and asked after every call
 *     here and every wait run out to hand back to the guest the words of
 *     objects nobody is queued on
 * @param {() => number} [options.wall]  host time in ms, for what a report says of waits
 */
export function createSyncObjects({ scheduler, remote = null, words = null,
    wall = ()=>performance.now() })
{
    // Objects owned by the run are plain. Only this process's own objects
    // need a local word and an entry to settle at process exit.
    /** @type {Set<any>} */
    const objects = new Set();

    /** Who waited for whom at each mutex. */
    const contention = createContention(wall);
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
    /** @param {any} object  one a call came to the host for */
    const called = object=>{
        if (objects.has(object))
        {
            words?.called?.(object);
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
    /** @param {'any' | 'all'} how @param {any[]} set */
    const setKind = (how, set)=>{
        let kinds = 0;
        for (const one of set)
        {
            kinds |= 1 << WAIT_KINDS.indexOf(one.kind);
        }
        return SET_LABELS[how][kinds] ??= kindsLabel(how, kinds);
    };
    /** @param {string} how @param {number} kinds */
    const kindsLabel = (how, kinds)=>{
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
    /** What a wait on an object is said to be, made once for each. @param {any} object */
    const labelOf = object=>(object.label ??= `${object.kind} "${object.name}"`);
    /** @param {any} thread */
    const stopWaiting = thread=>{
        // One handed its object already has it, whatever its clock said.
        const granted = thread.across?.withdraw(thread, true);
        if (granted)
        {
            thread.waitResult = (granted.result + granted.index) >>> 0;
        }
        leaveQueues(thread);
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
                if (!objects.has(object) || (thread.scheduler ?? scheduler) !== scheduler)
                {
                    object.heldBefore = thread.held ?? null;
                    thread.held = object;
                }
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

    /**
     * A mutex nobody owns any more. One another process made is in its
     * owner's chain (`thread.held`, on through `heldBefore`): no table of the
     * owner's process has it, and the owner's end has to find it. One in no chain has no
     * `heldBefore`; one in a chain has null at least, and its word is the host's.
     *
     * @param {any} object
     */
    const disown = object=>{
        const { owner } = object;
        object.owner = null;
        object.recursion = 0;
        for (let one = owner.held, after = null; one; after = one, one = one.heldBefore)
        {
            if (one === object)
            {
                if (after)
                {
                    after.heldBefore = object.heldBefore;
                }
                else
                {
                    owner.held = object.heldBefore;
                }
                object.heldBefore = undefined;
                return;
            }
        }
    };

    /** Its owner ended: the next to take it is told. @param {any} object */
    const abandon = object=>{
        disown(object);
        object.abandoned = true;
        releaseTo(object);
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
        if (!(object?.waiters instanceof KeptList))
        {
            return;
        }
        const queue = object.waiters;
        for (let i = queue.count - 1; i >= 0; i--)
        {
            const thread = queue.items[i];
            if (ours(thread))
            {
                queue.remove(thread);
            }
        }
        if (object.handleRefs === 0)
        {
            object[HANDLE_CHANGE]?.(object, 0);
        }
        if (object.kind === SyncKind.MUTEX && object.owner && ours(object.owner))
        {
            abandon(object);
        }
    };

    /**
     * The object's state as plain values, read once out of its word in this
     * process's memory, and nothing of this process left on it: no word, no
     * clock entry.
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
        delete object.hostOwner;
        delete object.hostDepth;
        delete object.hostKeeps;
    };

    // All tables holding the same object report to its maker, even
    // when the last close is in a child. A queued wait holds it too.
    /** @param {any} object @param {number} delta */
    const change = (object, delta)=>{
        object.handleRefs = (object.handleRefs ?? 0) + delta;
        if (object.handleRefs === 0 && !object.waiters.count)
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

    /**
     * A single wait names its object directly. A wait on several already
     * has the list in its set. A stand-in across the link is known by its queue.
     * @param {any} thread @param {any} [object]
     */
    const leaveQueues = (thread, object = thread.queuedOn)=>{
        if (thread.waitSet)
        {
            for (const one of thread.waitSet.objects)
            {
                unqueue(thread, one);
            }
        }
        else if (object)
        {
            unqueue(thread, object);
        }
        thread.queuedOn = null;
        thread.waitSet = null;
    };

    /** The set a thread waits on from now, in the thread's own record of it.
     * @param {any} thread @param {any[]} objects_ @param {boolean} all */
    const setWaitedOn = (thread, objects_, all)=>{
        const set = thread.ownSet ??= { objects: objects_, all };
        set.objects = objects_;
        set.all = all;
        thread.waitSet = set;
    };

    /** Whether one of them is another process's. @param {any[]} set */
    const hasRemote = set=>{
        for (let at = 0; at < set.length; at++)
        {
            if (set[at].remote)
            {
                return true;
            }
        }
        return false;
    };

    /** @param {any[]} set @param {any} thread */
    const allReady = (set, thread)=>{
        for (let i = 0; i < set.length; i++)
        {
            if (!isSignalled(set[i]) && !owns(set[i], thread))
            {
                return false;
            }
        }
        return true;
    };

    /**
     * A waiter for any object gets the index of the one that came.
     * Pass over a waiter for all until it can take the whole set at once.
     * @param {any} object
     */
    const releaseTo = object=>{
        // Keep arrival order. Only hand removes a waiter here and we return immediately.
        const queue = object.waiters;
        for (let i = 0; i < queue.count; i++)
        {
            const thread = queue.items[i];
            // A suspended waiter is not waiting while it is suspended: what it
            // took it could not use, and whoever else waits would starve for
            // as long as it stays suspended. It stays queued, and `retry`
            // looks again when it is resumed.
            if (thread.suspendCount > 0)
            {
                continue;
            }
            const set = thread.waitSet;
            if (set?.all && !allReady(set.objects, thread))
            {
                continue;
            }
            hand(thread, object);
            return true;
        }
        return false;
    };

    /**
     * Ends a queued thread's wait with the object that satisfied it.
     *
     * @param {any} thread @param {any} object
     */
    const hand = (thread, object)=>{
        const set = thread.waitSet;
        // A directory event may be set by another machine. Only the
        // waiting machine has the token and the link that registered it.
        thread.across?.withdraw(thread, false);
        leaveQueues(thread, object);
        contention.handed(thread);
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

    /**
     * What a thread's wait on a set is said to be, made once for a set it waits on again.
     *
     * @param {any} thread @param {'any' | 'all'} how @param {any[]} objects_
     * @returns {string}
     */
    const labelOfSet = (thread, how, objects_)=>{
        const said = thread.saidSet ??= { how, objects: [], label: '' };
        let same = said.how === how && said.objects.length === objects_.length;
        for (let at = 0; same && at < objects_.length; at++)
        {
            same = said.objects[at] === objects_[at];
        }
        if (!same)
        {
            said.how = how;
            said.objects = objects_.slice();
            said.label = `${how} of ${describeSet(objects_)}`;
        }
        return said.label;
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
        if (remote && hasRemote(set))
        {
            throw new Error('a wait on a set of objects one of which is another process\'s,'
                + ' across a link, is not carried yet');
        }
    };

    /**
     * A thread's wait with objects of other processes in it: the token of its
     * wait on all of those there.
     *
     * @typedef {{ objects: any[], all: false, token: number,
     *     withdraw: (thread: any, keep: boolean) => Granted | null }} Across
     * @typedef {{ index: number, result: number }} Granted
     */
    const across = /** @type {RemoteObjects} */ (remote);

    /**
     * What the run answered a wait: the object's place among the set's, those
     * of this process counted too, and its own answer.
     *
     * @param {Across} wait @param {number} word  as the run wrote it
     * @returns {Granted}
     */
    const grantedOf = (wait, word)=>{
        let left = word & ~WaitResult.ABANDONED;
        let index = 0;
        while (!wait.objects[index].remote || left-- > 0)
        {
            index++;
        }
        return { index, result: word & WaitResult.ABANDONED };
    };

    /**
     * Takes a wait back from the other processes' queues. An object handed
     * over already ends the wait, and is its answer, or goes back where
     * something here ended it first (`keep` false).
     *
     * @param {any} thread @param {Across} wait @param {boolean} keep
     * @returns {Granted | null}
     */
    const takeBack = (thread, wait, keep)=>{
        // Link calls can deliver a signal during cancellation: the word says
        // so, and the thread is woken by none of them.
        thread.across = null;
        const { token } = wait;
        if (across.resultOf(token) === null)
        {
            across.cancel(token);
        }
        const word = across.resultOf(token);
        across.endWait(token);
        const granted = word === null ? null : grantedOf(wait, word);
        if (granted && !keep)
        {
            across.giveBack(wait.objects[granted.index].remote, thread.id, granted.result);
            return null;
        }
        return granted;
    };
    /** @param {any} thread @param {boolean} keep */
    const withdraw = (thread, keep)=>takeBack(thread, thread.across, keep);

    /**
     * A wait for any of a set with objects of other processes in it: those
     * are one wait there, the rest queued on here. The first to come ends it.
     *
     * @param {any[]} objects_ @param {any} thread @param {string} label @param {any} timed
     * @returns {Granted | null}
     */
    const waitAcross = (objects_, thread, label, timed)=>{
        /** @type {Across} */
        const wait = { objects: objects_, all: false, token: across.newWait(), withdraw };
        const ids = [];
        for (const object of objects_)
        {
            if (object.remote)
            {
                noteMutex(object, thread);
                ids.push(object.remote);
            }
        }
        try
        {
            across.wait(thread.id, wait.token, ...ids);
        }
        catch (e){
            takeBack(thread, wait, false);
            throw e;
        }
        // A signal can have arrived while the link was asked.
        if (across.resultOf(wait.token) !== null)
        {
            return takeBack(thread, wait, true);
        }
        thread.across = wait;
        thread.queuedOn = null;
        thread.waitSet = wait;
        for (const object of objects_)
        {
            if (!object.remote)
            {
                enqueue(object, thread);
            }
        }
        scheduler.block(thread, label, timed);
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
         * there: the thread has the object, and runs on with the result its
         * word says. A word come late finds no such wait, or it unended.
         *
         * @param {number} threadId @param {number} token
         */
        wakeRemote(threadId, token){
            const thread = scheduler.liveThread(threadId);
            if (thread?.across?.token !== token || across.resultOf(token) === null)
            {
                return;
            }
            const { index, result } = /** @type {Granted} */ (withdraw(thread, true));
            leaveQueues(thread, null);
            thread.waitResult = (result + index) >>> 0;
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
                manualReset, waiters: NOBODY, signalled,
            };
            if (runOwned)
            {
                return object;
            }
            keepObject(object, handleOwned);
            created[SyncKind.EVENT]++;
            words?.made(object);
            return object;
        },

        /**
         * @param {Object} [options]
         * @param {string} [options.name] @param {boolean} [options.runOwned]
         * @param {boolean} [options.handleOwned]
         * @param {any} [options.owner]  the thread that has it from the start
         */
        createMutex({ name, runOwned = false, handleOwned = false, owner = null } = {}){
            const object = {
                kind: SyncKind.MUTEX, name: name ?? 'mutex',
                owner: null, recursion: 0, abandoned: false, waiters: NOBODY,
            };
            if (!runOwned)
            {
                keepObject(object, handleOwned);
                created[SyncKind.MUTEX]++;
                words?.made(object);
            }
            if (owner)
            {
                object.owner = owner;
                object.recursion = 1;
            }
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
                count: initial, maximum, waiters: NOBODY,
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
                manualReset, signalled: false, waiters: NOBODY,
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
            const set = thread.waitSet;
            const count = set ? set.objects.length : 1;
            for (let i = 0; i < count; i++)
            {
                const one = set ? set.objects[i] : thread.queuedOn;
                const ready = one && !(one.remote && remote) && one.waiters.has(thread)
                    && (isSignalled(one) || owns(one, thread));
                if (set?.all)
                {
                    if (!ready)
                    {
                        return false;
                    }
                }
                else if (ready)
                {
                    hand(thread, one);
                    return true;
                }
            }
            if (set?.all && count > 0)
            {
                hand(thread, set.objects[0]);
                return true;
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
                return waitAcross([object], thread, labelOf(object), timed)?.result ?? null;
            }
            called(object);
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
            if (object.kind === SyncKind.MUTEX && object.owner !== null)
            {
                contention.met(object, thread, object.owner);
            }
            thread.waitSet = null;
            thread.queuedOn = object;
            enqueue(object, thread);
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
            called(object);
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
                    return answerAt(i, result);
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
            const ready = allReady(objects_, thread);
            countWait(setKind('all', objects_), ready ? 'taken' : 'blocked');
            if (!ready)
            {
                setWaitedOn(thread, objects_, true);
                for (const object of objects_)
                {
                    if (!object.waiters.has(thread))
                    {
                        // Looked at, each is the host's while somebody waits for it: taken by
                        // the guest's own code it would be gone under a call left to be done.
                        isSignalled(object);
                        enqueue(object, thread);
                    }
                }
                // Named rather than counted: "all of 2 objects" is the one thing
                // a report of a stalled thread cannot be read without.
                scheduler.block(thread, labelOfSet(thread, 'all', objects_), timed);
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
            if (remote && hasRemote(objects_))
            {
                const ready = api.pollAny(objects_, thread);
                countWait(setKind('any', objects_), ready ? 'taken' : 'blocked');
                return ready ?? waitAcross(objects_, thread, labelOfSet(thread, 'any', objects_),
                    timed);
            }
            for (let i = 0; i < objects_.length; i++)
            {
                const object = objects_[i];
                const mine = object.kind === SyncKind.MUTEX && object.owner === thread;
                if (isSignalled(object) || mine)
                {
                    countWait(setKind('any', objects_), 'taken');
                    return answerAt(i, /** @type {number} */ (takeOfSet(object, thread)));
                }
            }
            countWait(setKind('any', objects_), 'blocked');
            // Kept on the thread, because the answer to a wait on a set is the
            // index of the object that came -- and by the time one does, the
            // call that named the set has long since returned.
            setWaitedOn(thread, objects_, false);
            for (const object of objects_)
            {
                enqueue(object, thread);
            }
            scheduler.block(thread, labelOfSet(thread, 'any', objects_), timed);
            return null;
        },

        /**
         * A manual event releases everyone eligible, an auto-reset event
         * only one. Each handoff tells the waiting thread's own scheduler.
         * @param {any} object
         */
        setEvent(object){
            if (object.remote && remote)
            {
                remote.set(object.remote);
                return;
            }
            called(object);
            unchanged.sets++;
            unchanged.setsOfSet += object.signalled ? 1 : 0;
            object.signalled = true;
            watched(object);
            while (releaseTo(object) && object.manualReset)
            {
                // Each handoff takes its waiter out of the queue.
            }
        },

        /** @param {any} object */
        resetEvent(object){
            if (object.remote && remote)
            {
                remote.reset(object.remote);
                return;
            }
            called(object);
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
            called(object);
            if (object.owner !== thread)
            {
                return false;
            }
            object.recursion--;
            if (object.recursion > 0)
            {
                return true;
            }
            disown(object);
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
                    abandon(object);
                }
            }
            while (thread.held)
            {
                abandon(thread.held);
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
            for (const thread of threads)
            {
                if (thread.across)
                {
                    stopWaiting(thread);
                }
            }
            words?.detach?.();
            for (const thread of threads)
            {
                abandonRemote(thread);
                if (thread.waitSet)
                {
                    for (const object of thread.waitSet.objects)
                    {
                        forsake(object, ours);
                    }
                }
                else if (thread.queuedOn)
                {
                    forsake(thread.queuedOn, ours);
                }
                thread.queuedOn = null;
                thread.waitSet = null;
            }
            for (const thread of threads)
            {
                while (thread.held)
                {
                    abandon(thread.held);
                }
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
            called(object);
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

        /** Who waited for whom at which mutex (`contention.js`). */
        contended: ()=>contention.report(),

        /** A thread that waited for a mutex runs again. @param {any} thread */
        runsAgain: thread=>contention.runs(thread),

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
                waiters: object.waiters.count,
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
            // These read no state a word holds.
            if (typeof call === 'function' && !['owns', 'runsAgain', 'contended'].includes(name))
            {
                // By place, not as a list: that would be an array at every wait and release.
                /** @type {any} */ (api)[name] = (/** @type {any} */ a, /** @type {any} */ b,
                    /** @type {any} */ c, /** @type {any} */ d, /** @type {any} */ past)=>
                {
                    if (past !== undefined)
                    {
                        throw new Error(`sync: ${name} is given more than the four passed on`);
                    }
                    try
                    {
                        return call(a, b, c, d);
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
