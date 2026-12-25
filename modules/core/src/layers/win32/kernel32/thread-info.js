/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a thread is asked about and told through information classes: the
 * native NtQueryInformationThread and NtSetInformationThread, and the kernel32
 * calls Windows builds on them -- a thread's group affinity and its
 * description.
 *
 * One reading of each field: kernel32's group affinity is the native class's,
 * and SetThreadAffinityMask keeps the same `thread.affinityMask` through the
 * process's `Processors`, so the three spellings cannot disagree.
 */

import { guestFields, verifyGuestRange } from '../../../system/port.js';
import { blockLayouts } from './teb.js';
import { THREAD_QUERY_INFORMATION, THREAD_QUERY_LIMITED_INFORMATION, allows } from './access.js';
import { countedString } from '../ntdll/strings.js';
import { wholeAddress } from '../common/pointers.js';
import { struct } from '../../../system/layout.js';

/** THREADINFOCLASS values answered here. */
export const THREAD_INFO = Object.freeze({
    BASIC: 0,
    TIMES: 1,
    AFFINITY_MASK: 4,
    AM_I_LAST_THREAD: 12,
    PRIORITY_BOOST: 14,
    HIDE_FROM_DEBUGGER: 17,
    GROUP: 30,
    NAME: 38,
});

/** The classes a handle with THREAD_QUERY_LIMITED_INFORMATION alone may read. */
/** @type {Set<number>} */
const LIMITED_CLASSES = new Set([THREAD_INFO.BASIC, THREAD_INFO.TIMES,
    THREAD_INFO.AM_I_LAST_THREAD, THREAD_INFO.PRIORITY_BOOST, THREAD_INFO.NAME]);

/** NTSTATUS codes these calls answer. */
const STATUS_SUCCESS = 0;
const STATUS_ACCESS_DENIED = 0xc0000022;
const STATUS_INVALID_INFO_CLASS = 0xc0000003;
const STATUS_INFO_LENGTH_MISMATCH = 0xc0000004;
const STATUS_ACCESS_VIOLATION = 0xc0000005;
const STATUS_INVALID_HANDLE = 0xc0000008;
const STATUS_INVALID_PARAMETER = 0xc000000d;
const STATUS_BUFFER_TOO_SMALL = 0xc0000023;
/** What a thread that has not ended reports as its exit status. */
const STATUS_PENDING = 0x103;

/** The Win32 errors kernel32's spellings turn those into. */
const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_PARAMETER = 87;
/** The page a stack guarantee is counted in. */
const PAGE = 0x1000;
const ERROR_NOACCESS = 998;

/** THREAD_BASIC_INFORMATION. */
export const threadBasic = struct([['EXIT_STATUS', 'i32'], ['TEB', 'ptr'], ['PROCESS', 'ptr'],
    ['THREAD', 'ptr'], ['AFFINITY', 'ptr'], ['PRIORITY', 'i32'], ['BASE_PRIORITY', 'i32']]);
/** KERNEL_USER_TIMES: four LARGE_INTEGERs. */
const TIMES_SIZE = 32;
/** GROUP_AFFINITY. */
const groupAffinity = struct([['MASK', 'ptr'], ['GROUP', 'u16'], [null, 'u16', 3]]);
/** What a normal-class process's threads are based at. */
const NORMAL_BASE_PRIORITY = 8;

/** GetCurrentThread hands out this, and it is -2 on every Windows. */
const CURRENT_THREAD = 0xfffffffe;

/**
 * HRESULT_FROM_NT: the facility bit set on any status, success included, so
 * a description call that succeeds answers 0x10000000 rather than S_OK.
 *
 * @param {number} status
 */
const hresultFromNt = status=>(status | 0x10000000) >>> 0;

/**
 * The Win32 error each status here becomes, as RtlNtStatusToDosError maps it.
 *
 * @param {number} status
 */
const errorOf = status=>(status === STATUS_INVALID_HANDLE ? ERROR_INVALID_HANDLE
    : status === STATUS_ACCESS_VIOLATION ? ERROR_NOACCESS
        : ERROR_INVALID_PARAMETER);

