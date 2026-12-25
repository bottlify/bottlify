/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The runtime's threads: _beginthread and _beginthreadex, and the two ways a
 * thread they started ends.
 *
 * Both make the same thread CreateThread makes, through the same kernel
 * path, because that is what the real runtime does underneath; what differs
 * is the shape of the routine and who owns the handle. A `_beginthreadex`
 * routine is stdcall and returns the exit code, and its handle is the
 * caller's to close, as CreateThread's is. A `_beginthread` routine is cdecl
 * and returns nothing, and its handle is the runtime's: the thread starts in
 * the runtime's own start routine, which calls the program's and then
 * `_endthread`, and `_endthread` closes the handle of a thread `_beginthread`
 * made. A thread that ends by ExitThread or `_endthreadex` instead keeps its
 * handle open, as on Windows, where the caller may wait on it and close it.
 *
 * The universal runtime's (`UNIVERSAL_THREADS`) hold the library their routine
 * lies in until the thread ends the runtime's way: a library that starts a
 * thread may be let go of by its program while the thread still runs its code.
 */

import { wholeAddress } from '../common/pointers.js';
import { cdecl } from './cdecl.js';

/**
 * @typedef {Object} ThreadSeam
 * @property {(request: { entry: number, stackSize: number, parameter: number,
 *             threadIdOut: number, flags: number }) => number} start
 *           Makes the thread, suspended when the flags say CREATE_SUSPENDED,
 *           and answers with its handle, writing its id where asked; zero
 *           when it cannot.
 * @property {(code: number) => any} exit
 *           Ends the calling thread with the code and answers with what the
 *           call must return, since the call does not come back.
 * @property {(address: number, out: number) => number} [hold]
 *           Takes a reference on the module an address lies in and writes it at
 *           `out`, 0 where there is none: GetModuleHandleExW.
 * @property {(module: number, code: number) => any} [leave]
 *           Gives such a reference back and ends the calling thread:
 *           FreeLibraryAndExitThread.
 * @property {(module: number) => void} [release]  Gives the reference back alone.
 * @property {(milliseconds: number) => any} [sleep]
 *           Suspends the calling thread for that long, the way Sleep does,
 *           and answers with what the call must return meanwhile. Absent,
 *           `_sleep` stays unexported.
 * @property {ThreadRuntime} [runtime]
 *           Where `_beginthread`'s start routine and its block go. Absent, a
 *           `_beginthread` thread starts in its routine and its handle stays
 *           open whatever way it ends.
 */

/**
 * @typedef {Object} ThreadRuntime
 * @property {() => number} endthread  The address of the runtime's `_endthread`,
 *           0 while the runtime's image is not placed.
 * @property {() => number} [endthreadex]  `_endthreadex`'s.
 * @property {(bytes: number) => number} allocate
 * @property {(address: number) => void} free
 * @property {(bytes: number) => number} allocateCode
 * @property {import('../common/guest.js').Guest} guest  The process's memory: in
 *           an x86-64 one the start routine is in its convention
 *           (`longStartRoutine`) and the block's routine and argument are
 *           pointers of its width.
 * @property {(handle: number) => void} closeHandle
 * @property {() => number} currentThreadId
 */

/**
 * `_beginthread`'s start routine, the block it is handed holding the
 * program's routine, its argument, and the handle: the routine called with
 * its argument, then `_endthread`, which does not return.
 *
 *   mov eax, [esp+4]; push dword [eax+4]; call dword [eax]; add esp, 4
 *   mov eax, _endthread; call eax; int3
 *
 * For `_beginthreadex` the routine takes its argument off itself, and its answer is
 * passed on: push eax in place of add esp, 4, and `end` is `_endthreadex`.
 *
 * @param {number} endthread @param {boolean} answers
 */
const startRoutine = (endthread, answers)=>Uint8Array.of(
    0x8b, 0x44, 0x24, 0x04, 0xff, 0x70, 0x04, 0xff, 0x10,
    ...answers ? [0x50, 0x90, 0x90] : [0x83, 0xc4, 0x04],
    0xb8, endthread & 0xff, endthread >>> 8 & 0xff, endthread >>> 16 & 0xff, endthread >>> 24,
    0xff, 0xd0, 0xcc);

