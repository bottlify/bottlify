/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The runtime's half of exception handling: the handler a compiler registers.
 *
 * A program does not write these. The compiler emits a prologue that pushes a
 * frame naming `_except_handler3` and a table it built from the `__try` blocks
 * in the function, and the operating system's dispatcher calls that handler.
 * So this is reached only through the chain walk, never by name.
 *
 * The frame the compiler pushes, around the two words every handler frame has:
 *
 *     -0x08  the stack pointer the function's body runs at
 *     -0x04  the exception pointers, written by the handler before a filter
 *     +0x00  previous frame
 *     +0x04  this handler
 *     +0x08  the scope table
 *     +0x0c  the try level currently entered, -1 for none
 *
 * and every block the table names -- a filter, a `__finally`, the body of an
 * `__except` -- addresses the function's locals through EBP, which the handler
 * sets to the frame plus 0x10 before it runs one. That value is part of the
 * contract rather than a detail: the compiler's code reads the exception
 * pointers at [EBP-0x14] and, entering an `__except`, reloads ESP from
 * [EBP-0x18] and adjusts EBP to the function's own from there.
 *
 * Each entry of the table is three words: the level enclosing this one, the
 * filter, and the block to run when the filter accepts. A filter of zero marks
 * a `__finally`, which has no filter and always runs while unwinding -- which
 * is the one asymmetry in the structure and the reason the two passes below
 * read the same table differently.
 *
 * Programs that ship their own C runtime bring their own copy of this and
 * never reach here; it is for the ones that link the system's.
 */

import {
    Disposition, EH_UNWINDING, EXCEPTION_EXECUTE_HANDLER, EXCEPTION_EXIT_UNWIND,
} from '../kernel32/seh.js';
import { wholeAddress } from '../common/pointers.js';

/** The registration frame a scope-table handler pushes. */
export const SCOPE_FRAME = Object.freeze({
    SAVED_ESP: -0x08,
    POINTERS: -0x04,
    PREVIOUS: 0x00,
    HANDLER: 0x04,
    TABLE: 0x08,
    TRY_LEVEL: 0x0c,
    /** What EBP is, relative to the frame, while a block of the table runs. */
    EBP: 0x10,
});

/** One entry of the table, and how far apart they are. */
export const SCOPE_ENTRY = Object.freeze({
    ENCLOSING: 0x00,
    FILTER: 0x04,
    TARGET: 0x08,
    SIZE: 0x0c,
});

/** No try block is entered. */
export const NO_TRY_LEVEL = 0xffffffff;

/**
 * Visual C++ 2005's frames, _except_handler4's: the same registration, but
 * the scope table's address is XORed with the image's security cookie, the
 * table opens with four words of the GS and EH cookies' offsets before its
 * entries, and no block entered is -2.
 */
const EH4_TABLE_HEADER = 0x10;
const EH4_NO_TRY_LEVEL = 0xfffffffe;

/**
 * How a frame's scope table is found and read: where its entries start, and
 * the level that means none is entered.
 *
 * @typedef {{ table: (frame: number) => number, none: number }} ScopeScheme
 */

/**
 * The runtime's jmp_buf, as far as this pair reads and writes it: the
 * registers, then where the handler chain stood, so a jump out of guarded
 * code leaves the chain as the function it lands in last saw it.
 */
export const JMP_BUF = Object.freeze({
    EBP: 0, EBX: 4, EDI: 8, ESI: 12, ESP: 16, EIP: 20, REGISTRATION: 24,
    TRY_LEVEL: 28, COOKIE: 32, UNWIND_FUNC: 36, UNWIND_DATA: 40,
});

/**
 * What `_setjmp3` writes to say the fields after the registration are its --
 * the level to unwind the registration's frame to, and the routine that does
 * it -- rather than whatever an older `_setjmp` left there.
 */
export const JMP_COOKIE = 0x56433230;

/** How many words of unwind data a buffer has room for. */
const UNWIND_DATA_WORDS = 6;

/** @param {number} value @returns {number[]} */
const le32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/**
 * The start both setjmps share, as the guest runs it: the registers, the stack
 * as the return leaves it, the return address and the head of the chain.
 *
 *     mov edx, [esp+4]       ; the buffer
 *     mov [edx], ebp ; mov [edx+4], ebx ; mov [edx+8], edi ; mov [edx+12], esi
 *     lea eax, [esp+4] ; mov [edx+16], eax
 *     mov eax, [esp] ; mov [edx+20], eax
 *     mov eax, fs:[0] ; mov [edx+24], eax
 */
