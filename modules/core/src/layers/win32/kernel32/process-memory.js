/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Reading and writing a process's memory: NtReadVirtualMemory and
 * NtWriteVirtualMemory, and kernel32's ReadProcessMemory and
 * WriteProcessMemory over them, on this process or a child where it runs
 * (`cross-process.js`). One copy serves all four, and it goes through the
 * pages' protection as VirtualQuery answers it on both sides: a page that is
 * not committed, PAGE_NOACCESS or a guard page cannot be read, and only a
 * writable or copy-on-write page can be written.
 *
 * A copy goes as far as the first page that refuses it and says how much
 * (STATUS_PARTIAL_COPY), except that a write whose source cannot all be read
 * writes nothing: the source is taken whole first. WriteProcessMemory is
 * the native write with what kernel32 adds around it: memory that is only
 * executable is made writable for the write and put back, so a patcher
 * writes over code, while read-only or inaccessible memory is refused with
 * ERROR_NOACCESS and the count left as it was.
 */

import { verifyGuestRange } from '../../../system/port.js';
import { PROCESS_VM_OPERATION, PROCESS_VM_READ, PROCESS_VM_WRITE }
    from './process-target.js';
import { VIRTUAL_READ, VIRTUAL_WRITE, askChild } from './cross-process.js';
import { sizeOf, wholeAddress } from '../common/pointers.js';
import { afterWait } from '../after-wait.js';

const STATUS_SUCCESS = 0;
const STATUS_PARTIAL_COPY = 0x8000000d;
const STATUS_ACCESS_VIOLATION = 0xc0000005;
const STATUS_INVALID_HANDLE = 0xc0000008;
const STATUS_ACCESS_DENIED = 0xc0000022;

const ERROR_SUCCESS = 0;
const ERROR_ACCESS_DENIED = 5;
const ERROR_INVALID_HANDLE = 6;
const ERROR_PARTIAL_COPY = 299;
const ERROR_NOACCESS = 998;

const PAGE_SIZE = 0x1000;
const MEM_COMMIT = 0x1000;
const PAGE_NOACCESS = 0x01;
const PAGE_READONLY = 0x02;
const PAGE_GUARD = 0x100;
/** Only PAGE_READWRITE and PAGE_EXECUTE_READWRITE need no private copy. */
const DIRECT = 0x04 | 0x40;
const WRITABLE = DIRECT | 0x08 | 0x80;

/**
 * The native pair on kernel32's table for ntdll, which exports them: each
 * answers an NTSTATUS, now or once the child has. Carried under a symbol, so
 * no export is made of it.
 */
export const VIRTUAL_MEMORY = Symbol('virtual memory');

/**
 * What a page is and the run of pages like it from there, written into the asker's array
 * (`PageRun`), which it keeps: asked at every transfer of a file, an object a time was garbage.
 *
 * @typedef {(address: number, until: number, into: Float64Array) => void} PageState
 *     until: past where the run need not be told
 */

/** Where `PageState` writes: the pages' state, their protection, and where the run ends. */
export const PageRun = Object.freeze({ STATE: 0, PROTECT: 1, END: 2 });
/** The array an asker keeps for it. */
export const createPageRun = ()=>new Float64Array(Object.keys(PageRun).length);

/** This file's own, for one question at a time. */
const pageRun = createPageRun();

/**
 * How many bytes from `address`, up to `length`, a copy may read - or, with
 * `write`, write - before a page refuses it, as VirtualQuery answers the
 * pages (`end`: where the run of pages with the same answer stops).
 *
 * @param {PageState} pageState
 * @param {number} address @param {number} length
 * @param {boolean | 'direct'} write  A direct write cannot take a copy-on-write fault.
 */
export function accessibleSpan(pageState, address, length, write){
    const end = address + length;
    let at = address;
    while (at < end)
    {
        const page = at - at % PAGE_SIZE;
        try
        {
            pageState(page, end, pageRun);
        }
        catch (e){
            // Past the address space: nothing there to copy.
            void e;
            break;
        }
        const protect = pageRun[PageRun.PROTECT];
        const base = protect & 0xff;
        if (pageRun[PageRun.STATE] !== MEM_COMMIT || (protect & PAGE_GUARD) !== 0 || base === 0
            || base === PAGE_NOACCESS
            || write && (protect & (write === 'direct' ? DIRECT : WRITABLE)) === 0)
        {
            break;
        }
        at = Math.max(page + PAGE_SIZE, pageRun[PageRun.END]);
    }
    return Math.min(at, end) - address;
}

