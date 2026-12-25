/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * ntdll's thread pool: work items, waits and timer queues, and the thread
 * pool API's Tp* calls.
 *
 * kernel32's pool calls are these on Windows; here the pool is kernel32's
 * (pool.js), so each is its call with the arguments in ntdll's order and
 * the answer as a status. One pool means a wait registered here is
 * unregistered through UnregisterWait, and a timer made here fires on the
 * same threads as one made through CreateTimerQueueTimer. The deletions are
 * the pool's own, answering statuses (`PoolDeletions`): one that waits for
 * the callbacks wakes its caller with its answer, which no translation
 * here could reach. The Tp* calls are the thread pool API's objects
 * (`threadpool-api.js`) that kernel32's CreateThreadpool* calls are, a
 * new object written where its caller asks.
 */

import { STATUS } from './status.js';
import { afterWait } from '../after-wait.js';
import { forwarded, wholeAddress } from '../common/pointers.js';

/** The kernel32 calls these are made of. */
export const POOL_ENTRIES = ['QueueUserWorkItem', 'RegisterWaitForSingleObject',
    'CreateTimerQueue', 'CreateTimerQueueTimer', 'ChangeTimerQueueTimer', 'GetLastError'];

const ERROR_INVALID_HANDLE = 6;
const ERROR_NOT_ENOUGH_MEMORY = 8;

/** TpCallbackMayRunLong's answer when no other thread can take the next callback. */
const STATUS_TOO_MANY_THREADS = 0xc0000129;

/**
 * The pool's deletions, answered as statuses by the pool itself: a deletion
 * that waits for the callbacks parks its caller, and the caller is woken
 * with its answer, which kernel32's would give as TRUE. `objects` is the
 * thread pool API's.
 *
 * @typedef {Object} PoolDeletions
 * @property {(wait: number, event: number) => any} deregisterWait
 * @property {(timer: number, event: number) => any} deleteTimer
 * @property {(queue: number, event: number) => any} deleteTimerQueue
 * @property {any} [objects]
 */

/**
 * @param {{ kernel32: Record<string, { handler: Function }>, deletions: PoolDeletions,
 *     guest: import('../common/guest.js').Guest }} host
 * @returns {Record<string, { argBytes?: number, sig?: string, handler: Function }>}
 */
