/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Calling the guest back.
 *
 * A host function that takes a function pointer -- a comparator, a window
 * procedure, an enumeration callback -- has to run guest code and use its
 * answer. It cannot simply call it: the handler runs inside the engine's own
 * slice, and the engine cannot be re-entered from within it.
 *
 * So the call happens the way §12.3 describes, pointed the other way. The
 * calling thread is stopped where it stands, a frame for the callback is built
 * below where its stack comes to rest, and the thread is sent to the callback
 * with a return address that traps. When that trap fires the answer is in EAX,
 * the thread is stopped again, and the host function -- suspended on a promise
 * all this while -- carries on.
 *
 * Both stacks here are per thread and both are stacks rather than single slots,
 * because either kind of call can nest: a callback may trap into another host
 * function, and that one may call the guest back in turn.
 *
 * An x86-64 process's routine takes its first four arguments in RCX, RDX, R8
 * and R9, finds its return address at RSP eight past a multiple of 16, with
 * 32 bytes of home space above it and its fifth argument past those. A thread
 * is resumed with its low dwords set alone, so the four registers are loaded
 * whole by a few guest instructions the thread starts at (`LONG_CALL_CODE`),
 * which pop them off the frame and jump to the routine.
 */

import { createLaterCalls } from './later-calls.js';
import { wholeAddress } from '../../../system/address.js';
import { KeptList } from '../../../system/kept-list.js';

/**
 * What a 64-bit thread is sent to first when a routine is called with
 * arguments: RSP holds the routine's quadword, the four registers' quadwords,
 * then the routine's frame. The routine comes off the stack whole: one in an
 * image a 64-bit program keeps past 4 GiB is not its low dword, which is all
 * a register set through the thread's context could carry. Each of the four goes into its XMM
 * register too, where a routine that takes a double there reads it.
 *
 *     movq xmm0, [rsp+8]     ; and xmm1, xmm2, xmm3 from the next three
 *     pop rax                ; the routine
 *     pop rcx
 *     pop rdx
 *     pop r8
 *     pop r9
 *     jmp rax
 */
export const LONG_CALL_CODE = Object.freeze([
    0xf3, 0x0f, 0x7e, 0x44, 0x24, 0x08, 0xf3, 0x0f, 0x7e, 0x4c, 0x24, 0x10,
    0xf3, 0x0f, 0x7e, 0x54, 0x24, 0x18, 0xf3, 0x0f, 0x7e, 0x5c, 0x24, 0x20,
    0x58, 0x59, 0x5a, 0x41, 0x58, 0x41, 0x59, 0xff, 0xe0,
]);


/** What lies under a routine's arguments: on top of the stack once it returned as it should. */
const STACK_MARK = 0xdcbaabcd;
/**
 * What a 32-bit routine a call goes on in returns to: the caller's registers and the call's own
 * return. By the stack where the mark is on top, whatever became of EBP; by EBP where it is not,
 * as after a window procedure that left its arguments. Windows forgives either, not both.
 * `cmp [esp], STACK_MARK; jne off; add esp, 4; jmp on; off: lea esp, [ebp-12]; on: pop ebx;
 * pop esi; pop edi; pop ebp; ret cleanup`.
 *
 * @param {number} cleanup
 */
const leaveCode = cleanup=>Uint8Array.of(0x81, 0x3c, 0x24, STACK_MARK & 0xff,
    STACK_MARK >>> 8 & 0xff, STACK_MARK >>> 16 & 0xff, STACK_MARK >>> 24, 0x75, 0x05,
    0x83, 0xc4, 0x04, 0xeb, 0x03, 0x8d, 0x65, 0xf4, 0x5b, 0x5e, 0x5f, 0x5d,
    0xc2, cleanup & 0xff, cleanup >> 8);
/** The registers a 32-bit routine is to keep, and Windows' callers of one give back where it did
 * not: from the highest of `leaveCode`'s. */
const KEPT = /** @type {const} */ (['ebp', 'edi', 'esi', 'ebx']);

/** The quadwords a 64-bit frame always holds: four registers, the return, four homes, a spare.
 * An exception's walk knows such a call by where it returns (seh64.js `NESTED_REACH`). */
const LONG_FRAME_SLOTS = 10;

/**
 * @param {Object} deps
 * @param {any} deps.cpu @param {any} deps.kernel @param {any} deps.memory
 * @param {(name: string, popBytes: number, options?: object) => { id: number, address: number }}
 *        deps.reserveTrap
 * @param {(address: number) => any} [deps.regionAt]  A region, none where nothing is to be called.
 * @param {(call: any) => void} [deps.release]  A suspended call answered and done with.
 * @param {(api: string, detail: string, kind?: string) => void} [deps.divergence]
 * @param {ReturnType<typeof import('./long-calls.js').createLongCalls> | null} [deps.longCalls]
 */
