/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createSeqlockMemory, openSeqlock } from '@bottlify/cellar';
import { TEB, TEB64, blockLayouts } from './teb.js';
import { lowDword, pointerWidth, wholeAddress } from '../common/pointers.js';
import { setCondition, verifyVersion, windowsVersion } from './versions.js';
import { UPTIME_MS } from '../../../system/guest-time.js';
import { imm32 } from '../../../system/x86.js';
import { argBytesOf, signed } from '../../../system/signature.js';

/**
 * The kernel32 surface a program touches before it does anything interesting:
 * the last-error slot, thread-local storage, and the small queries about the
 * process, the version and the clock.
 *
 * The last error and the TLS slots are per thread. That is not an
 * implementation detail but the entire point of both: one shared slot works
 * perfectly until a second thread exists, and then produces failures that
 * belong to somebody else. Both live on the record the kernel keeps for the
 * running thread, whose lifetime is exactly right for them.
 *
 * Time comes from the host's clock rather than from the wall, because the
 * guest's clock is virtual and somebody else owns how fast it runs.
 */

/** Error codes this file can produce. */
const ERROR_SUCCESS = 0;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_MOD_NOT_FOUND = 126;
const ERROR_BAD_ARGUMENTS = 160;
const ERROR_OLD_WIN_VERSION = 1150;

/** The group number that names every processor group. */
const ALL_PROCESSOR_GROUPS = 0xffff;

/** What TlsAlloc returns when every slot is taken. */
const TLS_OUT_OF_INDEXES = 0xffffffff;

/**
 * How many slots exist. Windows 2000 and later publish 1088; the guaranteed
 * minimum is 64, which a program written against TLS_MINIMUM_AVAILABLE may
 * assume but no program can be harmed by exceeding.
 */
export const TLS_SLOTS = 1088;

/**
 * How many of those live in the thread's block, TlsSlots (`TEB.TLS_SLOTS`),
 * where the guest's own TlsGetValue and TlsSetValue reach them through FS; the
 * rest are the host's, as Windows keeps them in an expansion block apart.
 *
 * They are not the array behind FS:[0x2c], which holds each image's
 * thread-local block at the index the loader gave the image: a compiler's
 * `__declspec(thread)` reads that one directly, and an image built to assume
 * index 0 for the program's own reads `[fs:[0x2c]]` whatever TlsAlloc gave out.
 */
const TLS_SLOTS_IN_BLOCK = 64;

/**
 * The default Windows's numbers, for what reads a version without a process
 * to ask; a process answers the one its bottle chose (`versions.js`).
 */
const DEFAULT_VERSION = windowsVersion();
export const VERSION_MAJOR = DEFAULT_VERSION.major;
export const VERSION_MINOR = DEFAULT_VERSION.minor;
export const VERSION_BUILD = DEFAULT_VERSION.build;

/**
 * OSVERSIONINFO and OSVERSIONINFOEX in each spelling: the two sizes a caller
 * may declare, and where the extended fields start, past a szCSDVersion of 128
 * characters at offset 20.
 */
const OSVERSIONINFO_A = Object.freeze({ SIZE: 148, EX_SIZE: 156, EXTENDED: 148 });
const OSVERSIONINFO_W = Object.freeze({ SIZE: 276, EX_SIZE: 284, EXTENDED: 276 });
const CSD_VERSION = 20;

/** The pseudo-handle GetCurrentProcess returns; it is -1 on every Windows. */
const CURRENT_PROCESS = 0xffffffff;

/** EncodePointer and DecodePointer's guest code: `mov eax, [esp+4]; ret 4`. */
const POINTER_AS_IS = [0x8b, 0x44, 0x24, 0x04, 0xc2, 0x04, 0x00];
/** The same at 64 bits, the whole quadword: `mov rax, rcx; ret`. */
const LONG_POINTER_AS_IS = [0x48, 0x89, 0xc8, 0xc3];

/**
 * Ticks per second for the performance counter unless `config.json` says another: a
 * gigahertz, a tick a nanosecond. Every answer is later than the last by a tick at least, so the
 * counter runs ahead of the clock by the reads a program makes between two
 * moves of it; a tick coarser than a read -- a microsecond is -- lets a spin
 * on the counter outrun time several times over. A guest does not make a
 * thousand million reads a second, so at this rate the counter cannot get
 * ahead by more than a read's worth. It stays exact in a double for about a
 * hundred days of a process's life.
 */
export const PERFORMANCE_FREQUENCY = 1_000_000_000n;

/**
 * Byte offsets within the block the clock routines read.
 *
 * A program times its own frames, and it times them by asking the machine
 * what time it is hundreds of times a second -- for a number the engine
 * already knows and nothing in the guest can change. So the number is written
 * where the guest can read it, and reading it is what the clock exports do.
 */
export const CLOCK = {
    /**
     * A seqlock of Cellar's (`openSeqlock`) at the block's start: its generation word,
     * odd while the engine writes the block. The counter's two words are read between
     * two looks at it that found it the same and even. A thread on another executor
     * otherwise read the low word before a move and the high after it -- 4.3 seconds
     * ahead at a wrap, kept as the last answer, and the counter stood still that long.
     */
    SEQUENCE: 8,
    /** The performance counter, 64-bit, in performance-frequency ticks: the seqlock's words 0 and 1. */
    COUNTER: 16,
    /** Milliseconds since boot, as GetTickCount and timeGetTime answer it: word 2, read whole. */
    TICKS: 24,
    /** The seqlock's words: the counter's two and the ticks. */
    WORDS: 3,
    /**
     * The counter's last answer, 64-bit and 8-aligned, past the seqlock: the next is
     * always later, every thread's, moved by `lock cmpxchg8b`.
     */
    LAST: 64,
    SIZE: 72,
};

/**
 * The block takes a page of its own: the engine writes the block whenever the
 * guest's clock moves, and a write near translated code drops what the
 * translator made of it -- so a block sharing a page with the routines above
 * would have every credit throw them away and run them interpreted after.
 */
const PAGE = 4096;

/** Milliseconds between the FILETIME epoch (1601-01-01) and the Unix one. */
const FILETIME_EPOCH_MS = 11_644_473_600_000n;

/** Nothing sensible names a module beyond MAX_PATH. */
/**
 * A module name is read to its terminator, as Windows reads it: a path may
 * run to 32 767 characters, and one cut short names another module.
 */
const WHOLE_NAME = 32767;
/** The one priority a process runs at here. */
const NORMAL_PRIORITY_CLASS = 0x20;

/**
 * Where a process stands in the order the system shuts processes down in: the
 * level every process starts at, the highest there is (the system's own first
 * range ends there), and the one flag -- SHUTDOWN_NORETRY -- a process may set.
 */
const SHUTDOWN_DEFAULT_LEVEL = 0x280;
const SHUTDOWN_HIGHEST_LEVEL = 0x4ff;
const SHUTDOWN_NORETRY = 0x1;
/** RegisterApplicationRestart's RESTART_* flags and longest line, and what is refused. */
const RESTART_FLAGS = 0xf;
const RESTART_LONGEST_LINE = 1024;
const E_INVALIDARG = 0x80070057 | 0;
const HRESULT_NOT_FOUND = 0x80070490 | 0;
const HRESULT_INSUFFICIENT_BUFFER = 0x8007007a | 0;

/** An out-pointer of NULL: the address cannot be written. */
const ERROR_NOACCESS = 998;

/**
 * @typedef {Object} ProcessHost
 * @property {ReturnType<typeof createThreadState>} [threadState]  The process's, where
 *     another part of it keeps the last error too: one state, so a call made between
 *     turns leaves its error where GetLastError then reads it.
 * @property {number} [performanceFrequency]  Ticks a second of the performance counter
 *     (`PERFORMANCE_FREQUENCY` by default); a whole number a 32-bit immediate holds.
 * @property {number} [timeStampMhz]  The rate the processor's rdtsc advances at, in MHz:
 *     where it is a whole multiple of the performance frequency, the counter's guest
 *     code reads it and moves inside a slice.
 * @property {import('../common/guest.js').Guest} guest
 * @property {(address: number, expected: bigint, value: bigint) => bigint} [compareExchangeU64]
 *     A quadword swapped only if it holds `expected`, indivisible against the
 *     guest's `lock cmpxchg8b` on the process's other executors; answers what it held.
 * @property {(address: number, length: number) => Int32Array | null} [wordsOver]
 *     the dwords of a block the engine keeps, over the shared RAM itself, where it can
 *     be had: the clock's seqlock is laid there
 * @property {() => any} currentThread     The record per-thread state hangs on.
 * @property {() => number} now            Guest milliseconds since boot.
 * @property {() => number} systemTimeMs   Guest wall clock, milliseconds since 1970.
 * @property {() => number} [timeNow]  `now` brought up to the host's clock, for a program that
 *     asks; `now` itself is what the clock block is written from as the clock moves.
 * @property {() => number} [wallNow]  `systemTimeMs` the same way.
 * @property {(name: string | null) => number} moduleHandle
 *           The base of a loaded module, or 0; null asks for the running image.
 * @property {(address: number) => number} [moduleContaining]
 *           The base of the module an address lies in, or 0.
 * @property {(base: number, pin: boolean) => void} [holdModule]
 *           One more reference on a loaded module, as LoadLibrary takes; a
 *           pinned one is never let go.
 * @property {(milliseconds: number) => void} sleep
 * @property {() => any} park  The token that says the caller has been stopped.
 * @property {(reason: string, result: number) => void} [reschedule]  The caller gives up
 *           its turn and is woken at once with `result`, its processor chosen again.
 * @property {() => boolean} [yieldTurn]  Puts the caller behind another thread ready to
 *           run, for Sleep(0); false, and nothing done, when there is none.
 * @property {(address: number) => void} [readyWord]  Has the kernel keep the word at
 *           `address` saying how many ready threads a Sleep(0) could give its turn
 *           to, which Sleep's guest code reads (`sleepCode`).
 * @property {() => number} [tlsBlock]  The running thread's array of TLS slots,
 *           as the compiler reaches it through FS; zero when there is none.
 *           Records that the guest asked to wait. Actually waiting is the scheduler's.
 * @property {() => Iterable<any>} [allThreads]  Every thread, for what has to reach all
 *           of their blocks.
 * @property {(bytes: number) => number} [allocate]
 * @property {(bytes: number) => number} [allocateCode]  pages of their own for the fast
 *           paths' code (`code-arena.js`), where a store beside it cannot invalidate it
 *           Guest memory the processor executes, for the fast paths.
 * @property {(refresh: (times?: import('../../../system/guest-time.js').ClockReading) => void)
 *     => void} [publishClock]
 *           Handed a function that copies the guest's clock into a block in
 *           guest memory, to be called whenever that clock moves and before
 *           the guest runs again. Without it the clocks stay traps: a block
 *           nobody refreshes would freeze a program's notion of time.
 * @property {number} [processId]
 * @property {import('./versions.js').WindowsVersion} [version]
 *           The Windows a program is told it runs on, by GetVersion,
 *           GetVersionEx and VerifyVersionInfo alike. Absent, the default.
 * @property {(values: Record<string, number>) => void} [setRegisters]
 *           Where an answer wider than EAX puts its high half. Absent, the
 *           functions that answer 64 bits are not exported.
 * @property {import('./processor.js').Processors} processors  The process's
 *           processors and its affinity, which every other interface that
 *           counts or sets them shares.
 * @property {number} [pointerSize]  8 in a 64-bit process; absent, 4.
 */