/**
 * @typedef {Object} ThreadInfoHost
 * @property {any} kernel                        The kernel layer's API.
 * @property {import('../common/guest.js').Guest} guest
 * @property {() => any} currentThread
 * @property {(thread?: any) => any} park
 * @property {(code: number) => void} [setLastError]
 * @property {number} [pointerSize]  8 in a 64-bit process; absent, 4.
 * @property {(bytes: number) => number} allocate  A block LocalFree releases.
 * @property {import('./processor.js').Processors} processors
 * @property {(handle: number, at: number) => void} threadTimes
 *           GetThreadTimes' four FILETIMEs for a thread, written in a row at `at`.
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {(handle: number, call: string, rest: import('./cross-process.js').CrossArg[],
 *     into: (number | null)[]) => number | Promise<number> | null} [onChildThread]
 *           A native call on a thread of a child, made in the child where the
 *           thread is (`cross-process.js`); null for a handle that names none.
 */

/**
 * @param {ThreadInfoHost} host
 */
export function createThreadInfoFunctions(host){
    const { guest } = host;
    const { kernel, processors } = host;
    const BASIC = threadBasic.at(guest.pointerSize);
    const GROUP = groupAffinity.at(guest.pointerSize);
    // THREAD_NAME_INFORMATION is a UNICODE_STRING.
    const NAME = countedString.at(guest.pointerSize);
    const BLOCK = blockLayouts(guest.pointerSize).teb;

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
     * Guest memory in place, read before the guest runs again, or null where
     * any of it is not there.
     *
     * @param {number} address @param {number} length
     */
    const read = (address, length)=>{
        if ((address >>> 0) === 0)
        {
            return null;
        }
        try
        {
            return guestFields(guest, wholeAddress(address), length);
        }
        catch (e){
            void e;
            return null;
        }
    };

    /**
     * `put` at an address, where there is one and the program can write it: whether it was.
     *
     * @param {number} address @param {(at: number) => void} put
     */
    const written = (address, put)=>{
        const at = wholeAddress(address);
        if (!at)
        {
            return false;
        }
        try
        {
            put(at);
            return true;
        }
        catch (e){
            void e;
            return false;
        }
    };
    /** @param {number} address @param {number} value */
    const write = (address, value)=>written(address, at=>guest.set32(at, value));
    /** @param {number} address @param {number} value */
    const answerPointer = (address, value)=>written(address, at=>guest.setPtr(at, value));

    /** @param {any} thread */
    const ended = thread=>thread.state === 'terminated';

    /** @param {any} thread @param {number} offset @returns {number} */
    const tebDword = (thread, offset)=>{
        const bytes = thread.tebAddress ? read(thread.tebAddress + offset, 4) : null;
        return bytes?.getUint32(0, true) ?? 0;
    };

    /** @type {Map<number, number>} */
    const sizes = new Map([[THREAD_INFO.BASIC, BASIC.SIZE], [THREAD_INFO.TIMES, TIMES_SIZE],
        [THREAD_INFO.AM_I_LAST_THREAD, 4], [THREAD_INFO.PRIORITY_BOOST, 4],
        [THREAD_INFO.GROUP, GROUP.SIZE], [THREAD_INFO.HIDE_FROM_DEBUGGER, 1]]);

    /** All fields written after the complete destination was checked.
     * @param {any} thread @param {number} infoClass @param {number} at */
    const answer = (thread, infoClass, at)=>{
        switch (infoClass)
        {
            case THREAD_INFO.BASIC: {
                // Capture the process ID before any output can alias the TEB.
                const process = tebDword(thread, BLOCK.PROCESS_ID);
                const mask = processors.threadMask(thread);
                guest.fill(at, 0, BASIC.SIZE);
                guest.set32(at + BASIC.EXIT_STATUS,
                    ended(thread) ? thread.exitCode ?? 0 : STATUS_PENDING);
                guest.setPtr(at + BASIC.TEB, thread.tebAddress ?? 0);
                guest.setPtr(at + BASIC.PROCESS, process);
                guest.setPtr(at + BASIC.THREAD, thread.id);
                guest.setPtr(at + BASIC.AFFINITY, mask);
                guest.set32(at + BASIC.PRIORITY, NORMAL_BASE_PRIORITY + (thread.priority ?? 0));
                guest.set32(at + BASIC.BASE_PRIORITY, thread.priority ?? 0);
                break;
            }
            case THREAD_INFO.AM_I_LAST_THREAD:
                for (const other of kernel.threads('walk'))
                {
                    if (other !== thread && !ended(other))
                    {
                        guest.set32(at, 0);
                        return;
                    }
                }
                guest.set32(at, 1);
                break;
            case THREAD_INFO.PRIORITY_BOOST:
                guest.set32(at, thread.priorityBoostDisabled ? 1 : 0);
                break;
            case THREAD_INFO.HIDE_FROM_DEBUGGER:
                guest.set8(at, thread.hiddenFromDebugger ? 1 : 0);
                break;
            case THREAD_INFO.GROUP:
                guest.fill(at, 0, GROUP.SIZE);
                guest.setPtr(at + GROUP.MASK, processors.threadMask(thread));
                break;
        }
    };

    /**
     * THREAD_NAME_INFORMATION: the UNICODE_STRING and the name behind it, the
     * string's buffer pointing just past the structure as Windows points it.
     *
     * @param {any} thread @param {number} at @param {number} length @param {number} returned
     */
    const queryName = (thread, at, length, returned)=>{
        const name = String(thread.description ?? '');
        const needed = NAME.SIZE + name.length * 2;
        write(returned, needed);
        if (length < needed)
        {
            return STATUS_BUFFER_TOO_SMALL;
        }
        if (!at)
        {
            return STATUS_ACCESS_VIOLATION;
        }
        try
        {
            verifyGuestRange(guest, at, needed, 'write');
            guest.set16(at, name.length * 2);
            guest.set16(at + 2, name.length * 2);
            guest.setPtr(at + NAME.BUFFER, at + NAME.SIZE);
            guest.setText(at + NAME.SIZE, name, true, name.length, false);
            return STATUS_SUCCESS;
        }
        catch (e){
            void e;
            return STATUS_ACCESS_VIOLATION;
        }
    };

    /** @param {number[]} args */
    const query = ([handle, infoClass, at, length, returned])=>{
        // The limited right reads the classes anyone may read; the others
        // need THREAD_QUERY_INFORMATION - on this handle, whosever the thread.
        const granted = (handle >>> 0) === CURRENT_THREAD ? null
            : kernel.handles.access(handle >>> 0);
        const right = LIMITED_CLASSES.has(infoClass >>> 0)
            ? THREAD_QUERY_LIMITED_INFORMATION : THREAD_QUERY_INFORMATION;
        const thread = threadOf(handle);
        if (!thread)
        {
            // A thread of a child is asked where it runs: its block, its ids,
            // its times are the child's.
            const child = !allows(granted, right) ? null : host.onChildThread?.(handle,
                'NtQueryInformationThread', [infoClass >>> 0, { out: length >>> 0 },
                    length >>> 0, (returned >>> 0) === 0 ? 0 : { out: 4 }],
                [null, at >>> 0, null, (returned >>> 0) === 0 ? null : returned >>> 0]);
            return child ?? (granted !== null && !allows(granted, right)
                ? STATUS_ACCESS_DENIED : STATUS_INVALID_HANDLE);
        }
        if (!allows(granted, right))
        {
            return STATUS_ACCESS_DENIED;
        }
        if ((infoClass >>> 0) === THREAD_INFO.NAME)
        {
            return queryName(thread, at >>> 0, length >>> 0, returned >>> 0);
        }
        const size = sizes.get(infoClass >>> 0);
        if (size === undefined)
        {
            host.divergence?.('NtQueryInformationThread',
                `information class ${infoClass >>> 0} is not answered`);
            return STATUS_INVALID_INFO_CLASS;
        }

        if ((length >>> 0) !== size)
        {
            return STATUS_INFO_LENGTH_MISMATCH;
        }
        if ((at >>> 0) === 0)
        {
            return STATUS_ACCESS_VIOLATION;
        }
        try
        {
            verifyGuestRange(guest, wholeAddress(at), size, 'write');
            if ((infoClass >>> 0) === THREAD_INFO.TIMES)
            {
                host.threadTimes(handle, wholeAddress(at));
            }
            else
            {
                answer(thread, infoClass >>> 0, wholeAddress(at));
            }
        }
        catch (e){
            void e;
            return STATUS_ACCESS_VIOLATION;
        }
        write(returned, size);
        return STATUS_SUCCESS;
    };

    /**
     * The thread's affinity: a mask naming the process's processors, or 0 for
     * the process's own again. A thread moved off the processor it runs on
     * gives up its turn, as SetThreadAffinityMask's does.
     *
     * @param {any} thread @param {number} mask
     * @param {number} result  What the call answers, a moved caller included.
     */
    const setAffinity = (thread, mask, result)=>{
        if (mask === 0)
        {
            thread.affinityMask = undefined;
        }
        else
        {
            thread.affinityMask = mask;
        }
        const self = host.currentThread();
        const on = processors.processorOf(self);
        if (thread === self && (processors.threadMask(self) >>> on & 1) === 0)
        {
            kernel.block(self, 'NtSetInformationThread', {
                deadline: kernel.clock.virtualTime(),
                result,
            });
            return host.park();
        }
        return result;
    };

    /**
     * The mask a GROUP_AFFINITY at `at` asks for, or the status refusing it.
     * One group, and no every-processor shorthand here: a bit past the
     * machine's processors is refused rather than dropped.
     *
     * @param {number} at
     * @returns {{ mask: number } | { status: number }}
     */
    const groupMask = at=>{
        const bytes = read(at, GROUP.SIZE);
        if (!bytes)
        {
            return { status: STATUS_ACCESS_VIOLATION };
        }
        const mask = bytes.getUint32(0, true);
        return bytes.getUint16(GROUP.GROUP, true) !== 0 || (mask & ~processors.systemMask()) !== 0
            ? { status: STATUS_INVALID_PARAMETER }
            : { mask };
    };

    /** @param {number[]} args */
    const set = ([handle, infoClass, at, length])=>{
        const thread = threadOf(handle);
        if (!thread)
        {
            return STATUS_INVALID_HANDLE;
        }
        switch (infoClass >>> 0)
        {
            case THREAD_INFO.AFFINITY_MASK: {
                if ((length >>> 0) !== guest.pointerSize)
                {
                    return STATUS_INFO_LENGTH_MISMATCH;
                }
                const bytes = read(at, guest.pointerSize);
                if (!bytes)
                {
                    return STATUS_ACCESS_VIOLATION;
                }
                // Every bit set is every processor the process has; this is where
                // that is understood, beneath SetThreadAffinityMask.
                const asked = guest.u32(at);
                const wanted = processors.threadMaskFor(asked);
                return wanted === 0 ? STATUS_INVALID_PARAMETER
                    : setAffinity(thread, wanted, STATUS_SUCCESS);
            }
            case THREAD_INFO.GROUP: {
                if ((length >>> 0) !== GROUP.SIZE)
                {
                    return STATUS_INFO_LENGTH_MISMATCH;
                }
                const asked = groupMask(at);
                return 'status' in asked ? asked.status
                    : setAffinity(thread, asked.mask, STATUS_SUCCESS);
            }
            case THREAD_INFO.HIDE_FROM_DEBUGGER:
                // No debugger is told of this process's threads to hide one
                // from; the thread is marked, and says so when asked.
                if ((length >>> 0) !== 0)
                {
                    return STATUS_INFO_LENGTH_MISMATCH;
                }
                thread.hiddenFromDebugger = true;
                return STATUS_SUCCESS;
            case THREAD_INFO.NAME: {
                if ((length >>> 0) !== NAME.SIZE)
                {
                    return STATUS_INFO_LENGTH_MISMATCH;
                }
                const header = read(at, NAME.SIZE);
                if (!header)
                {
                    return STATUS_ACCESS_VIOLATION;
                }
                const bytes = header.getUint16(0, true) & ~1;
                const from = guest.ptr(wholeAddress(at) + NAME.BUFFER);
                if (bytes && !from)
                {
                    return STATUS_ACCESS_VIOLATION;
                }
                try
                {
                    thread.description = bytes ? guest.text(from, true, bytes, true) : '';
                }
                catch (e){
                    void e;
                    return STATUS_ACCESS_VIOLATION;
                }
                return STATUS_SUCCESS;
            }
            default:
                host.divergence?.('NtSetInformationThread',
                    `information class ${infoClass >>> 0} is not taken`);
                return STATUS_INVALID_INFO_CLASS;
        }
    };

    return {
        /**
         * The guarantee is what a stack overflow leaves the handler, kept
         * where Windows keeps it, in the thread block's GuaranteedStackBytes.
         * A size asked is rounded up to whole pages, and to at least a page
         * per four bytes of a pointer; the guarantee only grows; and the size
         * comes back as the guarantee it had (0 at first, and 0 asks only
         * that). One as large as the stack's whole reservation is refused
         * with ERROR_INVALID_PARAMETER, the size still answered. A thread's
         * stack here is committed whole, so nothing more is reserved for it.
         */
        SetThreadStackGuarantee: {
            sig: 'BOOL SetThreadStackGuarantee(PULONG StackSizeInBytes)',
            /** @param {number[]} args */
            handler: ([pointer])=>{
                const thread = host.currentThread();
                const fields = BLOCK;
                const teb = thread?.tebAddress ?? 0;
                const asked = guest.u32(wholeAddress(pointer));
                const had = teb === 0 ? 0 : tebDword(thread, fields.GUARANTEED_STACK_BYTES);
                guest.set32(wholeAddress(pointer), had);
                const pointerBytes = host.pointerSize === 8 ? 8 : 4;
                const reserved = teb === 0 ? 0 : tebDword(thread, fields.STACK_BASE)
                    - tebDword(thread, fields.DEALLOCATION_STACK);
                if (asked >= reserved && asked !== 0)
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const pages = Math.max(Math.ceil(asked / PAGE) * PAGE, PAGE * pointerBytes / 4);
                if (asked !== 0 && pages > had)
                {
                    guest.set32(teb + fields.GUARANTEED_STACK_BYTES, pages);
                }
                return 1;
            },
        },

        /**
         * The previous affinity is read first and written only once the new
         * one is taken; a mask of 0 is the process's affinity again.
         */
        SetThreadGroupAffinity: {
            sig: 'BOOL SetThreadGroupAffinity(HANDLE hThread, '
                + 'const GROUP_AFFINITY *GroupAffinity, PGROUP_AFFINITY PreviousGroupAffinity)',
            /** @param {number[]} args */
            handler: ([handle, wanted, previous])=>{
                const thread = threadOf(handle);
                if (!thread)
                {
                    host.setLastError?.(ERROR_INVALID_HANDLE);
                    return 0;
                }
                const asked = groupMask(wanted);
                if ('status' in asked)
                {
                    host.setLastError?.(errorOf(asked.status));
                    return 0;
                }
                const at = wholeAddress(previous);
                if (at)
                {
                    try
                    {
                        verifyGuestRange(guest, at, GROUP.SIZE, 'write');
                        answer(thread, THREAD_INFO.GROUP, at);
                    }
                    catch (e){
                        void e;
                        host.setLastError?.(ERROR_NOACCESS);
                        return 0;
                    }
                }
                return setAffinity(thread, asked.mask, 1);
            },
        },

        /**
         * The description in a block LocalFree releases, empty for a thread
         * never given one. The name an exception-raising debugger convention
         * gives a thread is not this.
         */
        GetThreadDescription: {
            sig: 'HRESULT GetThreadDescription(HANDLE hThread, PWSTR *ppszThreadDescription)',
            /** @param {number[]} args */
            handler: ([handle, out])=>{
                const thread = threadOf(handle);
                if (!thread)
                {
                    answerPointer(out, 0);
                    return hresultFromNt(STATUS_INVALID_HANDLE);
                }
                const name = String(thread.description ?? '');
                const block = host.allocate((name.length + 1) * 2);
                if (block === 0 || !written(block, at=>guest.writeWide(at, name))
                    || !answerPointer(out, block))
                {
                    return hresultFromNt(STATUS_ACCESS_VIOLATION);
                }
                return hresultFromNt(STATUS_SUCCESS);
            },
        },

        /** NULL is the empty description. */
        SetThreadDescription: {
            sig: 'HRESULT SetThreadDescription(HANDLE hThread, PCWSTR lpThreadDescription)',
            /** @param {number[]} args */
            handler: ([handle, text])=>{
                const thread = threadOf(handle);
                if (!thread)
                {
                    return hresultFromNt(STATUS_INVALID_HANDLE);
                }
                let name = '';
                for (let at = wholeAddress(text); at !== 0; at += 2)
                {
                    const unit = read(at, 2);
                    if (!unit)
                    {
                        return hresultFromNt(STATUS_ACCESS_VIOLATION);
                    }
                    const code = unit.getUint16(0, true);
                    if (code === 0)
                    {
                        break;
                    }
                    name += String.fromCharCode(code);
                }
                thread.description = name;
                return hresultFromNt(STATUS_SUCCESS);
            },
            natives: {
                NtQueryInformationThread: {
                    sig: 'NTSTATUS NtQueryInformationThread(HANDLE, '
                        + 'THREADINFOCLASS, PVOID, ULONG, PULONG)',
                    handler: query,
                },
                NtSetInformationThread: {
                    sig: 'NTSTATUS NtSetInformationThread(HANDLE, '
                        + 'THREADINFOCLASS, PVOID, ULONG)',
                    handler: set,
                },
            },
        },
    };
}
