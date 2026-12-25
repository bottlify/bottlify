/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fibers: threads of execution a program schedules itself, inside one thread.
 *
 * A fiber is a stack and the registers a call preserves. SwitchToFiber is a
 * call that returns on another stack: it keeps where the calling fiber will
 * resume -- the stack as the call's return leaves it, the return address and
 * the registers a call preserves, which on x64 are eight general ones and XMM6
 * to XMM15 -- and takes up where the other one left off. Nothing is scheduled;
 * the thread stays the thread, its handle and id unchanged.
 *
 * What the thread block says follows the fiber, as on Windows: the head of
 * the exception handler chain, the stack's bounds, its fibre-local values
 * (fls.js), its own stack of activation contexts - a made fiber starts with
 * none active - and FiberData, which is the fiber itself -- GetCurrentFiber
 * reads it, and GetFiberData the first word of what it points at, the
 * parameter the fiber was made with. A thread that runs no fiber has 0x1e00
 * there and HasFiberData clear in SameTebFlags; converting it sets the flag,
 * and converting it back clears both. The kernel's own
 * idea of the thread's stack follows too: a callback the host makes on the
 * thread is laid on the stack it is running on, and the bridge refuses one
 * outside the bounds it knows.
 *
 * A fiber made here gets a stack from the pool threads' stacks come from, so
 * the translator knows it for one. Its start routine is entered as a thread's
 * is, its parameter above the return address or in RCX, and a routine that returns ends
 * the thread, as Windows' does.
 */

import { HAS_FIBER_DATA, blockLayouts } from './teb.js';
import { wholeAddress } from '../common/pointers.js';

/**
 * A fiber's record at a pointer's width: its words, a pointer each. The first
 * is the program's: GetFiberData reads it. `registers` go by the names the
 * processor has them by, the parameter's among them on x64, then its XMM ones.
 */
const layoutOf = (/** @type {4 | 8} */ pointer)=>{
    const registers = pointer === 8
        ? ['rbx', 'rbp', 'rsi', 'rdi', 'r12', 'r13', 'r14', 'r15', 'rcx']
        : ['ebx', 'esi', 'edi', 'ebp'];
    const REGISTERS = 8 * pointer;
    const XMM = REGISTERS + registers.length * pointer;
    const xmm = pointer === 8 ? [6, 7, 8, 9, 10, 11, 12, 13, 14, 15] : [];
    return Object.freeze({ DATA: 0, EXCEPTION_LIST: pointer, STACK_BASE: 2 * pointer,
        STACK_LIMIT: 3 * pointer, STACK: 4 * pointer, NEXT: 5 * pointer, FLS: 6 * pointer,
        ACTIVATION_STACK: 7 * pointer, REGISTERS, XMM, SIZE: XMM + xmm.length * 16,
        registers, xmm, stack: pointer === 8 ? 'rsp' : 'esp',
        next: pointer === 8 ? 'rip' : 'eip' });
};

/** A handler chain with nothing on it. */
const CHAIN_END = 0xffffffff;
/** What of the thread block goes with a fiber, by its name in the block and in the record. */
const FOLLOWS = /** @type {const} */ ([['EXCEPTION_LIST', 'EXCEPTION_LIST'],
    ['STACK_BASE', 'STACK_BASE'], ['STACK_LIMIT', 'STACK_LIMIT'], ['FLS_SLOTS', 'FLS'],
    ['ACTIVATION_STACK', 'ACTIVATION_STACK']]);
const ERROR_INVALID_PARAMETER = 87;
const ERROR_ALREADY_FIBER = 1280;
const ERROR_ALREADY_THREAD = 1281;
const ERROR_NOT_ENOUGH_MEMORY = 8;