export function createCallbacks({ cpu, kernel, memory, reserveTrap, regionAt = undefined,
    release = ()=>{}, divergence = undefined, longCalls = null })
{
    /** The stub every guest callback returns to. Taken on first use, once. */
    /** @type {number | null} */
    let sentinelId = null;
    let sentinelAddress = 0;
    /** Where `LONG_CALL_CODE` is, once placed; zero before. */
    let longCallAddress = 0;
    /**
     * Who places it, in guest code memory this layer does not own: asked at
     * the first 64-bit callback, by when the process's memory is there.
     *
     * @type {((code: Uint8Array) => number) | null}
     */
    let codePlacer = null;
    /** Where each `leaveCode` is, by what it pops: 0 where there was no room.
     * @type {Map<number, number>} */
    const leaving = new Map();
    /** @param {number} cleanup */
    const leaveAt = cleanup=>{
        let at = leaving.get(cleanup);
        if (at === undefined)
        {
            at = codePlacer?.(leaveCode(cleanup)) ?? 0;
            leaving.set(cleanup, at);
        }
        return at;
    };
    const longCallAt = ()=>longCallAddress ||=
        (codePlacer?.(Uint8Array.from(LONG_CALL_CODE)) ?? 0) >>> 0;
    let calls = 0;
    let goneOn = 0;
    let deepest = 0;
    let pending = 0;
    /** How often each host call suspended, by name: what keeps the run loop going to the
     * event loop turn after turn. @type {Map<string, number>} */
    const suspendedBy = new Map();
    /**
     * The host call that suspended last: what an idle turn is named by. With
     * several calls out it names one of them, which for a profile is enough.
     */
    let lastSuspended = '';
    /**
     * Counts suspensions. A host call that calls the guest back builds the
     * callback's frame before it suspends, so a frame stamped with the count
     * still current when a call suspends is that call's own, however far
     * below its stack it stands.
     */
    let epoch = 0;
    /** One sleep until the next host answer, shared by every waiter.
     * @type {Promise<void> | null} */
    let sleeping = null;
    /** @type {(() => void) | null} */
    let wake = null;
    /** @param {() => void} resolve */
    const listen = resolve=>{
        wake = resolve;
    };
    /** @param {any} thread */
    const answered = thread=>{
        thread.awaitingHost = false;
        if (wake)
        {
            const open = wake;
            wake = sleeping = null;
            open();
        }
    };
    /**
     * The last few routines the guest was sent to, and who sent it.
     *
     * A fault inside guest code says where the processor stopped and nothing
     * about how it got there. When the guest was started by us -- a window
     * procedure, a callback, an initialiser -- the entry we chose and the host
     * call that chose it are the first two facts a reader needs, and neither
     * exists anywhere else once the frame has unwound.
     *
     * One record written over in its turn, `startedCount` of them in all.
     *
     * @type {{ entry: number, by: string, thread: string }[]}
     */
    const started = [];
    const STARTED_RING = 8;
    let startedCount = 0;
    /** @param {number} entry @param {string} by @param {string} thread */
    const noteStarted = (entry, by, thread)=>{
        const record = started[startedCount++ % STARTED_RING];
        if (record === undefined)
        {
            started.push({ entry, by, thread });
            return;
        }
        record.entry = entry;
        record.by = by;
        record.thread = thread;
    };
    /** The resolver of the promise `call` is making, which it takes at once. */
    let resolver = /** @type {(value: number) => void} */ (()=>{});
    /** @param {(value: number) => void} resolve */
    const takeResolver = resolve=>{
        resolver = resolve;
    };

    /**
     * @typedef {{ frameBase: number, extent: number, epoch: number, now: boolean, entry: number,
     *     by: string, since: number,
     *     settle: ((value: number, high?: number) => void) | null }} CallbackFrame
     */
    /** @param {any} thread @returns {KeptList<CallbackFrame>} */
    const callbackFrames = thread=>(thread.callbackFrames ??= new KeptList());
    /** Those whose routine returned, for the next to be built in. @type {KeptList<CallbackFrame>} */
    const spareFrames = new KeptList();
    /**
     * @param {any} thread
     * @returns {KeptList<{ name: string, restingStack: number, hostReturn: number,
     *     callerStack?: number, at?: number, parkedAt?: number, engineMs?: number,
     *     beganAt?: number, entry?: any,
     *     soon?: boolean, ebx?: number, esi?: number, edi?: number, ebp?: number,
     *     sent?: { eip: number, esp: number, registers: Record<string, any> | null } }>}
     */
    const hostCalls = thread=>(thread.hostCalls ??= new KeptList());
    /**
     * Where a call's answer sends its thread, under what another thread sent it to meanwhile
     * (`sendOn`).
     *
     * @param {{ sent?: { eip: number, esp: number, registers: Record<string, any> | null } }
     *     | undefined} call
     * @param {any} where
     */
    const sentOver = (call, where)=>(call?.sent === undefined ? where
        : { ...where, eip: call.sent.eip, esp: call.sent.esp,
            registers: { ...where.registers, ...call.sent.registers } });

    /**
     * Where a thread is sent, back from a call answered or into a routine: one record, which the
     * kernel reads at once.
     *
     * @type {{ eip: number, esp: number, returnValue: number | bigint,
     *     registers?: Record<string, number> }}
     */
    const answeredAt = { eip: 0, esp: 0, returnValue: 0, registers: undefined };

    /** A call's thread has nothing to run from now on, till its answer or a routine of the guest's
     * it sends the thread to. @param {any} call */
    const heldFrom = call=>{
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && longCalls !== null)
        {
            const now = performance.now();
            call.parkedAt = call.beganAt >= 0 ? call.beganAt : now;
            call.engineMs = now - call.parkedAt;
            call.beganAt = -1;
        }
    };
    /** It goes on in the guest at once: what the engine did till then is all. @param {any} call */
    const sentBack = call=>{
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && longCalls !== null && call.beganAt >= 0)
        {
            longCalls.worked(call.name, call.beganAt, performance.now() - call.beganAt);
            call.beganAt = -1;
        }
    };
    /** @param {any} call */
    const heldTill = call=>{
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && longCalls !== null
            && call?.parkedAt >= 0)
        {
            // A frame's turn is waited for by what the call is.
            call.entry?.answeredElsewhere === true
                || longCalls.waited(call.name, call.parkedAt,
                    performance.now() - call.parkedAt, call.engineMs);
            call.parkedAt = -1;
        }
    };

    const later = createLaterCalls({ hostCalls, callbackFrames, divergence });

    /** @param {any} thread */
    const finishCall = thread=>{
        const call = hostCalls(thread).pop();
        if (!call)
        {
            throw new Error('bridge: a host call finished that was never suspended');
        }
        heldTill(call);
        pending--;
        answered(thread);
        return call;
    };

    /**
     * The host calls, by name, whose answer came from outside this thread when they were last
     * waited for - a frame the graphics worker holds, a file read - and not by running guest
     * code: their answer cannot come in microtasks, and looked for there it cost 64 a frame.
     * One that runs guest code is taken off as it does, and one that answers in the short look
     * it is still given (`lookingForAnswer`): a file read served at once after one that was not.
     *
     * @type {Set<string>}
     */
    const outside = new Set();
    /** A call that runs guest code goes on by microtasks as that returns, whoever answers it.
     * @param {any} thread */
    const answersSoon = thread=>{
        const call = hostCalls(thread).last();
        if (call !== undefined)
        {
            call.soon = true;
        }
    };
    /** The call `thread` is in, by name. @param {any} thread */
    const innermost = thread=>{
        const suspended = hostCalls(thread);
        return suspended.count > 0 ? suspended.items[suspended.count - 1].name : '';
    };

    /**
     * Where a thread's stack is while it is stopped: the lower of where its
     * innermost callback frame began and where its innermost suspended host
     * call left the stack.
     *
     * The lower, not the more recent kind. A callback frame that is still
     * open belongs to a procedure that has since run on, pushed its locals
     * and made a host call of its own; that call suspended below everything
     * the procedure is using, and its resting stack is the true position.
     * Taking the frame base instead built the next callback on top of the
     * procedure's live locals and its return address -- which is what a
     * modal loop does to the dialog procedure that opened it, the moment a
     * message is dispatched after the nested dialog has ended.
     *
     * @param {any} thread
     * @returns {number | undefined}
     */
    function restingStack(thread){
        const frames = callbackFrames(thread);
        const suspended = hostCalls(thread);
        const frame = frames.last()?.frameBase;
        const call = suspended.count > 0
            ? suspended.items[suspended.count - 1].restingStack
            : undefined;
        if (frame === undefined || call === undefined)
        {
            return frame ?? call;
        }
        return Math.min(frame, call);
    }

    /** @param {any} thread @param {number} address */
    const onStack = (thread, address)=>thread.stackLimit === undefined
        || (address >= wholeAddress(thread.stackLimit)
            && address <= wholeAddress(thread.stackBase));

    /**
     * Forgets every callback and host call a thread's own code has left by a
     * jump of its own, seen when the thread next stands above them.
     *
     * A C++ catch found by the runtime's frame handler in guest code ends in
     * the runtime's own jump to the continuation: the throw's host call and
     * the handler's callback never return, and neither `returned` nor
     * `transfer` hears of it. Left in the books, the thread counted as inside
     * a callback, so its next wait for a message was a wait the scheduler ran
     * -- a process spinning in the park loop for good, which never idled and
     * so never let the child it had started have a turn.
     *
     * Only on the thread's own stack: a fiber's stack is elsewhere, and a
     * host call made on one says nothing about the frames on the other. And
     * never the frames the suspending call has just built for its own
     * callback, which stand below it too.
     *
     * @param {any} thread @param {number} stack  Where the thread's stack is now.
     */
    function abandonBelow(thread, stack){
        if (!onStack(thread, stack))
        {
            return;
        }
        const frames = callbackFrames(thread);
        let top = frames.count;
        while (top > 0 && frames.items[top - 1].epoch === epoch)
        {
            top--;
        }
        let cut = top;
        while (cut > 0 && wholeAddress(frames.items[cut - 1].extent) <= stack
            && onStack(thread, wholeAddress(frames.items[cut - 1].frameBase)))
        {
            cut--;
        }
        if (cut < top)
        {
            frames.drop(cut, top - cut);
        }
        const suspended = hostCalls(thread);
        while (suspended.count > 0
            && wholeAddress(suspended.items[suspended.count - 1].restingStack) < stack
            && onStack(thread, wholeAddress(suspended.items[suspended.count - 1].restingStack)))
        {
            later.left(thread, suspended.pop());
            pending--;
        }
    }

    /** @param {number} at @param {number | bigint} value */
    const quad = (at, value)=>{
        if (typeof value === 'bigint')
        {
            memory.writeU32(at, Number(BigInt.asUintN(32, value)));
            memory.writeU32(at + 4, Number(BigInt.asUintN(32, value >> 32n)));
            return;
        }
        // A number past 4 GiB is an address whole - a thrown object a
        // destructor is handed in a space past 4 GiB - not its low dword.
        memory.writeU32(at, value >>> 0);
        memory.writeU32(at + 4, Math.floor(value / 2 ** 32) >>> 0);
    };

    /** A return address on the stack. @param {number} at @param {number} address */
    const returnAt = (at, address)=>(cpu.bits() === 64 ? quad(at, address)
        : memory.writeU32(at, address >>> 0));

    /** The quadwords of a 64-bit routine's frame. @param {(number | bigint)[]} args */
    const longSlots = args=>LONG_FRAME_SLOTS + Math.max(0, args.length - 4);

    /**
     * A 64-bit routine's frame below `resting`: the routine's quadword below
     * it, then RCX, RDX, R8 and R9, for `LONG_CALL_CODE` to pop, then the
     * return address -- RSP eight past a multiple of 16 when the routine is
     * entered -- the four home slots, which
     * hold the first four arguments too, the rest of the arguments, and a
     * spare quadword for the sentinel's park, as in the 32-bit frame. An
     * argument is a dword widened by its sign as JavaScript holds it: a
     * negative one -- an LPARAM of -1, a handle such as HWND_TOPMOST -- is
     * sign-extended as a LONG is, any other zero-extended, which keeps every
     * address below 4 GiB given unsigned as it is, and one past 4 GiB is
     * written whole. A bigint is a quadword
     * whole: an LPARAM or a pointer that came into the host whole goes back
     * to the guest whole.
     *
     * @param {number} resting @param {(number | bigint)[]} args @param {number} entry
     * @returns {number} the frame's base, the routine's quadword right below it
     */
    function longFrame(resting, args, entry){
        const slots = longSlots(args);
        const below = resting - slots * 8 - 8;
        const frameBase = below - below % 16 + 8;
        for (let index = 0; index < slots; index++)
        {
            quad(frameBase + index * 8, 0);
        }
        for (let index = 0; index < args.length; index++)
        {
            if (!(index in args))
            {
                continue;
            }
            const value = args[index];
            if (index < 4)
            {
                quad(frameBase + index * 8, value);
            }
            quad(frameBase + 40 + index * 8, value);
        }
        quad(frameBase + 32, sentinelAddress);
        // The routine, popped first (`LONG_CALL_CODE`): below the frame, so the
        // stack the routine starts on is the frame's alone.
        quad(frameBase - 8, entry);
        return frameBase;
    }

    /**
     * Builds a callback's frame below where the thread's stack rests and
     * records it: what `call` and `callNow` both do before sending the thread.
     *
     * @param {any} thread @param {number} entry @param {(number | bigint)[]} args
     * @param {number | undefined} stackAtRest @param {string} by
     * @param {(value: number, high?: number) => void} settle @param {boolean} now
     * @returns {number} the stack the thread starts on: the frame's base, or below it the
     *     routine's quadword a 64-bit thread pops first
     */
    function enter(thread, entry, args, stackAtRest, by, settle, now){
        if (!thread)
        {
            throw new Error('bridge: a guest callback needs a thread to run on');
        }
        if (sentinelId === null)
        {
            throw new Error('bridge: the callback sentinel was never reserved');
        }
        // A routine at address zero is not a routine. Sending the guest
        // there produces a fault at 0x00000000 that reads exactly like the
        // program's own null call, when in fact we chose the address -- and
        // which of our calls chose it is gone by the time anyone reads the
        // report. So it is refused here, named.
        if (entry === 0)
        {
            throw new Error(`bridge: ${by} asked to run guest code at address zero`);
        }
        // Nor is one where the process has nothing: a routine's address cut to its low half
        // ran zeros to the end of their page, and faulted there with nobody's name on it.
        if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && regionAt)
        {
            const held = regionAt(entry);
            if (!held || held.kind === 'reserved')
            {
                throw new Error(`bridge: ${by} asked to run guest code at 0x${entry.toString(16)},`
                    + ' in no image and no memory of the process'
                    + ` (${held?.name ?? 'nothing there'})`);
            }
        }

        // The call in flight decides where the frame goes, and the callback
        // frames only answer when there is none.
        //
        // The other way round is a stack corruption with no symptom at the
        // moment it happens. A window procedure that subclasses another
        // calls back into the guest from inside a callback, and the
        // innermost callback frame's base is where the *outer* procedure's
        // frame began -- which that procedure is by now standing well below,
        // using every byte in between. Building the new frame there writes
        // the sentinel and the arguments over its live locals and its return
        // address. The inner call returns perfectly; the outer one then
        // returns to whatever the overwrite left, never reaches the
        // sentinel, and the host call waiting on it is never answered. The
        // thread is parked for ever and the program stops with nothing to
        // say for itself.
        const resting = stackAtRest ?? restingStack(thread);
        if (resting === undefined)
        {
            throw new Error('bridge: a guest callback must know where the thread\'s stack is');
        }

        // The frame the callback will find: its return address at the top,
        // its arguments above that, and one spare dword above those. Built
        // below everything already in use, so an outer frame is still
        // intact when this one unwinds.
        //
        // The spare is the sentinel's. A stdcall callback pops its own
        // arguments on the way out, which leaves ESP exactly where the frame
        // began; the sentinel stub then parks the thread by writing the park
        // address at ESP and returning through it. Without the spare that
        // write lands on the first live dword above the frame -- a saved
        // register, or the return address of the procedure that made the
        // suspended call -- and the procedure returns into the park loop
        // once its call is answered, with nothing to say for itself.
        const long = cpu.bits() === 64;
        if (long && longCallAt() === 0)
        {
            throw new Error(`bridge: ${by} called the guest back in a 64-bit process,`
                + ' which has nowhere to start a callback');
        }
        const frameBase = long ? longFrame(resting, args, entry)
            : resting - 4 * (args.length + 2);
        const extent = long ? frameBase + longSlots(args) * 8 : resting;
        const start = long ? frameBase - 8 : frameBase;
        // And it must not land on another thread's stack. Three separate
        // defects have written a callback frame there -- each time because
        // the resting position was read from something that had moved on
        // while a handler awaited -- and every one of them was silent at the
        // moment it happened, surfacing much later as a return into an
        // address that holds no code. So the fourth instance stops here and
        // says whose stack it was about to write on. Anywhere else is the
        // program's to choose: Windows runs a thread on any stack it switched
        // to (a fiber's, a coroutine's, a block of its heap), and calls it
        // back there. A thread that has ended owns no stack: its record
        // outlives it while a handle is open, and its stack is handed to the
        // next thread made.
        for (const other of kernel.threads('walk'))
        {
            if (other === thread || other.state === 'terminated' || other.stackLimit === undefined
                || !(frameBase >= other.stackLimit && frameBase < other.stackBase))
            {
                continue;
            }
            throw new Error(`bridge: a callback frame for ${thread.name} at`
                + ` 0x${wholeAddress(frameBase).toString(16)} is on ${other.name}'s stack`
                + ` (0x${(other.stackLimit >>> 0).toString(16)}`
                + `..0x${(other.stackBase >>> 0).toString(16)})`);
        }
        if (!long)
        {
            memory.writeU32(frameBase, sentinelAddress);
            for (let index = 0; index < args.length; index++)
            {
                if (index in args)
                {
                    const value = args[index];
                    memory.writeU32(frameBase + 4 + index * 4,
                        typeof value === 'bigint' ? Number(BigInt.asUintN(32, value)) : value);
                }
            }
        }

        const frames = callbackFrames(thread);
        // Begun by a call that waits already, and not by the next one to suspend, which is
        // the routine's own: that one is a wait like any other.
        const late = thread.awaitingHost === true;
        calls++;
        deepest = Math.max(deepest, frames.count + 1);
        noteStarted(entry, by, thread.name);
        const frame = spareFrames.pop() ?? { frameBase: 0, extent: 0, epoch: 0, now: false,
            entry: 0, by: '', since: 0, settle: null };
        frame.frameBase = frameBase;
        frame.extent = extent;
        frame.epoch = late ? -1 : epoch;
        frame.now = now;
        frame.entry = entry;
        frame.by = by;
        frame.since = Date.now();
        frame.settle = settle;
        frames.push(frame);
        // Off to run guest code, whatever it was doing before.
        outside.delete(innermost(thread));
        answersSoon(thread);
        heldTill(hostCalls(thread).last());
        thread.awaitingHost = false;
        return start;
    }

    /**
     * Where a thread sent into `entry` starts: the routine itself in a 32-bit process, the
     * call code that pops the routine off the frame in a 64-bit one.
     *
     * @param {number} entry
     */
    const startOf = entry=>(cpu.bits() === 64 ? longCallAddress : entry);

    /**
     * The callback frame a return to the sentinel at `esp` comes back from:
     * the innermost one not wholly below it (see `returned`).
     *
     * @param {KeptList<CallbackFrame>} frames @param {number} esp
     */
    const returningFrame = (frames, esp)=>{
        let at = frames.count - 1;
        while (at > 0 && frames.items[at].extent <= esp)
        {
            at--;
        }
        return at >= 0 ? frames.items[at] : undefined;
    };

    /** @type {(number | bigint)[]} */
    const NO_ARGUMENTS = [];
    /** A call whose thread is sent at once. @param {any} one  as `call` takes it
     * @returns {Promise<number> & { high?: number }} */
    const callSent = ({ thread, entry: given, args = NO_ARGUMENTS, stackAtRest, by = 'somewhere',
        registers })=>{
        // The routine's address made whole once, here: who hands it passes on what it has.
        const entry = wholeAddress(given);
        /** @type {Promise<number> & { high?: number }} */
        const answer = new Promise(takeResolver);
        const resolved = resolver;
        // The answer's high half, set on the promise before it resolves:
        // whoever awaits it reads this call's, not a later one's.
        /** @param {number} value @param {number} [high] */
        const settle = (value, high)=>{
            answer.high = high;
            resolved(value);
        };
        const frameBase = enter(thread, entry, args, stackAtRest, by, settle, false);
        const where = answeredAt;
        where.eip = startOf(entry);
        where.esp = frameBase;
        where.returnValue = 0;
        where.registers = registers;
        kernel.scheduleResume(thread, where);
        return answer;
    };
    // cold: two calls into the guest on one thread at once.
    /**
     * A call made once its thread is back from where another sent it (`later-calls.js`), from
     * where its stack rests then. @param {any} one  as `call` takes it
     * @returns {Promise<number> & { high?: number }}
     */
    const callLater = one=>{
        /** @type {Promise<number> & { high?: number }} */
        const answer = new Promise((resolve, reject)=>{ // cold: as above.
            const { thread, entry, args, by = 'somewhere', registers } = one;
            later.call(thread, by, ()=>{ // cold: as above.
                try
                {
                    const made = callSent({ thread, entry, args, by, registers });
                    made.then(value=>{ // cold: as above.
                        answer.high = made.high;
                        resolve(value);
                    }, reject);
                }
                catch (e){
                    reject(e);
                }
            });
        });
        return answer;
    };
    /** @param {any} thread @param {number | bigint} returnValue
     * @param {Record<string, number> | undefined} registers @param {any} inCall */
    const finishLater = (thread, returnValue, registers, inCall)=>
        later.answer(thread, inCall, ()=>// cold: as above.
            calling.finish(thread, returnValue, registers, inCall));
    /** @param {any} thread @param {Record<string, number>} registers
     * @param {number | undefined} below @param {any} inCall */
    const transferLater = (thread, registers, below, inCall)=>
        later.answer(thread, inCall, ()=>// cold: as above.
            calling.transfer(thread, registers, below, inCall));

    const calling = {
        /**
         * Takes the sentinel's slot in the stub table.
         *
         * Called before the first ordinary registration rather than on first
         * use: the table is written into guest memory once, after everything is
         * registered, so a slot taken later exists only on the host side and the
         * address a callback returns to holds no code at all.
         */
        reserve(){
            if (sentinelId === null)
            {
                // Reached by the callback's own `ret`, so the answer is in EAX
                // and the stub has to put it somewhere before using EAX itself.
                const taken = reserveTrap('<callback-return>', 0, { preserveResult: true });
                sentinelId = taken.id;
                sentinelAddress = taken.address;
            }
        },

        /** @returns {number | null} the trap id the sentinel raises, once taken */
        sentinel: ()=>sentinelId,

        /**
         * Who places the few guest instructions callbacks start at and go on by: this
         * layer has no guest memory of its own to put code in.
         *
         * @param {(code: Uint8Array) => number} place  Writes the code into
         *     executable guest memory and answers its address, zero for none.
         */
        placeCode(place){
            codePlacer = place;
        },

        /** Whether a call that pops `cleanup` bytes can go on in guest code. @param {number} cleanup */
        goesOn: cleanup=>(cpu.bits() === 64 ? longCallAt() : leaveAt(cleanup)) !== 0,

        /**
         * The host call the thread is making goes on in a guest routine, in its slice: the
         * routine finds `args`, at most four, and what it answers is the call's answer. No
         * frame is kept of it, as the host has nothing left to do for the call.
         *
         * @param {any} thread @param {string} by @param {number} stack  Where the call's
         *     return address is. @param {number} cleanup @param {number} entry
         * @param {ArrayLike<number | bigint>} args
         */
        goOn(thread, by, stack, cleanup, entry, args){
            calls++;
            goneOn++;
            noteStarted(entry, by, thread?.name ?? '-');
            if (cpu.bits() === 64)
            {
                // Popped off again by the call code, which leaves the return address on top.
                const at = stack - 40;
                quad(at, entry);
                for (let index = 0; index < 4; index++)
                {
                    quad(at + 8 + index * 8, args[index] ?? 0);
                }
                cpu.setStackPointer(at);
                cpu.writeReg32('eip', longCallAt());
                return;
            }
            let at = stack;
            for (const name of KEPT)
            {
                memory.writeU32(at -= 4, cpu.readReg32(name) >>> 0);
            }
            cpu.writeReg32('ebp', stack - 4);
            memory.writeU32(at -= 4, STACK_MARK);
            for (let index = args.length - 1; index >= 0; index--)
            {
                memory.writeU32(at -= 4, Number(args[index]) >>> 0);
            }
            memory.writeU32(at -= 4, leaveAt(cleanup));
            cpu.setStackPointer(at);
            cpu.writeReg32('eip', entry);
        },

        /**
         * The suspended call owns its return frame until the thread resumes.
         * @param {any} thread
         * @param {{ name: string, restingStack: number, hostReturn: number, callerStack?: number,
         *     at?: number, parkedAt?: number, engineMs?: number, beganAt?: number, entry?: any,
         *     soon?: boolean, ebx?: number, esi?: number, edi?: number, ebp?: number }} call
         *     `callerStack`: where the return address is; `soon`: whether its answer may
         *     come in microtasks
         */
        suspended(thread, call){
            abandonBelow(thread, wholeAddress(call.restingStack));
            const frames = callbackFrames(thread);
            const callingBack = frames.last()?.epoch === epoch;
            epoch++;
            pending++;
            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
            {
                suspendedBy.set(call.name, (suspendedBy.get(call.name) ?? 0) + 1);
                lastSuspended = call.name;
            }
            // A thread whose host call has not answered has nothing to run: it
            // is parked on `hlt` and retires the park loop and nothing else.
            // Left counted as runnable, it keeps the scheduler from ever
            // reaching the branch that moves the guest's clock to the next
            // deadline -- so a fifteen-millisecond wait inside the guest is
            // crossed in steps of however long the host loop takes to come
            // round, which measured at a fifth to a third of a whole run.
            //
            // Unless this call is running a callback. Then the very same
            // suspension is what sends it into guest code, and it is the most
            // runnable thread there is. Only this call's: a wait made inside a
            // callback some outer call is running -- a modal loop inside a
            // window procedure, a script's message loop inside a COM call --
            // is a wait like any other, and counted runnable it spun the park
            // loop for as long as the wait lasted.
            thread.awaitingHost = !callingBack;
            call.parkedAt = -1;
            callingBack ? sentBack(call) : heldFrom(call);
            // The dispatcher gives up this frame at suspension. Diagnostics time
            // the wait on the frame itself so a nested call has its own stamp.
            call.soon = call.entry?.answeredElsewhere !== true;
            call.at = import.meta.BOTTLIFY_DIAGNOSTICS !== false ? Date.now() : 0;
            if (cpu.bits() === 32)
            {
                for (const name of KEPT)
                {
                    call[name] = cpu.readReg32(name) | 0;
                }
            }
            hostCalls(thread).push(call);
        },

        /**
         * Which host calls this thread is in the middle of but not running --
         * suspended on a callback. A failure report wants these as much as the
         * one on the stack right now: they are why the guest is where it is.
         *
         * @param {any} thread
         * @returns {string[]}
         */
        waiting: thread=>thread ? hostCalls(thread).list().map(call=>call.name) : [],

        /**
         * The host call a callback returns into, by the stack its routine's
         * frame left once undone -- somewhere inside the frame built for it:
         * the deepest suspended call above that frame, which is the one that
         * made it. Its return address and the stack past it are where the
         * guest code that called the host goes on.
         *
         * @param {any} thread @param {number} stack
         * @returns {{ rip: number, rsp: number } | null}
         */
        callerOf(thread, stack){
            const frames = callbackFrames(thread);
            let at = frames.count - 1;
            while (at >= 0
                && !(stack > wholeAddress(frames.items[at].frameBase)
                    && stack <= wholeAddress(frames.items[at].extent)))
            {
                at--;
            }
            if (at < 0)
            {
                return null;
            }
            const extent = wholeAddress(frames.items[at].extent);
            const suspended = hostCalls(thread);
            let made = suspended.count - 1;
            while (made >= 0 && wholeAddress(suspended.items[made].restingStack) < extent)
            {
                made--;
            }
            if (made < 0)
            {
                return null;
            }
            return { rip: wholeAddress(suspended.items[made].hostReturn),
                rsp: wholeAddress(suspended.items[made].restingStack) };
        },

        /**
         * Where a thread whose host call has not answered yet goes on once it has: what the
         * thread's context is meanwhile, its own being our park loop's. Null for a thread in no
         * such call, one running a callback of the call's among them.
         *
         * @param {any} thread
         * @returns {{ eip: number, esp: number, registers: Record<string, any> | null,
         *     callStack?: number } | null}  `callStack`: where the call's return address lay
         */
        goesOnAt(thread){
            const call = thread.awaitingHost === true ? hostCalls(thread).last() : undefined;
            return call === undefined ? null : call.sent ?? { eip: wholeAddress(call.hostReturn),
                esp: call.restingStack, registers: null, callStack: call.callerStack };
        },

        /**
         * Sends such a thread elsewhere: kept with the call, applied as it answers and gone with
         * it where it never does (an exception that left it, a thread ended).
         *
         * @param {any} thread
         * @param {{ eip: number, esp: number, registers: Record<string, any> | null }} where
         */
        sendOn(thread, where){
            const call = hostCalls(thread).last();
            if (call !== undefined)
            {
                call.sent = where;
            }
        },

        /**
         * Where the guest was last sent, newest last, and by which host call.
         *
         * @returns {{ entry: number, by: string, thread: string }[]}
         */
        recentlyStarted: ()=>{
            const oldest = startedCount % STARTED_RING;
            return startedCount <= STARTED_RING ? started.map(one=>({ ...one }))
                : [...started.slice(oldest), ...started.slice(0, oldest)].map(one=>({ ...one }));
        },

        /**
         * Starts a call into guest code and returns its result.
         *
         * @param {Object} call
         * @param {any} call.thread
         * @param {number} call.entry            Guest address of the routine.
         * @param {(number | bigint)[]} [call.args]  as `callGuest` takes them
         * @param {number} [call.stackAtRest]    Where the stack is, when nothing else knows.
         * @param {string} [call.by]             Which host call is starting it.
         * @param {Record<string, number>} [call.registers]
         *        What the routine finds in the registers besides its stack --
         *        a funclet reads its parent's frame through EBP before it has
         *        set anything.
         * @param {boolean} [call.inHand]  Its host call holds the processor: sent now.
         * @returns {Promise<number> & { high?: number }}  `high`, once resolved: the
         *     high half of a 64-bit routine's RAX
         */
        call: call=>(call.inHand !== true && call.thread && later.isOff(call.thread)
            ? callLater(call) : callSent(call)),

        /**
         * Sends the thread on the processor into a guest routine now, in the
         * slice it is running: no park, no resume at a later turn. Its return
         * to the sentinel hands `onReturn` what it answered, in that slice
         * too (see `returnsNow`). Only for the thread whose trap is being
         * handled.
         *
         * @param {Object} call
         * @param {any} call.thread
         * @param {number} call.entry
         * @param {(number | bigint)[]} [call.args]  as `callGuest` takes them
         * @param {number} [call.stackAtRest]
         * @param {string} [call.by]
         * @param {Record<string, number>} [call.registers]  as `call` takes them
         * @param {(value: number, high?: number) => void} call.onReturn
         */
        callNow({ thread, entry: given, args = [], stackAtRest, by = 'somewhere', registers,
            onReturn })
        {
            const entry = wholeAddress(given);
            const frameBase = enter(thread, entry, args, stackAtRest, by, onReturn, true);
            for (const name in registers)
            {
                cpu.writeReg32(name, registers[name]);
            }
            cpu.setStackPointer(frameBase);
            cpu.writeReg32('eip', startOf(entry));
        },

        /**
         * Whether the return to the sentinel the thread has just made is from
         * a routine `callNow` started, whose answer is taken in this slice.
         *
         * @param {any} thread
         */
        returnsNow(thread){
            const frame = returningFrame(callbackFrames(thread), cpu.stackPointer());
            return frame?.now === true;
        },

        /**
         * A callback has just returned; the stub moved its answer to ECX.
         *
         * @param {any} thread
         * @returns {boolean} whether this thread was in a callback at all
         */
        returned(thread){
            const frames = callbackFrames(thread);
            // A routine that never came back leaves its frame behind: an
            // exception handler in guest code that found its catch unwinds
            // and jumps there, and the frame the dispatch called it on lies
            // wholly below the stack the routine returning now came back to.
            // Settling that one instead would answer the dispatch -- the
            // throw returns to its caller, which has nothing after it -- and
            // leave the real caller waiting for ever.
            const esp = cpu.stackPointer();
            while (frames.count > 1 && frames.items[frames.count - 1].extent <= esp)
            {
                frames.pop();
            }
            const frame = frames.pop();
            if (!frame)
            {
                return false;
            }
            // So are the host calls such a routine was inside: the throw's own.
            const suspended = hostCalls(thread);
            while (suspended.count > 0 && wholeAddress(
                suspended.items[suspended.count - 1].restingStack) < frame.frameBase)
            {
                later.left(thread, suspended.pop());
                pending--;
            }
            const made = suspended.last();
            if (made?.ebp !== undefined && cpu.bits() === 32)
            {
                for (const name of KEPT)
                {
                    if ((cpu.readReg32(name) | 0) !== made[name])
                    {
                        cpu.writeReg32(name, /** @type {number} */ (made[name]));
                    }
                }
            }
            // Back inside whatever host call was waiting for it, which has not
            // answered yet: nothing for this thread to run until it does.
            thread.awaitingHost = suspended.count > 0;
            made !== undefined && heldFrom(made);
            // A 64-bit routine's answer is RAX whole, which the sentinel's stub
            // kept in RCX: its high half goes beside the dword, for a caller
            // that hands the answer on (an LRESULT).
            frame.settle?.(cpu.readReg32('ecx') | 0, cpu.bits() === 64 && cpu.readRegHalf
                ? cpu.readRegHalf('rcx', true) >>> 0 : undefined);
            // Only now: what it settles may have sent the thread into another routine.
            frame.settle = null;
            spareFrames.push(frame);
            later.next(thread);
            return true;
        },

        /**
         * A host call has produced its answer: the thread goes back to its own
         * code, with the stack it had before any of this started.
         *
         * @param {any} thread
         * @param {number | bigint} returnValue  a dword, or a quadword answered whole
         * @param {Record<string, number>} [registers]  What else the answer
         *     sets, for a call that answers in registers as well as in EAX.
         *     Applied when the thread is resumed, which is the only moment the
         *     registers on the processor are certainly its own.
         * @param {any} [inCall]  The call answered, for an answer that came late.
         */
        finish(thread, returnValue, registers, inCall){
            if (later.isBusy(thread, inCall))
            {
                finishLater(thread, returnValue, registers, inCall);
                return;
            }
            const call = finishCall(thread);
            // The call returns where it was always going to, with the value it
            // gives: neither is the answer's to move.
            const where = answeredAt;
            where.eip = call.hostReturn;
            where.esp = call.restingStack;
            where.returnValue = returnValue;
            where.registers = undefined;
            for (const name in registers)
            {
                if (name !== 'eip' && name !== 'esp' && name !== 'eax')
                {
                    where.registers ??= {};
                    where.registers[name] = registers[name];
                }
            }
            kernel.scheduleResume(thread, sentOver(call, where));
            release(call);
        },

        /**
         * A host call the thread on the processor is making has its answer,
         * and the thread goes back to its own code in this slice: EAX, and
         * where the call's stub would have returned with the stack it pops.
         *
         * @param {any} thread
         * @param {number | bigint} returnValue  a 64-bit caller's quadword whole (a
         *     bigint), or a dword, which RAX takes by its sign
         */
        finishNow(thread, returnValue){
            const call = finishCall(thread);
            if (cpu.bits() === 64)
            {
                typeof returnValue === 'bigint'
                    ? cpu.writeReg64('rax', BigInt.asUintN(64, returnValue))
                    : cpu.writeRegHalves('rax', returnValue | 0, (returnValue | 0) >> 31);
            }
            else
            {
                cpu.writeReg32('eax', typeof returnValue === 'bigint'
                    ? Number(BigInt.asUintN(32, returnValue)) : returnValue >>> 0);
            }
            cpu.setStackPointer(call.restingStack);
            if (call.hostReturn >= 2 ** 32)
            {
                // A caller in an image past 4 GiB, which a dword of EIP cannot name.
                cpu.writeReg64('rip', BigInt(call.hostReturn));
            }
            else
            {
                cpu.writeReg32('eip', call.hostReturn);
            }
            release(call);
        },

        /**
         * A host call has decided the thread does not come back to it at all:
         * it continues at `registers`, wherever that is, and every host call
         * and callback the thread was inside below that stack is abandoned.
         *
         * This is what an exception handler does when it finds its catch. The
         * throw is a host call, the dispatch it started called the guest's
         * frame handler, and that handler -- another host call -- chose a
         * block in a frame well above all of them. None of those calls
         * returns: on Windows the stack they stood on is simply discarded by
         * the jump, and the same is true here. What is below the new stack
         * pointer is gone; what is above it -- the window procedure the
         * program was in when it threw, the dispatch that called it -- is
         * still live and still waiting, and is kept.
         *
         * The line is `below` when given, and the new stack pointer when not.
         * They differ for a C++ catch: the block ran on a stack deeper than
         * the throw, and the function goes on at the stack pointer the block
         * left -- so the line is where the function stood when the throw left
         * it, which the handler read before running anything.
         *
         * The promises of the abandoned calls never settle. Nothing is left
         * that would read their answer.
         *
         * @param {any} thread
         * @param {Record<string, number>} registers  `eip` and `esp` at least.
         * @param {number} [below] @param {any} [inCall]  as `finish` takes it
         */
        transfer(thread, registers, below, inCall){
            if (later.isBusy(thread, inCall))
            {
                transferLater(thread, registers, below, inCall);
                return;
            }
            const target = wholeAddress(below ?? registers.esp);
            const frames = callbackFrames(thread);
            while (frames.count > 0
                && wholeAddress(frames.items[frames.count - 1].frameBase) < target)
            {
                frames.pop();
            }
            // A host call goes with the stack it rests on, and so does one
            // resting inside the frame of the innermost callback left
            // standing: only that callback's routine can have made it, and the
            // thread leaves it. It lies above the target when the routine
            // ended in a jump to an import (`jmp RaiseException`), handing it
            // its own return and arguments; the call that built the frame
            // rests at its extent or above.
            const within = wholeAddress(frames.last()?.extent ?? 0);
            const suspended = hostCalls(thread);
            // The call this is the answer of has ended wherever it sends the
            // thread, even into the call's own code: there it finds the return
            // address, which the hold put our park loop over.
            const answering = suspended.pop();
            if (answering !== undefined)
            {
                pending--;
                if (answering.callerStack !== undefined && !(target > answering.callerStack))
                {
                    returnAt(answering.callerStack, answering.hostReturn);
                }
            }
            while (suspended.count > 0
                && (wholeAddress(suspended.items[suspended.count - 1].restingStack) <= target
                    || wholeAddress(suspended.items[suspended.count - 1].restingStack) < within))
            {
                later.left(thread, suspended.pop());
                pending--;
            }
            answered(thread);
            const { eip, esp, ...rest } = registers;
            kernel.scheduleResume(thread, {
                eip, esp, ...Object.keys(rest).length > 0 ? { registers: rest } : {},
            });
        },

        /** Its host call waits and it was let go of: what waited for it goes. @param {any} thread */
        letGo: thread=>later.next(thread),
        /** @param {any} thread */
        ended: thread=>later.ended(thread),

        /**
         * How many host calls are suspended right now.
         *
         * Whoever drives the machine needs this: a suspended call may be waiting
         * on something outside the event loop's microtask queue -- a fetch, a
         * file read -- and a loop that only flushes microtasks between turns
         * would spin until it gave up.
         */
        pendingCalls: ()=>pending,

        /**
         * How many threads wait on a host call's answer: the suspended calls
         * less those whose guest code is running. A thread that ended while
         * waiting waits on nothing.
         */
        waitingOnHost: ()=>{
            if (pending === 0)
            {
                return 0;
            }
            // The scheduler already holds each wait in the thread's row.
            const threads = kernel.threads('walk');
            let waiting = 0;
            for (let at = 0; at < threads.length && waiting < pending; at++)
            {
                const thread = threads[at];
                if (thread.awaitingHost && thread.state !== 'terminated')
                {
                    waiting++;
                }
            }
            return waiting;
        },

        /** The host call that suspended last, or '' when none has. */
        lastSuspended: ()=>lastSuspended,

        /** The host call `thread` is in, by name, or '' for none. @param {any} thread */
        hostCallOf: innermost,

        /** Whether the call `thread` waits in may be answered in microtasks: not one another
         * thread answers (`answeredElsewhere`). @param {any} thread */
        answeredSoon: thread=>hostCalls(thread).last()?.soon !== false,

        /** Whether `call` was last answered from outside this thread. @param {string} call */
        answeredOutside: call=>outside.has(call),

        /** Where `call` was answered from. @param {string} call @param {boolean} fromOutside */
        noteAnswer(call, fromOutside){
            if (fromOutside)
            {
                outside.add(call);
            }
            else
            {
                outside.delete(call);
            }
        },


        /**
         * Settles when the next suspended host call answers. The one thing
         * that can change a machine whose every thread is parked on the host,
         * so it is what the run loop waits on instead of a timer.
         */
        answered: ()=>sleeping ??= new Promise(listen),

        diagnostics: ()=>({
            callbacks: calls,
            // Those a call went on in, which the host waited for none of.
            goneOn,
            deepestCallback: deepest,
            suspended: pending,
            // Every call that suspended over the run, by name: the turns the run loop
            // gave to the event loop for them.
            suspendedBy: [...suspendedBy].sort((x, y)=>y[1] - x[1]).slice(0, 16)
                .map(([name, count])=>`${name} ${count}`),
            // Named, not merely counted. A count above zero says the run loop
            // has to keep handing the thread back to the host; it does not say
            // which call is holding the machine, and that is the only question
            // anyone asks of it.
            suspendedCalls: kernel.threads().flatMap((/** @type {any} */ thread)=>
                hostCalls(thread).list().map(call=>({
                    thread: thread.name,
                    name: call.name,
                    forMs: call.at ? Date.now() - call.at : 0,
                }))),
            // The guest code host calls are running now, innermost last, with the
            // thread's state and the executor it is homed on: a host call that
            // waits on a callback its thread is never given the turn to run is a
            // hang that names no wait (ngen's BindToRuntimeWorker).
            callingBack: kernel.threads().filter((/** @type {any} */ thread)=>
                callbackFrames(thread).count > 0).map((/** @type {any} */ thread)=>({
                thread: thread.name,
                state: thread.state ?? null,
                home: thread.home ?? null,
                frames: callbackFrames(thread).list().map((/** @type {any} */ frame)=>({
                    entry: (frame.entry ?? 0).toString(16), by: frame.by ?? null,
                    forMs: frame.since ? Date.now() - frame.since : 0,
                })),
            })),
        }),
    };
    return calling;
}
