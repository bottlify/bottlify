/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { asCaller } from '../after-wait.js';
import { forwarded, wholeAddress } from '../common/pointers.js';

/**
 * Asynchronous procedure calls: routines queued to a thread, run by that thread
 * the next time it waits alertably.
 *
 * A program queues one with QueueUserAPC, or has the system queue one for it --
 * a waitable timer's completion routine when the timer comes due, a
 * ReadFileEx's once the read is done. Nothing runs it until the thread itself
 * enters an alertable wait (SleepEx, the `Ex` waits with bAlertable set,
 * MsgWaitForMultipleObjectsEx with MWMO_ALERTABLE): then every routine queued
 * to it runs, in order, on that thread, and the wait answers
 * WAIT_IO_COMPLETION instead of whatever it was waiting for. A thread that
 * finds one already queued when it starts to wait never blocks at all.
 *
 * The one mechanism this needs that a plain wait does not is a way back into
 * the host once the wait has ended, to run the routines before the call
 * returns. A wait parks its thread with the call's return address kept aside;
 * an APC that ends the wait puts that address back on the stack, below where
 * the call's arguments were, and sends the thread instead to a stub whose own
 * return lands on it. The stub runs the routines -- guest callbacks, like any
 * other -- and answers WAIT_IO_COMPLETION, and the program's call returns
 * with it as though the wait itself had.
 */

/** What an alertable wait answers when APCs ended it. */
export const WAIT_IO_COMPLETION = 0xc0;

/** MsgWaitForMultipleObjectsEx's flags. */
const MWMO_WAITALL = 0x1;
const MWMO_ALERTABLE = 0x2;
const MWMO_INPUTAVAILABLE = 0x4;

/** The pseudo-handle GetCurrentThread answers. */
const CURRENT_THREAD = 0xfffffffe;

/** WaitForSingleObject's failure. */
const WAIT_FAILED = 0xffffffff;

/** SignalObjectAndWait's refusal of an object it cannot signal. */
const ERROR_INVALID_HANDLE = 6;
/** QueueUserAPC's refusal of a thread that has ended. */
const ERROR_GEN_FAILURE = 31;
const ERROR_NOT_SUPPORTED = 50;
const ERROR_INVALID_PARAMETER = 87;

/** QueueUserAPC2's flags: none, or an APC that interrupts whatever the thread is doing. */
const QUEUE_USER_APC_FLAGS_NONE = 0;
const QUEUE_USER_APC_FLAGS_SPECIAL_USER_APC = 1;

/** What the native calls answer. */
const STATUS_SUCCESS = 0;
const STATUS_UNSUCCESSFUL = 0xc0000001;
const STATUS_INVALID_HANDLE = 0xc0000008;
const STATUS_ACCESS_VIOLATION = 0xc0000005;
const STATUS_INVALID_PARAMETER = 0xc000000d;
const STATUS_INVALID_PARAMETER_2 = 0xc00000f0;
const STATUS_OBJECT_TYPE_MISMATCH = 0xc0000024;
/** MEMORY_RESERVE_TYPE: a user APC's reserve, and an I/O completion's. */
const MEMORY_RESERVE_USER_APC = 0;
const MEMORY_RESERVE_IO_COMPLETION = 1;
/** The pseudo-handle for the calling process. */
const CURRENT_PROCESS = 0xffffffff;

/**
 * @typedef {Object} ApcHost
 * @property {any} kernel  `alertably`, `alert`, `handles`, and `armTimer`'s `fired`.
 * @property {(name: string, fn: object) => number} register  A host routine the
 *           guest can be sent to: the stub a woken thread returns through.
 * @property {(call: { entry: number, args: number[], thread: any }) => Promise<number>} callGuest
 * @property {() => any} currentThread
 * @property {() => any} [callerThread]  With `answering`, the bridge's: `afterWait`'s.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} setLastError
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {(name: string) => ((args: number[]) => any)} call
 *           Another kernel32 or user32 export's handler, by name, read when it
 *           is called: the waits here are those calls, made alertable.
 */

/**
 * @param {ApcHost} host
 */