/**
 * The per-thread kernel32 state: the last-error slot and the TLS values.
 *
 * Extracted so everything that writes an error code writes the same record.
 * Two places building this shape independently is how one of them ends up
 * setting an error nothing ever reads.
 *
 * The last error of a thread with a block lives in the block, at the offset
 * the compiler and the guest-side GetLastError read it from; a thread without
 * one (a test's) keeps it here.
 *
 * @param {() => any} currentThread
 * @param {import('../../../system/port.js').Port | null} [memory]
 * @param {{ LAST_ERROR: number }} [block]  The thread block's layout: a
 *        64-bit process's keeps the error at its own offset.
 */
export function createThreadState(currentThread, memory = null, block = TEB){
    /**
     * The state of a call made between turns, when no thread is running: a
     * parent's call made in this process (`cross-process.js`) leaves its
     * error here, not in whichever thread ran last.
     */
    const between = {};

    /**
     * @param {any} [thread]  Whose state. Defaults to the thread that is running.
     *   Naming one is for an answer produced on somebody else's turn: a call
     *   that parked has no turn of its own left in which to record its result.
     */
    const stateOf = (thread = currentThread() ?? between)=>{
        if (!thread.kernel32)
        {
            thread.kernel32 = {
                lastError: ERROR_SUCCESS,
                /** @type {Map<number, { generation: number, value: number }>} */
                tls: new Map(),
            };
        }
        return thread.kernel32;
    };

    /** @param {any} thread */
    const blockOf = thread=>(memory ? (thread?.tebAddress ?? 0) : 0);

    /** @param {any} thread @param {number} code */
    const setErrorOn = (thread, code)=>{
        const teb = blockOf(thread);
        if (teb !== 0 && memory)
        {
            memory.set32(teb + block.LAST_ERROR, code >>> 0);
        }
        else
        {
            stateOf(thread).lastError = code >>> 0;
        }
    };

    /** @param {any} [thread] */
    const lastErrorOf = (thread = currentThread() ?? between)=>{
        const teb = blockOf(thread);
        return teb !== 0 && memory
            ? memory.u32(teb + block.LAST_ERROR)
            : stateOf(thread).lastError;
    };

    return {
        stateOf,
        lastErrorOf,
        setErrorOn,
        /** @param {number} code */
        setError: code=>setErrorOn(currentThread() ?? between, code),
    };
}


/**
 * GetLastError as guest code: the block's field, through FS. Measured on a
 * title in a match, it and SetLastError, TlsGetValue and FlsGetValue were
 * four calls in five the program made into the host, each a crossing that
 * cost more than the work.
 */
export function getLastErrorCode(){
    return new Uint8Array([
        0x64, 0xa1, ...imm32(TEB.LAST_ERROR),                        // mov eax, fs:[0x34]
        0xc3,                                                        // ret
    ]);
}

/**
 * GetCurrentThreadId as guest code: the block's field, through FS -- the id the host writes
 * there as it makes the block, and answers itself. A C runtime asks it for every lock it
 * takes, and in a title's world load it was three host calls in five.
 */
export function getCurrentThreadIdCode(){
    return new Uint8Array([
        0x64, 0xa1, ...imm32(TEB.THREAD_ID),                         // mov eax, fs:[0x24]
        0xc3,                                                        // ret
    ]);
}

/** SetLastError as guest code. */
export function setLastErrorCode(){
    return new Uint8Array([
        0x8b, 0x44, 0x24, 0x04,                                      // mov eax, [esp+4]
        0x64, 0xa3, ...imm32(TEB.LAST_ERROR),                        // mov fs:[0x34], eax
        0xc2, 0x04, 0x00,                                            // ret 4
    ]);
}

/**
 * TlsGetValue as guest code: a slot of the block's TlsSlots, and success clears
 * the error, as the host does. An index past them goes to the host,
 * which answers for it; a slot nobody allocated reads as whatever it holds,
 * as it does on Windows.
 *
 * @param {number} at    Where the code lands, for the jump to the trap.
 * @param {number} trap  The host's TlsGetValue.
 */
export function tlsGetValueCode(at, trap){
    const slow = 31;
    return new Uint8Array([
        0x8b, 0x44, 0x24, 0x04,                                      // mov eax, [esp+4]
        0x83, 0xf8, TLS_SLOTS_IN_BLOCK,                              // cmp eax, 64
        0x73, slow - 9,                                              // jae slow
        0x64, 0xc7, 0x05, ...imm32(TEB.LAST_ERROR), ...imm32(0),     // mov dword fs:[0x34], 0
        0x64, 0x8b, 0x04, 0x85, ...imm32(TEB.TLS_SLOTS),             // mov eax, fs:[0xe10+eax*4]
        0xc2, 0x04, 0x00,                                            // ret 4
        // slow:
        0xe9, ...imm32(trap - (at + slow + 5)),                      // jmp trap
    ]);
}

/**
 * TlsSetValue as guest code: the value into a slot of the block. An index past
 * its TlsSlots goes to the host, which keeps the rest.
 *
 * A slot in the block is written whether or not anybody allocated it, and
 * success leaves the last error alone, as on Windows: the slots are the
 * thread's own, and what keeps a freed slot's old value -- or one set in it
 * while it was free -- from its next tenant is TlsFree and TlsAlloc clearing
 * that slot in every thread's block.
 *
 * @param {number} at    Where the code lands, for the jump to the trap.
 * @param {number} trap  The host's TlsSetValue.
 */
export function tlsSetValueCode(at, trap){
    const slow = 29;
    return new Uint8Array([
        0x8b, 0x44, 0x24, 0x04,                                      // mov eax, [esp+4]
        0x83, 0xf8, TLS_SLOTS_IN_BLOCK,                              // cmp eax, 64
        0x73, slow - 9,                                              // jae slow
        0x8b, 0x54, 0x24, 0x08,                                      // mov edx, [esp+8]
        0x64, 0x89, 0x14, 0x85, ...imm32(TEB.TLS_SLOTS),             // mov fs:[0xe10+eax*4], edx
        0xb8, ...imm32(1),                                           // mov eax, 1
        0xc2, 0x08, 0x00,                                            // ret 8
        // slow:
        0xe9, ...imm32(trap - (at + slow + 5)),                      // jmp trap
    ]);
}

/**
 * The same five at 64 bits, where a 64-bit process runs no i386: the fields of
 * the 64-bit block through GS, the argument in ECX (and the value in RDX), the
 * slots a quadword each. A routine that hands an index past the block's
 * TlsSlots to the host jumps to its trap, whose rel32 is at `jump`.
 */
const gs = (/** @type {number} */ offset)=>[0x04, 0x25, ...imm32(offset)];

/** GetLastError at 64 bits: mov eax, gs:[0x68]; ret */
const getLastErrorLongCode = ()=>Uint8Array.of(
    0x65, 0x8b, ...gs(TEB64.LAST_ERROR), 0xc3);

/** SetLastError at 64 bits: mov gs:[0x68], ecx; ret */
const setLastErrorLongCode = ()=>Uint8Array.of(
    0x65, 0x89, 0x0c, 0x25, ...imm32(TEB64.LAST_ERROR), 0xc3);

/** GetCurrentThreadId at 64 bits: mov eax, gs:[0x48]; ret */
const getCurrentThreadIdLongCode = ()=>Uint8Array.of(
    0x65, 0x8b, ...gs(TEB64.THREAD_ID), 0xc3);

/**
 * TlsGetValue at 64 bits: the slot's quadword, the error cleared; past the
 * block's TlsSlots, the host's.
 *
 *     mov ecx, ecx; cmp ecx, 64; jae slow
 *     mov dword gs:[0x68], 0; mov rax, gs:[0x1480+rcx*8]; ret
 *     slow: jmp trap
 */
function tlsGetValueLongCode(){
    const slow = 29;
    const code = Uint8Array.of(
        0x89, 0xc9, 0x83, 0xf9, TLS_SLOTS_IN_BLOCK, 0x73, slow - 7,
        0x65, 0xc7, ...gs(TEB64.LAST_ERROR), ...imm32(0),
        0x65, 0x48, 0x8b, 0x04, 0xcd, ...imm32(TEB64.TLS_SLOTS),
        0xc3,
        0xe9, ...imm32(0));
    return { code, jump: slow + 1 };
}

/**
 * TlsSetValue at 64 bits: the value into the slot, the error left alone; past
 * the block's TlsSlots, the host's.
 *
 *     mov ecx, ecx; cmp ecx, 64; jae slow
 *     mov gs:[0x1480+rcx*8], rdx; mov eax, 1; ret
 *     slow: jmp trap
 */
function tlsSetValueLongCode(){
    const slow = 22;
    const code = Uint8Array.of(
        0x89, 0xc9, 0x83, 0xf9, TLS_SLOTS_IN_BLOCK, 0x73, slow - 7,
        0x65, 0x48, 0x89, 0x14, 0xcd, ...imm32(TEB64.TLS_SLOTS),
        0xb8, ...imm32(1),
        0xc3,
        0xe9, ...imm32(0));
    return { code, jump: slow + 1 };
}

/**
 * QueryPerformanceCounter as guest code: the counter of the block when it is
 * later than the last answer, else the last answer and one tick more, copied
 * into the caller's LARGE_INTEGER and kept as the last answer.
 *
 * The guest's clock does not move while the guest is running -- it is
 * credited between slices -- so two reads inside one slice found the same
 * counter. On a real machine the counter always moves between two reads, and
 * a program that times a stretch of its own code by two of them counts on
 * it: Diablo II's single-player server times each tick so and takes a zero
 * for a tick that did not happen, and once its tick ran inside one slice its
 * client never drew again. The answers stay what a trap would give, which
 * keeps the same last answer (`nextCount`).
 *
 * With threads on several executors the counter is read between two looks at
 * the block's sequence (`CLOCK.SEQUENCE`), and the last answer is moved by
 * `lock cmpxchg8b`, so every thread's answer is later than every answer
 * before it.
 *
 *     mov ecx, [esp+4]
 *     test ecx, ecx
 *     jz slow                     ; a null pointer is the host's, as before
 *     push ebx / esi / edi / ebp
 *     mov ebp, ecx
 *   read:
 *     mov eax, [sequence]
 *     test al, 1
 *     jnz spin                    ; the engine is writing the block
 *     mov edi, [counter]
 *     mov esi, [counter+4]
 *     cmp eax, [sequence]
 *     jne read
 *     mov eax, [last]
 *     mov edx, [last+4]
 *   next:                         ; ecx:ebx = the counter if later, else last + 1
 *     mov ebx, edi
 *     mov ecx, esi
 *     cmp ecx, edx
 *     ja swap
 *     jb bump
 *     cmp ebx, eax
 *     ja swap
 *   bump:
 *     mov ebx, eax
 *     mov ecx, edx
 *     add ebx, 1
 *     adc ecx, 0
 *   swap:
 *     lock cmpxchg8b [last]       ; edx:eax the last answer another took meanwhile
 *     jne next
 *     mov [ebp], ebx
 *     mov [ebp+4], ecx
 *     pop ebp / edi / esi / ebx
 *     mov eax, 1
 *     ret 4
 *   spin:
 *     pause
 *     jmp read
 *   slow:
 *     jmp trap
 *
 * @param {number} at     Where the code lands, for the jump to the trap.
 * @param {number} trap   The host's QueryPerformanceCounter.
 * @param {number} block  The clock block.
 */
