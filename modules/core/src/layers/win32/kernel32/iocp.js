/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * I/O completion ports: the queue a finished overlapped operation lands in, and
 * the wait a worker pool spends most of its life inside.
 *
 * A port is the one kernel32 object whose entire purpose is to make a thread
 * stop. A pool calls GetQueuedCompletionStatus with an infinite timeout and
 * expects to be asleep until somebody hands it work, so answering "nothing yet"
 * instead of waiting is not merely the wrong return value: every idle worker
 * becomes a spin that eats the quantum of the thread that would have posted the
 * work, and the pool starves the program that owns it.
 *
 * The wait therefore uses the scheduler's own blocking, with the caller's
 * timeout as a deadline in guest time. The other half is that something must
 * eventually post: an overlapped ReadFile or WriteFile on a handle bound to a
 * port owes a packet when it finishes. Signalling the OVERLAPPED's event is not
 * a substitute -- the event is what a single caller polls, the packet is what
 * the pool is waiting on.
 *
 * Two details are load-bearing and easy to leave out. A thread parked on a port
 * whose handle is then closed must be woken with ERROR_ABANDONED_WAIT_0 rather
 * than left on something nothing can reach; and a handle's association with a
 * port dies with the handle, because handle numbers are recycled and a stale
 * association makes the next file's completions land in somebody else's port.
 */

import { STATUS, toDosError } from '../ntdll/status.js';
import { overlappedLayout, overlappedPosition, overlappedResult } from '../common/overlapped.js';
import { dueInMs } from './due-time.js';
import { nameToWalk, readObjectAttributes } from './object-attributes.js';
import { TAKEN } from './named-objects.js';
import { createCodeOverHandles } from './handle-table.js';
import { COMPILED } from './port-guest.calls.js';
import { ONE_PACKET, PORT_TAG } from './port-guest.js';
import { forwarded, lowDword, wholeAddress } from '../common/pointers.js';
import { dueAfter } from '../../../system/guest-time.js';

/** Codes this surface reports. */
const ERROR_SUCCESS = 0;
const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_PARAMETER = 87;
const WAIT_TIMEOUT = 258;

/** What a wait on a port that was closed under it answers. */
const ERROR_ABANDONED_WAIT_0 = 735;

/** Waits with this timeout never give up. */
const INFINITE = 0xffffffff;

/** What a native wait on a port that was closed under it answers. */
const STATUS_ABANDONED_WAIT_0 = 0x00000080;

/**
 * One packet as OVERLAPPED_ENTRY (GetQueuedCompletionStatusEx) or
 * FILE_IO_COMPLETION_INFORMATION (NtRemoveIoCompletionEx) holds it: four
 * pointer-sized fields - the key, the overlapped (ApcContext), the status
 * (Internal), the bytes (Information).
 */
const ENTRY_FIELDS = 4;

/** IO_COMPLETION_INFORMATION_CLASS: IoCompletionBasicInformation, its Depth. */
const IO_COMPLETION_BASIC_INFORMATION = 0;

/** What an alertable wait an APC ended answers: WAIT_IO_COMPLETION, STATUS_USER_APC. */
const WAIT_IO_COMPLETION = 0xc0;
/** A port's row in the guest's memory (`port-guest.js`): what the heap aligns by. */
const ROW_BYTES = 16;
/** INVALID_HANDLE_VALUE, which CreateIoCompletionPort takes to mean "no file". */
const INVALID_HANDLE_VALUE = 0xffffffff;

/**
 * OVERLAPPED, 32-bit. Internal and InternalHigh are the operation's status and
 * its byte count, which is where GetOverlappedResult reads them from; hEvent is
 * signalled as well as the port, because a caller may be waiting on either.
 */

/**
 * How long a thread may wait on a port before the wait is reported as a
 * suspected hang, in host milliseconds.
 *
 * Host rather than guest time on purpose: a machine where every thread is parked
 * on a port has no deadline to move its clock to, so guest time stops and a
 * threshold measured in it would never be reached -- which is exactly the case
 * worth naming.
 */
const HANG_AFTER_MS = 10_000;

/**
 * A pointer-sized integer argument as the program passed it, which comes back so:
 * a number, or a bigint where a number would lose some of it.
 *
 * @param {number[] & { high?: number[] }} args @param {number} index
 */
const whole = (args, index)=>{
    const value = /** @type {number | bigint} */ (forwarded(args, index));
    return typeof value === 'bigint' ? value : wholeAddress(value);
};

/**
 * @typedef {Object} CompletionPacket
 * @property {number | bigint} transferred  a ULONG_PTR where NtSetIoCompletion gave it
 * @property {number | bigint} key         as given: a bigint where no number holds it
 * @property {number | bigint} overlapped
 * @property {number} [error]  the Win32 error of an operation that did not
 *           succeed: GetQueuedCompletionStatus answers FALSE with it
 * @property {number} [status]  its NTSTATUS, which the native calls hand back
 *           (a packet NtSetIoCompletion queued carries whatever it was given)
 */