export function createApcs(host){
    const { kernel, guest } = host;

    /**
     * A queued routine; `taken` is told when it is delivered (a reserve
     * object it was queued with is free again).
     *
     * @typedef {{ routine: number, args: (number | bigint)[], taken?: () => void }} Queued
     */
    /**
     * What each thread has queued, oldest first.
     *
     * @type {WeakMap<object, Queued[]>}
     */
    const queues = new WeakMap();
    /** @param {any} thread */
    const queueOf = thread=>{
        let queue = queues.get(thread);
        if (!queue)
        {
            queue = [];
            queues.set(thread, queue);
        }
        return queue;
    };

    /** How many routines are queued and not begun, and the word the guest's waits read it in. */
    let waiting = 0;
    let word = 0;
    /** @param {number} by */
    const moved = by=>{
        waiting += by;
        if (word !== 0)
        {
            guest.set32(word, waiting);
        }
    };
    // What a thread that ends had queued never runs.
    kernel.onThreadEnd((/** @type {any} */ thread)=>{
        moved(-(queues.get(thread)?.length ?? 0));
        queues.delete(thread);
    });

    let queued = 0;
    let delivered = 0;
    let interrupted = 0;

    /**
     * Runs everything queued to the thread, including what the routines queue
     * while they run, and answers what the alertable wait answers.
     *
     * @param {any} thread
     */
    const deliver = async thread=>{
        const resumed = asCaller(host);
        const queue = queueOf(thread);
        // What the wait the routines ended answers, where it is not
        // WAIT_IO_COMPLETION itself (`waitWith`'s `answer`).
        const answer = thread.apcAnswer;
        thread.apcAnswer = undefined;
        while (queue.length > 0)
        {
            const { routine, args, taken } = /** @type {Queued} */ (queue.shift());
            moved(-1);
            delivered++;
            taken?.();
            // A bigint among them is a 64-bit caller's parameter, whole: the bridge widens it.
            await host.callGuest({ entry: routine, args: /** @type {number[]} */ (args), thread });
        }
        return answer ? resumed(answer) : WAIT_IO_COMPLETION;
    };

    /** @type {number} */
    let stub = 0;
    /**
     * The stub a woken thread is sent to. Its return lands on the address the
     * wait was going to return to, which is put back on the stack for it.
     */
    const deliveryStub = ()=>{
        stub ||= host.register('<apc-delivery>', {
            convention: 'cdecl',
            argBytes: 0,
            handler: ()=>deliver(host.currentThread()),
        });
        return stub;
    };

    /**
     * Queues a routine to a thread and, when the thread is in an alertable
     * wait, ends the wait so the routine runs now.
     *
     * @param {any} thread
     * @param {number} routine
     * @param {(number | bigint)[]} args
     * @param {() => void} [taken]  told when it is delivered
     */
    const queue = (thread, routine, args, taken)=>{
        queueOf(thread).push({ routine, args, ...taken ? { taken } : {} });
        moved(1);
        queued++;
        // Asleep by itself on another executor it looks at the word that has just moved.
        kernel.rouse?.(thread);
        const returnTo = thread.parkedReturn;
        const resting = thread.resumeStack;
        if (returnTo === null || returnTo === undefined || resting === null
            || resting === undefined || !kernel.alert(thread, WAIT_IO_COMPLETION))
        {
            return;
        }
        interrupted++;
        // The wait's return address goes back where the call's own `ret`
        // would have popped it from, and the thread resumes in the stub with
        // the stack standing on it.
        const at = wholeAddress(resting) - guest.pointerSize;
        guest.setPtr(at, returnTo);
        thread.parkedReturn = deliveryStub();
        thread.resumeStack = at;
    };

    /**
     * A wait, made alertable when asked: queued routines end it at once, its object
     * signalled or not - Windows' order, by Wine's kernel32 file.c 3951-3972, not
     * Wine's own; otherwise a block it makes can be ended by one queued later.
     *
     * @param {boolean} alertable @param {() => any} wait
     * @param {() => number} [answer]  what the call answers once routines ended its
     *     wait, where that is not WAIT_IO_COMPLETION (a BOOL call's FALSE)
     */
    const waitWith = (alertable, wait, answer)=>{
        if (!alertable)
        {
            return wait();
        }
        const thread = host.currentThread();
        thread.apcAnswer = answer;
        if (queueOf(thread).length > 0)
        {
            return deliver(thread);
        }
        const result = kernel.alertably(thread, wait);
        // Answered without blocking: nothing will deliver into it.
        if (thread.state !== 'blocked')
        {
            thread.apcAnswer = undefined;
        }
        return result;
    };

    /**
     * A wait that is another of kernel32's by its first arguments, with a flag after them:
     * handed on as it came where the flag is clear, as most are, and no function made for it.
     *
     * @param {string} name @param {number[]} args  the plain wait's and more
     * @param {number} alertable
     */
    const waitAs = (name, args, alertable)=>(alertable === 0 ? host.call(name)(args)
        : waitAlertably(name, args.slice(0, -1)));
    /** @param {string} name @param {number[]} args  this wait's own */
    const waitAlertably = (name, args)=>waitWith(true, ()=>host.call(name)(args));

    /** @param {any} thread */
    const ended = thread=>thread.state === 'terminated';

    /** @param {number} handle */
    const threadOf = handle=>{
        if ((handle >>> 0) === CURRENT_THREAD)
        {
            return host.currentThread();
        }
        try
        {
            return kernel.handles.resolve(handle >>> 0, 'thread');
        }
        catch (e){
            void e;
            return null;
        }
    };

    /**
     * QueueUserAPC's answer.
     *
     * @param {number[]} args
     */
    const queueUser = args=>{
        const [routine, handle] = args;
        const thread = threadOf(handle);
        if (!thread || (routine >>> 0) === 0)
        {
            host.setLastError(ERROR_INVALID_HANDLE);
            return 0;
        }
        // A thread that has ended will never wait again, and
        // kernel32's sync tests expect the queue refused.
        if (ended(thread))
        {
            host.setLastError(ERROR_GEN_FAILURE);
            return 0;
        }
        // The parameter is the program's alone: whole to its routine.
        queue(thread, routine, [forwarded(args, 2)]);
        return 1;
    };

    /**
     * NtQueueApcThread's answer: the routine called with all three arguments;
     * a NULL one queues nothing and succeeds, as kernel32's sync tests read it.
     *
     * @param {number} handle @param {number} routine @param {(number | bigint)[]} args
     * @param {{ busy: boolean }} [reserve]  the user APC reserve object it is
     *        queued with, in use until it is delivered
     */
    const queueNative = (handle, routine, args, reserve)=>{
        const thread = threadOf(handle);
        if (!thread)
        {
            return STATUS_INVALID_HANDLE;
        }
        if (ended(thread))
        {
            return STATUS_UNSUCCESSFUL;
        }
        if ((routine >>> 0) !== 0)
        {
            if (reserve)
            {
                reserve.busy = true;
            }
            queue(thread, routine, args,
                reserve ? ()=>{
                    reserve.busy = false;
                } : undefined);
        }
        return STATUS_SUCCESS;
    };

    /**
     * The reserve object a handle names, or the status that refuses it: a
     * handle that names nothing is STATUS_INVALID_HANDLE, one that names
     * another object (a thread's pseudo-handle among them) or a reserve of
     * another type STATUS_OBJECT_TYPE_MISMATCH, a user APC reserve still
     * holding an APC not yet delivered STATUS_INVALID_PARAMETER_2.
     *
     * @param {number} handle
     * @returns {{ busy: boolean } | number}
     */
    const userApcReserve = handle=>{
        const value = wholeAddress(handle);
        if (value === CURRENT_THREAD || value === CURRENT_PROCESS)
        {
            return STATUS_OBJECT_TYPE_MISMATCH;
        }
        const type = kernel.handles.typeOf(value);
        if (type === null)
        {
            return STATUS_INVALID_HANDLE;
        }
        if (type !== 'reserve')
        {
            return STATUS_OBJECT_TYPE_MISMATCH;
        }
        const reserve = kernel.handles.resolve(value, 'reserve');
        if (reserve.type !== MEMORY_RESERVE_USER_APC)
        {
            return STATUS_OBJECT_TYPE_MISMATCH;
        }
        return reserve.busy ? STATUS_INVALID_PARAMETER_2 : reserve;
    };

    /** What is queued to the calling thread run now, or null where nothing is. */
    const testAlert = ()=>{
        const thread = host.currentThread();
        return queueOf(thread).length === 0 ? null : deliver(thread);
    };

    return {
        queue,
        testAlert,
        deliver,
        waitWith,
        /** @param {any} thread */
        pending: thread=>queueOf(thread).length,
        /**
         * Keeps the dword at `address` saying how many routines are queued to the process's
         * threads: an alertable wait is the guest's own while it is zero.
         *
         * @param {number} address
         */
        mirror(address){
            word = address;
            moved(0);
        },

        diagnostics: ()=>({ queued, delivered, interrupted }),

        table: {
            /**
             * The routine is called with the one argument, on the thread named,
             * the next time that thread waits alertably -- now, if it already is.
             */
            QueueUserAPC: {
                sig: 'DWORD QueueUserAPC(PAPCFUNC pfnAPC, HANDLE hThread, ULONG_PTR dwData)',
                handler: queueUser,
                /**
                 * The native calls over the same queues, which ntdll
                 * publishes: they are reachable from nowhere else.
                 */
                natives: {
                    /**
                     * The routine is called with all three arguments; a NULL
                     * one queues nothing and succeeds, as kernel32's sync
                     * tests read it.
                     */
                    NtQueueApcThread: {
                        sig: 'NTSTATUS NtQueueApcThread(HANDLE, PNTAPCFUNC, ULONG_PTR, '
                            + 'ULONG_PTR, ULONG_PTR)',
                        /** @param {number[]} args */
                        handler: args=>queueNative(args[0], args[1],
                            [2, 3, 4].map(at=>forwarded(args, at))),
                    },

                    /**
                     * NtQueueApcThread, with a user APC reserve object
                     * (NtAllocateReserveObject) when one is named: the APC
                     * is queued in it, and it takes no other until that one
                     * is delivered. The second argument is read as a handle
                     * whatever it holds, as a 32-bit process on the Windows
                     * this profile names reads it - the special user APC
                     * flag a later 64-bit Windows takes there names no object.
                     */
                    NtQueueApcThreadEx: {
                        sig: 'NTSTATUS NtQueueApcThreadEx(HANDLE Thread, HANDLE ReserveHandle, '
                            + 'PNTAPCFUNC, ULONG_PTR, ULONG_PTR, ULONG_PTR)',
                        /** @param {number[]} args */
                        handler: args=>{
                            const [handle, reserve, routine] = args;
                            const taken = (reserve >>> 0) === 0 ? undefined
                                : userApcReserve(reserve);
                            return typeof taken === 'number' ? taken
                                : queueNative(handle, routine,
                                    [3, 4, 5].map(at=>forwarded(args, at)), taken);
                        },
                    },

                    /**
                     * A reserve object, a handle to it written out: a user
                     * APC one (NtQueueApcThreadEx) or an I/O completion one,
                     * which nothing here takes yet. Any other type is
                     * STATUS_INVALID_PARAMETER.
                     */
                    NtAllocateReserveObject: {
                        sig: 'NTSTATUS NtAllocateReserveObject(PHANDLE, POBJECT_ATTRIBUTES, '
                            + 'MEMORY_RESERVE_TYPE)',
                        /** @param {number[]} args */
                        handler: ([out, , type])=>{
                            if ((type >>> 0) !== MEMORY_RESERVE_USER_APC
                                && (type >>> 0) !== MEMORY_RESERVE_IO_COMPLETION)
                            {
                                return STATUS_INVALID_PARAMETER;
                            }
                            if (wholeAddress(out) === 0)
                            {
                                return STATUS_ACCESS_VIOLATION;
                            }
                            guest.setPtr(wholeAddress(out), kernel.handles.open('reserve',
                                { type: type >>> 0, busy: false }));
                            return STATUS_SUCCESS;
                        },
                    },

                    /**
                     * Runs what is queued to the calling thread now, as an
                     * alertable wait would, without waiting.
                     */
                    NtTestAlert: {
                        sig: 'NTSTATUS NtTestAlert(void)',
                        handler: ()=>testAlert()?.then(()=>STATUS_SUCCESS) ?? STATUS_SUCCESS,
                    },
                },
            },

            /**
             * With no flags, QueueUserAPC. A special user APC, delivered without
             * waiting for an alertable wait, is a 64-bit facility: a 32-bit
             * process is answered ERROR_NOT_SUPPORTED, as Windows answers it.
             * On the caller's own thread it runs before the call returns; another's
             * alertable wait it ends. Code another thread is running it does not
             * interrupt here: it waits for that thread's next alertable wait.
             */
            QueueUserAPC2: {
                sig: 'BOOL QueueUserAPC2(PAPCFUNC ApcRoutine, HANDLE Thread, ULONG_PTR Data, '
                    + 'QUEUE_USER_APC_FLAGS Flags)',
                /** @param {number[]} args */
                handler: args=>{
                    const flags = args[3];
                    if ((flags >>> 0) === QUEUE_USER_APC_FLAGS_NONE)
                    {
                        return queueUser(args);
                    }
                    if ((flags >>> 0) !== QUEUE_USER_APC_FLAGS_SPECIAL_USER_APC)
                    {
                        host.setLastError(ERROR_INVALID_PARAMETER);
                        return 0;
                    }
                    if (guest.pointerSize === 4)
                    {
                        host.setLastError(ERROR_NOT_SUPPORTED);
                        return 0;
                    }
                    const thread = threadOf(args[1]);
                    if (thread !== null && thread === host.currentThread()
                        && wholeAddress(args[0]) !== 0)
                    {
                        queued++;
                        delivered++;
                        return host.callGuest({ entry: args[0], thread,
                            args: /** @type {number[]} */ ([forwarded(args, 2)]) }).then(()=>1);
                    }
                    const before = interrupted;
                    const answer = queueUser(args);
                    if (answer === 1 && interrupted === before)
                    {
                        host.divergence?.('QueueUserAPC2', 'a special user APC for a thread in no'
                            + ' alertable wait runs at its next one, not at once');
                    }
                    return answer;
                },
            },

            /**
             * Declared with its own two arguments: kernel32 exports it
             * undecorated though it is stdcall, and a stub popping only
             * Sleep's one argument leaks four bytes of stack on every call.
             */
            SleepEx: {
                sig: 'DWORD SleepEx(DWORD dwMilliseconds, BOOL bAlertable)',
                /** @param {number[]} args */
                handler: args=>waitAs('Sleep', args, args[1]),
            },

            WaitForSingleObjectEx: {
                sig: 'DWORD WaitForSingleObjectEx(HANDLE, DWORD dwMilliseconds, BOOL bAlertable)',
                noRoom: -1,
                /** @param {number[]} args */
                handler: args=>waitAs('WaitForSingleObject', args, args[2]),
            },

            WaitForMultipleObjectsEx: {
                sig: 'DWORD WaitForMultipleObjectsEx(DWORD nCount, const HANDLE *lpHandles, '
                    + 'BOOL bWaitAll, DWORD dwMilliseconds, BOOL bAlertable)',
                noRoom: -1,
                /** @param {number[]} args */
                handler: args=>waitAs('WaitForMultipleObjects', args, args[4]),
            },

            /**
             * One call so that nothing can run between the two halves -- which
             * is true here of any pair of host calls, since no other thread
             * runs until this one parks.
             */
            SignalObjectAndWait: {
                sig: 'DWORD SignalObjectAndWait(HANDLE hObjectToSignal, HANDLE hObjectToWaitOn, '
                    + 'DWORD dwMilliseconds, BOOL bAlertable)',
                noRoom: -1,
                /** @param {number[]} args */
                handler: ([signal, waitOn, milliseconds, alertable])=>{
                    const kind = kernel.handles.typeOf(signal >>> 0);
                    const signalled = kind === 'event'
                        ? host.call('SetEvent')([signal])
                        : kind === 'mutex'
                            ? host.call('ReleaseMutex')([signal])
                            : kind === 'semaphore'
                                ? host.call('ReleaseSemaphore')([signal, 1, 0])
                                : 0;
                    if (!signalled)
                    {
                        if (kind !== 'event' && kind !== 'mutex' && kind !== 'semaphore')
                        {
                            host.setLastError(ERROR_INVALID_HANDLE);
                        }
                        return WAIT_FAILED;
                    }
                    return waitWith(alertable !== 0,
                        ()=>host.call('WaitForSingleObject')([waitOn, milliseconds]));
                },
            },
        },

        /** What user32 publishes, since the message wait is its own. */
        user32: {
            /**
             * The message wait is handed, after its own five arguments, the two
             * flags it acts on itself: whether input already seen counts
             * (MWMO_INPUTAVAILABLE), and whether the wait is alertable.
             */
            MsgWaitForMultipleObjectsEx: {
                sig: 'DWORD MsgWaitForMultipleObjectsEx(DWORD nCount, const HANDLE *pHandles, '
                    + 'DWORD dwMilliseconds, DWORD dwWakeMask, DWORD dwFlags)',
                noRoom: -1,
                /** @param {number[]} args */
                handler: ([count, handles, milliseconds, mask, flags])=>
                    waitWith((flags & MWMO_ALERTABLE) !== 0,
                        ()=>host.call('MsgWaitForMultipleObjects')(
                            [count, handles, (flags & MWMO_WAITALL) !== 0 ? 1 : 0, milliseconds,
                                mask, flags & MWMO_INPUTAVAILABLE, flags & MWMO_ALERTABLE])),
            },
        },
    };
}