const SETJMP_MARK = [
    0x8b, 0x54, 0x24, 0x04,
    0x89, 0x2a, 0x89, 0x5a, 0x04, 0x89, 0x7a, 0x08, 0x89, 0x72, 0x0c,
    0x8d, 0x44, 0x24, 0x04, 0x89, 0x42, 0x10,
    0x8b, 0x04, 0x24, 0x89, 0x42, 0x14,
    0x64, 0xa1, 0x00, 0x00, 0x00, 0x00, 0x89, 0x42, 0x18,
];

/**
 * A word of what `_setjmp3` was given after its count into the buffer, or
 * `missing` where the count gives it fewer: `count >= words` (unsigned) puts
 * [esp + 8 + 4 * words] at `slot`.
 *
 *     mov eax, missing      ; xor eax, eax for zero
 *     cmp ecx, words
 *     jb .kept
 *     mov eax, [esp + 8 + 4 * words]
 * .kept:
 *     mov [edx + slot], eax
 *
 * @param {number} words @param {number} slot @param {number} missing
 */
const unwindWord = (words, slot, missing)=>[
    ...(missing === 0 ? [0x31, 0xc0] : [0xb8, ...le32(missing)]),
    0x83, 0xf9, words,
    0x72, 0x04,
    0x8b, 0x44, 0x24, 8 + 4 * words,
    0x89, 0x42, slot,
];

/**
 * `_setjmp` and `_setjmp3` as the guest runs them: a setjmp is a few stores,
 * and an interpreter sets one at every protected call -- the Crysis demo's
 * scripts 65 488 in a 420 s run of its CPU benchmark, each a crossing of some
 * 70 us. The handlers below write the same buffer and are the reference the
 * code is gated against. What they keep beside it, where the caller's frame
 * stands above setjmp's arguments, a longjmp after the code's setjmp takes
 * from the buffer's stack word instead: only those arguments lie between.
 */
export const SETJMP_CODE = Object.freeze({
    setjmp: Uint8Array.from([...SETJMP_MARK, 0x31, 0xc0, 0xc3]),
    setjmp3: Uint8Array.from([
        ...SETJMP_MARK,
        0xc7, 0x42, JMP_BUF.COOKIE, ...le32(JMP_COOKIE),
        0x8b, 0x4c, 0x24, 0x08, //                  mov ecx, [esp+8] ; the count
        ...unwindWord(1, JMP_BUF.UNWIND_FUNC, 0),
        ...unwindWord(2, JMP_BUF.TRY_LEVEL, NO_TRY_LEVEL),
        ...Array.from({ length: UNWIND_DATA_WORDS }, (_, index)=>
            unwindWord(3 + index, JMP_BUF.UNWIND_DATA + index * 4, 0)).flat(),
        0x31, 0xc0, 0xc3, //                        xor eax, eax ; ret
    ]),
});

/**
 * @typedef {Object} CrtSehHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(address: number) => boolean} isMapped
 * @property {() => Record<string, number>} registers
 * @property {(values: Record<string, number>) => void} setRegisters
 * @property {(steps: import('../../../system/steps.js').Steps) => any} run
 *           Runs steps that call the program: `seh.run`.
 * @property {(registers: Record<string, number>, options?: { below?: number }) => any} continueAt
 *           The answer of a handler whose call does not return: the thread
 *           continues at these registers instead.
 * @property {() => any} [currentThread]
 * @property {() => number} [teb]  The running thread's block, whose first word
 *           is the head of the handler chain.
 * @property {(targetFrame: number, address: number, options?: { record?: number,
 *              registers?: Record<string, number>, thread?: any })
 *              => import('../../../system/steps.js').Steps} unwindSteps
 * @property {(api: string, detail: string) => void} [divergence]
 *           Where a handler that answers differently from the runtime says so.
 */

/**
 * @param {CrtSehHost} host
 */