/**
 * The same for an x86-64 process: the block in RCX, the stack eight past a
 * multiple of 16 as a function is entered; the routine, its argument and
 * `_endthread` are whole quadwords, where an image past 4 GiB - a 64-bit
 * program's at its own base - puts them.
 *
 *   sub rsp, 40; mov rax, rcx; mov rcx, [rax+8]; mov rax, [rax]; call rax
 *   mov ecx, eax; mov rax, _endthread; call rax; int3
 *
 * The routine's answer is `_endthreadex`'s argument; `_endthread` has none.
 *
 * @param {number} endthread
 */
const longStartRoutine = endthread=>{
    const code = Uint8Array.of(
        0x48, 0x83, 0xec, 0x28, 0x48, 0x89, 0xc8, 0x48, 0x8b, 0x48, 0x08, 0x48, 0x8b, 0x00,
        0xff, 0xd0, 0x89, 0xc1, 0x48, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xd0, 0xcc);
    const view = new DataView(code.buffer);
    view.setUint32(20, endthread % 2 ** 32, true);
    view.setUint32(24, Math.floor(endthread / 2 ** 32), true);
    return code;
};

/**
 * The block, at a pointer's width: routine, argument, the module held, then the
 * handle and the thread id as dwords.
 *
 * @param {4 | 8} pointer
 */
const blockOf = pointer=>Object.freeze({ ROUTINE: 0, ARGUMENT: pointer,
    MODULE: pointer * 2, HANDLE: pointer * 3, ID: pointer * 3 + 4, BYTES: pointer * 3 + 8 });

/** `_beginthread`'s -1, a uintptr_t: whole at the pointer's width. @param {number} pointerSize */
export const noThread = pointerSize=>(pointerSize === 8 ? 0xffffffffffffffffn : -1);

/** The key the universal runtime's `_beginthread` and `_beginthreadex` are carried under. */
export const UNIVERSAL_THREADS = Symbol('universal threads');

const BEGIN = 'uintptr_t _beginthread(void(__cdecl *start)(void *), unsigned stackSize, '
    + 'void *argList)';
const BEGIN_EX = 'uintptr_t _beginthreadex(void *security, unsigned stackSize, '
    + 'unsigned(__stdcall *start)(void *), void *argList, unsigned initFlag, unsigned *threadId)';

/**
 * @param {ThreadSeam} seam
 */