export function queryPerformanceCounterCode(at, trap, block, perCount = 0){
    if (perCount > 0)
    {
        return queryPerformanceCounterTscCode(at, trap, block, perCount);
    }
    const slow = 114;
    const sequence = block + CLOCK.SEQUENCE;
    const counter = block + CLOCK.COUNTER;
    const last = block + CLOCK.LAST;
    return new Uint8Array([
        0x8b, 0x4c, 0x24, 0x04,                                      // mov ecx, [esp+4]
        0x85, 0xc9,                                                  // test ecx, ecx
        0x0f, 0x84, ...imm32(slow - 12),                             // jz slow
        0x53, 0x56, 0x57, 0x55,                                      // push ebx, esi, edi, ebp
        0x89, 0xcd,                                                  // mov ebp, ecx
        // read: (18)
        0xa1, ...imm32(sequence),                                    // mov eax, [sequence]
        0xa8, 0x01,                                                  // test al, 1
        0x75, 110 - 27,                                              // jnz spin
        0x8b, 0x3d, ...imm32(counter),                               // mov edi, [counter]
        0x8b, 0x35, ...imm32(counter + 4),                           // mov esi, [counter+4]
        0x3b, 0x05, ...imm32(sequence),                              // cmp eax, [sequence]
        0x75, (18 - 47) & 0xff,                                      // jne read
        0xa1, ...imm32(last),                                        // mov eax, [last]
        0x8b, 0x15, ...imm32(last + 4),                              // mov edx, [last+4]
        ...counterTail(last),
        // spin: (110)
        0xf3, 0x90,                                                  // pause
        0xeb, (18 - 114) & 0xff,                                     // jmp read
        // slow: (114)
        0xe9, ...imm32(trap - (at + slow + 5)),                      // jmp trap
    ]);
}

/**
 * The counter's answer from the time-stamp counter rather than the block:
 * `rdtsc` divided by the time-stamp ticks of one count.
 *
 * The block moves only between slices, and a thread nobody else is ready
 * beside runs a turn of a million instructions: a game waiting for its next
 * frame by reading the counter in a loop that never calls the host read the
 * same count for the whole turn - 5 to 20 ms - and drew late, at intervals of
 * 12 and 21 ms where it meant 16.7, with a frame of 30 to 50 now and then.
 * The time-stamp counter is the guest's clock too, moving on at the page's
 * rate inside a slice (`readTsc` in cork-host.js), the same on every
 * executor and never backward; the last answer is kept as before, so every
 * answer is later than every one before it, the trap's included.
 *
 *     ...as above, to read:
 *     rdtsc                       ; edx:eax the time-stamp count
 *     mov ecx, eax / mov eax, edx / xor edx, edx / mov ebx, perCount
 *     div ebx / mov esi, eax      ; the high word's quotient
 *     mov eax, ecx / div ebx / mov edi, eax   ; and the low's, the remainder carried
 *     mov eax, [last] / mov edx, [last+4]
 *     ...as above, from next:
 *
 * @param {number} at @param {number} trap @param {number} block
 * @param {number} perCount  time-stamp ticks a count, a whole number
 */
function queryPerformanceCounterTscCode(at, trap, block, perCount){
    const slow = 104;
    const last = block + CLOCK.LAST;
    return new Uint8Array([
        0x8b, 0x4c, 0x24, 0x04,                                      // mov ecx, [esp+4]
        0x85, 0xc9,                                                  // test ecx, ecx
        0x0f, 0x84, ...imm32(slow - 12),                             // jz slow
        0x53, 0x56, 0x57, 0x55,                                      // push ebx, esi, edi, ebp
        0x89, 0xcd,                                                  // mov ebp, ecx
        // read: (18)
        0x0f, 0x31,                                                  // rdtsc
        0x89, 0xc1,                                                  // mov ecx, eax
        0x89, 0xd0,                                                  // mov eax, edx
        0x31, 0xd2,                                                  // xor edx, edx
        0xbb, ...imm32(perCount),                                    // mov ebx, perCount
        0xf7, 0xf3,                                                  // div ebx
        0x89, 0xc6,                                                  // mov esi, eax
        0x89, 0xc8,                                                  // mov eax, ecx
        0xf7, 0xf3,                                                  // div ebx
        0x89, 0xc7,                                                  // mov edi, eax
        0xa1, ...imm32(last),                                        // mov eax, [last]
        0x8b, 0x15, ...imm32(last + 4),                              // mov edx, [last+4]
        ...counterTail(last),
        // slow: (104)
        0xe9, ...imm32(trap - (at + slow + 5)),                      // jmp trap
    ]);
}

/**
 * Both 32-bit counters' end, 52 bytes from `next`: edi:esi the count read,
 * edx:eax the last answer; the later of the count and the last answer and
 * one, moved into the last answer and the caller's LARGE_INTEGER.
 *
 * @param {number} last  the last answer's address
 */
function counterTail(last){
    return [
        // next: (+0)
        0x89, 0xfb,                                                  // mov ebx, edi
        0x89, 0xf1,                                                  // mov ecx, esi
        0x39, 0xd1,                                                  // cmp ecx, edx
        0x77, 24 - 8,                                                // ja swap
        0x72, 14 - 10,                                               // jb bump
        0x39, 0xc3,                                                  // cmp ebx, eax
        0x77, 24 - 14,                                               // ja swap
        // bump: (+14)
        0x89, 0xc3,                                                  // mov ebx, eax
        0x89, 0xd1,                                                  // mov ecx, edx
        0x83, 0xc3, 0x01,                                            // add ebx, 1
        0x83, 0xd1, 0x00,                                            // adc ecx, 0
        // swap: (+24)
        0xf0, 0x0f, 0xc7, 0x0d, ...imm32(last),                      // lock cmpxchg8b [last]
        0x75, (0 - 34) & 0xff,                                       // jne next
        0x89, 0x5d, 0x00,                                            // mov [ebp], ebx
        0x89, 0x4d, 0x04,                                            // mov [ebp+4], ecx
        0x5d, 0x5f, 0x5e, 0x5b,                                      // pop ebp, edi, esi, ebx
        0xb8, ...imm32(1),                                           // mov eax, 1
        0xc2, 0x04, 0x00,                                            // ret 4
    ];
}

/**
 * QueryPerformanceCounter's x86-64, for a 64-bit process: the routine above
 * under the x64 convention -- the LARGE_INTEGER in RCX, which a null leaves
 * for the trap untouched -- the block's address in R8 and the counter read
 * whole between two looks at the sequence, the last answer moved by
 * `lock cmpxchg` on its quadword. It changes RAX, RDX, R8 and R9 alone, the
 * registers a callee may.
 *
 *     test rcx, rcx / jz slow
 *     mov r8d, block
 *   read:
 *     mov eax, [r8+sequence] / test al, 1 / jnz spin
 *     mov r9, [r8+counter]
 *     cmp eax, [r8+sequence] / jne read
 *     mov rax, [r8+last]
 *   next:                         ; rdx = the counter if later, else last + 1
 *     mov rdx, r9 / cmp rdx, rax / ja swap
 *     lea rdx, [rax+1]
 *   swap:
 *     lock cmpxchg [r8+last], rdx / jne next
 *     mov [rcx], rdx / mov eax, 1 / ret
 *   spin: pause / jmp read
 *   slow: jmp trap
 *
 * @param {number} at @param {number} trap @param {number} block  below 4 GiB
 */
export function queryPerformanceCounterCode64(at, trap, block, perCount = 0){
    if (perCount > 0)
    {
        // As the 32-bit routine's: rdtsc / perCount for the count read
        // (`queryPerformanceCounterTscCode`), and the same end from next.
        const slow = 77;
        return new Uint8Array([
            0x48, 0x85, 0xc9,                                        // test rcx, rcx
            0x0f, 0x84, ...imm32(slow - 9),                          // jz slow
            0x41, 0xb8, ...imm32(block),                             // mov r8d, block
            // read: (15)
            0x0f, 0x31,                                              // rdtsc
            0x48, 0xc1, 0xe2, 0x20,                                  // shl rdx, 32
            0x48, 0x09, 0xd0,                                        // or rax, rdx
            0x31, 0xd2,                                              // xor edx, edx
            0x41, 0xb9, ...imm32(perCount),                          // mov r9d, perCount
            0x49, 0xf7, 0xf1,                                        // div r9
            0x49, 0x89, 0xc1,                                        // mov r9, rax
            0x49, 0x8b, 0x80, ...imm32(CLOCK.LAST),                  // mov rax, [r8+last]
            // next: (45)
            0x4c, 0x89, 0xca,                                        // mov rdx, r9
            0x48, 0x39, 0xc2,                                        // cmp rdx, rax
            0x77, 57 - 53,                                           // ja swap
            0x48, 0x8d, 0x50, 0x01,                                  // lea rdx, [rax+1]
            // swap: (57)
            0xf0, 0x49, 0x0f, 0xb1, 0x90, ...imm32(CLOCK.LAST),      // lock cmpxchg [r8+last], rdx
            0x75, (45 - 68) & 0xff,                                  // jne next
            0x48, 0x89, 0x11,                                        // mov [rcx], rdx
            0xb8, ...imm32(1),                                       // mov eax, 1
            0xc3,                                                    // ret
            // slow: (77)
            0xe9, ...imm32(trap - (at + slow + 5)),                  // jmp trap
        ]);
    }
    const slow = 85;
    return new Uint8Array([
        0x48, 0x85, 0xc9,                                            // test rcx, rcx
        0x0f, 0x84, ...imm32(slow - 9),                              // jz slow
        0x41, 0xb8, ...imm32(block),                                 // mov r8d, block
        // read: (15)
        0x41, 0x8b, 0x80, ...imm32(CLOCK.SEQUENCE),                  // mov eax, [r8+sequence]
        0xa8, 0x01,                                                  // test al, 1
        0x75, 81 - 26,                                               // jnz spin
        0x4d, 0x8b, 0x88, ...imm32(CLOCK.COUNTER),                   // mov r9, [r8+counter]
        0x41, 0x3b, 0x80, ...imm32(CLOCK.SEQUENCE),                  // cmp eax, [r8+sequence]
        0x75, (15 - 42) & 0xff,                                      // jne read
        0x49, 0x8b, 0x80, ...imm32(CLOCK.LAST),                      // mov rax, [r8+last]
        // next: (49)
        0x4c, 0x89, 0xca,                                            // mov rdx, r9
        0x48, 0x39, 0xc2,                                            // cmp rdx, rax
        0x77, 61 - 57,                                               // ja swap
        0x48, 0x8d, 0x50, 0x01,                                      // lea rdx, [rax+1]
        // swap: (61)
        0xf0, 0x49, 0x0f, 0xb1, 0x90, ...imm32(CLOCK.LAST),          // lock cmpxchg [r8+last], rdx
        0x75, (49 - 72) & 0xff,                                      // jne next
        0x48, 0x89, 0x11,                                            // mov [rcx], rdx
        0xb8, ...imm32(1),                                           // mov eax, 1
        0xc3,                                                        // ret
        // spin: (81)
        0xf3, 0x90,                                                  // pause
        0xeb, (15 - 85) & 0xff,                                      // jmp read
        // slow: (85)
        0xe9, ...imm32(trap - (at + slow + 5)),                      // jmp trap
    ]);
}

