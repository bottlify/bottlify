/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { noteEvent } from '../../../system/host-writes.js';
import { linkedAt } from '../../../system/x86.js';
import { CRITICAL_SECTION, sectionCode } from './lock-code.js';
import { INTERLOCKED, INTERLOCKED_64 } from './interlocked.js';
import { createTimed } from './due-time.js';
import { createSlimSync } from './slimsync.js';
import { createSListFunctions } from './slist.js';
import { FILE_OBJECT_KINDS, isStandardHandle, untagged } from './handle-tags.js';
import { createChangeNotifications } from './changes.js';
import { SELECTORS } from './seh.js';
import { maximumProcessors } from './processor.js';
import { createThreadInfoFunctions } from './thread-info.js';
import { createUmsFunctions } from './ums.js';
import { createProcessPolicyFunctions } from './process-policy.js';
import { askChild, threadArg, threadEnd } from './cross-process.js';
import { mergeContextGroups } from './debug-events.js';
import { SYNCHRONIZE, allows } from './access.js';
import { restoreFloatGroups, writeFloatGroups } from './fpu-context.js';
import { debugGroupOf, namesOnlyDebug, setDebugRegisters, writeDebugGroup }
    from './debug-registers.js';
import {
    CONTEXT64, CONTEXT_BYTES, RSP_INDEX, createOwnContext, longGroupsOver, namedRegisters,
    writeLongGroups, writeNamedRegisters,
} from './own-context.js';
import { afterWait } from '../after-wait.js';
import { wholeAddress } from '../common/pointers.js';
import { partsOf } from '../../../system/signature.js';
import { guestExport } from '../msvcrt/guest-code.js';
import { COMPILED } from './inguest.calls.js';

/**
 * What the export binding hands an entry that is guest code rather than a
 * trap: the means to register the traps it falls back to.
 *
 * @typedef {Object} GuestBuilder
 * @property {(name: string, fn: { argBytes?: number, sig?: string, handler: Function }) => number}
 *     register
 */

/**
 * The synchronisation a C runtime's startup reaches for before it reaches for
 * anything else: critical sections, the interlocked arithmetic that reference
 * counts are built out of, waits on more than one object, and suspending a
 * thread.
 *
 * A critical section is not a handle. It is a structure the guest allocated,
 * usually inside its own data, and the guest reads the fields back -- a runtime
 * checks the recursion count, a debugger walks the list, a program asserts on
 * the owner. So the structure in guest memory is the record, kept true on every
 * transition, and the kernel object beside it exists only to hold the threads
 * that have to wait. Keeping the state solely on our side would leave a guest
 * reading zeroes out of a section it is standing inside.
 *
 * The transition that has to be got right is the handoff. A thread that cannot
 * take the section stops inside the kernel and its call never returns, so it is
 * in no position to write the structure once it wins. The thread that *leaves*
 * writes it, for whoever the kernel just handed it to -- which is the only
 * moment at which both the new owner and the structure are known.
 */

/*
 * RTL_CRITICAL_SECTION (`CRITICAL_SECTION`): DebugInfo, its first field, is a
 * pointer into a structure only a debugger walks, and Windows 8 and later make
 * none: they write -1 there, which DeleteCriticalSection clears. LockSemaphore
 * is left at zero: Windows creates it lazily itself, so a guest that finds it
 * null is looking at something Windows also produces.
 */
/** The flags InitializeCriticalSectionEx takes, all in the high byte. */
const CS_FLAG_BITS = 0xff000000;
const CS_FORCE_DEBUG_INFO = 0x10000000;

/** LockCount while nobody holds the section or waits for it (`critical.js`, `LOCK`). */
const CS_UNLOCKED = -1;

/** Waits with this timeout never give up. */

/** What a wait returns. WAIT_OBJECT_0 and WAIT_ABANDONED_0 are bases, not values. */
const WAIT_OBJECT_0 = 0x00000000;
const WAIT_ABANDONED_0 = 0x00000080;
const WAIT_TIMEOUT = 0x00000102;
const WAIT_FAILED = 0xffffffff;

/** The kernel's own answer for an abandoned mutex, before the index is added. */
const KERNEL_ABANDONED = 0x00000080;

/** GetCurrentThread hands out this, and it is -2 on every Windows. */
const CURRENT_THREAD = 0xfffffffe;

/** More than this in one wait is a caller that has lost track of its handles. */
const MAXIMUM_WAIT_OBJECTS = 64;

/** A handle in a wait's set that names nothing; a count out of range. */
const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_PARAMETER = 87;

/** A thread already carries MAXIMUM_SUSPEND_COUNT suspensions. */
const ERROR_SIGNAL_REFUSED = 156;
/** A thread that has ended cannot be suspended. */
const ERROR_ACCESS_DENIED = 5;
/** NTSTATUS of a native call on a child that cannot be asked. */
const STATUS_ACCESS_DENIED = 0xc0000022;
/** NtContinue's answer to no context. */
const STATUS_ACCESS_VIOLATION = 0xc0000005;
/** What GetThreadContext answers for a thread that has ended. */
const ERROR_GEN_FAILURE = 31;
/** What GetThreadSelectorEntry answers for a selector it holds nothing for. */
const ERROR_NOACCESS = 998;
const ERROR_INVALID_THREAD_ID = 1444;

/** Milliseconds from the FILETIME epoch (1601) to the Unix one, for thread times. */
const FILETIME_EPOCH_MS = 11644473600000;

/**
 * @typedef {Object} SyncHost
 * @property {ReturnType<typeof import('./named-objects.js').createNamedObjects>} [namedObjects]
 *           the run's one namespace, where a job made by name is found again
 * @property {any} kernel                        The kernel layer's API.
 * @property {{ major: number, build: number }} [windows]  The Windows the run is.
 * @property {(process: any, code: number) => any} [terminateProcess]  A job's process ended
 *           as TerminateProcess ends it, null for this one (`process-policy.js`).
 * @property {() => boolean} [debugged]  Whether this process's parent debugs it.
 * @property {import('./process-policy.js').ProcessPolicyHost['postCompletion']} [postCompletion]
 * @property {import('./process-policy.js').ProcessPolicyHost['cancelSynchronous']}
 *     [cancelSynchronous]
 * @property {import('./process-policy.js').ProcessPolicyHost['listen']} [listenJobs]  Where
 *     the jobs are told of a process that exited and of a job's handle closed.
 * @property {import('../common/guest.js').Guest} guest
 * @property {(address: number, expected: number, value: number) => number} [compareExchangeU32]
 *           A dword swapped only if it holds `expected`, indivisible against the
 *           guest's threads on the process's other executors; answers what it held.
 * @property {() => any} currentThread
 * @property {() => any} [callerThread]  With `answering`, the bridge's: `afterWait`'s.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {(thread?: any) => any} park        Stops a thread; returns the parked token.
 * @property {(thread: any) => { eip: number, esp: number, registers: any } | null} [goesOnAt]
 *           Where a thread in a call the host has not answered yet goes on once it has.
 * @property {(thread: any, where: { eip: number, esp: number | null, registers: any }) => void}
 *           [sendOn]  Sends such a thread elsewhere, as its call answers.
 * @property {ReturnType<typeof import('./critical.js').createCriticalSections>} critical
 *           The queues behind contended sections, and the counters the fast
 *           paths keep.
 * @property {(bytes: number) => number} allocate
 * @property {(bytes: number) => number} [allocateCode]  pages of their own for the fast
 *           paths' code (`code-arena.js`), where a store beside it cannot invalidate it
 *           Guest memory the processor executes, for the fast paths.
 * @property {(milliseconds: number) => void} [advanceClock]
 *   Credits the guest clock for time a wait was supposed to spend. See the
 *   timeout note on WaitForMultipleObjects.
 * @property {(code: number) => void} [setLastError]
 * @property {import('./fpu-context.js').FloatState | null} [float]  the processor's
 *           images of a thread's x87 and SSE state
 * @property {() => Record<string, number>} [registers]  the running thread's
 * @property {import('./own-context.js').OwnContextHost['longRegisters']} [longRegisters]
 * @property {import('./own-context.js').OwnContextHost['continueAt']} [continueAt]
 * @property {() => Promise<any> | null} [testAlert]  The APCs queued to the calling thread run
 *     now; null where none is.
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {import('./changes.js').WatchedVolume} [volume]
 *           The volume, for the directories a change notification watches;
 *           without it FindFirstChangeNotification is refused.
 * @property {import('./processor.js').Processors} processors  The process's
 *           processors and its affinity, which every other interface that
 *           counts or sets them shares.
 * @property {number} [processId]  This process's id, which a job's list names.
 * @property {number} [pointerSize]  8 in a 64-bit process, whose critical
 *           sections are 40 bytes and taken by traps; absent, 4.
 * @property {import('./cross-process.js').AskHost['askChild']} [askChild]
 *           A call made in a child where it runs: what a child's thread handle
 *           is suspended, resumed and read through. Absent, no child is reached.
 * @property {(thread: any, code: number) => void} [setLastErrorFor]
 */