/** Whether the page at `address`, where a span stopped, is a guard page.
 * @param {PageState} pageState @param {number} address */
export function isGuard(pageState, address){
    try
    {
        pageState(address - address % PAGE_SIZE, address, pageRun);
        return (pageRun[PageRun.PROTECT] & PAGE_GUARD) !== 0;
    }
    catch {
        // Past the address space.
        return false;
    }
}

/**
 * @typedef {Object} ProcessMemoryHost
 * @property {() => any} [callerThread]  With `answering`, the bridge's: `afterWait`'s.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {import('../common/guest.js').Guest} guest
 * @property {(address: number, source: number, length: number) => boolean} [patchMemory]  A write
 *           through the memory layer's own protection (`writeThroughProtection`).
 * @property {number} [pointerSize]  8 in a 64-bit process, whose counts are eight bytes
 * @property {PageState} pageState  VirtualQuery's answer for a page (heap.js PAGE_STATE).
 * @property {(handle: number, right: number) => import('./process-target.js').ProcessTarget}
 *     processTarget
 * @property {(code: number) => void} setLastError
 * @property {import('./cross-process.js').AskHost['askChild']} [askChild]
 * @property {() => any} [currentThread]
 * @property {(thread: any, code: number) => void} [setLastErrorFor]
 */

/**
 * @param {ProcessMemoryHost} host
 */