/**
 * Where a waiting call wants its answer written. Captured when the thread parks,
 * because by the time a packet arrives the thread that writes it is somebody
 * else and these pointers are all that is left of the call.
 *
 * @typedef {Object} CompletionOut
 * @property {'win32' | 'native' | 'entries'} form  GetQueuedCompletionStatus's
 *     three out-parameters; NtRemoveIoCompletion's key, ApcContext and
 *     IO_STATUS_BLOCK; or a list of entries (the Ex calls), of which a woken
 *     waiter is handed one
 * @property {number} bytes  the bytes' out-parameter, or the IO_STATUS_BLOCK
 * @property {number} key
 * @property {number} overlapped
 * @property {number} [removed]  where the Ex calls write how many they handed over
 */

/**
 * @typedef {Object} CompletionPortHost
 * @property {number} [pointerSize]  8 in a 64-bit process, whose OVERLAPPED is
 *     laid out wider (`overlappedLayout`); absent, 4.
 * @property {any} kernel                        The kernel layer's API.
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} setLastError            The running thread's.
 * @property {(thread: any, code: number) => void} setLastErrorFor
 *           A parked thread's, for whoever wakes it.
 * @property {() => any} currentThread
 * @property {(thread?: any) => any} park        Stops a thread; returns the parked token.
 * @property {(handle: number) => void} signalEvent
 * @property {(handle: number) => any} [shared]  the socket a handle is one number of, or null
 * @property {(handle: number) => boolean} [synchronous]  a handle opened for synchronous
 *     I/O, which no port takes
 * @property {(alertable: boolean, wait: () => any, answer?: () => number) => any} [alertably]
 *     a wait an APC may end, the routines queued run first (apc.js `waitWith`)
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {ReturnType<typeof import('./named-objects.js').createNamedObjects>} [namedObjects]
 *     the run's one namespace, where a port made by name is found again
 * @property {(text: string) => void} [trace]
 * @property {(bytes: number) => number} [allocate]  guest memory for a port's row
 * @property {(bytes: number) => number} [allocateCode]
 * @property {() => number | null} [handleTable]  `createHandleTablePlace`'s
 * @property {() => number} [hostTime]
 *           Host milliseconds, for the hang report alone. The wall clock unless
 *           a caller supplies one; deliberately not the guest's clock, for the
 *           reason given at HANG_AFTER_MS.
 */

/**
 * @param {CompletionPortHost} host
 */