/**
 * QueryPerformanceFrequency's x86-64: the frequency into the LARGE_INTEGER in
 * RCX, a null left for the trap.
 *
 * @param {number} at @param {number} trap @param {number} [frequency]  a dword, zero-extended
 */
export function queryPerformanceFrequencyCode64(at, trap,
    frequency = Number(PERFORMANCE_FREQUENCY))
{
    const slow = 19;
    return new Uint8Array([
        0x48, 0x85, 0xc9,                                            // test rcx, rcx
        0x74, slow - 5,                                              // jz slow
        0xb8, ...imm32(frequency),                                   // mov eax, frequency
        0x48, 0x89, 0x01,                                            // mov [rcx], rax
        0xb8, ...imm32(1),                                           // mov eax, 1
        0xc3,                                                        // ret
        // slow: (19)
        0xe9, ...imm32(trap - (at + slow + 5)),                      // jmp trap
    ]);
}

/**
 * GetTickCount's x86-64: as `tickCountCode`, the block's word read through an absolute
 * address.
 *
 * @param {number} block  below 4 GiB @param {number} [perMs]
 */
export function tickCountCode64(block, perMs = 0){
    return perMs > 0 ? new Uint8Array([
        0x0f, 0x31,                                                  // rdtsc
        0x48, 0xc1, 0xe2, 0x20,                                      // shl rdx, 32
        0x48, 0x09, 0xd0,                                            // or rax, rdx
        0x31, 0xd2,                                                  // xor edx, edx
        0xb9, ...imm32(perMs),                                       // mov ecx, perMs
        0x48, 0xf7, 0xf1,                                            // div rcx
        0xc3,                                                        // ret
    ]) : new Uint8Array([
        0x8b, 0x04, 0x25, ...imm32(block + CLOCK.TICKS),             // mov eax, [block+ticks]
        0xc3,                                                        // ret
    ]);
}

/**
 * QueryPerformanceFrequency as guest code. The frequency is a constant of
 * this machine, so it is an immediate rather than a word of the block.
 *
 * @param {number} at @param {number} trap
 * @param {number} [frequency]
 */
export function queryPerformanceFrequencyCode(at, trap, frequency = Number(PERFORMANCE_FREQUENCY)){
    const slow = 29;
    return new Uint8Array([
        0x8b, 0x4c, 0x24, 0x04,                                      // mov ecx, [esp+4]
        0x85, 0xc9,                                                  // test ecx, ecx
        0x74, slow - 8,                                              // jz slow
        0xc7, 0x01, ...imm32(frequency),                             // mov dword [ecx], frequency
        0xc7, 0x41, 0x04, ...imm32(0),                               // mov dword [ecx+4], 0
        0xb8, ...imm32(1),                                           // mov eax, 1
        0xc2, 0x04, 0x00,                                            // ret 4
        // slow:
        0xe9, ...imm32(trap - (at + slow + 5)),                      // jmp trap
    ]);
}

/**
 * Sleep as guest code: Sleep(0) gives the rest of the turn to a thread ready to
 * run, and returns at once when none is -- which the guest reads in the
 * kernel's word (`readyWord`) and answers by itself, with no crossing. Every
 * other call, a time to sleep or a thread waiting to run, goes to the host.
 * Call of Duty 4's threads waited on each other with Sleep(0) round and round,
 * 16.8 million calls a run, four of every five crossings into the host; on
 * another executor each waited for the process's executor to answer.
 *
 * SleepEx(0, FALSE) is the same call (its page: not alertable, it is Sleep) and
 * answers zero, which eax then holds: a .NET runtime yields with it, thousands
 * of times a second in a game's frame. An alertable one is the host's, which
 * has the thread's queued routines to run.
 *
 *     mov eax, [esp+4]        ; dwMilliseconds
 *     test eax, eax           ; SleepEx: or eax, [esp+8], bAlertable
 *     jnz slow
 *     cmp dword [word], 0     ; threads ready with no executor
 *     jne slow
 *     ret 4                   ; SleepEx: ret 8
 *   slow:
 *     jmp trap
 *
 * @param {number} at    Where the code lands, for the jump to the trap.
 * @param {number} trap  The host's Sleep, or its SleepEx.
 * @param {number} word  The kernel's count of threads waiting to run.
 * @param {boolean} [ex]  SleepEx's two arguments rather than Sleep's one.
 */
export function sleepCode(at, trap, word, ex = false){
    const test = ex ? [0x0b, 0x44, 0x24, 0x08] : [0x85, 0xc0];
    const slow = 18 + test.length;
    return new Uint8Array([
        0x8b, 0x44, 0x24, 0x04,                                      // mov eax, [esp+4]
        ...test,
        0x75, slow - 6 - test.length,                                // jnz slow
        0x83, 0x3d, ...imm32(word), 0x00,                            // cmp dword [word], 0
        0x75, 3,                                                     // jne slow
        0xc2, ex ? 0x08 : 0x04, 0x00,                                // ret
        // slow:
        0xe9, ...imm32(trap - (at + slow + 5)),                      // jmp trap
    ]);
}

/**
 * GetTickCount as guest code, and WINMM's timeGetTime (`win32/module.js`): no argument and
 * no failure, so no trap to leave for. Counted from the time-stamp counter, which goes on
 * inside a turn: the block's word is the turn's start, and a game that times its frames by
 * timeGetTime was told the frame before's.
 *
 * @param {number} block
 * @param {number} [perMs]  time-stamp ticks a millisecond, a whole number; 0 for the word
 */
export function tickCountCode(block, perMs = 0){
    return perMs > 0 ? new Uint8Array([
        0x0f, 0x31,                                                  // rdtsc
        0x50,                                                        // push eax
        0x89, 0xd0,                                                  // mov eax, edx
        0x31, 0xd2,                                                  // xor edx, edx
        0xb9, ...imm32(perMs),                                       // mov ecx, perMs
        0xf7, 0xf1,                                                  // div ecx
        0x58,                                                        // pop eax
        0xf7, 0xf1,                                                  // div ecx, the rest carried
        0xc3,                                                        // ret
    ]) : new Uint8Array([
        0xa1, ...imm32(block + CLOCK.TICKS),                         // mov eax, [block+8]
        0xc3,                                                        // ret
    ]);
}

/**
 * Builds the function table: name -> { argBytes, handler }.
 *
 * All of these are stdcall, which is the bridge's default, so none of them says
 * so. `argBytes` is the size of the argument list the guest compiled against.
 *
 * @param {ProcessHost} host
 */