export function createCrtSeh(host){
    // An i386 frame's and jmp_buf's fields: dwords, the only width they have.
    const { guest } = host;

    /**
     * Takes the unwinding flags back off a record once its unwind is done.
     * The record is the exception's own, and the program may still read it --
     * the `__except` block about to run calls GetExceptionCode, a C++ catch
     * may rethrow it -- as an exception being handled rather than one tearing
     * frames down.
     *
     * @param {number} record
     */
    const clearUnwinding = record=>{
        if (record !== 0 && host.isMapped(record))
        {
            guest.set32(record + 4,
                guest.u32(record + 4) & ~(EH_UNWINDING | EXCEPTION_EXIT_UNWIND));
        }
    };

    /**
     * How many `__finally` blocks each thread is inside that this runtime
     * started, which is what makes a termination abnormal.
     *
     * @type {WeakMap<object, number>}
     */
    const unwinding = new WeakMap();

    /**
     * One entry of a frame's scope table.
     *
     * @param {number} table
     * @param {number} level
     */
    const entryAt = (table, level)=>{
        const at = table + level * SCOPE_ENTRY.SIZE;
        return {
            enclosing: guest.u32(at + SCOPE_ENTRY.ENCLOSING),
            filter: guest.u32(at + SCOPE_ENTRY.FILTER),
            target: guest.u32(at + SCOPE_ENTRY.TARGET),
        };
    };

    /** _except_handler3's table: at the frame's word, entries from its start. */
    /** @type {ScopeScheme} */
    const EH3 = { table: frame=>guest.u32(frame + SCOPE_FRAME.TABLE), none: NO_TRY_LEVEL };

    /**
     * _except_handler4's, under the cookie the image's handler names.
     *
     * @param {number} cookie @returns {ScopeScheme}
     */
    const eh4 = cookie=>({
        table: frame=>((guest.u32(frame + SCOPE_FRAME.TABLE) ^ cookie) + EH4_TABLE_HEADER) >>> 0,
        none: EH4_NO_TRY_LEVEL,
    });

    /**
     * Runs the `__finally` blocks of a frame from the level entered out to,
     * but not including, `stop`.
     *
     * The level is lowered before each block runs, not after: a `__finally`
     * that raises an exception of its own sends the dispatcher back through
     * this frame, and the block that is already running must not be found
     * entered and run a second time.
     *
     * @param {number} frame
     * @param {number} stop
     * @param {{ thread?: any, stackAtRest?: number }} how
     * @param {ScopeScheme} [scheme]
     */
    const localUnwind = function*(frame, stop, how, scheme = EH3){
        const table = scheme.table(frame);
        if (!host.isMapped(table))
        {
            return;
        }
        let level = guest.u32(frame + SCOPE_FRAME.TRY_LEVEL);
        // A table is finite, and a level that encloses itself is a table the
        // program damaged; walking it would not end.
        for (let guard = 0; level !== scheme.none && level !== stop && guard < 4096; guard++)
        {
            const scope = entryAt(table, level);
            guest.set32(frame + SCOPE_FRAME.TRY_LEVEL, scope.enclosing);
            // A filter of zero is a __finally: no question is asked, the
            // block simply runs as the frame goes away.
            if (scope.filter === 0 && host.isMapped(scope.target))
            {
                const thread = how.thread;
                if (thread)
                {
                    unwinding.set(thread, (unwinding.get(thread) ?? 0) + 1);
                }
                try
                {
                    yield {
                        entry: scope.target,
                        args: [],
                        thread,
                        stackAtRest: how.stackAtRest,
                        registers: { ebp: frame + SCOPE_FRAME.EBP },
                    };
                }
                finally
                {
                    if (thread)
                    {
                        unwinding.set(thread, (unwinding.get(thread) ?? 1) - 1);
                    }
                }
            }
            level = scope.enclosing;
        }
    };

    /**
     * The handler itself.
     *
     * Two passes, and they read the same table differently. While unwinding,
     * every level from the one entered outwards runs its `__finally` and the
     * search continues elsewhere -- this frame is being discarded, so it can
     * never claim the exception. Otherwise each level's filter is asked, and
     * the first that accepts takes it: the frames below this one are unwound,
     * the `__finally` blocks nested inside the accepting level run, and the
     * thread goes on in the `__except` block and never returns here.
     *
     * @param {number[]} args  record, frame, context, dispatcher
     * @param {ScopeScheme} [scheme]
     * @returns {import('../../../system/steps.js').Steps}
     */
    const exceptSteps = function*([record, frame, context], scheme = EH3){
        // Whose exception this is and where its stack stands, read before
        // anything is awaited. A __finally block and a filter are both guest
        // code, the walk runs several of them, and the loop turns in between
        // -- so after the first one the thread on the processor is no longer
        // the one that faulted.
        const asked = host.currentThread?.();
        const at = wholeAddress(frame);
        const flags = guest.u32(wholeAddress(record) + 4);
        const table = scheme.table(at);
        let level = guest.u32(at + SCOPE_FRAME.TRY_LEVEL);
        // The exception pointers a filter reads through its frame, kept below
        // everything the handler was called with, and every block this handler
        // runs is built below them.
        const entry = host.registers();
        const pointers = (entry.esp - 0x10 & ~0xf) >>> 0;
        const how = { thread: asked, stackAtRest: pointers };

        if (!host.isMapped(table))
        {
            // Nothing here can be read, so nothing here may be claimed. Saying
            // "not mine" leaves it to the next frame, which is the only answer
            // that cannot be wrong.
            return Disposition.CONTINUE_SEARCH;
        }

        if ((flags & EH_UNWINDING) !== 0)
        {
            yield* localUnwind(at, scheme.none, how, scheme);
            return Disposition.CONTINUE_SEARCH;
        }

        guest.set32(pointers, record >>> 0);
        guest.set32(pointers + 4, context >>> 0);
        guest.set32(at + SCOPE_FRAME.POINTERS, pointers);

        for (let guard = 0; level !== scheme.none && guard < 4096; guard++)
        {
            const scope = entryAt(table, level);
            if (scope.filter !== 0 && host.isMapped(scope.filter))
            {
                const answer = (yield {
                    entry: scope.filter,
                    args: [],
                    thread: asked,
                    stackAtRest: pointers,
                    registers: { ebp: at + SCOPE_FRAME.EBP },
                }) | 0;
                if (answer === EXCEPTION_EXECUTE_HANDLER)
                {
                    // The frames between the fault and this one go away before
                    // the block runs, and each of them gets its own handler
                    // called on the way -- that is what unwinding is. Then the
                    // __finally blocks inside the one accepting, innermost
                    // first, and only then is its own level left.
                    yield* host.unwindSteps(at, scope.target, {
                        record: record >>> 0,
                        registers: { ...entry, esp: pointers },
                        thread: asked,
                    });
                    clearUnwinding(record >>> 0);
                    yield* localUnwind(at, level, how, scheme);
                    guest.set32(at + SCOPE_FRAME.TRY_LEVEL, scope.enclosing);
                    const esp = guest.u32(at + SCOPE_FRAME.SAVED_ESP);
                    return host.continueAt({
                        eip: scope.target, esp, ebp: at + SCOPE_FRAME.EBP,
                    }, { below: esp });
                }
                if (answer < 0)
                {
                    // EXCEPTION_CONTINUE_EXECUTION: the filter fixed whatever
                    // it was and the faulting instruction runs again.
                    return Disposition.CONTINUE_EXECUTION;
                }
            }
            level = scope.enclosing;
        }
        return Disposition.CONTINUE_SEARCH;
    };

    /** The two as a host call answers with them. @param {Parameters<typeof exceptSteps>} args */
    const exceptHandler3 = (...args)=>host.run(exceptSteps(...args));
    /** @param {Parameters<typeof localUnwind>} args */
    const runLocalUnwind = (...args)=>host.run((function*(){
        yield* localUnwind(...args);
        return 0;
    })());

    /**
     * Where each mark's caller stands once its call to setjmp is over, which
     * the buffer has no field for: the stack pointer it keeps is the one just
     * past the return address, below the arguments the caller has yet to pop.
     *
     * @type {Map<number, number>}
     */
    const standing = new Map();

    /**
     * The mark is where the call returns to, with the stack as the return
     * leaves it -- read from the call, not from the processor, which is
     * standing inside the stub with the return address still on the stack.
     * That slot is below the caller's stack and is written over by the next
     * call it makes, so a mark that kept the stub's position would return
     * through whatever that call left there.
     *
     * @param {number} buffer
     * @param {{ callerStack: number, hostReturn: number } | undefined} frame
     * @param {number} argumentWords  How many words the caller pushed.
     * @param {number[]} [unwind]  What `_setjmp3` was given after its count:
     *        the routine that unwinds the registration's own frame, the level
     *        to unwind it to, and data for the routine.
     * @returns {number}
     */
    const setjmp = (buffer, frame, argumentWords, unwind)=>{
        const registers = host.registers();
        const at = wholeAddress(buffer);
        const esp = frame ? frame.callerStack + 4 >>> 0 : registers.esp ?? 0;
        guest.set32(at + JMP_BUF.EBP, registers.ebp ?? 0);
        guest.set32(at + JMP_BUF.EBX, registers.ebx ?? 0);
        guest.set32(at + JMP_BUF.EDI, registers.edi ?? 0);
        guest.set32(at + JMP_BUF.ESI, registers.esi ?? 0);
        guest.set32(at + JMP_BUF.ESP, esp);
        guest.set32(at + JMP_BUF.EIP, frame ? frame.hostReturn : registers.eip ?? 0);
        standing.set(at, esp + argumentWords * 4 >>> 0);
        const teb = host.teb?.() ?? 0;
        guest.set32(at + JMP_BUF.REGISTRATION, teb === 0 ? 0 : guest.u32(teb));
        if (unwind)
        {
            guest.set32(at + JMP_BUF.COOKIE, JMP_COOKIE);
            guest.set32(at + JMP_BUF.UNWIND_FUNC, unwind[0] ?? 0);
            guest.set32(at + JMP_BUF.TRY_LEVEL, unwind.length > 1 ? unwind[1] : NO_TRY_LEVEL);
            for (let index = 0; index < UNWIND_DATA_WORDS; index++)
            {
                guest.set32(at + JMP_BUF.UNWIND_DATA + index * 4, unwind[index + 2] ?? 0);
            }
        }
        // Zero says "this is the call that set the mark", and it is how the
        // program tells the two arrivals apart.
        return 0;
    };

    /**
     * The routine `_setjmp3` names for a frame with `__try` blocks:
     * a longjmp back into that frame runs its `__finally` blocks from
     * the level it is at down to the level the mark was set at.
     *
     * Exported under both spellings: msvcrt.spec names it undecorated, which is
     * what a library linked by the Microsoft toolchain imports, and another
     * toolchain's import library asks for the stdcall-decorated name.
     */
    const sehLongjmpUnwind = {
        sig: 'void _seh_longjmp_unwind(jmp_buf *env)',
        /** @param {number[]} args */
        handler: ([buffer])=>{
            const at = wholeAddress(buffer);
            const asked = host.currentThread?.();
            return runLocalUnwind(guest.u32(at + JMP_BUF.REGISTRATION),
                guest.u32(at + JMP_BUF.TRY_LEVEL), {
                    thread: asked,
                    stackAtRest: (host.registers().esp - 0x10 & ~0xf) >>> 0,
                });
        },
    };

    return {
        exceptHandler3,
        localUnwind: runLocalUnwind,

        table: {
            _except_handler3: {
                sig: 'int _except_handler3(PEXCEPTION_RECORD exception_record, '
                    + 'PEXCEPTION_REGISTRATION registration, PCONTEXT context, '
                    + 'PEXCEPTION_REGISTRATION dispatcher)',
                handler: (/** @type {number[]} */ args)=>exceptHandler3(args),
            },

            /**
             * Visual C++ 2005's: the image's own _except_handler4 calls it with
             * its security cookie, and the frame is _except_handler3's but for
             * the encoded table (`eh4`). The check routine verifies the
             * cookies the table's header names; a frame whose cookie was
             * overwritten is a stack the program wrecked, which the walk below
             * does not need to be told of to stay inside the table.
             */
            _except_handler4_common: {
                sig: 'EXCEPTION_DISPOSITION _except_handler4_common(PUINT cookie, '
                    + 'PCOOKIE_CHECK check, PEXCEPTION_RECORD record, '
                    + 'PEXCEPTION_REGISTRATION_RECORD frame, PCONTEXT context, PVOID dispatcher)',
                convention: 'cdecl',
                /** @param {number[]} args */
                handler: ([cookie, , record, frame, context, dispatcher])=>exceptHandler3(
                    [record, frame, context, dispatcher], eh4(guest.u32(wholeAddress(cookie)))),
            },

            /**
             * What the compiler calls on its own, not the dispatcher: a
             * `return` or `goto` out of a `__try` that has `__finally` blocks
             * inside it runs them this way before it leaves.
             */
            _local_unwind2: {
                sig: 'void _local_unwind2(PEXCEPTION_REGISTRATION frame, int stop)',
                convention: 'cdecl',
                /** @param {number[]} args */
                handler: ([frame, stop])=>{
                    const asked = host.currentThread?.();
                    return runLocalUnwind(wholeAddress(frame), stop >>> 0, {
                        thread: asked,
                        stackAtRest: (host.registers().esp - 0x10 & ~0xf) >>> 0,
                    });
                },
            },

            /**
             * Asked from inside a `__finally`: whether it runs because the
             * guarded block ended normally or because it is being left early
             * -- an exception taking the frame away, or a jump out of the
             * block. The compiler runs a `__finally` inline when its block
             * ends normally, and through this runtime otherwise, so the answer
             * is whether the thread asking is inside a block this runtime
             * started.
             */
            _abnormal_termination: {
                sig: 'int _abnormal_termination(void)',
                convention: 'cdecl',
                handler: ()=>{
                    const thread = host.currentThread?.();
                    return thread && (unwinding.get(thread) ?? 0) > 0 ? 1 : 0;
                },
            },

            /**
             * The buffer keeps what longjmp has to put back: the registers the
             * caller relies on, and the head of the handler chain. Its layout
             * is the runtime's own, so this pair only has to agree with itself
             * -- which is all a program requires, since it never passes a
             * buffer between two runtimes.
             */
            _setjmp: {
                sig: 'int _setjmp(jmp_buf env)',
                convention: 'cdecl',
                code: ()=>SETJMP_CODE.setjmp,
                /**
                 * @param {number[]} args
                 * @param {{ callerStack: number, hostReturn: number }} [frame]
                 */
                handler: ([buffer], frame)=>setjmp(buffer, frame, 1),
            },

            /**
             * The spelling the compiler emits for `setjmp`. After the count
             * come what a longjmp back here needs to unwind the calling
             * frame itself: the routine that does it, the level to unwind to,
             * and whatever data that routine reads.
             */
            _setjmp3: {
                sig: 'int _setjmp3(jmp_buf env, int count, ...)',
                convention: 'cdecl',
                code: ()=>SETJMP_CODE.setjmp3,
                /**
                 * @param {number[]} args
                 * @param {{ callerStack: number, hostReturn: number }} [frame]
                 */
                handler: ([buffer, count], frame)=>{
                    const from = frame?.callerStack;
                    const words = from === undefined
                        ? 0
                        : Math.min(count >>> 0, UNWIND_DATA_WORDS + 2);
                    /** @type {number[]} */
                    const unwind = [];
                    for (let index = 0; index < words; index++)
                    {
                        unwind.push(guest.u32(/** @type {number} */ (from) + 12 + index * 4));
                    }
                    return setjmp(buffer, frame, 2 + (count >>> 0), unwind);
                },
            },

            '_seh_longjmp_unwind@4': sehLongjmpUnwind,
            _seh_longjmp_unwind: sehLongjmpUnwind,

            /**
             * Back to the mark. Every frame the program registered since then
             * is below it, and each gets its handler called with the unwinding
             * flag on the way, exactly as for an exception that is caught at
             * the mark -- which is how a `__finally` between the two runs.
             */
            longjmp: {
                sig: 'void longjmp(jmp_buf env, int value)',
                convention: 'cdecl',
                /** @param {number[]} args */
                handler: ([buffer, value])=>{
                    const at = wholeAddress(buffer);
                    const target = {
                        ebp: guest.u32(at + JMP_BUF.EBP),
                        ebx: guest.u32(at + JMP_BUF.EBX),
                        edi: guest.u32(at + JMP_BUF.EDI),
                        esi: guest.u32(at + JMP_BUF.ESI),
                        esp: guest.u32(at + JMP_BUF.ESP),
                        eip: guest.u32(at + JMP_BUF.EIP),
                        // What setjmp appears to return the second time. Never
                        // zero, or the program cannot tell the arrivals apart
                        // and takes the first branch for ever.
                        eax: ((value | 0) === 0 ? 1 : value | 0) >>> 0,
                    };
                    const registration = guest.u32(at + JMP_BUF.REGISTRATION);
                    const teb = host.teb?.() ?? 0;
                    const across = teb !== 0 && registration !== 0
                        && guest.u32(teb) !== registration;
                    const own = guest.u32(at + JMP_BUF.COOKIE) === JMP_COOKIE
                        ? guest.u32(at + JMP_BUF.UNWIND_FUNC) : 0;
                    if (!across && own === 0)
                    {
                        host.setRegisters(target);
                        return target.eax;
                    }
                    const asked = host.currentThread?.();
                    const stack = (host.registers().esp - 0x10 & ~0xf) >>> 0;
                    return host.run((function*(){
                        if (across)
                        {
                            yield* host.unwindSteps(registration, target.eip, { thread: asked });
                        }
                        if (own !== 0 && host.isMapped(own))
                        {
                            yield { entry: own, args: [at], thread: asked, stackAtRest: stack };
                        }
                        // The function that set the mark stands above the
                        // arguments it gave setjmp, and everything it has
                        // called since is below that.
                        return host.continueAt(target, {
                            below: standing.get(at) ?? target.esp + 4,
                        });
                    })());
                },
            },
        },
    };
}