export function createPoolFunctions({ kernel32, deletions, guest, ...waits }){
    const andThen = afterWait(waits);
    /** A Win32 error the API refused with, as its status. @param {number} error */
    const statusOf = error=>(error === 0 ? STATUS.SUCCESS
        : error === ERROR_NOT_ENOUGH_MEMORY ? STATUS.NO_MEMORY : STATUS.INVALID_PARAMETER);
    /** @param {string} sig @param {(args: number[]) => any} handler */
    const fn = (sig, handler)=>({ sig, handler });
    /**
     * A void call: done, answering nothing.
     *
     * @param {string} sig @param {(args: number[]) => void} does
     */
    const act = (sig, does)=>fn(sig, args=>{
        does(args);
        return 0;
    });
    const objects = deletions.objects;
    /**
     * An object made, written where its caller asks.
     *
     * @param {string} sig
     * @param {'work' | 'timer' | 'wait'} kind
     */
    const alloc = (sig, kind)=>fn(sig, args=>{
        const [out, callback, , environment] = args;
        const made = objects.create(kind, callback, forwarded(args, 2), environment);
        if (typeof made !== 'number')
        {
            return statusOf(made.error);
        }
        guest.setPtr(out, made);
        return STATUS.SUCCESS;
    });
    /** @param {number} instance @param {string} name @param {number[]} args */
    const onCompletion = (instance, name, args)=>objects.onCompletion(instance, name, args);
    /** @type {Record<string, { argBytes?: number, sig?: string, handler: Function }>} */
    const tp = !objects ? {} : {
        TpAllocPool: fn('NTSTATUS TpAllocPool(TP_POOL **out, PVOID reserved)', ([out])=>{
            const pool = objects.allocPool();
            if (pool === 0)
            {
                return STATUS.NO_MEMORY;
            }
            guest.setPtr(out, pool);
            return STATUS.SUCCESS;
        }),
        TpReleasePool: act('VOID TpReleasePool(TP_POOL *)', ([pool])=>objects.releasePool(pool)),
        TpSetPoolMaxThreads: act('VOID TpSetPoolMaxThreads(TP_POOL *, '
            + 'DWORD)', ([pool, max])=>objects.setMax(pool, max)),
        TpSetPoolMinThreads: fn('NTSTATUS TpSetPoolMinThreads(TP_POOL *, DWORD)', ([pool, min])=>
            (objects.setMin(pool, min) ? STATUS.SUCCESS : STATUS.NO_MEMORY)),
        TpSetPoolStackInformation: fn('NTSTATUS TpSetPoolStackInformation(TP_POOL *, '
            + 'TP_POOL_STACK_INFORMATION *)', ([pool, information])=>
            (objects.setStack(pool, information) ? STATUS.SUCCESS : STATUS.INVALID_PARAMETER)),
        TpQueryPoolStackInformation: fn('NTSTATUS TpQueryPoolStackInformation(TP_POOL *, '
            + 'TP_POOL_STACK_INFORMATION *)', ([pool, information])=>
            (objects.queryStack(pool,
                information) ? STATUS.SUCCESS : STATUS.INVALID_PARAMETER)),

        TpAllocCleanupGroup: fn('NTSTATUS TpAllocCleanupGroup(TP_CLEANUP_GROUP **out)', ([out])=>{
            const group = objects.allocGroup();
            if (group === 0)
            {
                return STATUS.NO_MEMORY;
            }
            guest.setPtr(out, group);
            return STATUS.SUCCESS;
        }),
        TpReleaseCleanupGroup: act('VOID TpReleaseCleanupGroup(TP_CLEANUP_GROUP *)',
            ([group])=>objects.releaseGroup(group)),
        TpReleaseCleanupGroupMembers: fn('VOID TpReleaseCleanupGroupMembers(TP_CLEANUP_GROUP *, '
            + 'BOOL cancel, PVOID userdata)', args=>
            objects.releaseMembers(args[0], args[1], forwarded(args, 2))),

        TpAllocWork: alloc('NTSTATUS TpAllocWork(TP_WORK **, PTP_WORK_CALLBACK, PVOID, '
            + 'TP_CALLBACK_ENVIRON *)', 'work'),
        TpPostWork: act('VOID TpPostWork(TP_WORK *)', ([work])=>objects.post(work)),
        TpWaitForWork: fn('VOID TpWaitForWork(TP_WORK *, '
            + 'BOOL cancel)', ([work, cancel])=>objects.waitFor(work, cancel)),
        TpReleaseWork: act('VOID TpReleaseWork(TP_WORK *)', ([work])=>objects.close(work)),
        TpSimpleTryPost: fn('NTSTATUS TpSimpleTryPost(PTP_SIMPLE_CALLBACK, PVOID, '
            + 'TP_CALLBACK_ENVIRON *)', args=>
            statusOf(objects.simple(args[0], forwarded(args, 1), args[2]))),

        TpAllocTimer: alloc('NTSTATUS TpAllocTimer(TP_TIMER **, PTP_TIMER_CALLBACK, PVOID, '
            + 'TP_CALLBACK_ENVIRON *)', 'timer'),
        TpSetTimer: act('VOID TpSetTimer(TP_TIMER *, LARGE_INTEGER *due, LONG period, '
            + 'LONG window)', ([timer, due, period])=>objects.setTimer(timer, due, period)),
        /** Whether it was set */
        TpSetTimerEx: fn('BOOL TpSetTimerEx(TP_TIMER *, LARGE_INTEGER *, LONG, '
            + 'LONG)', ([timer, due, period])=>
            (objects.setTimer(timer, due, period) ? 1 : 0)),
        TpIsTimerSet: fn('BOOL TpIsTimerSet(TP_TIMER *)',
            ([timer])=>(objects.isTimerSet(timer) ? 1 : 0)),
        TpWaitForTimer: fn('VOID TpWaitForTimer(TP_TIMER *, '
            + 'BOOL cancel)', ([timer, cancel])=>objects.waitFor(timer, cancel)),
        TpReleaseTimer: act('VOID TpReleaseTimer(TP_TIMER *)', ([timer])=>objects.close(timer)),

        TpAllocWait: alloc('NTSTATUS TpAllocWait(TP_WAIT **, PTP_WAIT_CALLBACK, PVOID, '
            + 'TP_CALLBACK_ENVIRON *)', 'wait'),
        TpSetWait: act('VOID TpSetWait(TP_WAIT *, HANDLE, LARGE_INTEGER *timeout)',
            ([wait, object, timeout])=>objects.setWait(wait, object, timeout)),
        /** Whether one was under way */
        TpSetWaitEx: fn('BOOL TpSetWaitEx(TP_WAIT *, HANDLE, LARGE_INTEGER *, '
            + 'PVOID)', ([wait, object, timeout])=>
            (objects.setWait(wait, object, timeout) ? 1 : 0)),
        TpWaitForWait: fn('VOID TpWaitForWait(TP_WAIT *, '
            + 'BOOL cancel)', ([wait, cancel])=>objects.waitFor(wait, cancel)),
        TpReleaseWait: act('VOID TpReleaseWait(TP_WAIT *)', ([wait])=>objects.close(wait)),

        TpAllocIoCompletion: fn('NTSTATUS TpAllocIoCompletion(TP_IO **, HANDLE, PTP_IO_CALLBACK, '
            + 'PVOID, TP_CALLBACK_ENVIRON *)', args=>{
            const [out, file, callback, , environment] = args;
            const made = objects.createIo(file, callback, forwarded(args, 3), environment, true);
            if (typeof made !== 'number')
            {
                return statusOf(made.error);
            }
            guest.setPtr(out, made);
            return STATUS.SUCCESS;
        }),
        TpStartAsyncIoOperation: act('VOID TpStartAsyncIoOperation(TP_IO *)',
            ([io])=>objects.startIo(io)),
        TpCancelAsyncIoOperation: act('VOID TpCancelAsyncIoOperation(TP_IO *)',
            ([io])=>objects.cancelIo(io)),
        TpWaitForIoCompletion: fn('VOID TpWaitForIoCompletion(TP_IO *, '
            + 'BOOL cancel)', ([io, cancel])=>objects.waitFor(io, cancel)),
        TpReleaseIoCompletion: act('VOID TpReleaseIoCompletion(TP_IO *)',
            ([io])=>objects.close(io)),

        TpCallbackMayRunLong: fn('NTSTATUS TpCallbackMayRunLong(TP_CALLBACK_INSTANCE *)',
            ([instance])=>
                (objects.mayRunLong(instance) ? STATUS.SUCCESS : STATUS_TOO_MANY_THREADS)),
        TpCallbackReleaseSemaphoreOnCompletion: act('VOID TpCallbackReleaseSemaphoreOnCompletion('
            + 'TP_CALLBACK_INSTANCE *, HANDLE, DWORD)', ([instance, semaphore, count])=>
            onCompletion(instance, 'ReleaseSemaphore', [semaphore >>> 0, count >>> 0, 0])),
        TpCallbackSetEventOnCompletion: act('VOID TpCallbackSetEventOnCompletion('
            + 'TP_CALLBACK_INSTANCE *, HANDLE)', ([instance, event])=>
            onCompletion(instance, 'SetEvent', [event >>> 0])),
        TpCallbackReleaseMutexOnCompletion: act('VOID TpCallbackReleaseMutexOnCompletion('
            + 'TP_CALLBACK_INSTANCE *, HANDLE)', ([instance, mutex])=>
            onCompletion(instance, 'ReleaseMutex', [mutex >>> 0])),
        TpCallbackLeaveCriticalSectionOnCompletion: act('VOID '
            + 'TpCallbackLeaveCriticalSectionOnCompletion(TP_CALLBACK_INSTANCE *, '
            + 'RTL_CRITICAL_SECTION *)', ([instance, section])=>
            onCompletion(instance, 'LeaveCriticalSection', [wholeAddress(section)])),
        TpCallbackUnloadDllOnCompletion: act('VOID TpCallbackUnloadDllOnCompletion('
            + 'TP_CALLBACK_INSTANCE *, HMODULE)', ([instance, module])=>
            onCompletion(instance, 'FreeLibrary', [wholeAddress(module)])),
        TpDisassociateCallback: act('VOID TpDisassociateCallback(TP_CALLBACK_INSTANCE *)',
            ([instance])=>objects.disassociate(instance)),
    };

    /**
     * A kernel32 answer as a status: nonzero is success; zero is the status
     * its last error is made from.
     *
     * @param {any} answer
     */
    const status = answer=>{
        /** @param {number} value */
        const of = value=>{
            if ((value >>> 0) !== 0)
            {
                return STATUS.SUCCESS;
            }
            return kernel32.GetLastError.handler([]) === ERROR_INVALID_HANDLE
                ? STATUS.INVALID_HANDLE : STATUS.INVALID_PARAMETER;
        };
        return andThen(answer, of);
    };
    /** @param {string} name @param {number[]} args */
    const call = (name, args)=>status(kernel32[name].handler(args));

    return {
        ...tp,
        RtlQueueWorkItem: {
            sig: 'NTSTATUS RtlQueueWorkItem(PRTL_WORK_ITEM_ROUTINE, PVOID Context, ULONG Flags)',
            handler: (/** @type {number[]} */ args)=>call('QueueUserWorkItem', args),
        },

        RtlRegisterWait: {
            sig: 'NTSTATUS RtlRegisterWait(PHANDLE NewWaitObject, HANDLE Object, '
                + 'RTL_WAITORTIMERCALLBACKFUNC Callback, PVOID Context, ULONG Milliseconds, '
                + 'ULONG Flags)',
            handler: (/** @type {number[]} */ args)=>call('RegisterWaitForSingleObject', args),
        },

        /** No event, returning at once. */
        RtlDeregisterWait: {
            sig: 'NTSTATUS RtlDeregisterWait(HANDLE WaitHandle)',
            handler: (/** @type {number[]} */ [wait])=>deletions.deregisterWait(wait, 0),
        },

        RtlDeregisterWaitEx: {
            sig: 'NTSTATUS RtlDeregisterWaitEx(HANDLE WaitHandle, HANDLE CompletionEvent)',
            handler: (/** @type {number[]} */ [wait, event])=>
                deletions.deregisterWait(wait, event),
        },

        RtlCreateTimerQueue: {
            sig: 'NTSTATUS RtlCreateTimerQueue(PHANDLE NewTimerQueue)',
            handler: (/** @type {number[]} */ [out])=>{
                const queue = kernel32.CreateTimerQueue.handler([]) >>> 0;
                if (queue === 0)
                {
                    return STATUS.NO_MEMORY;
                }
                guest.setPtr(wholeAddress(out), queue);
                return STATUS.SUCCESS;
            },
        },

        /**
         * CreateTimerQueueTimer's, the queue and the new timer's place the
         * other way round.
         */
        RtlCreateTimer: {
            sig: 'NTSTATUS RtlCreateTimer(HANDLE TimerQueue, PHANDLE NewTimer, '
                + 'RTL_WAITORTIMERCALLBACKFUNC Callback, PVOID Parameter, DWORD DueTime, '
                + 'DWORD Period, ULONG Flags)',
            handler: (/** @type {number[] & { high?: number[] }} */ args)=>{
                const swapped = (/** @type {number[]} */ [queue, out, ...rest])=>[out, queue, ...rest];
                return call('CreateTimerQueueTimer', Object.assign(swapped(args),
                    args.high ? { high: swapped(args.high) } : {}));
            },
        },

        RtlUpdateTimer: {
            sig: 'NTSTATUS RtlUpdateTimer(HANDLE TimerQueue, HANDLE Timer, DWORD DueTime, '
                + 'DWORD Period)',
            handler: (/** @type {number[]} */ args)=>call('ChangeTimerQueueTimer', args),
        },

        RtlDeleteTimer: {
            sig: 'NTSTATUS RtlDeleteTimer(HANDLE TimerQueue, HANDLE Timer, HANDLE CompletionEvent)',
            handler: (/** @type {number[]} */ [, timer, event])=>
                deletions.deleteTimer(timer, event),
        },

        RtlDeleteTimerQueueEx: {
            sig: 'NTSTATUS RtlDeleteTimerQueueEx(HANDLE TimerQueue, HANDLE CompletionEvent)',
            handler: (/** @type {number[]} */ [queue, event])=>
                deletions.deleteTimerQueue(queue, event),
        },
    };
}