export function createProcessFunctions(host){
    const { guest } = host;
    const width = pointerWidth(host.pointerSize);
    const timeNow = host.timeNow ?? host.now;
    const wallNow = host.wallNow ?? host.systemTimeMs;
    const performanceFrequency = host.performanceFrequency ?? Number(PERFORMANCE_FREQUENCY);
    if (!Number.isInteger(performanceFrequency) || performanceFrequency < 1
        || performanceFrequency > 0xffffffff)
    {
        throw new Error(`kernel32: the performance frequency is a whole number of ticks `
            + `from 1 to 4294967295 a second, not ${performanceFrequency}`);
    }
    // Time-stamp ticks a count, where they are a whole number: the counter's
    // guest code then reads rdtsc (`queryPerformanceCounterTscCode`), else the block.
    const perCount = (host.timeStampMhz ?? 0) * 1_000_000 / performanceFrequency;
    const timeStampPerCount = Number.isInteger(perCount) && perCount >= 1
        && perCount <= 0xffffffff ? perCount : 0;
    /**
     * Slot bookkeeping is process-wide, the values in them are not.
     *
     * A slot holds a generation rather than a boolean: an index is reused after
     * TlsFree, and a thread that never touched the new slot must read zero
     * rather than whatever it left in the old one. Comparing generations makes
     * a stale value unreachable without having to walk every thread on TlsAlloc.
     *
     * @type {(number | null)[]}
     */
    const slots = new Array(TLS_SLOTS).fill(null);
    // Index 0 is taken before the program runs and never handed out, so it
    // reads as zero in every thread until a program writes it, as Windows
    // answers TlsGetValue(0): the system's own libraries hold it there.
    slots[0] = 0;
    let generation = 0;

    // The thread block at the process's width: the last error's offset, and
    // TlsSlots', a pointer each.
    const blocks = blockLayouts(host.pointerSize);
    const { stateOf, setError, lastErrorOf } = host.threadState
        ?? createThreadState(host.currentThread, guest, blocks.teb);
    const processors = host.processors;

    /** @param {number} group  A WORD: ALL_PROCESSOR_GROUPS or 0, the only one. */
    const processorsIn = group=>{
        const wanted = group & 0xffff;
        if (wanted !== ALL_PROCESSOR_GROUPS && wanted !== 0)
        {
            setError(ERROR_INVALID_PARAMETER);
            return 0;
        }
        return processors.count();
    };

    /** SetProcessPriorityBoost's setting. */
    let priorityBoostDisabled = false;

    /** The process's place in the shutdown order, which it may move. */
    const shutdown = { level: SHUTDOWN_DEFAULT_LEVEL, flags: 0 };
    /** The restart registered. @type {{ line: string, flags: number } | null} */
    let restart = null;

    /**
     * GetModuleHandle's answer for a name already read, null for the running
     * image; nothing is loaded by asking.
     *
     * @param {string | null} name
     */
    const moduleHandleOf = name=>{
        const handle = host.moduleHandle(name);
        if (handle === 0)
        {
            setError(ERROR_MOD_NOT_FOUND);
        }
        return handle;
    };

    /**
     * GetModuleHandleEx, reading a name with `read`: GetModuleHandle that
     * takes a reference as LoadLibrary does unless told not to -- or for
     * good, pinned -- and that finds a module by an address inside it too.
     *
     * @param {(pointer: number) => string} read
     */
    const moduleHandleEx = read=>({
        argBytes: 12,
        /** @param {number[]} args */
        handler: ([flags, name, out])=>{
            const PIN = 1;
            const UNCHANGED_REFCOUNT = 2;
            const FROM_ADDRESS = 4;
            const asked = flags >>> 0;
            const both = PIN | UNCHANGED_REFCOUNT;
            if ((out >>> 0) === 0 || (asked & both) === both
                || (asked & ~(both | FROM_ADDRESS)) !== 0)
            {
                // Refused with somewhere to say it, it says no module.
                if (wholeAddress(out) !== 0)
                {
                    guest.setPtr(wholeAddress(out), 0);
                }
                setError(ERROR_INVALID_PARAMETER);
                return 0;
            }
            const base = (asked & FROM_ADDRESS) !== 0
                ? host.moduleContaining?.(name) ?? 0
                : host.moduleHandle((name >>> 0) === 0 ? null : read(wholeAddress(name)));
            guest.setPtr(wholeAddress(out), base);
            if (base === 0)
            {
                setError(ERROR_MOD_NOT_FOUND);
                return 0;
            }
            if ((asked & UNCHANGED_REFCOUNT) === 0)
            {
                host.holdModule?.(base, (asked & PIN) !== 0);
            }
            return 1;
        },
    });

    /**
     * The guest-side paths, placed once and shared by the exports that use
     * them: reading and writing the last error, and reading and writing a TLS
     * slot.
     *
     * @type {{ getLastError: number, setLastError: number, tlsGetValue: number,
     *     tlsSetValue: number, getCurrentThreadId: number } | null}
     */
    let fastPaths = null;
    /** @param {import('./sync.js').GuestBuilder} builder */
    const placed = builder=>{
        if (fastPaths)
        {
            return fastPaths;
        }
        if (!host.allocate)
        {
            throw new Error('kernel32: guest-side paths need memory to be placed in');
        }
        const allocate = host.allocateCode ?? host.allocate;
        const getTrap = builder.register('<tls-get>', {
            argBytes: 4,
            /** @param {number[]} args */
            handler: args=>table.TlsGetValue.handler(args),
        });
        const setTrap = builder.register('<tls-set>', {
            argBytes: 8,
            /** @param {number[]} args */
            handler: args=>table.TlsSetValue.handler(args),
        });
        /** @param {(at: number) => Uint8Array} code */
        // Where the machine's memory has no room, none is placed: the export
        // stays its host handler.
        const place = code=>{
            const at = allocate(code(0).length);
            if (at !== 0)
            {
                guest.setBytes(at, code(at));
            }
            return at;
        };
        fastPaths = {
            getLastError: place(()=>getLastErrorCode()),
            getCurrentThreadId: place(()=>getCurrentThreadIdCode()),
            setLastError: place(()=>setLastErrorCode()),
            tlsGetValue: place(at=>tlsGetValueCode(at, getTrap)),
            tlsSetValue: place(at=>tlsSetValueCode(at, setTrap)),
        };
        return fastPaths;
    };

    /**
     * The clock in guest memory: made on the first bind of a clock export,
     * and kept current by the engine from there on.
     *
     * @type {number}
     */
    let clockAt = 0;
    /** The seqlock's words as the engine writes them, made once: the clock moves at every turn. */
    const clockWords = new Int32Array(CLOCK.WORDS);
    /** @param {number} milliseconds */
    const ticksOf = milliseconds=>BigInt(
        Math.round(milliseconds * performanceFrequency / 1000));
    /** The counter's last answer, where there is no block to keep it in. */
    let lastCount = 0n;
    /**
     * The counter's next answer, the host's as the guest routine's: the
     * clock's when it is later than the last answer, else the last answer and
     * one tick more (`queryPerformanceCounterCode`), kept as the last answer
     * where the routine keeps it too.
     */
    const nextCount = ()=>{
        const clock = ticksOf(timeNow());
        if (clockAt === 0)
        {
            lastCount = clock > lastCount ? clock : lastCount + 1n;
            return lastCount;
        }
        const at = clockAt + CLOCK.LAST;
        let last = BigInt(guest.u32(at)) | BigInt(guest.u32(at + 4)) << 32n;
        for (;;)
        {
            const answer = clock > last ? clock : last + 1n;
            if (host.compareExchangeU64 === undefined)
            {
                guest.set64(at, answer);
                return answer;
            }
            // As the routine's `lock cmpxchg8b`: another thread's answer taken
            // meanwhile is the last one to be later than.
            const was = host.compareExchangeU64(at, last, answer);
            if (was === last)
            {
                return answer;
            }
            last = was;
        }
    };
    /**
     * The block's seqlock over the RAM itself (Cellar's), where the memory layer has
     * its words shared: written at every turn by Atomics, its generation odd while it
     * is, which the guest's routines read as the block's sequence.
     *
     * @type {ReturnType<typeof openSeqlock> | null}
     */
    let clockLock = null;
    /** @param {import('../../../system/guest-time.js').ClockReading} [times] */
    const refreshClock = times=>{
        if (clockAt === 0)
        {
            return;
        }
        const milliseconds = times ? times[UPTIME_MS] : host.now();
        // In plain numbers, exact to 2^53 ticks: a BigInt here was four
        // allocations wherever guest time moved, thousands of times a second.
        const counter = Math.round(milliseconds * performanceFrequency / 1000);
        clockWords[0] = counter % 0x100000000 | 0;
        clockWords[1] = Math.floor(counter / 0x100000000) | 0;
        clockWords[2] = Math.floor(milliseconds) | 0;
        if (clockLock !== null)
        {
            clockLock.write(clockWords);
            return;
        }
        // RAM of the process's own, which no other executor reads: the words
        // written between its turns, the sequence left even.
        for (let word = 0; word < CLOCK.WORDS; word++)
        {
            guest.set32(clockAt + CLOCK.COUNTER + 4 * word, clockWords[word]);
        }
    };
    /**
     * The block, taken once and alone on its page, with the engine told where
     * it is. Zero when this build has nowhere to put it or nobody to keep it
     * current, and then every clock export stays a trap.
     */
    const clockBlock = ()=>{
        if (clockAt !== 0 || !host.allocate || !host.publishClock)
        {
            return clockAt;
        }
        // A page-aligned span out of what the heap hands back, which is
        // aligned to nothing in particular.
        const span = host.allocate(CLOCK.SIZE + PAGE);
        if (span === 0)
        {
            return 0;
        }
        clockAt = (span + PAGE - 1) & ~(PAGE - 1);
        const words = host.wordsOver?.(clockAt, CLOCK.SIZE) ?? null;
        if (words !== null)
        {
            // A seqlock begins at generation 0, the last answer at none.
            words.fill(0);
            clockLock = openSeqlock(createSeqlockMemory({ words: CLOCK.WORDS,
                memory: /** @type {SharedArrayBuffer} */ (words.buffer), at: words.byteOffset }));
        }
        refreshClock();
        host.publishClock(refreshClock);
        return clockAt;
    };
    /**
     * The clock routines, placed once and shared by the exports that read
     * them.
     *
     * @type {{ counter: number, frequency: number, ticks: number } | null}
     */
    let clocks = null;
    /** @param {import('./sync.js').GuestBuilder} builder */
    const placedClocks = builder=>{
        if (clocks)
        {
            return clocks;
        }
        const block = clockBlock();
        const allocate = host.allocateCode ?? host.allocate;
        /**
         * One routine, or the trap it would have fallen back to when there is
         * nowhere to put it: an export whose address is zero is no export.
         *
         * @param {string} label @param {string} name
         * @param {(at: number, trap: number) => Uint8Array} code
         */
        const place = (label, name, code)=>{
            const trap = builder.register(label, {
                argBytes: argBytesOf(table[name]),
                /** @param {number[]} args */
                handler: args=>table[name].handler(args),
            });
            if (block === 0 || !allocate)
            {
                return trap;
            }
            // Sized by a throwaway rendering: every encoding here is a fixed
            // length, so the bytes depend on where they land only through the
            // one relative jump.
            const at = allocate(code(0, trap).length);
            guest.setBytes(at, code(at, trap));
            return at;
        };
        const long = host.pointerSize === 8;
        clocks = {
            counter: place('<performance-counter>', 'QueryPerformanceCounter',
                (at, trap)=>(long ? queryPerformanceCounterCode64 : queryPerformanceCounterCode)(
                    at, trap, block, timeStampPerCount)),
            frequency: place('<performance-frequency>', 'QueryPerformanceFrequency',
                (at, trap)=>(long ? queryPerformanceFrequencyCode64
                    : queryPerformanceFrequencyCode)(at, trap, performanceFrequency)),
            ticks: place('<tick-count>', 'GetTickCount',
                ()=>(long ? tickCountCode64 : tickCountCode)(block,
                    (host.timeStampMhz ?? 0) * 1000)),
        };
        return clocks;
    };

    /** Where Sleep's guest code went, and SleepEx's, once placed. @type {Map<string, number>} */
    const sleepAt = new Map();
    /** The word of the kernel's both read, once asked for. @type {number | null} */
    let readyWord = null;
    /**
     * Sleep's guest code, or SleepEx's, and the word of the kernel's it reads,
     * placed on the first bind (`sleepCode`).
     *
     * @param {import('./sync.js').GuestBuilder} builder
     * @param {{ argBytes?: number, sig?: string, handler: (args: number[]) => any } | null} [ex]
     *     SleepEx's
     *     entry, which is another module's (the alertable waits'); absent, Sleep
     */
    const placedSleep = (builder, ex = null)=>{
        const name = ex ? 'KERNEL32.dll!SleepEx' : 'KERNEL32.dll!Sleep';
        const already = sleepAt.get(name);
        if (already !== undefined)
        {
            return already;
        }
        const entry = ex ?? table.Sleep;
        const trap = builder.register(name, {
            argBytes: argBytesOf(entry),
            /** @param {number[]} args */
            handler: args=>entry.handler(args),
        });
        const allocate = host.allocateCode ?? host.allocate;
        if (!host.allocate || !allocate || !host.readyWord)
        {
            sleepAt.set(name, trap);
            return trap;
        }
        if (readyWord === null)
        {
            readyWord = host.allocate(4);
            host.readyWord(readyWord);
        }
        const at = allocate(sleepCode(0, trap, readyWord, ex !== null).length);
        guest.setBytes(at, sleepCode(at, trap, readyWord, ex !== null));
        sleepAt.set(name, at);
        return at;
    };

    /**
     * A clock export's guest routine, where there is one to have.
     *
     * Without an allocator, or without an engine to keep the block current,
     * there is no entry at all rather than an entry that answers with the
     * trap: an export bound the ordinary way carries its own name, and that
     * name is what a profile of the run reads.
     *
     * @param {'counter' | 'frequency' | 'ticks'} which
     */
    const clockGuest = which=>(host.allocate && host.publishClock
        ? {
            /** @param {import('./sync.js').GuestBuilder} builder */
            guest: builder=>placedClocks(builder)[which],
            // Its x86-64 in a 64-bit process, placed the same way.
            guestLong: true,
        }
        : {});

    /**
     * The running thread's TlsSlots, when `slot` is one of those its block
     * holds: there the block is the value's one record, which the guest-side
     * paths read and write without asking. Zero past them, or for a thread
     * with no block -- a build with no process blocks assembled keeps every
     * value here, which is what the tests drive.
     *
     * @param {number} slot
     */
    const blockFor = slot=>(slot < TLS_SLOTS_IN_BLOCK && host.tlsBlock ? host.tlsBlock() : 0);

    /** @param {number} index */
    const validSlot = index=>index >= 0 && index < TLS_SLOTS && slots[index] !== null;

    /**
     * Clears a slot in every thread's block, or in the running
     * thread's alone where the host cannot name the others.
     *
     * @param {number} index  Below TLS_SLOTS_IN_BLOCK.
     */
    const zeroInEveryBlock = index=>{
        if (!host.allThreads)
        {
            const block = blockFor(index);
            if (block !== 0)
            {
                guest.setPtr(block + index * width.size, 0);
            }
            return;
        }
        for (const thread of host.allThreads())
        {
            const teb = thread.tebAddress ?? 0;
            const block = teb === 0 ? 0 : teb + blocks.teb.TLS_SLOTS;
            if (block !== 0)
            {
                guest.setPtr(block + index * width.size, 0);
            }
        }
    };

    const told = host.version ?? DEFAULT_VERSION;

    /**
     * GetVersionEx in either spelling. The size field is how the caller says
     * which of the two structures it allocated, and an unrecognised one means
     * writing past the end of something, so nothing is written.
     *
     * @param {number} address @param {boolean} wide
     */
    const versionEx = (address, wide)=>{
        const layout = wide ? OSVERSIONINFO_W : OSVERSIONINFO_A;
        const declared = guest.u32(address);
        if (declared !== layout.SIZE && declared !== layout.EX_SIZE)
        {
            setError(ERROR_INSUFFICIENT_BUFFER);
            return 0;
        }

        // Built whole and written from the second field on, so the caller's
        // own size field survives and the rest of szCSDVersion is cleared
        // rather than left as whatever was there.
        const struct = new Uint8Array(declared);
        const view = new DataView(struct.buffer);
        view.setUint32(4, told.major, true);
        view.setUint32(8, told.minor, true);
        view.setUint32(12, told.build, true);
        view.setUint32(16, told.platformId, true);
        for (let at = 0; at < told.csdVersion.length; at++)
        {
            const code = told.csdVersion.charCodeAt(at);
            if (wide)
            {
                view.setUint16(CSD_VERSION + at * 2, code, true);
            }
            else
            {
                struct[CSD_VERSION + at] = code & 0xff;
            }
        }
        if (declared === layout.EX_SIZE)
        {
            view.setUint16(layout.EXTENDED, told.servicePackMajor, true);
            view.setUint16(layout.EXTENDED + 2, told.servicePackMinor, true);
            view.setUint16(layout.EXTENDED + 4, told.suiteMask, true);
            struct[layout.EXTENDED + 6] = told.productType;
        }
        guest.setBytes(address + 4, struct.subarray(4));
        return 1;
    };

    /**
     * VerifyVersionInfo in either spelling: the request's fields, read
     * whatever its size field says, against the version GetVersionEx answers.
     *
     * @param {number[]} args @param {boolean} wide
     */
    const verify = ([pointer, typeMask, maskLow, maskHigh], wide)=>{
        const at = wholeAddress(pointer);
        const extended = at + (wide ? OSVERSIONINFO_W : OSVERSIONINFO_A).EXTENDED;
        const answer = verifyVersion(told, {
            major: guest.u32(at + 4),
            minor: guest.u32(at + 8),
            build: guest.u32(at + 12),
            platformId: guest.u32(at + 16),
            servicePackMajor: guest.u16(extended),
            servicePackMinor: guest.u16(extended + 2),
            suiteMask: guest.u16(extended + 4),
            productType: guest.u8(extended + 6),
        }, typeMask, BigInt(maskLow >>> 0) | BigInt(maskHigh >>> 0) << 32n);
        if (answer === 'met')
        {
            return 1;
        }
        setError(answer === 'invalid' ? ERROR_BAD_ARGUMENTS : ERROR_OLD_WIN_VERSION);
        return 0;
    };
    const { setRegisters } = host;

    // Named, because the fibre-local entry points below are the thread-local
    // ones under different names and call them rather than repeating them.
    /**
     * @type {Record<string, { argBytes?: number, sig?: string, handler: Function,
     *     guest?: (builder: import('./sync.js').GuestBuilder) => number,
     *     code?: () => Uint8Array, quadwords?: number[], sizes?: number[], returns?: string }>}
     */
    const table = {
        SetLastError: {
            sig: 'VOID SetLastError(DWORD dwErrCode)',
            /** @param {number[]} args */
            handler: ([code])=>{
                setError(code);
                return 0;
            },
            /** @param {import('./sync.js').GuestBuilder} builder */
            guest: builder=>placed(builder).setLastError,
        },

        GetLastError: {
            sig: 'DWORD GetLastError(VOID)',
            handler: ()=>lastErrorOf(),
            /** @param {import('./sync.js').GuestBuilder} builder */
            guest: builder=>placed(builder).getLastError,
        },

        GetCurrentThreadId: {
            sig: 'DWORD GetCurrentThreadId(VOID)',
            handler: ()=>host.currentThread().id >>> 0,
            /** @param {import('./sync.js').GuestBuilder} builder */
            guest: builder=>placed(builder).getCurrentThreadId,
        },

        /**
         * The running stack's whole span, from the thread block: the bottom
         * of its reservation and its base - a fiber's while one runs.
         */
        GetCurrentThreadStackLimits: {
            sig: 'VOID GetCurrentThreadStackLimits(PULONG_PTR LowLimit, PULONG_PTR HighLimit)',
            /** @param {number[]} args */
            handler: ([low, high])=>{
                const teb = host.currentThread().tebAddress >>> 0;
                const long = host.pointerSize === 8;
                /** @param {number} at */
                const read = at=>(long
                    ? guest.u64(at)
                    : BigInt(guest.u32(at)));
                /** @param {number} at @param {bigint} value */
                const write = (at, value)=>(long ? guest.set64(at, value)
                    : guest.set32(at, Number(value)));
                write(wholeAddress(low), read(teb + blocks.teb.DEALLOCATION_STACK));
                write(wholeAddress(high), read(teb + blocks.teb.STACK_BASE));
                return 0;
            },
        },

        GetCurrentProcessId: {
            sig: 'DWORD GetCurrentProcessId(VOID)',
            // Windows hands out multiples of four; a program that prints it or
            // uses it to name a mutex only needs it stable and non-zero.
            handler: ()=>(host.processId ?? 0x1000) >>> 0,
        },

        GetCurrentProcess: {
            sig: 'HANDLE GetCurrentProcess(VOID)',
            handler: ()=>CURRENT_PROCESS,
            code: ()=>Uint8Array.from([0x83, 0xc8, 0xff, 0xc3]),        // or eax, -1; ret
        },

        /**
         * The Windows version the process's image says it was built for: the
         * subsystem version in its optional header, major in the high word. Zero
         * names the calling process, as its own id does; another process's
         * image is not this one's to read.
         */
        GetProcessVersion: {
            sig: 'DWORD GetProcessVersion(DWORD ProcessId)',
            /** @param {number[]} args */
            handler: ([id])=>{
                if ((id >>> 0) !== 0 && (id >>> 0) !== ((host.processId ?? 0x1000) >>> 0))
                {
                    setError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const base = moduleHandleOf(null);
                const optional = base + guest.u32(base + 0x3c) + 24;
                const words = guest.u32(optional + 48);
                return ((words & 0xffff) << 16 | words >>> 16) >>> 0;
            },
        },

        GetModuleHandleA: {
            sig: 'HMODULE GetModuleHandleA(LPCSTR lpModuleName)',
            /** @param {number[]} args */
            handler: ([pointer])=>moduleHandleOf(pointer === 0
                ? null
                : guest.cstr(wholeAddress(pointer), WHOLE_NAME)),
        },

        GetModuleHandleW: {
            sig: 'HMODULE GetModuleHandleW(LPCWSTR lpModuleName)',
            /** @param {number[]} args */
            handler: ([pointer])=>moduleHandleOf(pointer === 0
                ? null
                : guest.wstr(wholeAddress(pointer), WHOLE_NAME * 2) ?? ''),
        },

        GetModuleHandleExA: signed(
            'BOOL GetModuleHandleExA(DWORD dwFlags, '
                + 'LPCSTR lpModuleName, HMODULE *phModule)',
            moduleHandleEx(pointer=>guest.cstr(pointer, WHOLE_NAME))),

        GetModuleHandleExW: signed(
            'BOOL GetModuleHandleExW(DWORD dwFlags, '
                + 'LPCWSTR lpModuleName, HMODULE *phModule)',
            moduleHandleEx(pointer=>
                guest.wstr(pointer, WHOLE_NAME * 2) ?? '')),

        /**
         * A desktop on mains power: online, no system battery, its charge and
         * both lifetimes unknown.
         */
        GetSystemPowerStatus: {
            sig: 'BOOL GetSystemPowerStatus(LPSYSTEM_POWER_STATUS lpSystemPowerStatus)',
            /** @param {number[]} args */
            handler: ([status])=>{
                if (wholeAddress(status) === 0)
                {
                    setError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                // On mains, no battery, its charge and times unknown.
                const at = wholeAddress(status);
                guest.set32(at, 1 | 128 << 8 | 255 << 16);
                guest.set32(at + 4, 0xffffffff);
                guest.set32(at + 8, 0xffffffff);
                return 1;
            },
        },

        GetVersion: {
            sig: 'DWORD GetVersion(VOID)',
            // Major in the low byte, minor in the next, build in the high word.
            // The top bit stays clear: set, it means Windows 9x, and code that
            // sees it takes a different path entirely.
            handler: ()=>(told.major
                | (told.minor << 8)
                | ((told.build & 0x7fff) << 16)) >>> 0,
            // mov eax, version; ret -- one process, one version
            code: ()=>Uint8Array.from([0xb8, ...imm32(table.GetVersion.handler()), 0xc3]),
        },

        /**
         * The edition the machine is, for any system from Vista on that the
         * caller names; one before Vista had no editions, so it is
         * PRODUCT_UNDEFINED and FALSE, as is every question on a machine that
         * is older itself.
         */
        GetProductInfo: {
            sig: 'BOOL GetProductInfo(DWORD dwOSMajorVersion, DWORD dwOSMinorVersion, '
                + 'DWORD dwSpMajorVersion, DWORD dwSpMinorVersion, PDWORD pdwReturnedProductType)',
            /** @param {number[]} args */
            handler: ([major, , , , out])=>{
                const PRODUCT_UNDEFINED = 0;
                if (wholeAddress(out) === 0)
                {
                    return 0;
                }
                const known = (major >>> 0) >= 6 && told.edition !== undefined;
                guest.set32(wholeAddress(out), known ? told.edition ?? 0 : PRODUCT_UNDEFINED);
                return known ? 1 : 0;
            },
        },

        GetVersionExA: {
            sig: 'BOOL GetVersionExA(LPOSVERSIONINFOA lpVersionInformation)',
            /** @param {number[]} args */
            handler: ([pointer])=>versionEx(wholeAddress(pointer), false),
        },

        GetVersionExW: {
            sig: 'BOOL GetVersionExW(LPOSVERSIONINFOW lpVersionInformation)',
            /** @param {number[]} args */
            handler: ([pointer])=>versionEx(wholeAddress(pointer), true),
        },

        VerifyVersionInfoA: {
            sig: 'BOOL VerifyVersionInfoA(LPOSVERSIONINFOEXA lpVersionInformation, '
                + 'DWORD dwTypeMask, DWORDLONG dwlConditionMask)',
            /** @param {number[]} args */
            handler: args=>verify(args, false),
        },

        VerifyVersionInfoW: {
            sig: 'BOOL VerifyVersionInfoW(LPOSVERSIONINFOEXW lpVersionInformation, '
                + 'DWORD dwTypeMask, DWORDLONG dwlConditionMask)',
            /** @param {number[]} args */
            handler: args=>verify(args, true),
        },

        ...setRegisters ? {
            VerSetConditionMask: {
                sig: 'ULONGLONG VerSetConditionMask(ULONGLONG ConditionMask, DWORD TypeMask, '
                    + 'BYTE Condition)',
                /** @param {number[]} args */
                handler: ([low, high, typeMask, condition])=>{
                    const mask = setCondition(BigInt(low >>> 0) | BigInt(high >>> 0) << 32n,
                        typeMask, condition & 0xff);
                    setRegisters({ edx: Number(mask >> 32n) });
                    return Number(mask & 0xffffffffn);
                },
            },
        } : {},

        GetTickCount: {
            sig: 'DWORD GetTickCount(VOID)',
            // Wraps after 49.7 days exactly as Windows does; code that subtracts
            // two readings gets the right answer across the wrap, code that
            // compares them does not, and that is the behaviour it was written
            // against.
            handler: ()=>Math.floor(timeNow()) >>> 0,
            ...clockGuest('ticks'),
        },

        /**
         * The same milliseconds since boot, which never wrap: a quadword, in
         * EDX:EAX for a 32-bit caller and RAX for a 64-bit one.
         */
        ...setRegisters ? {
            GetTickCount64: {
                sig: 'ULONGLONG GetTickCount64(VOID)',
                handler: ()=>{
                    const ticks = BigInt(Math.floor(timeNow()));
                    setRegisters({ edx: Number(ticks >> 32n & 0xffffffffn) });
                    return Number(ticks & 0xffffffffn);
                },
            },
        } : {},

        GetSystemTimeAsFileTime: {
            sig: 'VOID GetSystemTimeAsFileTime(LPFILETIME lpSystemTimeAsFileTime)',
            /** @param {number[]} args */
            handler: ([pointer])=>{
                const units = (BigInt(Math.floor(wallNow())) + FILETIME_EPOCH_MS)
                    * 10_000n;
                guest.set64(wholeAddress(pointer), units);
                return 0;
            },
        },

        /**
         * The same time at the best resolution the system has: the guest's
         * wall clock to the hundred nanoseconds it carries, where
         * GetSystemTimeAsFileTime's moves a millisecond at a time - a caller
         * spinning until the precise time changes sees it change by less than
         * a millisecond, as on Windows.
         */
        GetSystemTimePreciseAsFileTime: {
            sig: 'VOID GetSystemTimePreciseAsFileTime(LPFILETIME lpSystemTimeAsFileTime)',
            /** @param {number[]} args */
            handler: ([pointer])=>{
                guest.set64(wholeAddress(pointer), BigInt(Math.floor(wallNow() * 10_000))
                    + FILETIME_EPOCH_MS * 10_000n);
                return 0;
            },
        },

        /**
         * The system clock here moves a millisecond at a time and nothing
         * adjusts it: an increment of 10 000 hundreds of nanoseconds, the
         * same added at each, and adjustment disabled.
         */
        GetSystemTimeAdjustment: {
            sig: 'BOOL GetSystemTimeAdjustment(PDWORD lpTimeAdjustment, PDWORD lpTimeIncrement, '
                + 'PBOOL lpTimeAdjustmentDisabled)',
            /** @param {number[]} args */
            handler: ([adjustment, increment, disabled])=>{
                // Each is a DWORD or a BOOL: four bytes, no more.
                for (const [pointer, value] of [[adjustment, 10000], [increment, 10000],
                    [disabled, 1]])
                {
                    if ((pointer >>> 0) !== 0)
                    {
                        guest.set32(wholeAddress(pointer), value);
                    }
                }
                return 1;
            },
        },

        QueryPerformanceCounter: {
            sig: 'BOOL QueryPerformanceCounter(LARGE_INTEGER *lpPerformanceCount)',
            /** @param {number[]} args */
            handler: ([pointer])=>{
                guest.set64(wholeAddress(pointer), nextCount());
                return 1;
            },
            ...clockGuest('counter'),
        },

        /**
         * BOOL QueryUnbiasedInterruptTime(PULONGLONG), and the Precise form
         * (which returns nothing): the time since boot in 100-nanosecond
         * units, with no suspended time to leave out -- this machine is never
         * suspended. The plain form's is the shared page's InterruptTime, a
         * millisecond at a time. No place for it is ERROR_INVALID_PARAMETER.
         */
        QueryUnbiasedInterruptTime: {
            sig: 'BOOL QueryUnbiasedInterruptTime(PULONGLONG)',
            /** @param {number[]} args */
            handler: ([pointer])=>{
                if (wholeAddress(pointer) === 0)
                {
                    setError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                guest.set64(wholeAddress(pointer), BigInt(Math.floor(timeNow())) * 10_000n);
                return 1;
            },
        },
        QueryUnbiasedInterruptTimePrecise: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([pointer])=>{
                if ((pointer >>> 0) !== 0)
                {
                    guest.set64(wholeAddress(pointer), BigInt(Math.floor(timeNow() * 10_000)));
                }
                return 0;
            },
        },

        QueryPerformanceFrequency: {
            sig: 'BOOL QueryPerformanceFrequency(LARGE_INTEGER *lpFrequency)',
            /** @param {number[]} args */
            handler: ([pointer])=>{
                guest.set64(wholeAddress(pointer), BigInt(performanceFrequency));
                return 1;
            },
            ...clockGuest('frequency'),
        },

        /**
         * Guest code first: Sleep(0) with no thread waiting to run returns
         * there (`sleepCode`), and everything else comes here.
         */
        Sleep: {
            sig: 'VOID Sleep(DWORD dwMilliseconds)',
            /** @param {number[]} args */
            handler: ([milliseconds])=>{
                // Zero gives the rest of the turn to another thread ready to
                // run, and returns at once when there is none. Answered at once
                // always, a thread polling for another's work -- WaitForSingle-
                // Object(h, 0) then Sleep(0), round and round -- spun out its
                // whole turn while the thread it waited for stood in the queue:
                // millions of calls a second, and a world loading at a crawl.
                const wait = wholeAddress(milliseconds);
                if (wait === 0)
                {
                    return host.yieldTurn?.() ? host.park() : 0;
                }
                host.sleep(wait);
                return host.park();
            },
            ...host.allocate && host.readyWord
                ? {
                    /** @param {import('./sync.js').GuestBuilder} builder */
                    guest: builder=>placedSleep(builder),
                    /**
                     * SleepEx's, for the entry the alertable waits made.
                     *
                     * @param {import('./sync.js').GuestBuilder} builder
                     * @param {{ argBytes?: number, sig?: string, handler: (args: number[]) => any
                     *     }} entry
                     */
                    guestEx: (builder, entry)=>placedSleep(builder, entry),
                }
                : {},
        },

        /**
         * The process priority a program reads and sets to tune itself. There
         * is one priority here; the setting is accepted and has nothing to act
         * on.
         */
        GetPriorityClass: {
            sig: 'DWORD GetPriorityClass(HANDLE hProcess)',
            handler: ()=>NORMAL_PRIORITY_CLASS,
        },

        SetPriorityClass: {
            sig: 'BOOL SetPriorityClass(HANDLE hProcess, DWORD dwPriorityClass)',
            handler: ()=>1,
        },

        /**
         * The process's setting is also every thread's: setting it sets each
         * thread's, and a thread may then set its own back without changing
         * the process's. Like the thread's, it changes nothing a thread can
         * measure here, and reads back as it was set.
         */
        SetProcessPriorityBoost: {
            sig: 'BOOL SetProcessPriorityBoost(HANDLE hProcess, BOOL bDisablePriorityBoost)',
            /** @param {number[]} args */
            handler: ([, disable])=>{
                priorityBoostDisabled = (disable >>> 0) !== 0;
                for (const thread of host.allThreads?.() ?? [host.currentThread()])
                {
                    thread.priorityBoostDisabled = priorityBoostDisabled;
                }
                return 1;
            },
        },
        GetProcessPriorityBoost: {
            sig: 'BOOL GetProcessPriorityBoost(HANDLE hProcess, PBOOL pDisablePriorityBoost)',
            /** @param {number[]} args */
            handler: ([, out])=>{
                if (wholeAddress(out) === 0)
                {
                    setError(ERROR_NOACCESS);
                    return 0;
                }
                guest.set32(wholeAddress(out), priorityBoostDisabled ? 1 : 0);
                return 1;
            },
        },

        /**
         * The processors the process may run on, and the machine's. The
         * handle is not looked at, as NtQueryInformationProcess does not look
         * at it: this process's masks are the ones kept here.
         */
        GetProcessAffinityMask: {
            sig: 'BOOL GetProcessAffinityMask(HANDLE hProcess, PDWORD_PTR lpProcessAffinityMask, '
                + 'PDWORD_PTR lpSystemAffinityMask)',
            /** @param {number[]} args */
            handler: ([, processMask, systemMask])=>{
                // DWORD_PTRs: a quadword each in a 64-bit process.
                if (wholeAddress(processMask) !== 0)
                {
                    guest.setPtr(wholeAddress(processMask), processors.processMask());
                }
                if (wholeAddress(systemMask) !== 0)
                {
                    guest.setPtr(wholeAddress(systemMask), processors.systemMask());
                }
                return 1;
            },
        },

        /**
         * One group of every processor the machine has. ALL_PROCESSOR_GROUPS
         * counts them all; a group that is not there is 0 and
         * ERROR_INVALID_PARAMETER.
         */
        GetActiveProcessorCount: {
            sig: 'DWORD GetActiveProcessorCount(WORD GroupNumber)',
            /** @param {number[]} args */
            handler: ([group])=>processorsIn(group),
        },
        GetMaximumProcessorCount: {
            sig: 'DWORD GetMaximumProcessorCount(WORD GroupNumber)',
            /** @param {number[]} args */
            handler: ([group])=>processorsIn(group),
        },
        GetActiveProcessorGroupCount: {
            sig: 'WORD GetActiveProcessorGroupCount(VOID)',
            handler: ()=>1,
        },
        GetMaximumProcessorGroupCount: {
            sig: 'WORD GetMaximumProcessorGroupCount(VOID)',
            handler: ()=>1,
        },

        /**
         * Puts the process, and every thread of it, on the processors the mask
         * names. A mask naming none, or a processor the machine does not have,
         * is ERROR_INVALID_PARAMETER and changes nothing. A caller the mask
         * moves off the processor it is on gives up its turn, as with
         * SetThreadAffinityMask: an engine timing each processor pins its
         * process to each in turn and reads the APIC id next, at a priority
         * no Sleep(0) yields at.
         */
        SetProcessAffinityMask: {
            sig: 'BOOL SetProcessAffinityMask(HANDLE hProcess, DWORD_PTR dwProcessAffinityMask)',
            /** @param {number[]} args */
            handler: ([, mask])=>{
                if (!processors.setProcessMask(mask))
                {
                    setError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const self = host.currentThread();
                if (self && host.reschedule
                    && (lowDword(mask) >>> processors.processorOf(self) & 1) === 0)
                {
                    host.reschedule('SetProcessAffinityMask', 1);
                    return host.park();
                }
                return 1;
            },
        },

        /**
         * There is no paging here, so there is no working set to bound; the
         * request is accepted the way it is on a machine with room for it.
         */
        SetProcessWorkingSetSize: {
            sig: 'BOOL SetProcessWorkingSetSize(HANDLE hProcess, SIZE_T dwMinimumWorkingSetSize, '
                + 'SIZE_T dwMaximumWorkingSetSize)',
            handler: ()=>1,
        },

        /**
         * BOOL K32EmptyWorkingSet(HANDLE hProcess), psapi's EmptyWorkingSet:
         * accepted as SetProcessWorkingSetSize is, there being no pages to
         * trim.
         */
        K32EmptyWorkingSet: {
            sig: 'BOOL K32EmptyWorkingSet(HANDLE hProcess)',
            handler: ()=>1,
        },

        /**
         * Kept and read back, though nothing here shuts the system down: a
         * program that sets its place in the order may read it back to check,
         * and one that reads it first expects the level every process starts
         * at. A level past the documented ranges or a flag that is not
         * SHUTDOWN_NORETRY is refused, and the setting stays as it was.
         */
        SetProcessShutdownParameters: {
            sig: 'BOOL SetProcessShutdownParameters(DWORD dwLevel, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([level, flags])=>{
                if ((level >>> 0) > SHUTDOWN_HIGHEST_LEVEL || (flags & ~SHUTDOWN_NORETRY) !== 0)
                {
                    setError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                shutdown.level = level >>> 0;
                shutdown.flags = flags >>> 0;
                return 1;
            },
        },

        /**
         * How the program asks to be started again after a crash or an update: kept and told
         * back. Nothing here restarts a program that ended.
         */
        RegisterApplicationRestart: {
            sig: 'HRESULT RegisterApplicationRestart(PCWSTR pwzCommandline, DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([line, flags])=>{
                const text = wholeAddress(line) === 0 ? ''
                    : guest.wstr(wholeAddress(line), (RESTART_LONGEST_LINE + 1) * 2);
                if (text.length > RESTART_LONGEST_LINE || (flags & ~RESTART_FLAGS) !== 0)
                {
                    return E_INVALIDARG;
                }
                restart = { line: text, flags: flags >>> 0 };
                return 0;
            },
        },
        UnregisterApplicationRestart: {
            sig: 'HRESULT UnregisterApplicationRestart(void)',
            handler: ()=>{
                restart = null;
                return 0;
            },
        },
        GetApplicationRestartSettings: {
            sig: 'HRESULT GetApplicationRestartSettings(HANDLE hProcess, PWSTR pwzCommandline, '
                + 'PDWORD pcchSize, PDWORD pdwFlags)',
            /** @param {number[]} args */
            handler: ([, out, size, flags])=>{
                if (wholeAddress(size) === 0)
                {
                    return E_INVALIDARG;
                }
                if (restart === null)
                {
                    return HRESULT_NOT_FOUND;
                }
                const room = guest.u32(wholeAddress(size));
                const needed = restart.line.length + 1;
                guest.set32(wholeAddress(size), needed);
                if (wholeAddress(out) !== 0)
                {
                    if (room < needed)
                    {
                        return HRESULT_INSUFFICIENT_BUFFER;
                    }
                    guest.setText(wholeAddress(out), restart.line, true, room);
                }
                if (wholeAddress(flags) !== 0)
                {
                    guest.set32(wholeAddress(flags), restart.flags);
                }
                return 0;
            },
        },

        GetProcessShutdownParameters: {
            sig: 'BOOL GetProcessShutdownParameters(LPDWORD lpdwLevel, LPDWORD lpdwFlags)',
            /** @param {number[]} args */
            handler: ([level, flags])=>{
                if (wholeAddress(level) === 0 || wholeAddress(flags) === 0)
                {
                    setError(ERROR_NOACCESS);
                    return 0;
                }
                guest.set32(wholeAddress(level), shutdown.level);
                guest.set32(wholeAddress(flags), shutdown.flags);
                return 1;
            },
        },

        /**
         * The bounds a fresh process has on Windows, 50 and 345 pages: there is
         * no working set here, and those are what a program would read.
         */
        GetProcessWorkingSetSize: {
            sig: 'BOOL GetProcessWorkingSetSize(HANDLE hProcess, '
                + 'PSIZE_T lpMinimumWorkingSetSize, PSIZE_T lpMaximumWorkingSetSize)',
            /** @param {number[]} args */
            handler: ([, minimum, maximum])=>{
                if (wholeAddress(minimum) !== 0)
                {
                    guest.setPtr(wholeAddress(minimum), 50 * 4096);
                }
                if (wholeAddress(maximum) !== 0)
                {
                    guest.setPtr(wholeAddress(maximum), 345 * 4096);
                }
                return 1;
            },
        },

        TlsAlloc: {
            sig: 'DWORD TlsAlloc(VOID)',
            handler: ()=>{
                const index = slots.indexOf(null);
                if (index < 0)
                {
                    return TLS_OUT_OF_INDEXES;
                }
                generation++;
                slots[index] = generation;
                // The guest-side TlsSetValue writes a slot of the array whether
                // or not it is allocated, as Windows does, so a freed slot may
                // hold something again by now; its new owner reads zero. Every
                // thread's, not only the caller's as Windows clears it: a slot
                // past the array is unreachable in every thread once handed
                // out again (the generation), and the two halves agree.
                if (index < TLS_SLOTS_IN_BLOCK)
                {
                    zeroInEveryBlock(index);
                }
                return index;
            },
        },

        TlsFree: {
            sig: 'BOOL TlsFree(DWORD dwTlsIndex)',
            /** @param {number[]} args */
            handler: ([index])=>{
                if (!validSlot(index >>> 0))
                {
                    setError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                slots[index >>> 0] = null;
                // The slot reads as zero in every thread from now on, as it
                // does on Windows, and the guest-side read has no generation
                // to compare: every block is cleared.
                if (index < TLS_SLOTS_IN_BLOCK)
                {
                    zeroInEveryBlock(index);
                }
                return 1;
            },
        },

        TlsGetValue: {
            sig: 'LPVOID TlsGetValue(DWORD dwTlsIndex)',
            /** @param {number[]} args */
            handler: ([index])=>{
                const slot = index >>> 0;
                if (!validSlot(slot))
                {
                    setError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                // A slot legitimately holding zero is indistinguishable from a
                // failure, so success clears the error -- which is what makes
                // the documented "check GetLastError" idiom work at all.
                setError(ERROR_SUCCESS);
                const block = blockFor(slot);
                if (block !== 0)
                {
                    return guest.u32(block + slot * width.size);
                }
                const entry = stateOf().tls.get(slot);
                return entry && entry.generation === slots[slot] ? entry.value : 0;
            },
            /** @param {import('./sync.js').GuestBuilder} builder */
            guest: builder=>placed(builder).tlsGetValue,
        },

        TlsSetValue: {
            sig: 'BOOL TlsSetValue(DWORD dwTlsIndex, LPVOID lpTlsValue)',
            /** @param {number[]} args */
            handler: ([index, value])=>{
                const slot = index >>> 0;
                if (!validSlot(slot))
                {
                    setError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const block = blockFor(slot);
                if (block !== 0)
                {
                    guest.setPtr(block + slot * width.size, value);
                    return 1;
                }
                stateOf().tls.set(slot, {
                    generation: /** @type {number} */ (slots[slot]),
                    value: wholeAddress(value),
                });
                return 1;
            },
            /** @param {import('./sync.js').GuestBuilder} builder */
            guest: builder=>placed(builder).tlsSetValue,
        },

        /**
         * On Windows these obfuscate a pointer against a per-process cookie, so
         * that a pointer sitting in memory is not a usable address to anything
         * that finds it. The pair is a contract with itself and nothing else:
         * what matters is that decoding what was encoded gives the pointer
         * back. Identity satisfies that exactly.
         *
         * They are here because a runtime asks for them by name and calls what
         * it is given. Answering nothing sends it down a fallback path, and one
         * measured run asked twenty-six times; Call of Duty 4's runtime asks
         * for its function pointers through DecodePointer 37 000 times a
         * run, so the identity is guest code, with no crossing.
         */
        EncodePointer: {
            sig: 'PVOID EncodePointer(PVOID Ptr)',
            /** @param {number[]} args */
            handler: ([pointer])=>wholeAddress(pointer),
            code: ()=>Uint8Array.from(POINTER_AS_IS),
        },
        DecodePointer: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([pointer])=>pointer >>> 0,
            code: ()=>Uint8Array.from(POINTER_AS_IS),
        },
        /** The same pair, under the names a runtime built for a system DLL uses. */
        EncodeSystemPointer: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([pointer])=>pointer >>> 0,
        },
        DecodeSystemPointer: {
            argBytes: 4,
            /** @param {number[]} args */
            handler: ([pointer])=>pointer >>> 0,
        },
    };
    // At 64 bits the same routines in x86-64 (`long`), a routine that hands
    // a call to the host jumping to the export's own trap.
    /**
     * @param {string} name
     * @param {() => { code: Uint8Array, jump: number }} make
     */
    const longWithTrap = (name, make)=>(
        /** @type {{ register: (trap: any) => number, jump: (at: number, target: number) => void }} */
        builder)=>{
        const { code, jump } = make();
        builder.jump(jump, builder.register(table[name]));
        return code;
    };
    Object.assign(table.GetLastError, { long: getLastErrorLongCode });
    Object.assign(table.SetLastError, { long: setLastErrorLongCode });
    Object.assign(table.GetCurrentThreadId, { long: getCurrentThreadIdLongCode });
    Object.assign(table.TlsGetValue, { long: longWithTrap('TlsGetValue', tlsGetValueLongCode) });
    Object.assign(table.TlsSetValue, { long: longWithTrap('TlsSetValue', tlsSetValueLongCode) });
    for (const name of ['EncodePointer', 'DecodePointer', 'EncodeSystemPointer',
        'DecodeSystemPointer'])
    {
        Object.assign(table[name], { long: ()=>Uint8Array.from(LONG_POINTER_AS_IS) });
    }
    return table;
}