/** The internal wait used by User32, outside the guest exports. */
export const WAIT_WITH_INPUT = Symbol('wait with input');

/**
 * Builds the function table: name -> { sig, handler } for a trap, or
 * { sig, guest } for guest code, with a `handler` beside it where a
 * 64-bit process takes the call as a trap.
 *
 * All of these are stdcall, the bridge's default, so none of them says so.
 *
 * @param {SyncHost} host
 */
export function createSyncFunctions(host){
    const { guest } = host;
    const andThen = afterWait(host);
    const { kernel } = host;
    const processors = host.processors;
    /** The processors' idle time as last told, in milliseconds (`GetSystemTimes`). */
    let idleTold = 0;
    const cs = CRITICAL_SECTION.at(host.pointerSize ?? 4);
    // A HANDLE is a pointer: an array of them holds quadwords in a 64-bit
    // process, each a handle's dword in its low half.
    const handleSize = host.pointerSize ?? 4;

    /**
     * Entering, leaving and trying a section as traps over the same fields
     * and queues the guest code below uses.
     */
    const sectionTraps = {
        /** @param {number[]} args */
        enter: ([pointer, again])=>host.critical.enter(wholeAddress(pointer), again === 1),
        /** @param {number[]} args */
        leave: ([pointer])=>host.critical.leave(wholeAddress(pointer)),
        /** @param {number[]} args */
        tryEnter: ([pointer])=>host.critical.tryEnter(wholeAddress(pointer)),
    };

    /** What the sections' guest code calls (`sectionCode`), by name. */
    const waitTraps = {
        wait: {
            sig: 'DWORD Wait(PCRITICAL_SECTION section, BOOL again)',
            /** @param {number[]} args */
            handler: ([pointer, again])=>host.critical.wait(wholeAddress(pointer), again === 1),
        },
        wake: {
            sig: 'VOID Wake(PCRITICAL_SECTION section)',
            /** @param {number[]} args */
            handler: ([pointer])=>host.critical.wake(wholeAddress(pointer)),
        },
    };
    /** Where the 32-bit routines are. @type {{ enter: number, leave: number, tryEnter: number } | null} */
    let fastPaths = null;
    /**
     * Entering, leaving and trying a section as guest code, placed once and
     * shared by every export that uses them: the structure the program passes is
     * the lock, and only a contended entry or a release that owes a wake reaches
     * the host.
     *
     * @param {GuestBuilder} builder
     */
    const placed = builder=>{
        if (fastPaths === null)
        {
            const targets = Object.fromEntries(Object.entries(waitTraps).map(([name, trap])=>
                [name, builder.register(`<cs-${name}>`, trap)]));
            const { enter, leave, tryEnter } = sectionCode(false, host.critical.counters());
            /** @param {import('../../../system/x86.js').Routine} routine */
            const place = routine=>{
                const at = (host.allocateCode ?? host.allocate)(routine.code.length);
                guest.setBytes(at, linkedAt(routine, at, targets));
                return at;
            };
            fastPaths = { enter: place(enter), leave: place(leave), tryEnter: place(tryEnter) };
        }
        return fastPaths;
    };
    /**
     * The same routines in x86-64 for a 64-bit process, each placed with its
     * module by the loader.
     *
     * @param {'enter' | 'leave' | 'tryEnter'} name
     */
    const longSection = name=>(
        /** @type {{ register: (trap: any) => number, jump: (at: number, target: number) => void }} */
        builder)=>{
        const { code, jumps } = sectionCode(true, host.critical.counters())[name];
        for (const { at, trap } of jumps)
        {
            builder.jump(at, builder.register(waitTraps[/** @type {keyof typeof waitTraps} */ (trap)]));
        }
        return code;
    };

    /**
     * Where each interlocked export's code was placed, once, on the first
     * bind of any of them.
     *
     * @type {Map<string, number> | null}
     */
    let interlocked = null;
    /** @param {keyof typeof INTERLOCKED | keyof typeof INTERLOCKED_64} name */
    const interlockedAt = name=>{
        if (!interlocked)
        {
            const allocate = host.allocateCode ?? host.allocate;
            interlocked = new Map(Object.entries({ ...INTERLOCKED, ...INTERLOCKED_64 })
                .map(([exported, { code }])=>{
                    const at = allocate(code.length);
                    guest.setBytes(at, code);
                    return [exported, at];
                }));
        }
        return /** @type {number} */ (interlocked.get(name));
    };

    /**
     * An interlocked export: guest code, one locked instruction on the
     * program's dword (`interlocked.js`), with nothing to trap into; in a
     * 64-bit process its x86-64 (`long`).
     *
     * @param {string} sig
     */
    const interlockedExport = sig=>{
        const name = /** @type {keyof typeof INTERLOCKED | keyof typeof INTERLOCKED_64} */ (
            partsOf(sig).name);
        const spec = name in INTERLOCKED
            ? INTERLOCKED[/** @type {keyof typeof INTERLOCKED} */ (name)]
            : INTERLOCKED_64[/** @type {keyof typeof INTERLOCKED_64} */ (name)];
        const { long } = spec;
        return { sig, guest: ()=>interlockedAt(name), long: ()=>long };
    };

    /**
     * Resolves a handle to a kernel object, or null. A bad handle is a return
     * code and not a crash: programs do pass stale handles, and Windows answers
     * with a failure rather than stopping.
     *
     * @param {number} handle @param {string} [type]
     */
    const object = (handle, type)=>{
        try
        {
            return kernel.handles.resolve(untagged(handle), type);
        }
        catch (e){
            void e;
            return null;
        }
    };

    /** @type {any} */
    let standing = null;
    /**
     * What a standard stream is in a set: an event that stays set, since the
     * stream is always ready and a wait for all of a set must still take the
     * rest.
     */
    const alwaysReady = ()=>{
        standing ??= kernel.createEvent({ runOwned: true, manualReset: true, signalled: true,
            name: 'standard stream' });
        return standing;
    };

    /**
     * What a call does to another thread once that runs nowhere. It may have ended on the way
     * there, by what its executor raised last: refused then, as one that had ended before.
     *
     * @param {any} thread @param {() => number} act
     * @returns {number | Promise<number>}
     */
    const onceStopped = (thread, act)=>andThen(
        kernel.settleThread(thread) === false ? kernel.settledThread(thread) : null, ()=>{
            if (kernel.ThreadState && thread.state === kernel.ThreadState.TERMINATED)
            {
                host.setLastError?.(ERROR_GEN_FAILURE);
                return 0;
            }
            return act();
        });

    /**
     * The registers a switched-away thread's saved state holds, in either
     * engine's shape: both keep the eight general registers and eip.
     *
     * @param {any} context
     * @returns {Record<string, number>}
     */
    const savedRegisters = context=>{
        if (!context)
        {
            return {};
        }
        const [eax, ecx, edx, ebx, esp, ebp, esi, edi] = Array.from(context.reg32 ?? [],
            value=>Number(value) >>> 0);
        let eflags = context.flags;
        if (context.block instanceof Uint8Array && context.layout)
        {
            eflags = new DataView(context.block.buffer, context.block.byteOffset)
                .getUint32(context.layout.eflags, true);
        }
        return { eax, ecx, edx, ebx, esp, ebp, esi, edi, eip: context.eip >>> 0,
            eflags: (eflags ?? 0x202) >>> 0 };
    };

    /**
     * Where a stopped thread goes on that is not where it was stopped: a wait's or a host
     * call's return, or what a SetThreadContext not yet run put there. A thread in a call
     * stands there, never inside our stub: a program that puts back the context it read would
     * send it into the stub for good. Null for one stopped in its own code.
     *
     * @param {any} thread
     * @returns {{ eip: number, esp: number | null, registers: Record<string, any> | null } | null}
     */
    const goesOnAt = thread=>(thread.parkedReturn !== null && thread.parkedReturn !== undefined
        ? { eip: thread.parkedReturn, esp: thread.resumeStack ?? null,
            registers: thread.resumeRegisters ?? null }
        : host.goesOnAt?.(thread) ?? null);

    /**
     * What a stopped thread will run with, as GetThreadContext reads it: its saved registers,
     * under those it goes on with - a caller that sets a context and reads it back sees its own.
     *
     * @param {any} thread
     */
    const stoppedRegisters = thread=>{
        const saved = savedRegisters(thread.context);
        const next = goesOnAt(thread);
        if (next === null)
        {
            return saved;
        }
        // A 64-bit thread's registers whole are read by `writeLongContext`.
        const registers = { ...next.registers };
        delete registers.long;
        return { ...saved, ...registers, eip: next.eip >>> 0,
            ...next.esp === null ? {} : { esp: wholeAddress(next.esp) } };
    };

    /**
     * Read the register that a stopped x64 thread would resume with. A pending
     * stack takes precedence over the saved stub's RSP. The low dwords of the
     * first eight saved registers live in reg32 even before the first run.
     * @param {any} thread @param {ReturnType<typeof goesOnAt>} next
     * @param {DataView} saved @param {number} index
     * @returns {bigint}
     */
    const registerAt = (thread, next, saved, index)=>{
        const pending = next?.registers?.long?.gpr?.[index];
        if (pending !== undefined)
        {
            return pending;
        }
        if (index === RSP_INDEX && next !== null && next.esp !== null)
        {
            return BigInt(wholeAddress(next.esp));
        }
        const { layout, reg32 } = thread.context;
        const value = saved.getBigUint64(layout.regs + index * 8, true);
        return index < 8 ? (value & 0xffffffff00000000n) | BigInt(reg32[index] >>> 0) : value;
    };

    /** @param {Uint8Array} block */
    const savedView = block=>new DataView(block.buffer, block.byteOffset, block.byteLength);

    /**
     * GetThreadContext reads just the requested groups. Only SetThreadContext
     * needs an independent set of registers for a later resume.
     * @param {number} at @param {any} thread
     */
    const writeLongContext = (at, thread)=>{
        const { block, layout, eip } = thread.context;
        const saved = savedView(block);
        const next = goesOnAt(thread);
        const pending = next?.registers;
        writeLongGroups(guest, at, {
            gpr: index=>registerAt(thread, next, saved, index),
            rip: wholeAddress(next?.eip ?? eip),
            eflags: pending?.eflags ?? saved.getUint32(layout.eflags, true),
            xmm: pending?.long?.xmm?.subarray(0, 256)
                ?? block.subarray(layout.xmm, layout.xmm + 256),
            mxcsr: pending?.long?.mxcsr ?? saved.getUint32(layout.mxcsr, true),
            extended: host.float?.images(thread.context)?.extended ?? null,
        }, thread);
        const differ = [];
        const all = [];
        for (let index = 0; index < 16; index++)
        {
            const whole = saved.getBigUint64(layout.regs + index * 8, true);
            const given = registerAt(thread, next, saved, index);
            all.push(given.toString(16));
            index < 8 && Number(whole & 0xffffffffn) !== (thread.context.reg32[index] >>> 0)
                && differ.push(`${index}: block ${whole.toString(16)} reg32 ${
                    (thread.context.reg32[index] >>> 0).toString(16)}`);
        }
        console.log(`gc-trace ${performance.now().toFixed(1)} context of ${thread.id} by ${
            host.currentThread()?.id} rip ${wholeAddress(next?.eip ?? eip).toString(16)} regs ${
            all.join(' ')} flags ${guest.u32(at + 48).toString(16)} ${next === null ? 'in its code'
            : 'goes on from a call'} state ${thread.state} copies ${
            differ.length ? differ.join(', ') : 'agree'}`);
    };

    /**
     * SetThreadContext's work on a stopped thread: the groups the record's
     * flags name, applied where it next runs. A thread parked in a wait keeps
     * its wait's continuation when the record moves no control register.
     *
     * @param {any} thread @param {number} at
     */
    const replaceContext = (thread, at)=>{
        const parked = thread.parkedReturn !== null && thread.parkedReturn !== undefined;
        const next = goesOnAt(thread);
        /** @type {Record<string, any>} */
        const values = {};
        if (handleSize === 4)
        {
            Object.assign(values, namedRegisters(guest, at));
            if (!restoreFloatGroups(guest, at, guest.u32(at), host.float, thread.context))
            {
                host.divergence?.('SetThreadContext',
                    'the floating-point registers of a context are not put back');
            }
        }
        else
        {
            const { block, layout } = thread.context;
            const saved = savedView(block);
            // The thread owns its pending image. An update before resume
            // can reuse it without changing the saved processor state.
            const pending = next?.registers?.long;
            const { long, rip, eflags } = longGroupsOver(guest, at, {
                gpr: index=>registerAt(thread, next, saved, index),
                xmm: ()=>pending?.xmm ?? block.slice(layout.xmm, layout.xmm + 256),
                mxcsr: ()=>pending?.mxcsr ?? saved.getUint32(layout.mxcsr, true),
            }, host.float, thread.context);
            if (rip !== undefined)
            {
                values.esp = Number(long.gpr[RSP_INDEX]);
                values.eip = rip;
                values.eflags = eflags;
            }
            // The stack it goes on with is said once (`resumeStack`): an APC that ends its wait
            // moves that, and a second record read then would find the stack of the first.
            delete long.gpr[RSP_INDEX];
            values.long = long;
            // RAX whole goes with the rest; its low dword is what the resume answers.
            values.eax = Number(BigInt.asUintN(32, long.gpr[0]));
        }
        const { eip, esp, ...registers } = values;
        const merged = { ...next?.registers, ...registers };
        // EAX is the call's answer to give, whatever the record holds: one read in the middle
        // of a wait and put back would lose what the wait answers. Of a thread stopped in its
        // own code it is said here, so that a second record finds it the thread's.
        if (next !== null && next.registers?.eax === undefined)
        {
            delete merged.eax;
            delete merged.long?.gpr[0];
        }
        else
        {
            merged.eax ??= thread.context.reg32[0] >>> 0;
        }
        if (next !== null && !parked)
        {
            // In a call the host has not answered: it goes there as the call answers.
            host.sendOn?.(thread, { eip: eip ?? next.eip, esp: esp ?? next.esp,
                registers: merged });
            return;
        }
        if (eip === undefined && parked)
        {
            thread.resumeRegisters = merged;
            return;
        }
        kernel.scheduleResume(thread, {
            eip: eip ?? (parked ? thread.parkedReturn : thread.context.eip),
            // A 64-bit stack pointer moves whole with the other registers.
            esp: esp ?? (parked ? thread.resumeStack ?? undefined : undefined),
            returnValue: parked ? thread.waitResult ?? 0 : thread.context.reg32[0] >>> 0,
            registers: merged,
        });
    };

    /**
     * Writes the groups of a CONTEXT its ContextFlags name, and nothing else;
     * the floating-point ones from a stopped thread's state block, the debug
     * registers from what the thread was given (`debug-registers.js`).
     *
     * @param {number} at @param {Record<string, number>} registers
     * @param {any} thread
     * @param {any} [context]  The stopped thread's.
     */
    const writeThreadContext = (at, registers, thread, context)=>{
        const flags = guest.u32(at);
        writeDebugGroup(thread, guest, at, flags);
        writeNamedRegisters(guest, at, registers);
        // The calling thread's own as they stand, another's from where it stopped.
        writeFloatGroups(host.float?.images(context) ?? null, guest, at, flags);
    };

    const own = createOwnContext({ guest, pointerSize: host.pointerSize,
        currentThread: host.currentThread, registers: host.registers,
        longRegisters: host.longRegisters, float: host.float, continueAt: host.continueAt,
        divergence: host.divergence });

    /**
     * The four FILETIMEs GetThreadTimes and GetProcessTimes write, a slot of
     * zero left alone. The clock this build keeps is one wall clock, so the
     * creation time is now and the exit time now for one that has ended and
     * zero otherwise. The processor time is the slices the scheduler gave,
     * all of it user time: a benchmark divides it by the time that passed to
     * say how busy its threads kept the processors.
     *
     * @param {number[]} slots  creation, exit, kernel, user
     * @param {boolean} ended
     * @param {number} [userMs]
     */
    const writeTimes = ([creation, exit, kernelTime, userTime], ended, userMs = 0)=>{
        const now = BigInt(Math.floor(kernel.clock.wallClock() + FILETIME_EPOCH_MS)) * 10000n;
        /** @param {number} address @param {bigint} value */
        const write = (address, value)=>{
            if ((address >>> 0) !== 0)
            {
                guest.set64(wholeAddress(address), value);
            }
        };
        write(creation, now);
        write(exit, ended ? now : 0n);
        write(kernelTime, 0n);
        write(userTime, BigInt(Math.round(userMs * 10000)));
        return 1;
    };

    /**
     * The same call made on a child's first thread, where the child runs, when
     * the handle is the one CreateProcess handed out for it; null otherwise.
     *
     * @param {number} handle
     * @param {'GetThreadContext' | 'SetThreadContext' | 'SuspendThread' | 'ResumeThread'} name
     * @param {number} [address]  the caller's context when the call has one
     * @returns {number | Promise<number> | null}
     */
    const onChildThread = (handle, name, address)=>{
        /** @type {import('./cross-process.js').ChildThread | null} */
        const child = (handle >>> 0) === CURRENT_THREAD ? null : object(handle, 'process-thread');
        if (!child)
        {
            return null;
        }
        // Only a call crossing processes needs an independent context.
        const read = name === 'GetThreadContext';
        const bytes = address === undefined ? null : guest.snapshot(address,
            handleSize === 8 ? CONTEXT64.SIZE : CONTEXT_BYTES);
        const asked = host.setLastErrorFor ? askChild({ askChild: host.askChild,
            guest, currentThread: host.currentThread,
            setLastErrorFor: host.setLastErrorFor }, child.process,
        { call: name, args: bytes === null ? [threadArg(child)]
            : [threadArg(child), read ? { inout: bytes } : { in: bytes }] },
        read ? [null, address ?? null] : [null]) : null;
        if (asked === null)
        {
            host.setLastError?.(ERROR_ACCESS_DENIED);
            return name === 'SuspendThread' || name === 'ResumeThread' ? WAIT_FAILED : 0;
        }
        return asked;
    };

    /**
     * A native call on a thread of a child, made where the child runs: its
     * NTSTATUS, STATUS_ACCESS_DENIED for a child the run cannot ask; null
     * for a handle that names no child's thread.
     *
     * @param {number} handle @param {string} name
     * @param {import('./cross-process.js').CrossArg[]} rest @param {(number | null)[]} into
     * @returns {number | Promise<number> | null}
     */
    const onChildNative = (handle, name, rest, into)=>{
        /** @type {import('./cross-process.js').ChildThread | null} */
        const child = (handle >>> 0) === CURRENT_THREAD ? null : object(handle, 'process-thread');
        if (!child)
        {
            return null;
        }
        const asked = host.setLastErrorFor ? askChild({ askChild: host.askChild,
            guest, currentThread: host.currentThread,
            setLastErrorFor: host.setLastErrorFor }, child.process,
        { call: name, args: [threadArg(child), ...rest] }, [null, ...into],
        // A child gone, or one that refused the call, answers no buffers:
        // refused, never a success of 0.
        (answer, result)=>(answer.outs.every(bytes=>!bytes) ? STATUS_ACCESS_DENIED : result))
            : null;
        return asked ?? STATUS_ACCESS_DENIED;
    };

    let stops = 0;
    /**
     * FOR ONE RUN OF THE STAND: what a stop, a read and a resume of another thread answered, and
     * where that thread was. Each line is its own, so each is told.
     *
     * @param {string} what @param {any} thread @param {number} answer @param {number} [out]
     */
    const noteStop = (what, thread, answer, out = 0)=>{
        const hex = (/** @type {any} */ value)=>BigInt(value ?? 0).toString(16);
        const quad = (/** @type {number} */ where)=>hex(BigInt(guest.u32(where + 4)) << 32n
            | BigInt(guest.u32(where)));
        const kept = goesOnAt(thread);
        const place = thread.parkedReturn !== null && thread.parkedReturn !== undefined
            ? `in a wait (${thread.waitingOn})` : kept !== null ? 'in a call of the host'
                : thread.awaitingHost ? 'awaiting the host' : 'in its own code';
        const long = handleSize === 8;
        let told = '';
        if (out !== 0)
        {
            const names = long ? ['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi', 'r8', 'r9',
                'r10', 'r11', 'r12', 'r13', 'r14', 'r15', 'rip']
                : ['edi', 'esi', 'ebx', 'edx', 'ecx', 'eax', 'ebp', 'eip', 'cs', 'flags', 'esp'];
            told = names.map((name, index)=>`${name}=${long ? quad(out + 0x78 + index * 8)
                : hex(guest.u32(out + 0x9c + index * 4))}`).join(' ');
            told += ` asked=${hex(guest.u32(out + (long ? 0x30 : 0)))}`;
        }
        const teb = wholeAddress(thread.tebAddress ?? 0);
        const stack = teb === 0 ? '' : ` stack=${hex(guest.ptr(teb + handleSize * 2))}..${
            hex(guest.ptr(teb + handleSize))}`;
        noteEvent(()=>`${what} of ${thread.id} by ${host.currentThread()?.id}: ${place}, eip ${
            hex(thread.context?.eip)} ${told}`);
        host.divergence?.('Stops', `${++stops} at ${performance.now().toFixed(1)} ms: ${what} of ${
            thread.name} (${thread.id}) by ${host.currentThread()?.name} answers ${answer}; it was ${
            place}, ${thread.state}, suspended ${thread.suspendCount}, runs somewhere: ${
            kernel.threadRuns?.(thread) ?? 'not known'}; saved eip=${hex(thread.context?.eip)}${
            stack} ${told}`);
        return answer;
    };

    /** @param {number} handle */
    const threadOf = handle=>(handle >>> 0) === CURRENT_THREAD
        ? host.currentThread()
        : object(handle >>> 0, 'thread');

    /**
     * Whether a wait on this object would return rather than block.
     *
     * Asked before waiting, never instead of it: a timeout is the one case where
     * the answer has to be known without joining the queue, because joining it
     * is the thing a timeout exists to avoid. The fields read here are the same
     * ones the kernel's own signal test reads, and a mutex this thread already
     * owns counts as ready because taking it again is a counter, not a wait.
     *
     * @param {any} target @param {any} thread
     */
    const ready = (target, thread)=>{
        switch (target.kind)
        {
            case 'event':
                return target.signalled === true;
            // A waitable timer's signal is set by the clock, so by the time a
            // wait on a set sees it, it is the same test as an event's.
            case 'timer':
                return target.signalled === true;
            case 'mutex':
                return target.owner === null || target.owner === thread;
            case 'semaphore':
                return target.count > 0;
            // Signalled by having ended, and for ever after.
            case 'thread':
                return (target.exitCode ?? null) !== null;
            default:
                return false;
        }
    };

    /** @param {number} address @param {number} spinCount */
    const initialise = (address, spinCount)=>{
        host.critical.forget(address);
        // Written whole rather than field by field: the guest allocated this and
        // its contents are whatever was there before.
        guest.fill(address, 0, cs.SIZE);
        guest.fill(address, 0xff, host.pointerSize ?? 4);
        guest.set32(address + cs.LockCount, CS_UNLOCKED);
        guest.set32(address + cs.SpinCount, spinCount);
    };

    const deadline = createTimed(()=>kernel.timeNow());
    /**
     * Resolve the caller's array in place. User32 can wait for one more
     * object after the handles, without giving it a guest handle.
     * @param {number} count @param {number} handles @param {number} waitAll
     * @param {number} timeout @param {any} [input]
     */
    const waitMany = (count, handles, waitAll, timeout, input)=>{
        const total = count >>> 0;
        if (total === 0 || total + (input ? 1 : 0) > MAXIMUM_WAIT_OBJECTS)
        {
            host.setLastError?.(ERROR_INVALID_PARAMETER);
            return WAIT_FAILED;
        }
        const thread = host.currentThread();
        // A thread's own list, as it waits for one set at a time; not where it stands in a wait
        // already, the call answered for it by another.
        const objects = !thread || thread.waitSet ? [] : thread.asked ??= [];
        const array = wholeAddress(handles);
        let remote = false;
        for (let at = 0; at < total; at++)
        {
            const handle = guest.u32(array + at * handleSize);
            // No pseudo-handle is a member of a set, not even the two
            // WaitForSingleObject takes: none is in the table.
            const target = isStandardHandle(handle) ? alwaysReady() : object(handle);
            if (!target)
            {
                host.setLastError?.(ERROR_INVALID_HANDLE);
                return WAIT_FAILED;
            }
            // One opened without SYNCHRONIZE fails the whole wait.
            if (!isStandardHandle(handle)
                && !allows(kernel.handles.access(untagged(handle)), SYNCHRONIZE))
            {
                host.setLastError?.(ERROR_ACCESS_DENIED);
                return WAIT_FAILED;
            }
            // A child process is in a set as the event its exit sets,
            // one already set for one the engine answered for; a
            // child's thread as the one this process sets once the
            // child says it has ended.
            const kind = kernel.handles.typeOf(untagged(handle));
            objects[at] = kind === 'process' ? target.exited
                : kind === 'process-thread'
                    ? threadEnd({ kernel, askChild: host.askChild }, target)
                    : FILE_OBJECT_KINDS.has(kind ?? '') ? alwaysReady()
                        : target.waitable ?? target;
            if (objects[at]?.remote)
            {
                remote = true;
            }
        }

        if (input)
        {
            objects[total] = input;
        }
        // Cut only where it is longer: emptied, it would be another list at every wait.
        const several = total + (input ? 1 : 0);
        if (objects.length !== several)
        {
            objects.length = several;
        }

        // A wait for all of a set may not name one object twice, under
        // one handle or two (NtWaitForMultipleObjects answers
        // STATUS_INVALID_PARAMETER_MIX): taking it once for each made
        // the second take of a semaphore with one count block for good.
        if (waitAll)
        {
            for (let at = 1; at < objects.length; at++)
            {
                if (objects.indexOf(objects[at]) !== at)
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return WAIT_FAILED;
                }
            }
        }

        // Zero is a poll: it asks whether the set is ready now and
        // never blocks, so a program checking is not stopped by the
        // question.
        const wait = wholeAddress(timeout);
        // An object another process of the run holds is answered there:
        // its stand-in here says nothing of whether it is signalled.
        if (wait === 0 && !waitAll && remote)
        {
            const any = kernel.pollAny(objects, thread);
            if (any === null)
            {
                return WAIT_TIMEOUT;
            }
            const base = any.result === KERNEL_ABANDONED ? WAIT_ABANDONED_0 : WAIT_OBJECT_0;
            return (base + any.index) >>> 0;
        }
        if (wait === 0)
        {
            let satisfied = false;
            for (const target of objects)
            {
                satisfied = ready(target, thread);
                if (waitAll ? !satisfied : satisfied)
                {
                    break;
                }
            }
            if (!satisfied)
            {
                return WAIT_TIMEOUT;
            }
        }

        // Anything else is a real wait with a deadline behind it. This
        // used to poll once, credit the clock and report a timeout,
        // because expiry needed a timer the scheduler did not have. It
        // has one now, and the difference is not academic: a program
        // that waits a second for a worker and is told immediately that
        // the second elapsed never gives the worker a turn, so the loop
        // it is in cannot terminate however long it runs.
        const timed = deadline(wait);

        if (waitAll)
        {
            const result = kernel.waitAll(objects, thread, timed);
            if (result === null)
            {
                return host.park();
            }
            // Waiting for all of them reports one answer for the set:
            // there is no index, because every one of them was taken.
            return result === KERNEL_ABANDONED ? WAIT_ABANDONED_0 : WAIT_OBJECT_0;
        }

        const any = kernel.waitAny(objects, thread, timed);
        if (any === null)
        {
            return host.park();
        }
        // The index is added to the base, which is what makes
        // WAIT_OBJECT_0 a base rather than a value.
        const base = any.result === KERNEL_ABANDONED ? WAIT_ABANDONED_0 : WAIT_OBJECT_0;
        return (base + any.index) >>> 0;
    };

    return {
        // Jobs, policies, power requests, the cycle counters and the stack:
        // what a sandboxing browser asks before anything else.
        ...createProcessPolicyFunctions({
            guest,
            kernel,
            setLastError: host.setLastError,
            currentThread: host.currentThread,
            registers: host.registers,
            divergence: host.divergence,
            pointerSize: host.pointerSize,
            processId: host.processId,
            namedObjects: host.namedObjects,
            threadOf,
            objectOf: object,
            processors,
            terminateProcess: host.terminateProcess,
            debugged: host.debugged,
            postCompletion: host.postCompletion,
            listen: host.listenJobs,
            cancelSynchronous: host.cancelSynchronous,
        }),
        ...createUmsFunctions(host),
        ...createThreadInfoFunctions({
            guest,
            kernel,
            processors,
            pointerSize: host.pointerSize,
            currentThread: host.currentThread,
            park: host.park,
            setLastError: host.setLastError,
            allocate: host.allocate,
            divergence: host.divergence,
            onChildThread: onChildNative,
            threadTimes: (handle, at)=>{
                const thread = threadOf(handle);
                writeTimes([at, at + 8, at + 16, at + 24],
                    (thread?.exitCode ?? null) !== null, thread ? kernel.threadCpuMs(thread) : 0);
            },
        }),

        /**
         * The section made new again, as InitializeCriticalSection makes it,
         * whatever was waiting on it forgotten with it.
         */
        ReinitializeCriticalSection: {
            sig: 'VOID ReinitializeCriticalSection(LPCRITICAL_SECTION lpCriticalSection)',
            /** @param {number[]} args */
            handler: ([pointer])=>{
                initialise(wholeAddress(pointer), 0);
                return 0;
            },
        },

        // Directory change notifications (`changes.js`): waitable handles of
        // their own kind over the kernel's events.
        ...createChangeNotifications(host),

        InitializeCriticalSection: {
            sig: 'VOID InitializeCriticalSection(LPCRITICAL_SECTION lpCriticalSection)',
            /** @param {number[]} args */
            handler: ([pointer])=>{
                initialise(wholeAddress(pointer), 0);
                return 0;
            },
        },

        /**
         * The spin count is recorded and not honoured. Spinning is a bet that a
         * section will be released within a few thousand cycles on another core,
         * and there is no other core here -- a spin would burn the quantum of the
         * only thread that could release it.
         */
        InitializeCriticalSectionAndSpinCount: {
            sig: 'BOOL InitializeCriticalSectionAndSpinCount(LPCRITICAL_SECTION, DWORD)',
            /** @param {number[]} args */
            handler: ([pointer, spinCount])=>{
                initialise(wholeAddress(pointer), spinCount | 0);
                return 1;
            },
        },

        /**
         * As InitializeCriticalSectionAndSpinCount, with no debug information
         * unless RTL_CRITICAL_SECTION_FLAG_FORCE_DEBUG_INFO asks for it, as
         * Windows 8 on; a flag outside the high byte the flags occupy is
         * refused.
         */
        InitializeCriticalSectionEx: {
            sig: 'BOOL InitializeCriticalSectionEx(LPCRITICAL_SECTION, DWORD dwSpinCount, '
                + 'DWORD Flags)',
            /** @param {number[]} args */
            handler: ([pointer, spinCount, flags])=>{
                if (((flags >>> 0) & ~CS_FLAG_BITS) !== 0)
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                initialise(wholeAddress(pointer), spinCount & 0x00ffffff);
                if (((flags >>> 0) & CS_FORCE_DEBUG_INFO) !== 0)
                {
                    // RTL_CRITICAL_SECTION_DEBUG: 0x20 bytes, 0x30 with 64-bit pointers.
                    const debugSize = handleSize === 8 ? 0x30 : 0x20;
                    const debug = host.allocate(debugSize);
                    if (debug !== 0)
                    {
                        guest.fill(debug, 0, debugSize);
                        // CriticalSection, the pointer after Type and CreatorBackTraceIndex.
                        guest.setPtr(debug + handleSize, wholeAddress(pointer));
                        // DebugInfo, the section's first field, which initialise set to -1.
                        guest.setPtr(wholeAddress(pointer), debug);
                    }
                }
                return 1;
            },
        },

        /**
         * The count is kept in the section, where
         * InitializeCriticalSectionAndSpinCount put it; the answer is the one it
         * replaced.
         */
        SetCriticalSectionSpinCount: {
            sig: 'DWORD SetCriticalSectionSpinCount(LPCRITICAL_SECTION, DWORD dwSpinCount)',
            /** @param {number[]} args */
            handler: ([pointer, spinCount])=>{
                const at = wholeAddress(pointer) + cs.SpinCount;
                const previous = guest.u32(at);
                guest.set32(at, spinCount | 0);
                return previous;
            },
        },

        /** Guest code, never a trap: a try that would wait answers FALSE. */
        TryEnterCriticalSection: {
            sig: 'BOOL TryEnterCriticalSection(LPCRITICAL_SECTION lpCriticalSection)',
            /** @param {GuestBuilder} builder */
            guest: builder=>placed(builder).tryEnter,
            long: longSection('tryEnter'),
            handler: sectionTraps.tryEnter,
        },

        /**
         * The section is left free, as Wine's RtlDeleteCriticalSection leaves
         * it (LockCount -1, no owner, no debug record): a program that enters
         * a section after deleting it, as Crysis's renderer does on its way
         * out, takes it on Windows. Zeroed whole, its count read as held by
         * nobody, and that entry waited for good.
         */
        DeleteCriticalSection: {
            sig: 'VOID DeleteCriticalSection(LPCRITICAL_SECTION lpCriticalSection)',
            /** @param {number[]} args */
            handler: ([pointer])=>{
                const address = wholeAddress(pointer);
                host.critical.forget(address);
                guest.fill(address, 0, cs.SIZE);
                guest.set32(address + cs.LockCount, CS_UNLOCKED);
                return 0;
            },
        },

        /**
         * Guest code: the bit that takes the lock and the recursion are
         * the program's own instructions, and only a section somebody else
         * holds brings the thread here to be queued.
         */
        EnterCriticalSection: {
            sig: 'VOID EnterCriticalSection(LPCRITICAL_SECTION lpCriticalSection)',
            /** @param {GuestBuilder} builder */
            guest: builder=>placed(builder).enter,
            long: longSection('enter'),
            handler: sectionTraps.enter,
        },

        /**
         * Guest code too; a release that finds the count saying somebody
         * waits, and nobody on the way, traps to wake one.
         */
        LeaveCriticalSection: {
            sig: 'VOID LeaveCriticalSection(LPCRITICAL_SECTION lpCriticalSection)',
            /** @param {GuestBuilder} builder */
            guest: builder=>placed(builder).leave,
            long: longSection('leave'),
            handler: sectionTraps.leave,
        },

        // The value after for an increment or a decrement, the value before
        // for the other three. The two families disagree on purpose: a
        // reference count that answered the value before would release an
        // object one call early, a long way from here.
        InterlockedIncrement: interlockedExport(
            'LONG InterlockedIncrement(LONG volatile *Addend)'),
        InterlockedDecrement: interlockedExport(
            'LONG InterlockedDecrement(LONG volatile *Addend)'),
        InterlockedExchange: interlockedExport(
            'LONG InterlockedExchange(LONG volatile *Target, LONG Value)'),
        InterlockedExchangeAdd: interlockedExport(
            'LONG InterlockedExchangeAdd(LONG volatile *Addend, LONG Value)'),
        InterlockedCompareExchange: interlockedExport('LONG InterlockedCompareExchange('
            + 'LONG volatile *Destination, LONG Exchange, LONG Comparand)'),
        InterlockedCompareExchange64: interlockedExport('LONGLONG InterlockedCompareExchange64('
            + 'LONGLONG volatile *Destination, LONGLONG Exchange, LONGLONG Comparand)'),

        WaitForMultipleObjects: {
            sig: 'DWORD WaitForMultipleObjects(DWORD nCount, const HANDLE *lpHandles, '
                + 'BOOL bWaitAll, DWORD dwMilliseconds)',
            noRoom: -1,
            /** @param {number[]} args */
            handler: ([count, handles, all, timeout])=>waitMany(count, handles, all, timeout),
        },

        /** @param {number[]} args @param {any} input */
        [WAIT_WITH_INPUT]: ([count, handles, timeout], input)=>
            waitMany(count, handles, 0, timeout, input),

        GetCurrentThread: {
            sig: 'HANDLE GetCurrentThread(VOID)',
            handler: ()=>CURRENT_THREAD,
            ...guestExport(COMPILED.GetCurrentThread),
        },

        /**
         * The thread's creation time, its exit time (zero while it runs), and
         * its CPU time in each mode. The clock this build keeps is one wall
         * clock, so the creation time is now and the times are zero -- a
         * caller that asks for them gets a plausible FILETIME, not a pointer
         * left unwritten.
         */
        GetThreadTimes: {
            sig: 'BOOL GetThreadTimes(HANDLE hThread, LPFILETIME lpCreationTime, '
                + 'LPFILETIME lpExitTime, LPFILETIME lpKernelTime, LPFILETIME lpUserTime)',
            /** @param {number[]} args */
            handler: ([handle, creation, exit, kernelTime, userTime])=>{
                const thread = threadOf(handle);
                if (!thread)
                {
                    host.setLastError?.(ERROR_INVALID_HANDLE);
                    return 0;
                }
                return writeTimes([creation, exit, kernelTime, userTime],
                    (thread.exitCode ?? null) !== null, kernel.threadCpuMs(thread));
            },
        },

        /**
         * The same four times for a process -- this one, or a child it holds
         * a handle to -- on the same one clock.
         */
        GetProcessTimes: {
            sig: 'BOOL GetProcessTimes(HANDLE hProcess, LPFILETIME lpCreationTime, '
                + 'LPFILETIME lpExitTime, LPFILETIME lpKernelTime, LPFILETIME lpUserTime)',
            /** @param {number[]} args */
            handler: ([handle, creation, exit, kernelTime, userTime])=>{
                const CURRENT_PROCESS = 0xffffffff;
                const child = (handle >>> 0) === CURRENT_PROCESS ? null : object(handle, 'process');
                if ((handle >>> 0) !== CURRENT_PROCESS && !child)
                {
                    host.setLastError?.(ERROR_INVALID_HANDLE);
                    return 0;
                }
                // A child's processor time is its own scheduler's, not known here.
                return writeTimes([creation, exit, kernelTime, userTime], child !== null
                    && (child.completed || child.exitCode !== kernel.processes.STILL_ACTIVE),
                child === null ? kernel.processCpuMs() : 0);
            },
        },

        /**
         * The machine's processor time since it started, summed over its
         * processors: user time is what this process's threads ran, idle
         * the rest, and kernel time includes the idle time, as Windows
         * counts it. Each pointer may be null.
         */
        GetSystemTimes: {
            sig: 'BOOL GetSystemTimes(LPFILETIME lpIdleTime, LPFILETIME lpKernelTime, '
                + 'LPFILETIME lpUserTime)',
            /** @param {number[]} args */
            handler: ([idle, kernelTime, userTime])=>{
                const total = kernel.clock.virtualTime() * processors.count();
                // The threads' time runs ahead of the clock's, which moves between slices:
                // what there is no room for beside the idle time told is told as it comes.
                const busy = Math.min(kernel.processCpuMs(), total - idleTold);
                idleTold = total - busy;
                /** @param {number} address @param {number} ms */
                const write = (address, ms)=>{
                    if ((address >>> 0) !== 0)
                    {
                        guest.set64(wholeAddress(address), BigInt(Math.round(ms * 10000)));
                    }
                };
                write(idle, total - busy);
                write(kernelTime, total - busy);
                write(userTime, busy);
                return 1;
            },
        },

        /**
         * The processors a thread may run on, which the scheduler keeps it to,
         * and the mask it had before -- its process's, until one is set. A
         * mask naming none of the process's processors, or one it does not
         * have, is ERROR_INVALID_PARAMETER and 0 (`threadMaskFor`). A thread
         * that moves itself off the processor it is on gives up its turn, so
         * it is on one of the new ones before the call returns: a program that
         * pins itself to each processor in turn reads each one's APIC id next.
         */
        SetThreadAffinityMask: {
            sig: 'DWORD_PTR SetThreadAffinityMask(HANDLE hThread, DWORD_PTR dwThreadAffinityMask)',
            returns: 'pointer',
            /** @param {number[]} args */
            handler: ([handle, mask])=>{
                const thread = threadOf(handle);
                if (!thread)
                {
                    host.setLastError?.(ERROR_INVALID_HANDLE);
                    return 0;
                }
                const wanted = processors.threadMaskFor(mask);
                if (wanted === 0)
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const previous = processors.threadMask(thread);
                thread.affinityMask = wanted;
                return processors.answer('SetThreadAffinityMask', previous, thread);
            },
        },

        /**
         * The thread's mask in the one processor group a machine of fewer than
         * 64 processors has: GROUP_AFFINITY's KAFFINITY Mask, a pointer wide,
         * then the group, zero, and three reserved words, zero. No structure
         * to fill is ERROR_INVALID_PARAMETER (Wine's kernel32
         * test_thread_processor), never a fault.
         */
        GetThreadGroupAffinity: {
            sig: 'BOOL GetThreadGroupAffinity(HANDLE hThread, PGROUP_AFFINITY GroupAffinity)',
            /** @param {number[]} args */
            handler: ([handle, out])=>{
                if (wholeAddress(out) === 0)
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const thread = threadOf(handle);
                if (!thread)
                {
                    host.setLastError?.(ERROR_INVALID_HANDLE);
                    return 0;
                }
                const bytes = new Uint8Array(handleSize + 8);
                new DataView(bytes.buffer).setUint32(0, processors.threadMask(thread) >>> 0, true);
                guest.setBytes(wholeAddress(out), bytes);
                return 1;
            },
        },

        /**
         * The processor a thread would prefer to run on: recorded, and the
         * previous one handed back. MAXIMUM_PROCESSORS only reads it; a
         * processor the machine does not have is (DWORD)-1 with
         * ERROR_INVALID_PARAMETER (Wine's kernel32 test_thread_processor).
         */
        SetThreadIdealProcessor: {
            sig: 'DWORD SetThreadIdealProcessor(HANDLE hThread, DWORD dwIdealProcessor)',
            /** @param {number[]} args */
            handler: ([handle, ideal])=>{
                const thread = threadOf(handle);
                if (!thread)
                {
                    host.setLastError?.(ERROR_INVALID_HANDLE);
                    return 0xffffffff;
                }
                const previous = thread.idealProcessor ?? 0;
                const asked = wholeAddress(ideal);
                if (asked === maximumProcessors(guest.pointerSize))
                {
                    return previous;
                }
                if (asked >= processors.count())
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0xffffffff;
                }
                thread.idealProcessor = asked;
                return previous;
            },
        },

        /**
         * The groups ContextFlags asks for, from the running registers for
         * the calling thread and from the state saved when another was last
         * switched away -- one running on another executor brought back first,
         * so a thread SuspendThread stopped is read where it stopped. A thread
         * that has ended has no context to read.
         */
        GetThreadContext: {
            sig: 'BOOL GetThreadContext(HANDLE hThread, LPCONTEXT lpContext)',
            /** @param {number[]} args */
            handler: ([handle, out])=>{
                const child = onChildThread(handle, 'GetThreadContext', wholeAddress(out));
                if (child !== null)
                {
                    return child;
                }
                const thread = threadOf(handle);
                if (!thread)
                {
                    host.setLastError?.(ERROR_INVALID_HANDLE);
                    return 0;
                }
                if (kernel.ThreadState && thread.state === kernel.ThreadState.TERMINATED)
                {
                    host.setLastError?.(ERROR_GEN_FAILURE);
                    return 0;
                }
                const mine = thread === host.currentThread();
                // A thread stopped at a debug event for an exception goes on
                // from the context its exception carries: that is its context.
                if (!mine && thread.debugStop)
                {
                    mergeContextGroups(guest, wholeAddress(out), wholeAddress(thread.debugStop),
                        wholeAddress(out));
                    return 1;
                }
                const answer = ()=>{
                    if (handleSize === 8)
                    {
                        mine ? own.writeLong(wholeAddress(out))
                            : writeLongContext(wholeAddress(out), thread);
                        return noteStop('GetThreadContext', thread, 1, wholeAddress(out));
                    }
                    writeThreadContext(wholeAddress(out),
                        mine ? host.registers?.() ?? {} : stoppedRegisters(thread), thread,
                        mine ? undefined : thread.context);
                    return noteStop('GetThreadContext', thread, 1, wholeAddress(out));
                };
                // Windows answers for a suspended thread once it has stopped:
                // SuspendThread only asks, and GetThreadContext is how a caller
                // waits for the stop. A thread still running on another executor
                // that could not be brought back at once is waited for, the caller
                // parked: answered from where it was last placed, the registers
                // name a stack the thread is still writing, which a collector
                // that walks a suspended thread's stack reads as its frames.
                return mine ? answer() : onceStopped(thread, answer);
            },
        },

        /**
         * The groups ContextFlags names replace the thread's registers where
         * it next runs, as Windows replaces the context a thread returns to
         * user mode with: one stopped between instructions goes on from the
         * new context; one waiting in a call into the system finishes the
         * wait and then returns into it, not into its caller. What a .NET
         * runtime's collector does to a thread it suspended in managed code:
         * it sends it to a stub that waits for the collection to end. Put
         * through the resume the switch applies (`scheduleResume`), the one
         * place a stopped thread's continuation is decided. A thread running
         * on another executor is brought back first, as GetThreadContext
         * does. The calling thread's own context is refused, as before.
         * A 32-bit context's x87 and SSE state goes back with the rest (`fpu-context.js`).
         */
        SetThreadContext: {
            sig: 'BOOL SetThreadContext(HANDLE hThread, const CONTEXT *lpContext)',
            natives: {
                /**
                 * The thread goes on from the context, as a handler's continue does. A runtime
                 * that unwinds by itself (Mono's) captures a context, unwinds to it and
                 * continues here.
                 */
                NtContinue: {
                    sig: 'NTSTATUS NtContinue(PCONTEXT ContextRecord, BOOLEAN TestAlert)',
                    /** @param {number[]} args  `alert`: the APCs that wait run first */
                    handler: ([context, alert])=>{
                        const at = wholeAddress(context);
                        if (at === 0 || !own.able())
                        {
                            return STATUS_ACCESS_VIOLATION;
                        }
                        const run = (alert & 0xff) !== 0 ? host.testAlert?.() : null;
                        return run ? run.then(()=>own.goOn(at, 'NtContinue'))
                            : own.goOn(at, 'NtContinue');
                    },
                },
            },
            /**
             * @param {number[]} args  `done`: what the caller's own thread is answered as it
             *     goes on, ntdll's status where ntdll asks
             */
            handler: ([handle, context, done = 1])=>{
                const child = onChildThread(handle, 'SetThreadContext', wholeAddress(context));
                if (child !== null)
                {
                    return child;
                }
                const thread = threadOf(handle);
                if (!thread)
                {
                    host.setLastError?.(ERROR_INVALID_HANDLE);
                    return 0;
                }
                // Stopped at a debug event for an exception, it goes on from the
                // exception's context once continued: that is what is replaced.
                if (thread !== host.currentThread() && thread.debugStop)
                {
                    mergeContextGroups(guest, wholeAddress(thread.debugStop),
                        wholeAddress(context));
                    return 1;
                }
                if (kernel.ThreadState && thread.state === kernel.ThreadState.TERMINATED)
                {
                    host.setLastError?.(ERROR_GEN_FAILURE);
                    return 0;
                }
                // The debug registers are the thread's to keep, its own
                // included (`debug-registers.js`); a record that names nothing
                // else is done once they are kept.
                const at = wholeAddress(context);
                if (namesOnlyDebug(guest, at))
                {
                    setDebugRegisters(thread, /** @type {any} */ (debugGroupOf(guest, at)),
                        host.divergence, 'SetThreadContext');
                    return 1;
                }
                if (thread === host.currentThread())
                {
                    return own.goOn(at, 'SetThreadContext', done);
                }
                const apply = ()=>{
                    replaceContext(thread, at);
                    const debug = debugGroupOf(guest, at);
                    if (debug !== null)
                    {
                        setDebugRegisters(thread, debug, host.divergence, 'SetThreadContext');
                    }
                    return 1;
                };
                return onceStopped(thread, apply);
            },
        },

        /**
         * The flat descriptors a 32-bit thread runs under -- code, data, and
         * the thread's own block behind FS -- and nothing for the null one.
         */
        GetThreadSelectorEntry: {
            sig: 'BOOL GetThreadSelectorEntry(HANDLE hThread, DWORD dwSelector, LPLDT_ENTRY)',
            /** @param {number[]} args */
            handler: ([handle, selector, out])=>{
                const thread = threadOf(handle);
                if (!thread)
                {
                    host.setLastError?.(ERROR_INVALID_HANDLE);
                    return 0;
                }
                if ((selector >>> 0) > 0xffff)
                {
                    host.setLastError?.(ERROR_INVALID_THREAD_ID);
                    return 0;
                }
                const index = (selector >>> 0) & ~3;
                /** @type {[number, number, number, number, boolean] | null} */
                const descriptor = index === 0 ? [0, 0, 0, 0, false]
                    : index === (SELECTORS.CODE & ~3) ? [0, 0xfffff, 0x1b, 3, true]
                        : index === (SELECTORS.DATA & ~3) ? [0, 0xfffff, 0x13, 3, true]
                            : index === (SELECTORS.FS & ~3)
                                ? [thread.tebAddress >>> 0, 0xfff, 0x13, 3, false] : null;
                if (!descriptor)
                {
                    host.setLastError?.(ERROR_NOACCESS);
                    return 0;
                }
                const [base, limit, type, dpl, pages] = descriptor;
                const at = wholeAddress(out);
                if (index === 0)
                {
                    guest.set64(at, 0);
                    return 1;
                }
                guest.set16(at, limit);
                guest.set16(at + 2, base);
                guest.set8(at + 4, base >>> 16);
                guest.set8(at + 5, type | dpl << 5 | 0x80);
                // The high limit, 32-bit operands, and page granularity when flat.
                guest.set8(at + 6, (limit >>> 16 & 0xf) | 0x40 | (pages ? 0x80 : 0));
                guest.set8(at + 7, base >>> 24);
                return 1;
            },
        },

        SuspendThread: {
            sig: 'DWORD SuspendThread(HANDLE hThread)',
            noRoom: -1,
            /** @param {number[]} args */
            handler: ([handle])=>{
                const child = onChildThread(handle, 'SuspendThread');
                if (child !== null)
                {
                    return child;
                }
                const thread = threadOf(handle);
                if (!thread)
                {
                    return WAIT_FAILED;
                }
                if (kernel.ThreadState && thread.state === kernel.ThreadState.TERMINATED)
                {
                    host.setLastError?.(ERROR_ACCESS_DENIED);
                    return WAIT_FAILED;
                }
                // The count before, which is what tells a caller whether it was
                // the one that stopped the thread or merely the second to ask.
                const previous = kernel.suspendThread(thread);
                console.log(`gc-trace ${performance.now().toFixed(1)} suspend ${thread.id} by ${
                    host.currentThread()?.id} before ${previous} state ${thread.state}`);
                if (previous === null)
                {
                    host.setLastError?.(ERROR_SIGNAL_REFUSED);
                    return WAIT_FAILED;
                }
                return thread === host.currentThread() ? host.park(thread)
                    : noteStop('SuspendThread', thread, previous >>> 0);
            },
        },

        ResumeThread: {
            sig: 'DWORD ResumeThread(HANDLE hThread)',
            noRoom: -1,
            /** @param {number[]} args */
            handler: ([handle])=>{
                // A child's first thread is resumed where the child runs: one
                // made CREATE_SUSPENDED runs its first instruction now.
                const child = onChildThread(handle, 'ResumeThread');
                if (child !== null)
                {
                    return child;
                }
                const thread = threadOf(handle);
                if (!thread)
                {
                    return WAIT_FAILED;
                }
                const previous = kernel.resumeThread(thread);
                console.log(`gc-trace ${performance.now().toFixed(1)} resume ${thread.id} by ${
                    host.currentThread()?.id} before ${previous}`);
                if (previous === 1)
                {
                    // A section released while it was suspended may be its now.
                    host.critical.resumed(thread);
                }
                return noteStop('ResumeThread', thread, wholeAddress(previous));
            },
        },

        TerminateThread: {
            sig: 'BOOL TerminateThread(HANDLE hThread, DWORD dwExitCode)',
            /** @param {number[]} args */
            handler: ([handle, code])=>{
                const thread = threadOf(handle);
                if (!thread)
                {
                    return 0;
                }
                kernel.exitThread(thread, code >>> 0);
                // Killing yourself does not return. Killing somebody else does,
                // and says it worked.
                return thread === host.currentThread() ? host.park(thread) : 1;
            },
        },

        // SRW locks and condition variables; a sleep on one takes a critical
        // section back through the same guest code EnterCriticalSection is.
        ...createSlimSync(host, builder=>placed(builder).enter, sectionTraps.enter),

        // Interlocked singly linked lists over the header the program owns.
        ...createSListFunctions(host),
    };
}