export function createIoCompletionPorts(host){
    const { guest } = host;
    const layout = overlappedLayout(host.pointerSize);
    const { kernel } = host;
    const hostTime = host.hostTime ?? (()=>Date.now());

    /**
     * Every open port, so a timed-out thread can be taken off whichever one it
     * was queued on without being asked which.
     *
     * @type {Set<any>}
     */
    const ports = new Set();

    /** Rows whose ports are gone, for the next: the guest may still read one it found.
     * @type {number[]} */
    const spareRows = [];
    /** How many dequeues took a packet, found none and did not wait, or waited: of those that came
     * to the host. */
    const dequeues = { took: 0, empty: 0, waited: 0 };
    /** The guest is told how many packets a port has. @param {any} port */
    const counted = port=>{
        port.row !== 0 && guest.set32(port.row, port.queue.length * ONE_PACKET);
    };
    /** A port polled with nothing in it: the guest answers the next by itself (`port-guest.js`).
     * @param {number} handle @param {any} port */
    const answeredByGuest = (handle, port)=>{
        if (port.row === 0 && host.allocate && (host.handleTable?.() ?? null) !== null)
        {
            port.row = spareRows.pop() ?? host.allocate(ROW_BYTES);
            counted(port);
        }
        port.row !== 0 && kernel.giveHandleWord(handle >>> 0, port.row | PORT_TAG);
    };

    /**
     * fileHandle -> the port its completions go to, and the key they carry: one table,
     * as a completion is posted from the file's side, which knows a handle alone. A thread
     * pool I/O object takes its file's itself (`sink`). A socket's is the socket's own,
     * whichever of its numbers is asked with (`shared`).
     *
     * @type {Map<any, { port: any, key: number | bigint,
     *     sink?: (packet: CompletionPacket) => void }>}
     */
    const associations = new Map();
    /** What a handle's association is kept by. @param {number} file */
    const keyOf = file=>host.shared?.(file >>> 0) ?? file >>> 0;

    kernel.onTimeout((/** @type {any} */ thread)=>{
        // A thread whose wait ran out has stopped waiting. Left on the queue it
        // would be handed a packet later, consuming one nobody is there to read.
        for (const port of ports)
        {
            const at = port.takers.findIndex((/** @type {any} */ waiter)=>waiter.thread === thread);
            if (at >= 0)
            {
                // What the call owes a wait that ran out is written here, as the
                // wait ends: a packet that came meanwhile wrote its own, and
                // never reaches this.
                const [waiter] = port.takers.splice(at, 1);
                waiter.timedOut?.(thread);
            }
        }
    }, ports);

    /** @param {number} code @param {number} [result] */
    const fail = (code, result = 0)=>{
        host.setLastError(code);
        return result;
    };

    /** @param {number} address @param {number} value */
    const writeDwordIf = (address, value)=>{
        if (address !== 0)
        {
            guest.set32(address, value);
        }
    };

    /** A pointer-sized field - a key, an OVERLAPPED's address - whole. */
    const width = host.pointerSize === 8 ? 8 : 4;
    /** @param {number} address @param {number | bigint} value */
    const writePointerIf = (address, value)=>{
        if (address !== 0)
        {
            guest.setIptr(address, value);
        }
    };

    /** @param {number} handle */
    const portOf = handle=>{
        try
        {
            return kernel.handles.resolve(handle >>> 0, 'iocp');
        }
        catch (e){
            void e;
            return null;
        }
    };

    /** A packet's NTSTATUS, for one posted with a Win32 error only. @param {CompletionPacket} packet */
    const statusOf = packet=>packet.status ?? (packet.error ? STATUS.UNSUCCESSFUL : 0);

    /**
     * One packet as an entry of a list: key, overlapped, status, bytes.
     *
     * @param {number} at @param {CompletionPacket} packet
     */
    const writeEntry = (at, packet)=>{
        guest.setIptr(at, packet.key);
        guest.setIptr(at + width, packet.overlapped);
        guest.setPtr(at + 2 * width, statusOf(packet) >>> 0);
        guest.set32(at + 3 * width, lowDword(packet.transferred));
    };

    /** @param {CompletionOut} out @param {CompletionPacket | null} packet */
    const answer = (out, packet)=>{
        if (out.form === 'entries')
        {
            if (packet)
            {
                writeEntry(out.overlapped, packet);
            }
            writeDwordIf(out.removed ?? 0, packet ? 1 : 0);
            return;
        }
        writePointerIf(out.key, packet ? packet.key : 0);
        writePointerIf(out.overlapped, packet ? packet.overlapped : 0);
        if (out.form === 'native')
        {
            // IO_STATUS_BLOCK: the status, then the information a pointer's width on.
            if (packet)
            {
                guest.set32(out.bytes, statusOf(packet));
                guest.setIptr(out.bytes + width, packet.transferred);
            }
            return;
        }
        writeDwordIf(out.bytes, packet ? lowDword(packet.transferred) : 0);
    };

    /**
     * What a waiter is woken with when a packet comes: a native wait's status,
     * or the Win32 call's BOOL with its last error set.
     *
     * @param {{ thread: any, out: CompletionOut, native: boolean }} waiter
     * @param {CompletionPacket} packet
     */
    const wakeValue = (waiter, packet)=>{
        if (waiter.native)
        {
            return STATUS.SUCCESS;
        }
        host.setLastErrorFor(waiter.thread, packet.error ?? ERROR_SUCCESS);
        return waiter.out.form === 'entries' ? 1 : (packet.error ? 0 : 1);
    };

    /**
     * A wait nobody can satisfy looks exactly like work: the threads are parked,
     * the machine is quiet, and nothing says which port is holding them. This
     * names it. Checked whenever a port is touched and whenever diagnostics are
     * read, which is the one thing that still happens while everything is parked.
     */
    const reportHangs = ()=>{
        if (!host.trace)
        {
            return;
        }
        const at = hostTime();
        for (const port of ports)
        {
            for (const waiter of port.takers)
            {
                if (waiter.warned || at - waiter.since < HANG_AFTER_MS)
                {
                    continue;
                }
                waiter.warned = true;
                host.trace(`GetQueuedCompletionStatus: ${waiter.thread?.name ?? 'a thread'}`
                    + ` has waited ${Math.round((at - waiter.since) / 1000)}s on completion port`
                    + ` 0x${port.handle.toString(16)}, whose queue is empty -- if the program is`
                    + ' not progressing, an operation finished without posting its completion');
            }
        }
    };

    /**
     * Hands a packet to the first thread waiting for one, or queues it.
     *
     * A woken thread is answered here rather than where it parked: its call has
     * no more code to run, so this is the only moment at which both the packet
     * and the pointers it goes into are known.
     *
     * @param {any} port @param {CompletionPacket} packet
     */
    const post = (port, packet)=>{
        while (port.takers.length > 0)
        {
            const waiter = port.takers.pop();
            // A thread that is no longer blocked -- terminated while parked, or
            // its alertable wait ended by an APC -- takes nothing with it: the
            // packet goes to whoever is next, and its out-parameters are left
            // alone.
            if (waiter.thread.state !== 'blocked')
            {
                continue;
            }
            answer(waiter.out, packet);
            if (kernel.wake(waiter.thread, wakeValue(waiter, packet)))
            {
                return;
            }
        }
        port.queue.push(packet);
        counted(port);
        kernel.setEvent(port);
    };

    /**
     * A finished operation's packet, to the port its file is bound to, or to
     * the thread pool I/O object that took the file.
     *
     * @param {{ port: any, sink?: (packet: CompletionPacket) => void }} association
     * @param {CompletionPacket} packet
     */
    const deliver = (association, packet)=>{
        if (association.sink)
        {
            association.sink(packet);
            return;
        }
        post(association.port, packet);
    };

    /**
     * The first queued packet taken off, the port's signal following its
     * queue: signalled while a packet waits.
     *
     * @param {any} port
     * @returns {CompletionPacket | undefined}
     */
    const take = port=>{
        const packet = port.queue.shift();
        if (packet)
        {
            dequeues.took++;
            counted(port);
        }
        if (packet && port.queue.length === 0)
        {
            kernel.resetEvent(port);
        }
        return packet;
    };

    /**
     * Wakes everyone parked on a port that is going away.
     *
     * ERROR_ABANDONED_WAIT_0 rather than a timeout, because the two mean
     * opposite things to a pool: a timeout says "ask again", and asking again
     * about a closed handle is a loop that cannot end.
     *
     * @param {any} port
     */
    const abandon = port=>{
        for (const waiter of port.takers)
        {
            answer(waiter.out, null);
            if (!waiter.native)
            {
                host.setLastErrorFor(waiter.thread, ERROR_ABANDONED_WAIT_0);
            }
            kernel.wake(waiter.thread, waiter.native ? STATUS_ABANDONED_WAIT_0 : 0);
        }
        // And whoever waits on the port's handle itself goes too.
        kernel.setEvent(port);
        port.takers.length = 0;
    };

    const table = {
        /**
         * Two functions in one entry point: with an existing port it binds a
         * handle to it, without one it makes a port -- optionally binding the
         * same handle on the way past.
         */
        CreateIoCompletionPort: {
            sig: 'HANDLE CreateIoCompletionPort(HANDLE FileHandle, '
                + 'HANDLE ExistingCompletionPort, ULONG_PTR CompletionKey, '
                + 'DWORD NumberOfConcurrentThreads)',
            /** @param {number[]} args */
            handler: args=>{
                const [file, existing] = args;
                // The key comes back as it went in, all of a 64-bit caller's.
                const key = whole(args, 2);
                reportHangs();
                const bindable = (file >>> 0) !== INVALID_HANDLE_VALUE && file !== 0;
                if ((existing >>> 0) !== 0)
                {
                    const port = portOf(existing);
                    if (!port)
                    {
                        return fail(ERROR_INVALID_HANDLE);
                    }
                    if (!bindable || host.synchronous?.(file >>> 0))
                    {
                        // Naming a port and no file asks for nothing at all; a
                        // handle opened for synchronous I/O completes nothing.
                        return fail(ERROR_INVALID_PARAMETER);
                    }
                    associations.set(keyOf(file), { port, key });
                    return wholeAddress(existing);
                }
                if (bindable && host.synchronous?.(file >>> 0))
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const port = makePort();
                if (bindable)
                {
                    associations.set(keyOf(file), { port, key });
                }
                return port.handle;
            },
        },

        /**
         * The three values are opaque to the system and come back exactly as
         * they went in, which is what makes this the way a pool is woken with a
         * private key that means "stop" rather than with a real completion.
         */
        PostQueuedCompletionStatus: {
            sig: 'BOOL PostQueuedCompletionStatus(HANDLE CompletionPort, '
                + 'DWORD dwNumberOfBytesTransferred, ULONG_PTR dwCompletionKey, '
                + 'LPOVERLAPPED lpOverlapped)',
            /** @param {number[]} args */
            handler: args=>{
                const [handle, transferred, , overlapped] = args;
                reportHangs();
                const port = portOf(handle);
                if (!port)
                {
                    return fail(ERROR_INVALID_HANDLE);
                }
                post(port, {
                    transferred: transferred >>> 0,
                    key: whole(args, 2),
                    overlapped: wholeAddress(overlapped),
                });
                host.setLastError(ERROR_SUCCESS);
                return 1;
            },
        },

        /**
         * The out-parameters are cleared and the timeout error is set *before*
         * the thread parks. A wait that expires is woken by the scheduler with
         * nobody to write an answer for it, so what it finds has to be true
         * already; a packet that arrives first overwrites both.
         */
        GetQueuedCompletionStatus: {
            sig: 'BOOL GetQueuedCompletionStatus(HANDLE CompletionPort, LPDWORD lpNumberOfBytes, '
                + 'PULONG_PTR lpCompletionKey, LPOVERLAPPED *lpOverlapped, DWORD dwMilliseconds)',
            /** @param {number[]} args */
            handler: ([handle, bytes, key, overlapped, timeout])=>{
                reportHangs();
                const port = portOf(handle);
                if (!port)
                {
                    return fail(ERROR_INVALID_HANDLE);
                }
                /** @type {CompletionOut} */
                const out = {
                    form: 'win32', bytes: wholeAddress(bytes), key: wholeAddress(key),
                    overlapped: wholeAddress(overlapped),
                };
                const queued = take(port);
                if (queued)
                {
                    answer(out, queued);
                    // A packet of a failed operation is still dequeued: FALSE,
                    // its error, and its OVERLAPPED written.
                    host.setLastError(queued.error ?? ERROR_SUCCESS);
                    return queued.error ? 0 : 1;
                }

                const wait = wholeAddress(timeout);
                if (wait === 0)
                {
                    // Zero is a poll, and the one case where not blocking is the
                    // documented behaviour rather than a shortcut. A caller reads
                    // lpOverlapped to tell a timeout from a failed operation.
                    answer(out, null);
                    dequeues.empty++;
                    answeredByGuest(handle, port);
                    return fail(WAIT_TIMEOUT);
                }

                // A caller reads lpOverlapped to tell a timeout from a failed
                // operation, so a stale pointer there is one it dereferences:
                // the outs and the error are written as the wait ends in a
                // timeout, not before it - a packet that arrives meanwhile
                // writes its own.
                return parkOn(port, out, false, wait, 0, thread=>{
                    answer(out, null);
                    host.setLastErrorFor(thread, WAIT_TIMEOUT);
                });
            },
        },

        /**
         * As many queued packets as there are, up to the count; with none, a
         * wait for the next, which is handed over alone.
         */
        GetQueuedCompletionStatusEx: {
            sig: 'BOOL GetQueuedCompletionStatusEx(HANDLE CompletionPort, '
                + 'LPOVERLAPPED_ENTRY lpCompletionPortEntries, ULONG ulCount, '
                + 'PULONG ulNumEntriesRemoved, DWORD dwMilliseconds, BOOL fAlertable)',
            /** @param {number[]} args */
            handler: ([handle, entries, count, removed, timeout, alertable])=>{
                reportHangs();
                // Packets queued are taken at once; a wait it would make is one an
                // APC, queued first or while it waits, ends: FALSE with
                // WAIT_IO_COMPLETION.
                return alertable !== 0 && host.alertably && !holdsPackets(handle)
                    ? host.alertably(true, ()=>dequeueEntries(handle, entries, count, removed,
                        timeout), ()=>fail(WAIT_IO_COMPLETION))
                    : dequeueEntries(handle, entries, count, removed, timeout);
            },
        },
    };

    /** Whether a port handle names a port with packets queued. @param {number} handle */
    const holdsPackets = handle=>(portOf(handle)?.queue.length ?? 0) > 0;

    /**
     * NtRemoveIoCompletionEx's dequeue, made alertable or not by its caller.
     *
     * @param {number} handle @param {number} entries @param {number} count
     * @param {number} removed @param {number} timeout
     */
    const removeEntries = (handle, entries, count, removed, timeout)=>{
        const port = nativePort(handle);
        if (typeof port === 'number')
        {
            return port;
        }
        if ((entries >>> 0) === 0 || (removed >>> 0) === 0)
        {
            return STATUS.ACCESS_VIOLATION;
        }
        if ((count >>> 0) === 0)
        {
            return STATUS.INVALID_PARAMETER;
        }
        if (drain(port, entries >>> 0, count >>> 0, removed >>> 0) > 0)
        {
            return STATUS.SUCCESS;
        }
        const wait = nativeWait(timeout);
        return wait === 0 ? STATUS.TIMEOUT
            : parkOn(port, { form: 'entries', bytes: 0, key: 0, overlapped: entries >>> 0,
                removed: removed >>> 0 }, true, wait, STATUS.TIMEOUT);
    };

    /**
     * GetQueuedCompletionStatusEx's dequeue, made alertable or not by its caller.
     *
     * @param {number} handle @param {number} entries @param {number} count
     * @param {number} removed @param {number} timeout
     */
    const dequeueEntries = (handle, entries, count, removed, timeout)=>{
        const port = portOf(handle);
        if (!port)
        {
            return fail(ERROR_INVALID_HANDLE);
        }
        if ((entries >>> 0) === 0 || (count >>> 0) === 0 || (removed >>> 0) === 0)
        {
            return fail(ERROR_INVALID_PARAMETER);
        }
        if (drain(port, entries >>> 0, count >>> 0, removed >>> 0) > 0)
        {
            host.setLastError(ERROR_SUCCESS);
            return 1;
        }
        if ((timeout >>> 0) === 0)
        {
            return fail(WAIT_TIMEOUT);
        }
        return parkOn(port, { form: 'entries', bytes: 0, key: 0,
            overlapped: entries >>> 0, removed: removed >>> 0 }, false, timeout >>> 0, 0,
        thread=>host.setLastErrorFor(thread, WAIT_TIMEOUT));
    };

    /**
     * The queued packets handed over as entries, up to `count`; how many.
     *
     * @param {any} port @param {number} entries @param {number} count @param {number} removed
     */
    const drain = (port, entries, count, removed)=>{
        let taken = 0;
        const size = ENTRY_FIELDS * (host.pointerSize ?? 4);
        for (let packet = take(port); packet; packet = taken < count ? take(port) : undefined)
        {
            writeEntry(entries + taken * size, packet);
            taken++;
        }
        guest.set32(removed, taken);
        return taken;
    };

    /**
     * Parks the calling thread on a port until a packet comes or the wait
     * runs out, `expired` the value it then answers.
     *
     * @param {any} port @param {CompletionOut} out @param {boolean} native
     * @param {number} wait  milliseconds, INFINITE for none
     * @param {number} expired
     * @param {(thread: any) => void} [timedOut]  what a wait that ran out writes, as it ends
     */
    const parkOn = (port, out, native, wait, expired, timedOut)=>{
        const thread = host.currentThread();
        dequeues.waited++;
        port.takers.push({ thread, out, native, since: hostTime(), warned: false, timedOut });
        kernel.block(thread, `completion port 0x${port.handle.toString(16)}`,
            wait === INFINITE
                ? undefined
                : { deadline: dueAfter(kernel.timeNow(), wait), result: expired });
        return host.park();
    };

    /**
     * A native timeout, as the milliseconds a port wait takes: no pointer is
     * no limit.
     *
     * @param {number} pointer
     */
    const nativeWait = pointer=>((pointer >>> 0) === 0 ? INFINITE
        : Math.min(INFINITE - 1, Math.ceil(dueInMs(guest.i64(wholeAddress(pointer)),
            kernel.clock.wallClock()))));

    /** @param {number} handle @returns {any | number} the port, or the status for a handle that names none */
    const nativePort = handle=>portOf(handle)
        ?? (kernel.handles.typeOf(handle >>> 0) !== null ? STATUS.OBJECT_TYPE_MISMATCH
            : STATUS.INVALID_HANDLE);

    /**
     * A port made, its handle open. A port is a dispatcher object on Windows,
     * which a thread may wait on as on any other: signalled while a packet is
     * queued, and released when the port is closed. It is made as the kernel's
     * manual-reset event, its queue beside, so a wait on its handle is a wait
     * on that.
     */
    const makePort = ()=>{
        const port = Object.assign(kernel.createEvent({ runOwned: true,
            manualReset: true, signalled: false,
            name: 'completion port' }), { queue: [], takers: [], handle: 0, row: 0 });
        port.handle = kernel.handles.open('iocp', port);
        ports.add(port);
        return port;
    };

    /**
     * The Win32 name an OBJECT_ATTRIBUTES gives a port, null for none, or the
     * status a path outside the Win32 directory answers.
     *
     * @param {number} attributes @param {boolean} [opening]
     * @returns {string | null | number}
     */
    const portName = (attributes, opening = false)=>{
        const given = readObjectAttributes(guest, attributes);
        const walked = nameToWalk(given, opening);
        if ('status' in walked)
        {
            return walked.status;
        }
        if (given === null || walked.name === null)
        {
            return null;
        }
        return host.namedObjects?.keyOf(given, 'iocp') ?? STATUS.OBJECT_PATH_NOT_FOUND;
    };

    /**
     * The native calls over the same ports, which ntdll publishes: a packet
     * one front door queues the other dequeues. A native packet's status is
     * the caller's own; a Win32 completion's is its operation's.
     */
    const natives = {
        /**
         * A port made by name is found again by NtOpenIoCompletion, in the
         * namespace every named kernel object shares.
         */
        NtCreateIoCompletion: {
            sig: 'NTSTATUS NtCreateIoCompletion(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, '
                + 'ULONG NumberOfConcurrentThreads)',
            /** @param {number[]} args */
            handler: ([out, , attributes])=>{
                if (wholeAddress(out) === 0)
                {
                    return STATUS.ACCESS_VIOLATION;
                }
                const named = portName(attributes);
                if (typeof named === 'number')
                {
                    return named;
                }
                const found = named === null ? null : host.namedObjects?.existing(named, 'iocp');
                if (found === TAKEN)
                {
                    return STATUS.OBJECT_TYPE_MISMATCH;
                }
                if (found)
                {
                    return STATUS.OBJECT_NAME_COLLISION;
                }
                const port = makePort();
                host.namedObjects?.remember(named, 'iocp', port, false, ()=>{});
                guest.setPtr(wholeAddress(out), port.handle);
                return STATUS.SUCCESS;
            },
        },
        NtOpenIoCompletion: {
            sig: 'NTSTATUS NtOpenIoCompletion(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES)',
            /** @param {number[]} args */
            handler: ([out, , attributes])=>{
                if (wholeAddress(out) === 0)
                {
                    return STATUS.ACCESS_VIOLATION;
                }
                const named = portName(attributes, true);
                if (typeof named === 'number')
                {
                    return named;
                }
                if (named === null)
                {
                    return STATUS.INVALID_PARAMETER;
                }
                const found = host.namedObjects?.existing(named, 'iocp');
                if (found === TAKEN)
                {
                    return STATUS.OBJECT_TYPE_MISMATCH;
                }
                if (!found)
                {
                    return STATUS.OBJECT_NAME_NOT_FOUND;
                }
                host.namedObjects?.reference(found);
                guest.setPtr(wholeAddress(out), kernel.handles.open('iocp', found));
                return STATUS.SUCCESS;
            },
        },
        NtSetIoCompletion: {
            sig: 'NTSTATUS NtSetIoCompletion(HANDLE, PVOID KeyContext, PVOID ApcContext, '
                + 'NTSTATUS IoStatus, ULONG_PTR IoStatusInformation)',
            /** @param {number[]} args */
            handler: args=>setCompletion(args, 1),
        },
        NtSetIoCompletionEx: {
            sig: 'NTSTATUS NtSetIoCompletionEx(HANDLE, HANDLE ReserveObject, PVOID KeyContext, '
                + 'PVOID ApcContext, NTSTATUS IoStatus, ULONG_PTR IoStatusInformation)',
            /** @param {number[]} args */
            handler: args=>setCompletion(args, 2),
        },
        NtRemoveIoCompletion: {
            sig: 'NTSTATUS NtRemoveIoCompletion(HANDLE, PVOID *KeyContext, PVOID *ApcContext, '
                + 'PIO_STATUS_BLOCK, PLARGE_INTEGER Timeout)',
            /** @param {number[]} args */
            handler: ([handle, key, apc, iosb, timeout])=>{
                const port = nativePort(handle);
                if (typeof port === 'number')
                {
                    return port;
                }
                if (wholeAddress(key) === 0 || wholeAddress(apc) === 0 || wholeAddress(iosb) === 0)
                {
                    return STATUS.ACCESS_VIOLATION;
                }
                /** @type {CompletionOut} */
                const out = { form: 'native', bytes: wholeAddress(iosb), key: wholeAddress(key),
                    overlapped: wholeAddress(apc) };
                const queued = take(port);
                if (queued)
                {
                    answer(out, queued);
                    return STATUS.SUCCESS;
                }
                const wait = nativeWait(timeout);
                return wait === 0 ? STATUS.TIMEOUT : parkOn(port, out, true, wait, STATUS.TIMEOUT);
            },
        },
        NtRemoveIoCompletionEx: {
            sig: 'NTSTATUS NtRemoveIoCompletionEx(HANDLE, '
                + 'PFILE_IO_COMPLETION_INFORMATION Information, ULONG Count, PULONG Removed, '
                + 'PLARGE_INTEGER Timeout, BOOLEAN Alertable)',
            /** @param {number[]} args */
            handler: ([handle, entries, count, removed, timeout, alertable])=>
                // Packets queued are taken at once; a wait it would make is one an
                // APC, queued first or while it waits, ends with STATUS_USER_APC
                // (WAIT_IO_COMPLETION's value).
                ((alertable & 0xff) !== 0 && host.alertably && !holdsPackets(handle)
                    ? host.alertably(true, ()=>removeEntries(handle, entries, count, removed,
                        timeout))
                    : removeEntries(handle, entries, count, removed, timeout)),
        },
        /** IO_COMPLETION_BASIC_INFORMATION: Depth, the packets queued. */
        NtQueryIoCompletion: {
            sig: 'NTSTATUS NtQueryIoCompletion(HANDLE, IO_COMPLETION_INFORMATION_CLASS, PVOID, '
                + 'ULONG, PULONG)',
            /** @param {number[]} args */
            handler: ([handle, kind, buffer, length, returned])=>{
                const port = nativePort(handle);
                if (typeof port === 'number')
                {
                    return port;
                }
                if (kind !== IO_COMPLETION_BASIC_INFORMATION)
                {
                    return STATUS.INVALID_INFO_CLASS;
                }
                if ((length >>> 0) < 4)
                {
                    return STATUS.INFO_LENGTH_MISMATCH;
                }
                if (wholeAddress(buffer) === 0)
                {
                    return STATUS.ACCESS_VIOLATION;
                }
                guest.set32(wholeAddress(buffer), port.queue.length);
                writeDwordIf(wholeAddress(returned), 4);
                return STATUS.SUCCESS;
            },
        },
    };

    /**
     * A packet the caller made queued, as NtSetIoCompletion does.
     *
     * @param {number[]} args  the handle, KeyContext, ApcContext, the status and its
     *     information, the last four from `from` on
     * @param {number} from
     */
    const setCompletion = (args, from)=>{
        const port = nativePort(args[0]);
        const status = args[from + 2] >>> 0;
        if (typeof port === 'number')
        {
            return port;
        }
        const error = status >>> 30 === 3 ? toDosError(status) : 0;
        post(port, { transferred: whole(args, from + 3), key: whole(args, from),
            overlapped: whole(args, from + 1), status, ...error !== 0 ? { error } : {} });
        return STATUS.SUCCESS;
    };
    /** @type {any} */ (table.CreateIoCompletionPort).natives = natives;
    Object.assign(table.GetQueuedCompletionStatus, createCodeOverHandles(COMPILED, ()=>table, {
        guest, pointerSize: host.pointerSize, allocateCode: host.allocateCode,
        handleTable: host.handleTable })('GetQueuedCompletionStatus'));

    return {
        table,

        /**
         * A packet posted to a port object, as PostQueuedCompletionStatus
         * posts one: what a job tells the port it was associated with.
         *
         * @param {any} port @param {CompletionPacket} packet
         */
        postTo: (port, packet)=>post(port, packet),

        /**
         * Where an overlapped operation was asked to start.
         *
         * Windows reads the position out of the OVERLAPPED rather than from the
         * file pointer whenever one is supplied, which is how several reads of
         * one file are in flight at once without agreeing on a pointer.
         *
         * @param {number} overlapped
         */
        offsetOf: overlapped=>overlappedPosition(guest.u32, layout, overlapped >>> 0),

        /**
         * Finishes an overlapped operation: the OVERLAPPED's own status fields,
         * then its event, then a packet on whichever port the handle is bound to.
         * An operation that ended in an error status still posts, and the
         * packet answers FALSE with its error; `skip` is what the handle's
         * completion modes leave out of one that succeeded at once.
         *
         * @param {number} file @param {number} transferred @param {number} overlapped
         * @param {number} [status]  NTSTATUS, success by default
         * @param {{ port?: boolean, event?: boolean }} [skip]
         * @returns {boolean} whether a packet was posted -- false when the handle
         *   belongs to no port, which is the ordinary case rather than a failure
         */
        completed(file, transferred, overlapped, status = 0, skip = {}){
            const pointer = wholeAddress(overlapped);
            if (pointer !== 0)
            {
                overlappedResult(guest.set32, layout, pointer, status, transferred);
                const event = guest.u32(pointer + layout.event);
                if (event !== 0 && !skip.event)
                {
                    host.signalEvent(event);
                }
            }
            const association = associations.get(keyOf(file));
            if (!association || skip.port)
            {
                return false;
            }
            const error = (status >>> 0) === 0 ? 0 : toDosError(status >>> 0);
            deliver(association, {
                transferred: transferred >>> 0,
                key: association.key,
                overlapped: pointer,
                status: status >>> 0,
                ...error !== 0 ? { error } : {},
            });
            return true;
        },

        /**
         * A native call on an asynchronous handle has finished: its packet goes
         * to the port the handle is bound to with the call's ApcContext as the
         * completion value, which is what NtReadFile and NtWriteFile hand a
         * port where ReadFile hands its OVERLAPPED. Nothing is written for it:
         * the call's own IO_STATUS_BLOCK is the caller's to fill.
         *
         * @param {number} file @param {number} transferred @param {number} status
         * @param {number} value
         * @returns {boolean} whether a port took it
         */
        posted(file, transferred, status, value){
            const association = associations.get(keyOf(file));
            if (!association)
            {
                return false;
            }
            const error = (status >>> 0) === 0 ? 0 : toDosError(status >>> 0);
            deliver(association, {
                transferred: transferred >>> 0,
                key: association.key,
                overlapped: value >>> 0,
                status: status >>> 0,
                ...error !== 0 ? { error } : {},
            });
            return true;
        },

        /**
         * Binds a file handle to a thread pool I/O object (CreateThreadpoolIo):
         * its completions go to `sink` instead of a port, as Windows binds the
         * file to the pool's own port.
         *
         * @param {number} file @param {((packet: CompletionPacket) => void) | null} sink
         *     null takes the binding away
         * @returns {boolean | 'synchronous'} 'synchronous' for a handle opened
         *     for synchronous I/O, which no port takes
         */
        bindSink(file, sink){
            if (sink === null)
            {
                if (associations.get(keyOf(file))?.sink)
                {
                    associations.delete(keyOf(file));
                }
                return true;
            }
            if (host.synchronous?.(file >>> 0))
            {
                return 'synchronous';
            }
            associations.set(keyOf(file), { port: null, key: 0, sink });
            return true;
        },

        /**
         * Whether a handle's completions go to a port: a request on such a
         * file cannot also ask for an APC, its completion being the port's.
         *
         * @param {number} file
         */
        bound: file=>Boolean(associations.get(keyOf(file))?.port),

        /**
         * Binds a file handle to a port under a key: what CreateIoCompletionPort
         * does with an existing port, and NtSetInformationFile's
         * FileCompletionInformation, which is the same binding.
         *
         * @param {number} file @param {number} portHandle @param {number} key
         * @returns {boolean | 'synchronous'} false when the port handle names no
         *     port, 'synchronous' for a handle opened for synchronous I/O
         */
        bind(file, portHandle, key){
            const port = portOf(portHandle);
            if (!port)
            {
                return false;
            }
            if (host.synchronous?.(file >>> 0))
            {
                return 'synchronous';
            }
            associations.set(keyOf(file), { port, key: wholeAddress(key) });
            return true;
        },

        /**
         * A handle has been closed. Whatever it named, its association goes with
         * it -- handle numbers are recycled, and an association that outlives its
         * handle sends the next file's completions somewhere nobody is reading.
         *
         * @param {number} handle @param {any} object  What the handle named: a socket's goes
         *     with its last number, told by `closed`.
         */
        closed(handle, object){
            associations.delete(handle >>> 0);
            if (object?.closed)
            {
                associations.delete(object);
            }
            if (!object || !ports.has(object))
            {
                return;
            }
            abandon(object);
            ports.delete(object);
            object.row !== 0 && spareRows.push(object.row);
            for (const [file, association] of associations)
            {
                if (association.port === object)
                {
                    associations.delete(file);
                }
            }
        },

        /**
         * Who is waiting on what, and for how long. Read by whoever drives the
         * machine: a program whose threads are all parked on a port looks
         * exactly like an idle one from outside, and this is the difference.
         */
        /** Dequeues that came to the host, by how each ended. cold: for a report. */
        dequeued: ()=>({ ...dequeues }),

        snapshot(){
            reportHangs();
            const at = hostTime();
            return [...ports].flatMap(port=>port.takers.map((/** @type {any} */ waiter)=>({
                port: `0x${port.handle.toString(16)}`,
                thread: waiter.thread?.name ?? null,
                waitedMs: at - waiter.since,
                queued: port.queue.length,
            })));
        },
    };
}
