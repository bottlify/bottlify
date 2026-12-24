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
import { forwarded, wholeAddress } from '../common/pointers.js';
import { signed } from '../../../system/signature.js';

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
export function createPoolFunctions({ kernel32, deletions, guest }){
    /** A Win32 error the API refused with, as its status. @param {number} error */
    const statusOf = error=>(error === 0 ? STATUS.SUCCESS
        : error === ERROR_NOT_ENOUGH_MEMORY ? STATUS.NO_MEMORY : STATUS.INVALID_PARAMETER);
    /** @param {number} argBytes @param {(args: number[]) => any} handler */
    const fn = (argBytes, handler)=>({ argBytes, handler });
    /**
     * A void call: done, answering nothing.
     *
     * @param {number} argBytes @param {(args: number[]) => void} does
     */
    const act = (argBytes, does)=>fn(argBytes, args=>{
        does(args);
        return 0;
    });
    const objects = deletions.objects;
    /**
     * An object made, written where its caller asks.
     *
     * @param {'work' | 'timer' | 'wait'} kind
     */
    const alloc = kind=>fn(16, args=>{
        const [out, callback, , environment] = args;
        const made = objects.create(kind, callback, forwarded(args, 2), environment);
        if (typeof made !== 'number')
        {
            return statusOf(made.error);
        }
        guest.setPtr(wholeAddress(out), made);
        return STATUS.SUCCESS;
    });
    /** @param {number} instance @param {string} name @param {number[]} args */
    const onCompletion = (instance, name, args)=>objects.onCompletion(instance, name, args);
    /** @type {Record<string, { argBytes?: number, sig?: string, handler: Function }>} */
    const tp = !objects ? {} : {
        /** NTSTATUS TpAllocPool(TP_POOL **out, PVOID reserved) */
        TpAllocPool: signed(
            'NTSTATUS TpAllocPool(TP_POOL **out, PVOID reserved)',
            fn(8, ([out])=>{
                const pool = objects.allocPool();
                if (pool === 0)
                {
                    return STATUS.NO_MEMORY;
                }
                guest.setPtr(wholeAddress(out), pool);
                return STATUS.SUCCESS;
            })),
        /** VOID TpReleasePool(TP_POOL *) */
        TpReleasePool: signed(
            'VOID TpReleasePool(TP_POOL *)',
            act(4, ([pool])=>objects.releasePool(pool))),
        /** VOID TpSetPoolMaxThreads(TP_POOL *, DWORD) */
        TpSetPoolMaxThreads: signed(
            'VOID TpSetPoolMaxThreads(TP_POOL *, DWORD)',
            act(8, ([pool, max])=>objects.setMax(pool, max))),
        /** NTSTATUS TpSetPoolMinThreads(TP_POOL *, DWORD) */
        TpSetPoolMinThreads: signed(
            'NTSTATUS TpSetPoolMinThreads(TP_POOL *, DWORD)',
            fn(8, ([pool, min])=>
                (objects.setMin(pool, min) ? STATUS.SUCCESS : STATUS.NO_MEMORY))),
        /** NTSTATUS TpSetPoolStackInformation(TP_POOL *, TP_POOL_STACK_INFORMATION *) */
        TpSetPoolStackInformation: signed(
            'NTSTATUS TpSetPoolStackInformation(TP_POOL *, '
                + 'TP_POOL_STACK_INFORMATION *)',
            fn(8, ([pool, information])=>
                (objects.setStack(pool, information) ? STATUS.SUCCESS : STATUS.INVALID_PARAMETER))),
        /** NTSTATUS TpQueryPoolStackInformation(TP_POOL *, TP_POOL_STACK_INFORMATION *) */
        TpQueryPoolStackInformation: signed(
            'NTSTATUS TpQueryPoolStackInformation(TP_POOL *, '
                + 'TP_POOL_STACK_INFORMATION *)',
            fn(8, ([pool, information])=>
                (objects.queryStack(pool,
                    information) ? STATUS.SUCCESS : STATUS.INVALID_PARAMETER))),

        /** NTSTATUS TpAllocCleanupGroup(TP_CLEANUP_GROUP **out) */
        TpAllocCleanupGroup: signed(
            'NTSTATUS TpAllocCleanupGroup(TP_CLEANUP_GROUP **out)',
            fn(4, ([out])=>{
                const group = objects.allocGroup();
                if (group === 0)
                {
                    return STATUS.NO_MEMORY;
                }
                guest.setPtr(wholeAddress(out), group);
                return STATUS.SUCCESS;
            })),
        /** VOID TpReleaseCleanupGroup(TP_CLEANUP_GROUP *) */
        TpReleaseCleanupGroup: signed(
            'VOID TpReleaseCleanupGroup(TP_CLEANUP_GROUP *)',
            act(4, ([group])=>objects.releaseGroup(group))),
        /** VOID TpReleaseCleanupGroupMembers(TP_CLEANUP_GROUP *, BOOL cancel, PVOID userdata) */
        TpReleaseCleanupGroupMembers: signed(
            'VOID TpReleaseCleanupGroupMembers(TP_CLEANUP_GROUP *, '
                + 'BOOL cancel, PVOID userdata)',
            fn(12, args=>
                objects.releaseMembers(args[0], args[1], forwarded(args, 2)))),

        /** NTSTATUS TpAllocWork(TP_WORK **, PTP_WORK_CALLBACK, PVOID, TP_CALLBACK_ENVIRON *) */
        TpAllocWork: signed(
            'NTSTATUS TpAllocWork(TP_WORK **, PTP_WORK_CALLBACK, PVOID, '
                + 'TP_CALLBACK_ENVIRON *)',
            alloc('work')),
        /** VOID TpPostWork(TP_WORK *) */
        TpPostWork: signed('VOID TpPostWork(TP_WORK *)', act(4, ([work])=>objects.post(work))),
        /** VOID TpWaitForWork(TP_WORK *, BOOL cancel) */
        TpWaitForWork: signed(
            'VOID TpWaitForWork(TP_WORK *, BOOL cancel)',
            fn(8, ([work, cancel])=>objects.waitFor(work, cancel))),
        /** VOID TpReleaseWork(TP_WORK *) */
        TpReleaseWork: signed(
            'VOID TpReleaseWork(TP_WORK *)',
            act(4, ([work])=>objects.close(work))),
        /** NTSTATUS TpSimpleTryPost(PTP_SIMPLE_CALLBACK, PVOID, TP_CALLBACK_ENVIRON *) */
        TpSimpleTryPost: signed(
            'NTSTATUS TpSimpleTryPost(PTP_SIMPLE_CALLBACK, PVOID, '
                + 'TP_CALLBACK_ENVIRON *)',
            fn(12, args=>
                statusOf(objects.simple(args[0], forwarded(args, 1), args[2])))),

        /** NTSTATUS TpAllocTimer(TP_TIMER **, PTP_TIMER_CALLBACK, PVOID, TP_CALLBACK_ENVIRON *) */
        TpAllocTimer: signed(
            'NTSTATUS TpAllocTimer(TP_TIMER **, PTP_TIMER_CALLBACK, PVOID, '
                + 'TP_CALLBACK_ENVIRON *)',
            alloc('timer')),
        /** VOID TpSetTimer(TP_TIMER *, LARGE_INTEGER *due, LONG period, LONG window) */
        TpSetTimer: signed(
            'VOID TpSetTimer(TP_TIMER *, LARGE_INTEGER *due, LONG period, '
                + 'LONG window)',
            act(16, ([timer, due, period])=>objects.setTimer(timer, due, period))),
        /** BOOL TpSetTimerEx(TP_TIMER *, LARGE_INTEGER *, LONG, LONG): whether it was set */
        TpSetTimerEx: signed(
            'BOOL TpSetTimerEx(TP_TIMER *, LARGE_INTEGER *, LONG, LONG)',
            fn(16, ([timer, due, period])=>
                (objects.setTimer(timer, due, period) ? 1 : 0))),
        /** BOOL TpIsTimerSet(TP_TIMER *) */
        TpIsTimerSet: signed(
            'BOOL TpIsTimerSet(TP_TIMER *)',
            fn(4, ([timer])=>(objects.isTimerSet(timer) ? 1 : 0))),
        /** VOID TpWaitForTimer(TP_TIMER *, BOOL cancel) */
        TpWaitForTimer: signed(
            'VOID TpWaitForTimer(TP_TIMER *, BOOL cancel)',
            fn(8, ([timer, cancel])=>objects.waitFor(timer, cancel))),
        /** VOID TpReleaseTimer(TP_TIMER *) */
        TpReleaseTimer: signed(
            'VOID TpReleaseTimer(TP_TIMER *)',
            act(4, ([timer])=>objects.close(timer))),

        /** NTSTATUS TpAllocWait(TP_WAIT **, PTP_WAIT_CALLBACK, PVOID, TP_CALLBACK_ENVIRON *) */
        TpAllocWait: signed(
            'NTSTATUS TpAllocWait(TP_WAIT **, PTP_WAIT_CALLBACK, PVOID, '
                + 'TP_CALLBACK_ENVIRON *)',
            alloc('wait')),
        /** VOID TpSetWait(TP_WAIT *, HANDLE, LARGE_INTEGER *timeout) */
        TpSetWait: signed(
            'VOID TpSetWait(TP_WAIT *, HANDLE, LARGE_INTEGER *timeout)',
            act(12, ([wait, object, timeout])=>objects.setWait(wait, object, timeout))),
        /** BOOL TpSetWaitEx(TP_WAIT *, HANDLE, LARGE_INTEGER *, PVOID): whether one was under way */
        TpSetWaitEx: signed(
            'BOOL TpSetWaitEx(TP_WAIT *, HANDLE, LARGE_INTEGER *, PVOID)',
            fn(16, ([wait, object, timeout])=>
                (objects.setWait(wait, object, timeout) ? 1 : 0))),
        /** VOID TpWaitForWait(TP_WAIT *, BOOL cancel) */
        TpWaitForWait: signed(
            'VOID TpWaitForWait(TP_WAIT *, BOOL cancel)',
            fn(8, ([wait, cancel])=>objects.waitFor(wait, cancel))),
        /** VOID TpReleaseWait(TP_WAIT *) */
        TpReleaseWait: signed(
            'VOID TpReleaseWait(TP_WAIT *)',
            act(4, ([wait])=>objects.close(wait))),

        /**
         * NTSTATUS TpAllocIoCompletion(TP_IO **, HANDLE, PTP_IO_CALLBACK, PVOID,
         *     TP_CALLBACK_ENVIRON *)
         */
        TpAllocIoCompletion: signed(
            'NTSTATUS TpAllocIoCompletion(TP_IO **, HANDLE, '
                + 'PTP_IO_CALLBACK, PVOID, TP_CALLBACK_ENVIRON *)',
            fn(20, args=>{
                const [out, file, callback, , environment] = args;
                const made = objects.createIo(file, callback, forwarded(args, 3), environment,
                    true);
                if (typeof made !== 'number')
                {
                    return statusOf(made.error);
                }
                guest.setPtr(wholeAddress(out), made);
                return STATUS.SUCCESS;
            })),
        /** VOID TpStartAsyncIoOperation(TP_IO *) */
        TpStartAsyncIoOperation: signed(
            'VOID TpStartAsyncIoOperation(TP_IO *)',
            act(4, ([io])=>objects.startIo(io))),
        /** VOID TpCancelAsyncIoOperation(TP_IO *) */
        TpCancelAsyncIoOperation: signed(
            'VOID TpCancelAsyncIoOperation(TP_IO *)',
            act(4, ([io])=>objects.cancelIo(io))),
        /** VOID TpWaitForIoCompletion(TP_IO *, BOOL cancel) */
        TpWaitForIoCompletion: signed(
            'VOID TpWaitForIoCompletion(TP_IO *, BOOL cancel)',
            fn(8, ([io, cancel])=>objects.waitFor(io, cancel))),
        /** VOID TpReleaseIoCompletion(TP_IO *) */
        TpReleaseIoCompletion: signed(
            'VOID TpReleaseIoCompletion(TP_IO *)',
            act(4, ([io])=>objects.close(io))),

        /** NTSTATUS TpCallbackMayRunLong(TP_CALLBACK_INSTANCE *) */
        TpCallbackMayRunLong: signed(
            'NTSTATUS TpCallbackMayRunLong(TP_CALLBACK_INSTANCE *)',
            fn(4, ([instance])=>
                (objects.mayRunLong(instance) ? STATUS.SUCCESS : STATUS_TOO_MANY_THREADS))),
        /** VOID TpCallbackReleaseSemaphoreOnCompletion(TP_CALLBACK_INSTANCE *, HANDLE, DWORD) */
        TpCallbackReleaseSemaphoreOnCompletion: signed(
            'VOID TpCallbackReleaseSemaphoreOnCompletion(TP_CALLBACK_INSTANCE *, '
                + 'HANDLE, DWORD)',
            act(12, ([instance, semaphore, count])=>
                onCompletion(instance, 'ReleaseSemaphore', [semaphore >>> 0, count >>> 0, 0]))),
        /** VOID TpCallbackSetEventOnCompletion(TP_CALLBACK_INSTANCE *, HANDLE) */
        TpCallbackSetEventOnCompletion: signed(
            'VOID TpCallbackSetEventOnCompletion(TP_CALLBACK_INSTANCE *, '
                + 'HANDLE)',
            act(8, ([instance, event])=>
                onCompletion(instance, 'SetEvent', [event >>> 0]))),
        /** VOID TpCallbackReleaseMutexOnCompletion(TP_CALLBACK_INSTANCE *, HANDLE) */
        TpCallbackReleaseMutexOnCompletion: signed(
            'VOID TpCallbackReleaseMutexOnCompletion(TP_CALLBACK_INSTANCE *, '
                + 'HANDLE)',
            act(8, ([instance, mutex])=>
                onCompletion(instance, 'ReleaseMutex', [mutex >>> 0]))),
        /** VOID TpCallbackLeaveCriticalSectionOnCompletion(TP_CALLBACK_INSTANCE *, RTL_CRITICAL_SECTION *) */
        TpCallbackLeaveCriticalSectionOnCompletion: signed(
            'VOID TpCallbackLeaveCriticalSectionOnCompletion(TP_CALLBACK_INSTANCE *, '
                + 'RTL_CRITICAL_SECTION *)',
            act(8, ([instance, section])=>
                onCompletion(instance, 'LeaveCriticalSection', [section >>> 0]))),
        /** VOID TpCallbackUnloadDllOnCompletion(TP_CALLBACK_INSTANCE *, HMODULE) */
        TpCallbackUnloadDllOnCompletion: signed(
            'VOID TpCallbackUnloadDllOnCompletion(TP_CALLBACK_INSTANCE *, '
                + 'HMODULE)',
            act(8, ([instance, module])=>
                onCompletion(instance, 'FreeLibrary', [module >>> 0]))),
        /** VOID TpDisassociateCallback(TP_CALLBACK_INSTANCE *) */
        TpDisassociateCallback: signed(
            'VOID TpDisassociateCallback(TP_CALLBACK_INSTANCE *)',
            act(4, ([instance])=>objects.disassociate(instance))),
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
        return typeof answer?.then === 'function' ? answer.then(of) : of(answer);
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