/**
 * @typedef {Object} FiberHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(name: string) => number | bigint} register  one of the running thread's, whole
 * @property {(name: string, value: number | bigint) => void} setRegister
 * @property {(index: number) => ArrayLike<number>} [readXmm]  its four dwords, in a 64-bit process
 * @property {(index: number, words: Uint32Array) => void} [writeXmm]
 * @property {() => any} currentThread
 * @property {() => number} teb
 * @property {(bytes: number) => number} allocate
 * @property {(address: number) => void} free
 * @property {(asked: { commit?: number, reserve?: number }) =>
 *     { base: number, top: number } | null} allocateStack
 *     A stack from the threads' pool, made known to the translator.
 * @property {(low: number, high: number) => void} nameStack  The running thread is on this
 *     stack from here: the translator tests what esp reaches off it.
 * @property {(stack: { base: number, top: number }) => void} releaseStack
 * @property {() => number} threadReturn  Where a start routine returns to: it ends the thread.
 * @property {(code: number) => any} exitThread
 * @property {(code: number) => void} setLastError
 * @property {{ release: (block: number) => Promise<void> }} [storage]
 *     Fibre-local storage (fls.js): a deleted fiber's block is let go through it.
 */

/**
 * @param {FiberHost} host
 */
export function createFiberFunctions(host){
    const { guest } = host;
    const long = guest.pointerSize === 8;
    const FIBER = layoutOf(guest.pointerSize);
    const { teb: TEB } = blockLayouts(guest.pointerSize);
    /** The stacks of the fibers made here, by fiber. @type {Map<number, { base: number, top: number }>} */
    const stacks = new Map();
    /** The fiber each thread was converted into, by thread. @type {Map<any, number>} */
    const converted = new Map();
    /**
     * The bounds the kernel keeps for each fiber's stack: a made one's from
     * its stack, a converted thread's as the kernel had them.
     *
     * @type {Map<number, { stackBase: number, stackLimit: number }>}
     */
    const bounds = new Map();

    /** @param {number} parameter @returns {number} the record, or 0 */
    const record = parameter=>{
        const fiber = wholeAddress(host.allocate(FIBER.SIZE));
        if (fiber !== 0)
        {
            for (let at = 0; at < FIBER.SIZE; at += 4)
            {
                guest.set32(fiber + at, 0);
            }
            guest.setPtr(fiber + FIBER.DATA, parameter);
        }
        return fiber;
    };

    /** SameTebFlags is a WORD at an odd word: read and written in its dword. */
    const FLAGS_DWORD = TEB.SAME_TEB_FLAGS & ~3;
    const FLAGS_SHIFT = (TEB.SAME_TEB_FLAGS & 3) * 8;
    /** @param {number} teb */
    const runsFibers = teb=>
        ((guest.u32(teb + FLAGS_DWORD) >>> FLAGS_SHIFT) & HAS_FIBER_DATA) !== 0;
    /** @param {number} teb @param {boolean} on */
    const setRunsFibers = (teb, on)=>{
        const flags = guest.u32(teb + FLAGS_DWORD) >>> 0;
        const bit = HAS_FIBER_DATA << FLAGS_SHIFT;
        guest.set32(teb + FLAGS_DWORD, (on ? flags | bit : flags & ~bit) >>> 0);
    };

    /** The thread's current fiber, or 0 when it is not running one. */
    const current = ()=>{
        const teb = host.teb() >>> 0;
        return teb === 0 || !runsFibers(teb) ? 0 : guest.ptr(teb + TEB.FIBER_DATA);
    };

    /**
     * @param {number} parameter @returns {number}
     */
    const convert = parameter=>{
        const thread = host.currentThread();
        if (converted.has(thread))
        {
            host.setLastError(ERROR_ALREADY_FIBER);
            return 0;
        }
        const fiber = record(parameter);
        if (fiber === 0)
        {
            host.setLastError(ERROR_NOT_ENOUGH_MEMORY);
            return 0;
        }
        converted.set(thread, fiber);
        if (thread?.stackBase !== undefined && thread.stackLimit !== undefined)
        {
            bounds.set(fiber, { stackBase: thread.stackBase, stackLimit: thread.stackLimit });
        }
        const teb = host.teb() >>> 0;
        guest.setPtr(teb + TEB.FIBER_DATA, fiber);
        setRunsFibers(teb, true);
        return fiber;
    };

    /**
     * @param {number} commit @param {number} reserve
     * @param {number} start @param {number} parameter
     * @returns {number}
     */
    const create = (commit, reserve, start, parameter)=>{
        if (start === 0)
        {
            host.setLastError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        const stack = host.allocateStack({ commit, reserve });
        const fiber = stack ? record(parameter) : 0;
        if (!stack || fiber === 0)
        {
            if (stack)
            {
                host.releaseStack(stack);
            }
            host.setLastError(ERROR_NOT_ENOUGH_MEMORY);
            return 0;
        }
        stacks.set(fiber, stack);
        bounds.set(fiber, { stackBase: stack.top, stackLimit: stack.base });
        // The start routine's frame, as a thread's: its return address, then
        // its parameter, with headroom above so neither is on the edge; on x64
        // the four home slots, the stack eight past a multiple of sixteen.
        const at = stack.top - (long ? 0x38 : 16);
        guest.setPtr(at, host.threadReturn());
        guest.setPtr(long ? fiber + FIBER.REGISTERS + FIBER.registers.indexOf('rcx') * 8 : at + 4,
            parameter);
        guest.setPtr(fiber + FIBER.EXCEPTION_LIST, long ? 0 : CHAIN_END);
        guest.setPtr(fiber + FIBER.STACK_BASE, stack.top);
        guest.setPtr(fiber + FIBER.STACK_LIMIT, stack.base);
        guest.setPtr(fiber + FIBER.STACK, at);
        guest.setPtr(fiber + FIBER.NEXT, start);
        return fiber;
    };

    /** The registers a call preserves, into a fiber's record. @param {number} fiber */
    const keepRegisters = fiber=>{
        FIBER.registers.forEach((name, index)=>{
            const at = fiber + FIBER.REGISTERS + index * guest.pointerSize;
            const value = host.register(name);
            typeof value === 'bigint' ? guest.set64(at, value) : guest.set32(at, value);
        });
        FIBER.xmm.forEach((register, index)=>void guest.set32s(fiber + FIBER.XMM + index * 16,
            /** @type {NonNullable<FiberHost['readXmm']>} */ (host.readXmm)(register)));
    };
    /** And out of it, with where the fiber goes on. @param {number} fiber */
    const takeRegisters = fiber=>{
        const word = long ? guest.u64 : guest.u32;
        FIBER.registers.forEach((name, index)=>host.setRegister(name,
            word(fiber + FIBER.REGISTERS + index * guest.pointerSize)));
        FIBER.xmm.forEach((register, index)=>{
            const words = new Uint32Array(4);
            words.forEach((_, at)=>{
                words[at] = guest.u32(fiber + FIBER.XMM + index * 16 + at * 4);
            });
            host.writeXmm?.(register, words);
        });
        host.setRegister(FIBER.stack, word(fiber + FIBER.STACK));
        host.setRegister(FIBER.next, word(fiber + FIBER.NEXT));
    };

    return {
        ConvertThreadToFiber: {
            sig: 'LPVOID ConvertThreadToFiber(LPVOID lpParameter)',
            /** @param {number[]} args */
            handler: ([parameter])=>convert(parameter),
        },

        ConvertThreadToFiberEx: {
            sig: 'LPVOID ConvertThreadToFiberEx(LPVOID lpParameter, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([parameter])=>convert(parameter),
        },

        ConvertFiberToThread: {
            sig: 'BOOL ConvertFiberToThread(void)',
            handler: ()=>{
                const thread = host.currentThread();
                const fiber = converted.get(thread);
                if (fiber === undefined)
                {
                    host.setLastError(ERROR_ALREADY_THREAD);
                    return 0;
                }
                converted.delete(thread);
                bounds.delete(fiber);
                const teb = host.teb() >>> 0;
                guest.setPtr(teb + TEB.FIBER_DATA, 0);
                setRunsFibers(teb, false);
                host.free(fiber);
                return 1;
            },
        },

        CreateFiber: {
            sig: 'LPVOID CreateFiber(SIZE_T dwStackSize, LPFIBER_START_ROUTINE lpStartAddress, '
                + 'LPVOID lpParameter)',
            /** @param {number[]} args */
            handler: ([size, start, parameter])=>create(size >>> 0, 0, wholeAddress(start),
                parameter),
        },

        /**
         * FIBER_FLAG_FLOAT_SWITCH asks for the floating-point state to be
         * switched too; it is not (ponytail: the x87 state and MXCSR stay the thread's,
         * switch them in SwitchToFiber when a program is seen to rely on it).
         */
        CreateFiberEx: {
            sig: 'LPVOID CreateFiberEx(SIZE_T dwStackCommitSize, SIZE_T dwStackReserveSize, '
                + 'DWORD dwFlags, LPFIBER_START_ROUTINE lpStartAddress, LPVOID lpParameter)',
            /** @param {number[]} args */
            handler: ([commit, reserve, , start, parameter])=>
                create(commit >>> 0, reserve >>> 0, wholeAddress(start), parameter),
        },

        /**
         * The running fiber's own deletion
         * ends the thread. Its fibre-local values are called back first, on
         * the calling thread.
         */
        DeleteFiber: {
            sig: 'VOID DeleteFiber(LPVOID lpFiber)',
            /** @param {number[]} args */
            handler: ([fiber])=>{
                const at = wholeAddress(fiber);
                if (at !== 0 && at === current())
                {
                    return host.exitThread(1);
                }
                const gone = ()=>{
                    const stack = stacks.get(at);
                    if (stack)
                    {
                        stacks.delete(at);
                        host.releaseStack(stack);
                    }
                    bounds.delete(at);
                    if (at !== 0)
                    {
                        host.free(at);
                    }
                    return 0;
                };
                const block = at === 0 ? 0 : guest.ptr(at + FIBER.FLS);
                return block !== 0 && host.storage
                    ? host.storage.release(block).then(gone) : gone();
            },
        },

        IsThreadAFiber: {
            sig: 'BOOL IsThreadAFiber(void)',
            handler: ()=>(current() !== 0 ? 1 : 0),
        },

        SwitchToFiber: {
            sig: 'VOID SwitchToFiber(LPVOID lpFiber)',
            /**
             * @param {number[]} args
             * @param {{ restingStack: number, hostReturn: number }} [frame]
             */
            handler: ([target], frame)=>{
                const to = wholeAddress(target);
                const teb = host.teb() >>> 0;
                const from = current();
                if (to === 0 || teb === 0 || !frame)
                {
                    return 0;
                }
                const thread = host.currentThread();
                if (from !== 0)
                {
                    // Where the caller resumes: the stack as the call's own
                    // return leaves it, and the instruction after the call.
                    keepRegisters(from);
                    guest.setPtr(from + FIBER.STACK, frame.restingStack);
                    guest.setPtr(from + FIBER.NEXT, frame.hostReturn);
                    for (const [block, field] of FOLLOWS)
                    {
                        guest.setPtr(from + FIBER[field], guest.ptr(teb + TEB[block]));
                    }
                }
                for (const [block, field] of FOLLOWS)
                {
                    guest.setPtr(teb + TEB[block], guest.ptr(to + FIBER[field]));
                }
                // A fiber's stack is committed whole, its reservation from its limit.
                guest.setPtr(teb + TEB.DEALLOCATION_STACK, guest.ptr(to + FIBER.STACK_LIMIT));
                guest.setPtr(teb + TEB.FIBER_DATA, to);
                const kept = bounds.get(to);
                if (thread && kept)
                {
                    thread.stackBase = kept.stackBase;
                    thread.stackLimit = kept.stackLimit;
                    host.nameStack(kept.stackLimit, kept.stackBase);
                }
                takeRegisters(to);
                return 0;
            },
        },
    };
}