export function createThreadFunctions(seam){
    const { runtime } = seam;
    const BLOCK = blockOf(runtime?.guest.pointerSize ?? 4);

    /** The threads that start in the runtime by id: what is given back as one ends. */
    const owned = /** @type {Map<number, { handle: number, block: number, module: number,
        closes: boolean }>} */ (new Map());

    /** The start routines, each made once: that of `_beginthread`, and of `_beginthreadex`. */
    const starts = [0, 0];
    /** @param {boolean} answers  @returns {number} 0 where there is none to make */
    const startAddress = answers=>{
        const which = answers ? 1 : 0;
        const end = (answers ? runtime?.endthreadex?.() : runtime?.endthread()) ?? 0;
        if (starts[which] === 0 && runtime && end !== 0)
        {
            const code = runtime.guest.pointerSize === 8 ? longStartRoutine(end)
                : startRoutine(end, answers);
            starts[which] = runtime.allocateCode(code.length);
            if (starts[which] !== 0)
            {
                runtime.guest.setBytes(starts[which], code);
            }
        }
        return starts[which];
    };

    /**
     * Ends the calling thread, what the runtime holds for it given back: the block, a
     * `_beginthread` thread's handle where it ends the runtime's way, and the library.
     *
     * @param {number} code @param {boolean} close
     */
    const end = (code, close)=>{
        const id = runtime?.currentThreadId() ?? 0;
        const entry = owned.get(id);
        if (!entry || !runtime)
        {
            return seam.exit(code);
        }
        owned.delete(id);
        if (close && entry.closes)
        {
            runtime.closeHandle(entry.handle);
        }
        runtime.free(entry.block);
        return entry.module !== 0 && seam.leave ? seam.leave(entry.module, code) : seam.exit(code);
    };

    /**
     * A thread that starts in the runtime's own routine, which calls the program's.
     *
     * @param {{ routine: number, argument: number, stackSize: number, flags?: number,
     *     idOut?: number }} asked
     * @param {{ answers: boolean, holds: boolean }} kind  `answers`: `_beginthreadex`'s
     * @returns {number | null}  its handle, 0 for none; null where the runtime has no routine
     */
    const begin = ({ routine, argument, stackSize, flags = 0, idOut = 0 }, { answers, holds })=>{
        const entry = startAddress(answers);
        const block = entry === 0 || !runtime ? 0 : runtime.allocate(BLOCK.BYTES);
        if (block === 0 || !runtime)
        {
            return null;
        }
        const { guest } = runtime;
        guest.setPtr(block + BLOCK.ROUTINE, routine);
        guest.setPtr(block + BLOCK.ARGUMENT, argument);
        guest.setPtr(block + BLOCK.MODULE, 0);
        if (holds)
        {
            seam.hold?.(wholeAddress(routine), block + BLOCK.MODULE);
        }
        const module = guest.ptr(block + BLOCK.MODULE);
        const handle = seam.start({ entry, stackSize: stackSize >>> 0, parameter: block,
            threadIdOut: block + BLOCK.ID, flags: flags >>> 0 });
        if (handle === 0)
        {
            if (module !== 0)
            {
                seam.release?.(module);
            }
            runtime.free(block);
            return 0;
        }
        // Before the thread runs: CreateThread does not switch to it.
        guest.set32(block + BLOCK.HANDLE, handle);
        const id = guest.u32(block + BLOCK.ID);
        if (idOut !== 0)
        {
            guest.set32(idOut, id);
        }
        owned.set(id, { handle, block, module, closes: !answers });
        return handle;
    };

    /** @param {number[]} args @param {boolean} holds */
    const beginPlain = ([routine, stackSize, argument], holds)=>{
        const handle = begin({ routine, argument, stackSize }, { answers: false, holds })
            ?? seam.start({ entry: wholeAddress(routine), stackSize: stackSize >>> 0,
                parameter: wholeAddress(argument), threadIdOut: 0, flags: 0 });
        return handle === 0 ? noThread(BLOCK.ARGUMENT) : handle;
    };
    /** @param {number[]} args */
    const beginAnswering = ([, stackSize, routine, argument, flags, threadIdOut])=>
        seam.start({ entry: wholeAddress(routine), stackSize: stackSize >>> 0,
            parameter: wholeAddress(argument), threadIdOut: wholeAddress(threadIdOut),
            flags: flags >>> 0 });

    return {
        /** -1 when no thread could be made, which is what a caller tests for. */
        _beginthread: { ...cdecl(BEGIN, args=>beginPlain(args, false)), returns: 'pointer' },

        /**
         * Zero when no thread could be made. CREATE_SUSPENDED is CreateThread's:
         * the thread waits for ResumeThread.
         */
        _beginthreadex: { ...cdecl(BEGIN_EX, beginAnswering), returns: 'pointer' },

        [UNIVERSAL_THREADS]: {
            _beginthread: { ...cdecl(BEGIN, args=>beginPlain(args, true)), returns: 'pointer' },
            _beginthreadex: { ...cdecl(BEGIN_EX, args=>{
                const [, stackSize, routine, argument, flags, idOut] = args;
                return begin({ routine, argument, stackSize, flags, idOut: wholeAddress(idOut) },
                    { answers: true, holds: true }) ?? beginAnswering(args);
            }), returns: 'pointer' },
        },

        /** Ends the thread, closing its handle when `_beginthread` made it. */
        _endthread: cdecl('void _endthread(void)', ()=>end(0, true)),

        /** Ends the thread with the code; the handle stays open, whoever made it. */
        _endthreadex: cdecl('void _endthreadex(unsigned code)', ([code])=>end(code >>> 0, false)),

        /**
         * void _sleep(unsigned long milliseconds)
         *
         * Sleep under the runtime's older name, except that zero is a wait of
         * one millisecond rather than a yield: a loop that sleeps "nothing"
         * between polls still lets time pass.
         */
        ...(seam.sleep
            ? {
                _sleep: cdecl('void _sleep(unsigned long milliseconds)', ([milliseconds])=>
                    /** @type {(ms: number) => any} */ (seam.sleep)((milliseconds >>> 0) || 1)),
            }
            : {}),
    };
}