export function createProcessMemory(host){
    const andThen = afterWait(host);
    const { guest } = host;
    /**
     * A count out: a SIZE_T, eight bytes in a 64-bit process. Written as a
     * dword there, its upper half stayed whatever the caller's variable held
     * and a reader comparing the count with what it asked saw no read at all.
     *
     * @param {number} address @param {number} value
     */
    const writeCount = (address, value)=>{
        if (address !== 0)
        {
            guest.setPtr(address, value);
        }
    };

    /** @param {number} address @param {number} length @returns {Uint8Array} */
    const readable = (address, length)=>{
        const span = length === 0 ? 0 : accessibleSpan(host.pageState, address, length, false);
        try
        {
            return span === 0 ? new Uint8Array(0) : guest.snapshot(address, span);
        }
        catch (e){
            void e;
            return new Uint8Array(0);
        }
    };

    /**
     * Check the source before the destination's permissions can change. One
     * checked guest move then handles overlaps in either direction.
     * @param {number} to @param {number} from @param {number} length
     */
    const moveHere = (to, from, length)=>{
        if (!host.patchMemory)
        {
            guest.copy(to, from, length, true);
            return true;
        }
        verifyGuestRange(guest, from, length);
        return host.patchMemory(to, from, length);
    };

    /**
     * The read in this process: from `base` into `buffer`, as far as both
     * sides' pages allow, the count written to `read`.
     *
     * @param {number} base @param {number} buffer @param {number} count @param {number} read
     */
    const readHere = (base, buffer, count, read)=>{
        // One memory, so a move within it (memmove), with no copy of the bytes.
        const span = count === 0 ? 0 : accessibleSpan(host.pageState, base, count, false);
        let room = span === 0 ? 0 : accessibleSpan(host.pageState, buffer, span, true);
        try
        {
            if (room > 0)
            {
                guest.copy(buffer, base, room);
            }
        }
        catch (e){
            // Memory the page states call readable but the machine has not mapped:
            // nothing read, as a read that faults.
            void e;
            room = 0;
        }
        writeCount(read, room);
        return room === count ? STATUS_SUCCESS : STATUS_PARTIAL_COPY;
    };

    /**
     * The write in this process: `have` bytes of `count` were readable where
     * they came from. `lift` is WriteProcessMemory's: memory only executable
     * is written through its protection, read-only or none refused
     * (STATUS_ACCESS_VIOLATION) before anything is counted.
     *
     * @param {number} base @param {number} buffer @param {number} have
     * @param {number} count @param {number} lift @param {number} written
     */
    const writeHere = (base, buffer, have, count, lift, written)=>{
        if (count === 0)
        {
            writeCount(written, 0);
            return STATUS_SUCCESS;
        }
        host.pageState(base - base % PAGE_SIZE, base, pageRun);
        const state = pageRun[PageRun.STATE];
        const protect = pageRun[PageRun.PROTECT];
        const kind = protect & 0xff;
        const open = state === MEM_COMMIT && (protect & WRITABLE) !== 0;
        if (lift && (state !== MEM_COMMIT || kind === PAGE_NOACCESS || kind === PAGE_READONLY))
        {
            return STATUS_ACCESS_VIOLATION;
        }
        if (have < count)
        {
            writeCount(written, 0);
            return STATUS_PARTIAL_COPY;
        }
        // Up to the first page that cannot be written, unless the first page
        // is code WriteProcessMemory makes writable for the write.
        const room = lift && !open ? count : accessibleSpan(host.pageState, base, count, true);
        if (room > 0 && !moveHere(base, buffer, room))
        {
            writeCount(written, 0);
            return STATUS_PARTIAL_COPY;
        }
        if (room < count)
        {
            writeCount(written, room);
            return STATUS_PARTIAL_COPY;
        }
        writeCount(written, count);
        return STATUS_SUCCESS;
    };

    /** @param {number} error */
    const statusOf = error=>(error === ERROR_INVALID_HANDLE ? STATUS_INVALID_HANDLE
        : STATUS_ACCESS_DENIED);

    /**
     * A copy on the process a handle names: here, or the call made in the
     * child where it runs and its answer taken by `then`. A child that
     * cannot be asked, or that answered no count, is refused.
     *
     * @param {number} handle @param {number} right
     * @param {() => number} here
     * @param {import('./cross-process.js').CrossCall} call
     * @param {(answer: import('./cross-process.js').CrossAnswer) => number} then
     * @returns {number | Promise<number>}
     */
    const onTarget = (handle, right, here, call, then)=>{
        const target = host.processTarget(handle, right);
        if ('error' in target)
        {
            return statusOf(target.error);
        }
        if ('here' in target)
        {
            return here();
        }
        const asked = host.currentThread && host.setLastErrorFor ? askChild({
            askChild: host.askChild, guest,
            currentThread: host.currentThread, setLastErrorFor: host.setLastErrorFor,
        }, target.child, call, [], answer=>(answer.outs.at(-1) ? then(answer)
            : STATUS_ACCESS_DENIED)) : null;
        return asked ?? STATUS_ACCESS_DENIED;
    };

    /** Room for the SIZE_T a child of either width counts in, zero past a 32-bit one's. */
    const COUNT_BYTES = 8;
    /** @param {Uint8Array | null} bytes */
    const countIn = bytes=>Number(new DataView(/** @type {Uint8Array} */ (bytes).slice().buffer)
        .getBigUint64(0, true));

    /**
     * NtReadVirtualMemory's work.
     *
     * @param {number[]} args
     */
    const nativeRead = ([handle, base, buffer, size, read])=>{
        const count = sizeOf(size);
        const to = wholeAddress(buffer);
        // No more is asked of a child than the caller has room for.
        const room = count === 0 ? 0 : accessibleSpan(host.pageState, to, count, true);
        return onTarget(handle, PROCESS_VM_READ, ()=>readHere(wholeAddress(base), to, count,
            wholeAddress(read)),
        { call: VIRTUAL_READ, args: [wholeAddress(base), { out: room }, room,
            { out: COUNT_BYTES }] },
        answer=>{
            const got = countIn(answer.outs[3]);
            if (got > 0)
            {
                guest.setBytes(to, /** @type {Uint8Array} */ (answer.outs[1])
                    .subarray(0, got));
            }
            writeCount(wholeAddress(read), got);
            return got === count ? STATUS_SUCCESS : STATUS_PARTIAL_COPY;
        });
    };

    /**
     * The write on a target: the caller's bytes as far as they can be read,
     * sent whole.
     *
     * @param {number[]} args @param {number} lift
     */
    const write = ([handle, base, buffer, size, written], lift)=>{
        const count = sizeOf(size);
        const bytes = readable(wholeAddress(buffer), count);
        return onTarget(handle, lift ? PROCESS_VM_WRITE | PROCESS_VM_OPERATION : PROCESS_VM_WRITE,
            ()=>writeHere(wholeAddress(base), wholeAddress(buffer), bytes.length, count, lift,
                wholeAddress(written)),
            { call: VIRTUAL_WRITE, args: [wholeAddress(base), { in: bytes }, bytes.length, count,
                lift, { out: COUNT_BYTES }] },
            answer=>{
                const status = answer.result >>> 0;
                if (status !== STATUS_ACCESS_VIOLATION)
                {
                    writeCount(wholeAddress(written), countIn(answer.outs[5]));
                }
                return status;
            });
    };

    /**
     * A kernel32 call's answer made of the native's status: TRUE, or FALSE
     * with the error the status is, set on the calling thread whenever the
     * answer comes.
     *
     * @param {number | Promise<number>} status
     */
    const asBool = status=>{
        const thread = host.currentThread?.();
        /** @param {number} value */
        const settle = value=>{
            const code = value === STATUS_SUCCESS ? ERROR_SUCCESS
                : value === STATUS_PARTIAL_COPY ? ERROR_PARTIAL_COPY
                    : value === STATUS_ACCESS_VIOLATION ? ERROR_NOACCESS
                        : value === STATUS_INVALID_HANDLE ? ERROR_INVALID_HANDLE
                            : ERROR_ACCESS_DENIED;
            if (code !== ERROR_SUCCESS)
            {
                if (thread && host.setLastErrorFor && typeof status !== 'number')
                {
                    host.setLastErrorFor(thread, code);
                }
                else
                {
                    host.setLastError(code);
                }
            }
            return code === ERROR_SUCCESS ? 1 : 0;
        };
        return andThen(status, value=>settle(value >>> 0));
    };

    return {
        /**
         * The native read; the count it got is written whether or not all of
         * it came (ERROR_PARTIAL_COPY), as a crash handler walking a stack
         * through here needs.
         */
        ReadProcessMemory: {
            wholeSizes: true,
            sig: 'BOOL ReadProcessMemory(HANDLE hProcess, LPCVOID lpBaseAddress, '
                + 'LPVOID lpBuffer, SIZE_T nSize, SIZE_T *lpNumberOfBytesRead)',
            /** @param {number[]} args */
            handler: args=>{
                // Told 0 before anything is tried: a refused handle leaves it
                // so (Wine's process.c test_process_security_attributes).
                writeCount(wholeAddress(args[4]), 0);
                return asBool(nativeRead(args));
            },
        },

        WriteProcessMemory: {
            wholeSizes: true,
            sig: 'BOOL WriteProcessMemory(HANDLE hProcess, LPVOID lpBaseAddress, '
                + 'LPCVOID lpBuffer, SIZE_T nSize, SIZE_T *lpNumberOfBytesWritten)',
            /** @param {number[]} args */
            handler: args=>asBool(write(args, 1)),
        },

        [VIRTUAL_MEMORY]: {
            /** @param {number[]} args */
            read: args=>nativeRead(args),
            /** @param {number[]} args */
            write: args=>write(args, 0),
            /**
             * The calls a parent makes in this process (`VIRTUAL_READ`,
             * `VIRTUAL_WRITE`), over its own pages, the buffers in its scratch.
             */
            served: {
                [VIRTUAL_READ]: {
                    /** @param {number[]} args */
                    handler: ([base, buffer, count, read])=>readHere(wholeAddress(base),
                        wholeAddress(buffer), sizeOf(count), wholeAddress(read)),
                },
                [VIRTUAL_WRITE]: {
                    /** @param {number[]} args */
                    handler: ([base, buffer, have, count, lift, written])=>writeHere(
                        wholeAddress(base), wholeAddress(buffer), have >>> 0, sizeOf(count), lift,
                        wholeAddress(written)),
                },
            },
        },
    };
}
