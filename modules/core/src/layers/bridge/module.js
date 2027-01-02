/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { Convention, calleeCleanup } from './internal/conventions.js';
import { createParking } from './internal/parking.js';
import { createDispatcher, GOES_ON, placedBytes, qualified } from './internal/dispatch.js';
import { unsignedAddress } from './internal/arguments.js';
import { createCallbacks } from './internal/callback.js';
import { createLongCalls } from './internal/long-calls.js';
import { driven, isDriven } from './internal/drive.js';
import { wholeAddress } from '../../system/address.js';
import { LateAnswer } from '../../system/late-answer.js';
import { answerOf, isPromise, stepsThroughPromises } from '../../system/steps.js';
import { createVtables } from './internal/vtable.js';
import { roomDenied } from '../../system/byte-range.js';

/**
 * bridge - the boundary a call crosses in either direction.
 *
 * Above it, a host function is an ordinary function of numbers. Below it, a call
 * is a stub, a trap, a stack frame and a register that has to end up holding the
 * answer. Neither side is allowed to know the other's shape, which is the whole
 * point: `win32` describes what a function is without knowing how a guest
 * reaches it, and `cpu` emits the stub without knowing what it implements.
 */

/** Marks an answer that is not a value but a place to continue. */
/**
 * The last calls the diagnostics table carries with their arguments read as
 * strings. A launcher's overlay reads the table every second, and the whole
 * ring of 4096, every argument of each peeked for a string, was 11 ms of the
 * engine's thread each time -- a frame dropped a second -- for the 200 a
 * report keeps.
 */
const DETAILED_IN_TABLE = 256;

/** The hooks the published table (`bridge.hooks`) has rows for; a sidecar binds a few. */
const HOOK_ROWS = 64;

/** What an executor waited for that is no function's call (`Asked`, cpu's `awaited-answers.js`). */
/** As the kernel's (`frame-waits.js`): from how long on a frame is told what it waited for. */
const LONG_FRAME_MS = 50;
const NO_CALL = /** @type {Record<number, string>} */ ({ [-1]: '(a held page)', [-2]: '(a fault)',
    [-3]: '(calls past the table)' });

const CONTINUATION = Symbol('continuation');

/**
 * @param {Record<string, number>} registers
 * @param {number} [below]
 * @returns {{ [CONTINUATION]: true, registers: Record<string, number>, below?: number }}
 */
const continuation = (registers, below)=>{
    if (registers.eip === undefined || registers.esp === undefined)
    {
        throw new Error('bridge: a continuation needs both eip and esp');
    }
    return Object.freeze({
        [CONTINUATION]: /** @type {true} */ (true), registers: { ...registers }, below,
    });
};

/**
 * @param {any} value
 * @returns {value is { registers: Record<string, number>, below?: number }}
 */
const isContinuation = value=>typeof value === 'object' && value !== null
    && value[CONTINUATION] === true;

/** Marks an answer that returns a value and sets other registers besides. */
const RETURNING = Symbol('returning');

/**
 * @param {any} value
 * @returns {value is { value: number, registers: Record<string, number> }}
 */
const isReturning = value=>typeof value === 'object' && value !== null
    && value[RETURNING] === true;

/**
 * A host call's failure as the run reports it: the call by name and the
 * first place in our code it was thrown from, before what was thrown. A
 * report that carried the message alone ("Offset is outside the bounds of
 * the DataView") named no function of the hundreds a process calls.
 *
 * @param {unknown} thrown @param {string} call
 * @returns {Error}
 */
const named = (thrown, call)=>{
    const error = thrown instanceof Error ? thrown : new Error(String(thrown));
    if (/** @type {any} */ (error).hostCall === undefined)
    {
        // The first frame with a file and a line: the engine's own builtins
        // (DataView.prototype.getUint32) say nothing about which code.
        const at = error.stack?.split('\n').find(line=>/^\s+at .*:\d+:\d+\)?$/.test(line))?.trim()
            .replace(/^at /, '');
        Object.assign(error, { hostCall: call });
        error.message = `${call}: ${error.message}${at ? ` (at ${at})` : ''}`;
    }
    return error;
};

/** The bridge layer's module for one graph; see `bringLayers`. */
export function createBridgeModule(){
    /**
     * The instance this module object made last, for `diagnostics()` and
     * `dispose()`. Every graph is given module objects of its own
     * (`bringLayers`), so a child's graph built beside its parent's has
     * its own and neither one's going reaches the other's.
     *
     * The module contract puts both on the module rather than on the api, so
     * something outside a `create()` call has to be able to see in. That is
     * the only reason this exists, and it holds a reference rather than the
     * state itself -- the crossing belongs to the closure `create()` returns,
     * so a second instance in one realm cannot take the first one's
     * dispatcher, parking or vtables.
     *
     * @type {any}
     */
    let current = null;

    return {
        name: 'bridge',
        version: '0.1.0',
        // memory as well as cpu: a call frame is read through the guest's own stack
        // pointer, and a wild ESP should fail against the region map rather than
        // quietly marshal whatever bytes happen to live there.
        requires: /** @type {readonly string[]} */ (['cpu', 'kernel', 'memory', 'log']),

        /**
         * @param {any} config
         * @param {import('../../system/contract.js').ScopedModuleHost} host
         * @returns {Promise<any>}
         */
        async create(config, host){
            const cpu = host.requireApi('cpu');
            const kernel = host.requireApi('kernel');
            const memory = host.requireApi('memory');

            /** The thread `answering` names while its function runs, or null. @type {any} */
            let answeringFor = null;
            /** How many calls were in flight as it was named: one begun inside has its own. */
            let answeringAt = 0;
            /** The thread named, unless a call has begun since. */
            const namedThread = ()=>(answeringFor !== null && state.parking.depth === answeringAt
                ? answeringFor : null);
            /** @template T @param {any} thread @param {() => T} fn @returns {T} */
            const answering = (thread, fn)=>{
                const before = answeringFor;
                const at = answeringAt;
                answeringFor = thread;
                answeringAt = state.parking?.depth ?? 0;
                try
                {
                    return fn();
                }
                finally
                {
                    answeringFor = before;
                    answeringAt = at;
                }
            };

            /**
             * Everything this instance owns, and whether it is still open.
             *
             * The calls an api hands out close over this object rather than over
             * module-level bindings, because `create()` may run more than once in
             * one realm -- a process replacement does, and the plan for more than
             * one machine in a worker needs two at once -- so each run keeps its
             * own dispatcher, parking and vtables.
             *
             * @type {{ awaitedAnswers: () => any[] | null,
             *          longCalls: () => { count: number, origin: number,
             *              calls: import('./internal/long-calls.js').LongCall[],
             *              asked: { name: string, at: number, ms: number }[] } | null,
             *          dispatcher: any, parking: any, callbacks: any, vtables: any,
             *          failure: Error | null, disposed: boolean,
             *          drive: { steps: number, parked: number, ms: number, worstMs: number,
             *              worst: string, call: string, calls: number, callMs: number,
             *              worstCallMs: number, worstCall: string, inPlace: number } }}
             */
            const state = {
                /** The calls executors waited for, by name; null with one executor. */
                awaitedAnswers: ()=>cpu.awaitedAnswers()?.map((/** @type {any} */ row)=>{
                    const { asked, ...figures } = row;
                    return { name: nameOfAsked(asked), ...figures }; // cold: a report
                }) ?? null,
                longCalls: ()=>null,
                dispatcher: null,
                parking: null,
                callbacks: null,
                vtables: null,
                failure: null,
                disposed: false,
                // The steps run from the sentinel (`drive`): outside every
                // crossing's phase, and so, unmeasured, taken for the guest's.
                drive: { steps: 0, parked: 0, ms: 0, worstMs: 0, worst: '', call: '', calls: 0,
                    callMs: 0, worstCallMs: 0, worstCall: '', inPlace: 0 },
            };
            const driveProfiler = import.meta.BOTTLIFY_DIAGNOSTICS !== false
                ? /** @type {any} */ (host.requireApi('log')) : null;

            // What actually happened at this seam, in order, so that a session can
            // be replayed later without the machine it came from. A crash here is
            // almost never a wrong value: it is an order of events -- a handler
            // that awaited, a turn that went elsewhere, a callback built on what
            // that turn left. Values can be reasoned about from a report; an order
            // cannot, and this is the only place it exists.
            /** @type {any[]} */
            const events = [];
            const recording = config?.record ?? 0;
            /** @type {((event: any) => void) | undefined} */
            const record = recording === 0 ? undefined : event=>{
                events.push(event);
                if (events.length > recording)
                {
                    events.shift();
                }
            };

            kernel.answerCrossingsBy(answering);
            state.parking = createParking({
                kernel,
                onBegin: record === undefined
                    ? undefined
                    : /** @param {any} frame */ frame=>record({
                        t: 'call', name: frame.name, thread: frame.thread?.name,
                        freeStack: frame.freeStack, restingStack: frame.restingStack,
                    }),
            });

            /**
             * @param {string} name
             * @param {number} popBytes
             * @param {object} [options]
             */
            const reserveTrap = (name, popBytes, options)=>
                cpu.registerTrap(name, popBytes, options);

            /** What an executor waited for, by name. @param {number} asked */
            const nameOfAsked = asked=>NO_CALL[asked] ?? (asked === state.callbacks.sentinel()
                ? '(a callback\'s return)' : state.dispatcher.nameOfTrap(asked)
                    ?? `trap ${asked}`);
            /** @param {number} asked @param {number} ms @param {boolean} asleep */
            const tellAwaited = (asked, ms, asleep)=>{
                // cold: of a long frame.
                ms >= 1 && driveProfiler.note(`executors ${asleep ? 'asleep in' : 'waited on'} ${
                    nameOfAsked(asked)}`, ms);
            };
            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
            {
                driveProfiler.metrics.onFrame(()=>cpu.awaitedSince(
                    driveProfiler.openFor() >= LONG_FRAME_MS ? tellAwaited : null));
            }
            const long = import.meta.BOTTLIFY_DIAGNOSTICS === false ? null : createLongCalls();
            state.longCalls = ()=>{
                if (long === null)
                {
                    return null;
                }
                const asked = []; // cold: a report
                for (const { asked: call, at, ms } of cpu.longAnswers())
                {
                    asked.push({ name: nameOfAsked(call), at, ms }); // cold: a report
                }
                // cold: a report
                return { count: long.count(), origin: performance.timeOrigin, calls: long.list(),
                    asked };
            };
            state.callbacks = createCallbacks({ cpu, kernel, memory, reserveTrap,
                regionAt: memory.find, release: call=>state.dispatcher.release(call),
                divergence: config?.divergence, longCalls: long });
            kernel.onThreadEnd((/** @type {any} */ thread)=>state.callbacks.ended(thread));

            /**
             * An answer that comes after its call returned to the dispatcher, as
             * the thread's resume takes it: a quadword whole, an address of a
             * 64-bit caller's zero-extended (`zeroExtends`, a bigint the resume
             * writes into RAX whole), any other dword by its sign.
             *
             * @param {number | bigint} value @param {boolean} zeroExtends
             * @returns {number | bigint}
             */
            const lateAnswer = (value, zeroExtends)=>(typeof value === 'bigint' ? value
                : zeroExtends ? BigInt(unsignedAddress(value)) : value | 0);

            /** Where the call that answered `GOES_ON` goes, taken as its handler returns. */
            const onward = { entry: 0, args: /** @type {ArrayLike<number | bigint>} */ ([]) };

            /**
             * A handler that has not finished: the thread is stopped, and told where
             * to pick up its own code once the answer arrives.
             *
             * @param {Promise<number> | import('./internal/drive.js').Driven} answer
             * @param {any} frame
             */
            const suspend = (answer, frame)=>{
                if (isDriven(answer))
                {
                    driveNow(answer, frame);
                    return;
                }
                const thread = kernel.currentThread();
                const { name, zeroExtends, entry } = frame;
                record?.({ t: 'park', name, thread: thread?.name });
                // Where it returns to was read before the handler ran: a handler
                // that called the guest back has since written over that part of
                // the stack, so reading it now would find an argument.
                kernel.holdThread();
                state.callbacks.suspended(thread, frame);
                settleLater(answer, thread, entry, zeroExtends, frame);
            };

            /**
             * Steps of a thread that is off the processor, their guest calls named by the
             * host call they are of.
             *
             * @param {import('./internal/drive.js').Steps} steps @param {any} thread
             * @param {string} name @param {Promise<any>} [waited]
             */
            const throughPromises = (steps, thread, name, waited)=>stepsThroughPromises(steps,
                one=>state.callbacks.call({ thread, by: name, ...one }), waited);

            /**
             * What the answer of a suspended host call is met by, its functions made once: a
             * call that waits is made at every frame, and one done with meets the next.
             */
            const createMeeting = ()=>{
                const meeting = { at: 0, thread: /** @type {any} */ (null),
                    entry: /** @type {any} */ (null), zeroExtends: false,
                    call: /** @type {any} */ (undefined), answered, refused };
                /** Done with, for the next call to take. */
                const leave = ()=>{
                    meeting.thread = null;
                    meeting.entry = null;
                    meeting.call = undefined;
                    meetings.push(meeting);
                };
                /** @param {any} value */
                function answered(value){
                    const { at, thread, entry, zeroExtends, call } = meeting;
                    leave();
                    // The process ended meanwhile, its threads' records given back.
                    if (state.disposed)
                    {
                        return;
                    }
                    const { name } = entry;
                    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
                    {
                        kernel.callWaited(thread, name, at, performance.now());
                    }
                    if (isDriven(value))
                    {
                        // Raised once the handler had waited: the thread is off the
                        // processor, so the steps run as the rest of the wait.
                        settleLater(throughPromises(value.steps, thread, name), thread, entry,
                            zeroExtends, call);
                        return;
                    }
                    record?.({ t: 'finish', name, thread: thread?.name });
                    if (isContinuation(value))
                    {
                        state.callbacks.transfer(thread, value.registers, value.below, call);
                        return;
                    }
                    if (isReturning(value))
                    {
                        state.callbacks.finish(thread, value.value | 0, value.registers, call);
                        return;
                    }
                    // A quadword answered whole (an LRESULT handed on) goes
                    // back whole; a dword as the function's type has it.
                    state.callbacks.finish(thread, lateAnswer(value, zeroExtends), undefined, call);
                }
                /**
                 * Nothing above is waiting on this promise, so a handler that
                 * throws would otherwise vanish and leave the guest parked
                 * forever. Whoever is driving the machine asks for this.
                 *
                 * @param {Error} error
                 */
                function refused(error){
                    const { thread, entry, zeroExtends, call } = meeting;
                    leave();
                    if (roomDenied(error))
                    {
                        if (!state.disposed)
                        {
                            state.callbacks.finish(thread, lateAnswer(
                                state.dispatcher.refuse(entry, thread, error), zeroExtends),
                            undefined, call);
                        }
                        return;
                    }
                    state.failure ??= named(error, entry.name);
                }
                return meeting;
            };
            /** Those no call waits by. @type {ReturnType<typeof createMeeting>[]} */
            const meetings = [];

            /**
             * The answer of a suspended host call once it comes: the thread goes
             * back with it, or on where it says. Refused memory is an answer too.
             *
             * @param {Promise<any>} answer @param {any} thread
             * @param {any} entry  the function called @param {boolean} zeroExtends
             * @param {any} call  the suspended call (`suspended`)
             */
            const settleLater = (answer, thread, entry, zeroExtends, call)=>{
                const meeting = meetings.pop() ?? createMeeting();
                meeting.thread = thread;
                meeting.entry = entry;
                meeting.zeroExtends = zeroExtends;
                meeting.call = call;
                meeting.at = import.meta.BOTTLIFY_DIAGNOSTICS === false ? 0 : performance.now();
                state.callbacks.letGo(thread);
                if (answer instanceof LateAnswer)
                {
                    answer.meet(meeting.answered, meeting.refused);
                    return;
                }
                answer.then(meeting.answered, meeting.refused);
            };

            /**
             * Steps a handler answered with (`drive`), run in the slice its call
             * came in: each guest call it asks for is entered at once, and its
             * return to the sentinel runs the next step at once, until the
             * steps answer and the thread returns from the host call with it.
             * The host call is booked as suspended meanwhile, as a promise's
             * is, so a callback that waits or calls the host again finds it.
             *
             * @param {import('./internal/drive.js').Driven} token
             * @param {any} frame
             */
            const driveNow = (token, frame)=>{
                const thread = kernel.currentThread();
                const { name, freeStack, zeroExtends, entry } = frame;
                record?.({ t: 'drive', name, thread: thread?.name });
                state.drive.call = name;
                // From the call's first guest routine to its answer: the steps'
                // own time (`ms`) and the guest's between them.
                const driveBegan = performance.now();
                state.callbacks.suspended(thread, frame);
                /**
                 * @param {import('./internal/drive.js').GuestCall | Promise<any>} call
                 * @param {number} [stackAtRest]
                 */
                const enter = (call, stackAtRest)=>{
                    if (isPromise(call))
                    {
                        // Not the guest's to answer: the thread is let go, and what is
                        // left of the steps runs through promises.
                        kernel.holdThread();
                        settleLater(throughPromises(token.steps, thread, name, call), thread, entry,
                            zeroExtends, frame);
                        return;
                    }
                    state.callbacks.callNow({
                        thread, entry: call.entry, args: call.args ?? [],
                        stackAtRest: call.stackAtRest ?? stackAtRest, registers: call.registers,
                        by: name,
                        /** @param {number} low @param {number} [high] */
                        onReturn: (low, high)=>step(answerOf(call, low, high)),
                    });
                };
                /**
                 * What a call's slot answers in place (`answerInPlace`): a
                 * device's setter, which the guest would only have written
                 * into its command ring, made here with no entry into the
                 * guest and no trap back. Undefined for a call that goes in.
                 *
                 * @param {import('./internal/drive.js').GuestCall | Promise<any>} call
                 */
                const inPlace = call=>(isPromise(call) || call.wide ? undefined
                    : state.vtables?.answerInPlace(call.entry, call.args ?? []));
                /** @param {number | bigint} returned */
                function step(returned){
                    /** @type {IteratorResult<import('./internal/drive.js').GuestCall | Promise<any>, any>} */
                    let next;
                    try
                    {
                        next = token.steps.next(returned);
                        for (let answered; !next.done
                            && (answered = inPlace(next.value)) !== undefined;)
                        {
                            state.drive.inPlace++;
                            next = token.steps.next(answered | 0);
                        }
                    }
                    catch (e){
                        // As a promise's rejection: raised in the program where it is
                        // a guest access memory refused, else whoever drives the
                        // machine is told, the thread waiting on no answer.
                        kernel.holdThread();
                        settleLater(Promise.resolve(token.raises?.(e) ?? Promise.reject(e)),
                            thread, entry, zeroExtends, frame);
                        return;
                    }
                    if (!next.done)
                    {
                        enter(next.value);
                        return;
                    }
                    const value = next.value;
                    const callMs = performance.now() - driveBegan;
                    const drive = state.drive;
                    drive.calls++;
                    drive.callMs += callMs;
                    if (callMs > drive.worstCallMs)
                    {
                        drive.worstCallMs = callMs;
                        drive.worstCall = name;
                    }
                    record?.({ t: 'finish', name, thread: thread?.name });
                    token.onDone?.(isReturning(value) ? value.value : value);
                    if (isPromise(value))
                    {
                        kernel.holdThread();
                        settleLater(value, thread, entry, zeroExtends, frame);
                        return;
                    }
                    if (isContinuation(value) || isReturning(value))
                    {
                        // What else they set is applied where a promise's is: on
                        // the thread's resume.
                        kernel.holdThread();
                        if (isContinuation(value))
                        {
                            state.callbacks.transfer(thread, value.registers, value.below);
                        }
                        else
                        {
                            state.callbacks.finish(thread, value.value | 0, value.registers);
                        }
                        return;
                    }
                    state.callbacks.finishNow(thread, lateAnswer(value, zeroExtends));
                }
                // The first call from where the call in flight left the stack;
                // the rest from where it rests, as `callGuest` builds them.
                const first = /** @type {import('./internal/drive.js').GuestCall | Promise<any>} */ (
                    token.first);
                let answered;
                try
                {
                    answered = inPlace(first);
                }
                catch (e){
                    kernel.holdThread();
                    settleLater(Promise.reject(e), thread, entry, zeroExtends, frame);
                    return;
                }
                if (answered !== undefined)
                {
                    state.drive.inPlace++;
                    step(answered | 0);
                    return;
                }
                enter(first, freeStack);
            };

            // Reading the thread's last error belongs to win32, which sits above
            // this layer and cannot be reached from it. The assembling caller
            // hands it down instead, the way it hands down the interface
            // publisher: what it buys is a trace that says which call left an
            // error behind, and that is the only cheap way to find out where a
            // code a program later complains about actually came from.
            state.dispatcher = createDispatcher({
                long,
                cpu, memory, parking: state.parking, suspend, lastError: config?.lastError,
                goOn: frame=>{
                    const { name, callerStack, restingStack, thread } = frame;
                    record?.({ t: 'goes on', name, thread: thread?.name });
                    state.callbacks.goOn(thread, name, callerStack,
                        restingStack - callerStack - 4, onward.entry, onward.args);
                },
                inPlace: call=>{
                    if (isPromise(call) || call.wide)
                    {
                        return undefined;
                    }
                    const answered = state.vtables?.answerInPlace(call.entry, call.args ?? []);
                    if (answered !== undefined)
                    {
                        state.drive.inPlace++;
                    }
                    return answered;
                },
                lastErrorOffset: config?.lastErrorOffset,
                divergence: config?.divergence,
                traceStrings: config?.traceStrings ?? false,
                callPhases: config?.callPhases ?? false,
                onCall: config?.onCall,
                timed: ms=>kernel.noteHostTime(ms),
                wantsCall: config?.wantsCall,
                // Where the time a host call takes is accounted. Nested inside the
                // guest phase the driver opens, so what is left as the guest's own
                // self time is the guest's code executing and this is ours -- which
                // is the only division that answers a question about speed.
                profiler: /** @type {any} */ (host.requireApi('log')),
                // The same journal, for the record of a slot hook's crossings
                // under `call.hook` -- off by default like every call area.
                journal: /** @type {any} */ (host.requireApi('log')),
            });

            // The hooks' own totals, copied into a table once a frame for a
            // reader elsewhere (the log keeper): a handful of rows, and none at
            // all while no hook is bound.
            const log = /** @type {any} */ (host.requireApi('log'));
            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
            {
                const table = log.metrics.table('bridge', 'hooks',
                    { rows: HOOK_ROWS, columns: ['name', 'calls', 'hookNs'] });
                log.metrics.onFrame(()=>{
                    const hooks = state.dispatcher.hooks();
                    const rows = Math.min(hooks.length, HOOK_ROWS);
                    for (let row = 0; row < rows; row++)
                    {
                        table.set(row, 0, log.intern(hooks[row].name));
                        table.set(row, 1, hooks[row].calls);
                        table.set(row, 2, hooks[row].ms * 1e6);
                    }
                    table.use(rows);
                });
            }

            /**
             * Whether this instance is still open. A trap that fires after
             * disposal -- the cpu it was registered on outlives it, briefly, while
             * the rest of the machine is torn down -- must not dispatch through a
             * table that answers for nobody.
             */
            const live = ()=>!state.disposed;

            /** Calls made to COM methods with no implementation, by method. */
            const comMissing = new Map();
            /**
             * A COM method an interface has a slot for and no implementation of,
             * called: a warning, as a missing import is, the first time and every
             * 256th with its count -- a program may call one every frame.
             *
             * @param {string} label  the interface's IID and the method's name
             */
            const comUnimplemented = label=>{
                const count = (comMissing.get(label) ?? 0) + 1;
                comMissing.set(label, count);
                if (count === 1 || count % 256 === 0)
                {
                    /** @type {any} */ (host.requireApi('log')).warn('unimplemented',
                        '{0} answered E_NOTIMPL, call {1}', label, count);
                }
            };

            /**
             * `register`'s work (below): the trap taken and the function put behind it.
             *
             * @param {string} name @param {any} spec @param {string} library
             * @returns {number}
             */
            const registered = (name, spec, library)=>{
                const { convention = Convention.STDCALL, preserveResult = false } = spec;
                const argBytes = placedBytes(name, spec);
                if (argBytes === undefined)
                {
                    throw new Error(`bridge: ${qualified(library, name)} declares neither sig`
                        + ' nor argBytes');
                }
                if (convention === Convention.FASTCALL)
                {
                    // Only `hook`'s stub pushes EDX before it traps; a
                    // `register` stub built for FASTCALL would hand a handler
                    // the return address as its second argument instead.
                    throw new Error('bridge: register does not support FASTCALL, use hook');
                }
                if (!live())
                {
                    return 0;
                }
                // Before the first import, so the slot a callback returns to is
                // in the table that gets written into guest memory.
                state.callbacks.reserve();
                const { id, address } = cpu.registerTrap(
                    name, calleeCleanup(convention, argBytes), { preserveResult });
                state.dispatcher.place(id, address, library, name, spec);
                if (spec.posted)
                {
                    cpu.posts()?.serves(id, spec.posted.kind, spec.posted.handles,
                        memory.writeU32, spec.posted.queued);
                }
                return address;
            };

            // Claimed here rather than by whoever assembles the process: a trap that
            // reached anything but the bridge would be a call nobody marshalled.
            cpu.onTrap((/** @type {number} */ id)=>{
                if (!live())
                {
                    return;
                }
                if (id === state.callbacks.sentinel())
                {
                    const thread = kernel.currentThread();
                    if (state.callbacks.returnsNow(thread))
                    {
                        // A routine steps sent the thread into: the next step
                        // runs here, and the thread goes on in this slice.
                        record?.({ t: 'returned', thread: thread?.name });
                        // The handler's next step runs here, as host work in
                        // the guest's slice: its own phase, or a report reads
                        // it as the guest's.
                        driveProfiler?.begin('drive', 'host');
                        const began = performance.now();
                        try
                        {
                            state.callbacks.returned(thread);
                        }
                        finally
                        {
                            const ms = performance.now() - began;
                            const drive = state.drive;
                            drive.steps++;
                            drive.ms += ms;
                            if (ms > drive.worstMs)
                            {
                                drive.worstMs = ms;
                                drive.worst = drive.call;
                            }
                            driveProfiler?.end('drive');
                        }
                        return;
                    }
                    // A guest callback has returned. Stop the thread before reading
                    // its answer: the sentinel stub is about to `ret` into whatever
                    // the callback left on the stack, which is not code.
                    kernel.holdThread();
                    record?.({ t: 'returned', thread: kernel.currentThread()?.name });
                    state.callbacks.returned(kernel.currentThread());
                    return;
                }
                state.dispatcher.dispatch(id);
            });

            current = state;
            return {
                Convention,

                /**
                 * Makes a host function callable from guest code.
                 *
                 * @param {string} name        Which import this is, for diagnostics.
                 * @param {Object} fn
                 * @param {string} [fn.convention]
                 * @param {string} [fn.sig]  The signature, `RET Name(params)`, that
                 *     declares `argBytes`, `quadwords`, `floats`, `structs`, `addresses`,
                 *     `sizes` and `returns` (`shapeOf`, system/signature.js); a field
                 *     named beside it takes its place.
                 * @param {number} [fn.noRoom]  What it answers when there is no memory for
                 *     it, where its result's type does not tell (`HostFunction.noRoom`).
                 * @param {number} [fn.argBytes]
                 * @param {Function} fn.handler
                 * @param {boolean} [fn.preserveResult]
                 *     For a stub a `ret` lands on rather than a `call`: whatever
                 *     EAX held arrives in ECX, since the trap needs EAX itself.
                 * @param {boolean} [fn.lastError]
                 *     Whether the function can set the thread's last error, which
                 *     the trace reads after each call that can. A COM method
                 *     cannot, and says so.
                 * @param {number[]} [fn.quadwords]
                 *     Where an argument counted as two dwords begins, which an
                 *     x86-64 caller passes in one slot (the dispatcher's
                 *     `readLongCall`).
                 * @param {Record<number, 'f32' | 'f64'>} [fn.floats]
                 *     The float and double arguments by their first dword,
                 *     which an x86-64 caller passes among its first four in
                 *     XMM registers.
                 * @param {Record<number, number>} [fn.structs]
                 *     The structures wider than eight bytes passed by value, by
                 *     their first dword and their size in dwords, which an
                 *     x86-64 caller passes by a pointer to a copy.
                 * @param {string} [fn.returns]  The answer is an address, zero-extended
                 *     into a 64-bit caller's RAX (`HostFunction.returns`).
                 * @param {number[]} [fn.addresses]  The dwords that carry an address the
                 *     handler takes whole from a 64-bit caller (`HostFunction.addresses`).
                 * @param {number[]} [fn.sizes]  The dwords that carry a size, which a
                 *     64-bit caller's past a dword makes the largest dword
                 *     (`HostFunction.sizes`).
                 * @param {string} [library]  Whose export `name` is, kept apart from it:
                 *     thousands are placed at a start, and few are ever named whole.
                 * @returns {number} the guest address that calls it, or 0 once
                 *     this instance is disposed -- there is no guest left to place
                 *     one in.
                 */
                register(name, /** @type {any} */ spec, library = ''){
                    try
                    {
                        return registered(name, spec, library);
                    }
                    catch (e){
                        // It ends the program that imports the function, so it is said here:
                        // from a worker its death alone is seen.
                        log.error('refused', 'a function was not registered: {0}',
                            String(/** @type {Error} */ (e).message));
                        throw e;
                    }
                },

                /**
                 * The high half of a quadword the handler running now answers:
                 * EDX for a 32-bit caller, RAX's upper half for a 64-bit one,
                 * where the handler cannot reach it itself -- the bridge writes
                 * RAX whole once the handler is done.
                 *
                 * @param {number} value
                 */
                answerHigh(value){
                    if (cpu.bits() === 64)
                    {
                        state.dispatcher.answerHigh(value);
                        return;
                    }
                    cpu.writeReg32('edx', value >>> 0);
                },

                /**
                 * The few guest instructions callbacks start at in a 64-bit process, and
                 * those a call that goes on in guest code returns by in a 32-bit one
                 * (`internal/callback.js`): whoever owns guest code memory places them,
                 * when the first is needed.
                 *
                 * @param {(code: Uint8Array) => number} place  Writes the code
                 *     into executable guest memory and answers its address,
                 *     zero when there is no room.
                 */
                placeCode(place){
                    state.callbacks.placeCode(place);
                },

                /**
                 * A place to stand between one guest module and another.
                 *
                 * Returns an address to put where the real one was: a call through
                 * it is seen by `handler` with its arguments already marshalled,
                 * and then goes on into the real function as though nothing had
                 * happened. Nothing else in the engine can see a call from one
                 * guest library into another -- there is no stub in the way and no
                 * trap to record -- and those are exactly the calls whose absence
                 * makes a trace stop short of the decision it was taken to explain.
                 *
                 * @param {string} name       What to call it in a trace.
                 * @param {Object} fn
                 * @param {number} fn.argBytes
                 * @param {number} fn.target  The real function, where the call goes on to.
                 * @param {string} [fn.convention]
                 * @param {Function} fn.handler
                 * @returns {number} the guest address to use in place of `target`,
                 *     or 0 once this instance is disposed.
                 */
                watch(name, { argBytes, target, convention = Convention.STDCALL, handler }){
                    if (!live())
                    {
                        return 0;
                    }
                    state.callbacks.reserve();
                    const { id, address } = cpu.registerTrap(
                        name, calleeCleanup(convention, argBytes), { forwardTo: target });
                    state.dispatcher.register(id, {
                        name, convention, argBytes, handler,
                        // So a trace does not report our nothing as the function's
                        // answer. What this call returns is decided by the code it
                        // forwards into, long after the record is written, and a
                        // zero printed there reads as a failure that never happened.
                        forwards: true,
                        saved: cpu.forwardSave,
                    });
                    state.dispatcher.placed(address, name);
                    return address;
                },

                /**
                 * A place to stand in front of a guest call whose slot -- not its
                 * code -- is what redirected it here: a compiled SIMD dispatch
                 * table, for instance, is one vtable slot per kernel, so
                 * overwriting one word of `.rdata` covers every caller with no
                 * code-page write and no displaced-prologue trampoline, and the
                 * guest's own function stays intact for the fallback below.
                 *
                 * `handler` answers `true` when it computed the call itself, or
                 * `false` to run the guest's own function at `target` instead --
                 * decided fresh on every call, which is why neither a `ret` nor a
                 * `jmp` can be part of the stub the way `watch`'s is: this layer
                 * writes EIP itself once the handler has answered.
                 *
                 * @param {string} name
                 * @param {Object} fn
                 * @param {string} [fn.convention]  Only `Convention.FASTCALL` is
                 *     supported today -- `this` in ECX, the first argument in EDX,
                 *     the rest on the stack; the one convention a hooked SIMD
                 *     kernel uses and the one whose live argument the trap
                 *     sequence would otherwise clobber.
                 * @param {number} fn.argBytes
                 * @param {number} fn.target  The guest's own function.
                 * @param {Function} fn.handler
                 * @returns {number} the guest address to write into the slot, or 0
                 *     once this instance is disposed.
                 */
                hook(name, { convention = Convention.FASTCALL, argBytes, target, handler }){
                    if (!live())
                    {
                        return 0;
                    }
                    state.callbacks.reserve();
                    const { id, address } = cpu.registerTrap(
                        name, calleeCleanup(convention, argBytes),
                        { pushEdx: true, holdEip: true });
                    state.dispatcher.register(id, {
                        name, convention, argBytes, handler, hook: true, target,
                        // Only EDX needs saving (see `pushEdx`), so only 4 bytes
                        // separate the trap from the caller's own frame -- not the
                        // 32 `forwardSave` costs, which a hook running on
                        // whatever stack depth the guest's own call reached
                        // cannot spend freely.
                        saved: 4,
                    });
                    state.dispatcher.placed(address, name);
                    return address;
                },

                /**
                 * A place to stand inside a guest function -- a code patch at one
                 * point in it, resuming at another -- rather than in front of a
                 * call to it: for a function a vtable slot or an import never
                 * reaches, one taken by `call rel32` from inside its own module
                 * with a compiler-private register convention, where the part
                 * worth replacing is not the whole function but one loop in the
                 * middle of it.
                 *
                 * `handler(registers, frame)` sees all eight general registers as
                 * a plain object -- `{ eax, ecx, edx, ebx, esp, ebp, esi, edi }`,
                 * exactly as the site's own code held them -- and may edit any of
                 * them. Answering `true` means it computed the site's own work
                 * itself: every register is written back as the object holds it,
                 * ESP becomes `registers.esp + stackAdjust` (so a handler may
                 * move the stack itself) and EIP moves to `resume`. Answering
                 * `false` means "run the displaced instructions instead": every
                 * register is restored to what the site's own call site held,
                 * ESP is untouched and EIP moves to `trampoline` -- the
                 * instructions the patch displaced, ending in a jump back into
                 * the function right after the site, as though it had never been
                 * patched. Neither a `ret` nor a `jmp` is part of the stub, for
                 * the same reason as `hook`'s: the outcome is decided per call.
                 *
                 * @param {string} name
                 * @param {Object} fn
                 * @param {number} fn.trampoline
                 *     Guest address of the displaced instructions plus the jump
                 *     back, built by whoever calls this (the loader's `bindHooks`
                 *     today).
                 * @param {number} fn.resume  Guest address the handled path moves EIP to.
                 * @param {number} [fn.stackAdjust]
                 *     Added to the handler's own `registers.esp` before EIP moves
                 *     to `resume` -- what the instructions between the site and
                 *     the resume point would have popped, had they run.
                 * @param {(registers: { eax: number, ecx: number, edx: number, ebx: number,
                 *     esp: number, ebp: number, esi: number, edi: number }, frame: any) =>
                 *     boolean} fn.handler
                 * @returns {number} the guest address to patch the site to jump
                 *     to, or 0 once this instance is disposed.
                 */
                siteHook(name, { trampoline, resume, stackAdjust = 0, handler }){
                    if (!live())
                    {
                        return 0;
                    }
                    state.callbacks.reserve();
                    // `saveRegisters` and `holdEip` each already existed for a
                    // forwarding stub and a slot hook respectively; a site hook
                    // is the first to need both together -- every register saved,
                    // because the whole point is to read and possibly rewrite all
                    // eight, and no fixed `ret`/`jmp` baked in, because which of
                    // the two exits above this takes is decided only once the
                    // handler has run.
                    const { id, address } = cpu.registerTrap(
                        name, 0, { saveRegisters: true, holdEip: true });
                    state.dispatcher.register(id, {
                        name, handler, site: true, trampoline, resume, stackAdjust,
                        saved: cpu.forwardSave,
                    });
                    state.dispatcher.placed(address, name);
                    return address;
                },

                /**
                 * Counts one of a hook's own comparisons against the guest as
                 * having disagreed -- what an `oracle`-mode kernel calls once it
                 * has checked the guest's output against what it computed itself.
                 * This layer does not know what was compared; it only counts it,
                 * the way it counts everything else at this seam.
                 *
                 * @param {string} name
                 */
                reportHookMismatch(name){
                    if (live())
                    {
                        state.dispatcher.reportMismatch(name);
                    }
                },

                /**
                 * Parks the calling thread and returns the only value a handler may
                 * return in place of an answer.
                 *
                 * @param {any} [thread]
                 */
                park: thread=>live() ? state.parking.park(thread) : undefined,

                /**
                 * Calls a guest routine and resolves with what it returned.
                 *
                 * Only legal while a guest call is in flight: a thread has to be
                 * stopped somewhere known before a frame can be built below it.
                 * A handler that awaits this must return the promise, so the
                 * dispatcher knows there is no answer yet.
                 *
                 * @param {Object} call
                 * @param {number} call.entry
                 * @param {(number | bigint)[]} [call.args]
                 *   Each a dword, which a 64-bit process takes widened by its sign
                 *   as JavaScript holds it -- an address given unsigned (`>>> 0`)
                 *   zero-extended, one past 4 GiB whole, an LPARAM or a handle of
                 *   -1 sign-extended -- or a
                 *   bigint, a quadword whole (an argument that came in whole, its
                 *   high half from `args.high`); a 32-bit process takes its low dword.
                 * @param {any} [call.thread]
                 *   Whose stack to build the frame on. Defaults to the thread on
                 *   the processor, which is right only while the host call that is
                 *   doing this has not let go of it. A handler that awaited
                 *   anything -- a file, a range request -- has: the loop kept
                 *   turning and gave other threads their turns, and by the time it
                 *   resumes the thread on the processor is somebody else. A caller
                 *   in that position has to remember whose call it is answering.
                 * @param {number} [call.stackAtRest]
                 *   Where to build the frame instead of at the call in flight's
                 *   free stack. A caller that has put something on the stack
                 *   itself -- an exception record and context, handed to the
                 *   routine it is about to run -- names the stack below that, or
                 *   the routine's own frames grow down over what it was given.
                 * @param {Record<string, number>} [call.registers]
                 *   Registers the routine reads before it sets them -- the frame
                 *   pointer a funclet addresses its parent's locals through.
                 * @returns {Promise<number> & { high?: number }} EAX; `high`, once
                 *     resolved, a 64-bit routine's high half of RAX. Resolves to 0
                 *     once this instance is disposed -- there is no guest left to
                 *     call into.
                 */
                callGuest({ entry, args = [], thread, stackAtRest, registers }){
                    if (!live())
                    {
                        return Promise.resolve(0);
                    }
                    const frame = state.parking.current();
                    // Whose call this answers, and never "whoever is running". A
                    // handler still holding the processor is answering the call in
                    // flight, and that call knows its own thread. A handler that
                    // awaited anything has let the processor go -- its call has
                    // ended, the loop has turned, and the thread standing here is
                    // somebody else, whose stack a frame built now would be written
                    // onto. Three separate defects have been exactly that, each
                    // silent where it happened and fatal much later, so a caller in
                    // that position is made to say whose call it is answering
                    // rather than being given a plausible wrong answer.
                    const runOn = thread ?? namedThread() ?? frame?.thread ?? null;
                    if (!runOn)
                    {
                        throw new Error('bridge: a guest callback made after an await must name'
                            + ' the thread whose call it answers');
                    }
                    record?.({
                        t: 'guest', entry: entry >>> 0, thread: runOn?.name,
                        by: state.parking.innermost(), named: thread !== undefined,
                    });
                    return state.callbacks.call({
                        thread: runOn,
                        entry,
                        args,
                        // Which host call is sending the guest off, so a fault in
                        // what it runs has an author.
                        by: state.parking.innermost() ?? 'somewhere',
                        // Only a call still holding the processor describes this
                        // thread's stack; otherwise the thread's own suspended call
                        // is the record of where it came to rest.
                        stackAtRest: stackAtRest ?? state.parking.freeStackFor(runOn),
                        registers,
                        inHand: runOn === frame?.thread || runOn === answeringFor,
                    });
                },

                /**
                 * What a handler returns to call the guest step by step: `steps`
                 * yields a `GuestCall` for each call and is handed back what
                 * it returned (EAX, signed); what it returns is the call's
                 * answer. The bridge runs them in the slice the call came in
                 * (see `internal/drive.js`); with `driveGuestCalls` off, through
                 * promises, as `callGuest` would -- the second path the gate
                 * compares them with.
                 *
                 * @param {import('./internal/drive.js').Steps} steps
                 */
                drive(steps){
                    // A step its slot answers in place enters the guest down
                    // neither path, so that both make the same guest calls.
                    return config?.driveGuestCalls === false || !live()
                        ? stepsThroughPromises(steps, call=>{
                            const answered = state.vtables?.answerInPlace(call.entry,
                                call.args ?? []);
                            if (answered === undefined)
                            {
                                state.drive.parked++;
                                return this.callGuest(call);
                            }
                            state.drive.inPlace++;
                            return Promise.resolve(answered | 0);
                        })
                        : driven(steps);
                },

                /**
                 * What a handler answers whose last act is a guest routine's call and whose
                 * answer is that routine's: the thread goes on in it with no wait, no turn and
                 * nothing kept, and it returns to the program itself. Null where the handler
                 * is not answering the program's own call - another handler called it, or one
                 * that waited - and it makes the call by `callGuest`.
                 *
                 * @param {ArrayLike<number | bigint>} own  the arguments the handler was handed
                 * @param {number} entry @param {ArrayLike<number | bigint>} args  Four at most.
                 */
                goOn(own, entry, args){
                    const frame = state.parking.current();
                    const call = frame?.entry;
                    if (config?.driveGuestCalls === false || !live() || !call || call.hook
                        || call.args !== own || entry === 0
                        || !state.callbacks.goesOn(frame.restingStack - frame.callerStack - 4))
                    {
                        return null;
                    }
                    onward.entry = wholeAddress(entry);
                    onward.args = args;
                    return GOES_ON;
                },

                /**
                 * What an asynchronous handler resolves with when the call it is
                 * answering does not return: the thread continues at `registers`,
                 * and every host call and guest callback it was inside below the
                 * new stack pointer is abandoned. An exception handler that has
                 * found its catch answers this way; nothing else should.
                 *
                 * @param {Record<string, number>} registers  `eip` and `esp` at least.
                 * @param {{ below?: number }} [options]  Where the abandoned stack
                 *   ends, when that is not the new stack pointer: the catching
                 *   frame's own address, for a catch block that ran below the
                 *   throw and continues on the stack it ran on.
                 */
                continueAt: (registers, options)=>continuation(registers, options?.below),

                /**
                 * What an asynchronous handler resolves with when its call
                 * returns as usual but answers in registers besides EAX: an
                 * exception a handler continued from, whose context the
                 * thread takes back. Writing them when the answer arrives
                 * would write them into whichever thread is on the processor
                 * by then; these are applied when the caller resumes.
                 *
                 * @param {number} value  EAX.
                 * @param {Record<string, number>} registers  The others;
                 *     `eip`, `esp` and `eax` are the call's own and are not
                 *     taken from here.
                 */
                answerWith: (value, registers)=>Object.freeze({
                    [RETURNING]: /** @type {true} */ (true), value, registers: { ...registers },
                }),

                /**
                 * Where a host call's refused guest access, or an exception a
                 * handler raised, goes: raised in the guest -- the access
                 * violation as Windows raises it inside the DLL -- by whoever
                 * dispatches exceptions; this layer does not. Without one,
                 * either ends the run.
                 *
                 * @param {((raised: import('./internal/dispatch.js').GuestRaise)
                 *     => Promise<number>) | null} raise
                 */
                onGuestFault(raise){
                    if (live() && state.dispatcher)
                    {
                        state.dispatcher.guestFault = raise;
                    }
                },

                /**
                 * Holds the running thread while a processor exception it took is
                 * offered to its handlers, the way a host call holds it while it
                 * waits: the thread is sent to the park loop from the vector's
                 * stub, and `answer` decides where it goes next -- a continuation,
                 * or a plain value resuming it at `where.hostReturn`.
                 *
                 * Called from inside the trap that reported the fault, with the
                 * thread still on the processor.
                 *
                 * @param {any} thread
                 * @param {{ name: string, restingStack: number, hostReturn: number }} where
                 * @param {Promise<any>} answer
                 */
                holdForFault(thread, where, answer){
                    if (!live())
                    {
                        return;
                    }
                    cpu.writeReg32('eip', cpu.parkAddress());
                    record?.({ t: 'park', name: where.name, thread: thread?.name });
                    state.callbacks.suspended(thread, where);
                    answer.then(
                        value=>{
                            record?.({ t: 'finish', name: where.name, thread: thread?.name });
                            if (isContinuation(value))
                            {
                                state.callbacks.transfer(thread, value.registers, value.below);
                                return;
                            }
                            if (isReturning(value))
                            {
                                state.callbacks.finish(thread, value.value | 0, value.registers);
                                return;
                            }
                            state.callbacks.finish(thread, value | 0);
                        },
                        (/** @type {Error} */ error)=>{
                            state.failure ??= named(error, where.name);
                        });
                },

                /**
                 * Puts a COM interface into guest memory and answers with the
                 * pointer a program may walk, call through and compare.
                 *
                 * Wired here rather than by a library, because the addresses in a
                 * vtable are stubs and the calls through them are stdcall -- both
                 * of which are this layer's, and neither of which anything above it
                 * should have to know.
                 *
                 * @param {{ allocate: (bytes: number) => number }} heap
                 * @returns {any} null once this instance is disposed.
                 */
                useHeap(heap){
                    if (!live())
                    {
                        return null;
                    }
                    state.vtables = createVtables({
                        memory,
                        heap,
                        unimplemented: comUnimplemented,
                        long: ()=>cpu.bits() === 64,
                        register: (/** @type {string} */ name, /** @type {any} */ fn)=>
                            this.register(name, fn),
                    });
                    return state.vtables;
                },

                /**
                 * @param {any} object
                 * @param {string} interfaceId
                 * @returns {number}
                 */
                publishInterface(object, interfaceId){
                    if (!live())
                    {
                        return 0;
                    }
                    if (!state.vtables)
                    {
                        throw new Error('bridge: no heap to put a COM interface in yet');
                    }
                    return state.vtables.publish(object, interfaceId);
                },

                /**
                 * Gives back an interface the program has no Release for.
                 *
                 * @param {any} object
                 * @param {string} interfaceId
                 * @returns {boolean} whether it was published
                 */
                unpublishInterface(object, interfaceId){
                    return live() && state.vtables
                        ? state.vtables.unpublish(object, interfaceId)
                        : false;
                },

                /**
                 * The object behind an interface pointer this engine published.
                 *
                 * @param {number} pointer
                 * @returns {any}
                 */
                interfaceObject(pointer){
                    return live() && state.vtables ? state.vtables.objectAt(pointer) : null;
                },

                /**
                 * How many host calls are suspended, waiting on something. A driver
                 * loop that sees this above zero has to let the host run, not merely
                 * flush microtasks.
                 */
                suspended: ()=>live() ? state.callbacks.pendingCalls() : 0,

                /**
                 * How many threads wait on a suspended call's answer from the
                 * host. Fewer than `suspended` while a call runs guest code it
                 * called back, whose thread is at work rather than waiting.
                 */
                waitingOnHost: ()=>live() ? state.callbacks.waitingOnHost() : 0,

                /** The host call that suspended last, or '' when none has. */
                lastSuspended: ()=>live() ? state.callbacks.lastSuspended() : '',

                /** The host call `thread` is in, by name. @param {any} thread */
                hostCallOf: thread=>live() ? state.callbacks.hostCallOf(thread) : '',
                /** Whether the call `thread` waits in may be answered in microtasks.
                 * @param {any} thread */
                answeredSoon: thread=>live() && state.callbacks.answeredSoon(thread),
                /**
                 * Whether `call` was last answered from outside this thread, by another, and
                 * not in microtasks as one that runs guest code is.
                 * @param {string} call
                 */
                answeredOutside: call=>live() && state.callbacks.answeredOutside(call),
                /** @param {string} call @param {boolean} fromOutside */
                noteAnswer: (call, fromOutside)=>{
                    if (live())
                    {
                        state.callbacks.noteAnswer(call, fromOutside);
                    }
                },

                /**
                 * Settles when the next suspended call answers: what a driver loop
                 * with nothing else to do waits on, so it wakes when the machine
                 * can move rather than on a schedule of its own. Resolves at once
                 * once this instance is disposed -- nothing will ever answer.
                 */
                answered: ()=>live() ? state.callbacks.answered() : Promise.resolve(),

                /**
                 * Whose call is being handled right now.
                 *
                 * Read at the top of a handler that is going to await and then call
                 * guest code: after the await the thread on the processor is
                 * somebody else, and this is the only moment the answer is still
                 * there to take.
                 */
                callerThread: ()=>live()
                    ? (namedThread() ?? state.parking.current()?.thread ?? kernel.currentThread())
                    : null,

                /**
                 * Runs `fn` as the call of `thread` it answers, after an await:
                 * a handler waiting on behalf of a parked thread that goes on to
                 * call other handlers -- a wait that dispatches the thread's
                 * messages -- names the thread once, here, and what those
                 * handlers read as their caller and what they call back into
                 * the guest is that thread's. Only `fn`'s own synchronous run is
                 * covered: whatever it awaits names its thread again.
                 *
                 * @template T
                 * @param {any} thread @param {() => T} fn
                 * @returns {T}
                 */
                answering,

                /** Where the guest was last sent by us, newest last. */
                recentlyStarted: ()=>live() ? state.callbacks.recentlyStarted() : [],

                /**
                 * Where a routine the host called back returns to on the guest
                 * side, by the stack its frame left once undone: the call into
                 * the host that made the callback. What a 64-bit exception
                 * walk crosses a host call by; null when `stack` is no
                 * callback's return.
                 *
                 * @param {any} thread @param {number} stack
                 * @returns {{ rip: number, rsp: number } | null}
                 */
                callbackCaller: (thread, stack)=>(live() && thread
                    ? state.callbacks.callerOf(thread, stack >>> 0) : null),

                /** Where a thread in a call the host has not answered goes on (`callback.js`). */
                goesOnAt: (/** @type {any} */ thread)=>(live() && thread
                    ? state.callbacks.goesOnAt(thread) : null),
                /** @param {any} thread @param {any} where */
                sendOn(thread, where){
                    state.callbacks.sendOn(thread, where);
                },

                /**
                 * The recorded session: every event at this seam, in order.
                 *
                 * Empty unless the build was configured to record. Written out, it
                 * is what `replaySession` takes -- a failure that took a person a
                 * minute of clicking to produce becomes a file that reproduces it
                 * in a test, with no browser and no game.
                 */
                recorded: ()=>live() ? events.slice() : [],

                /**
                 * An error thrown by a suspended handler, which nothing above was
                 * waiting on. Null unless one happened.
                 */
                failure: ()=>live() ? state.failure : null,

                /**
                 * The trap a guest callback returns through. Needed by anything
                 * driving this layer without a processor under it -- a replay of a
                 * recorded session -- which has to raise it by hand.
                 */
                sentinelTrap: ()=>live() ? state.callbacks.sentinel() : null,

                /**
                 * What is on our side of the boundary right now, for a failure
                 * report: which host calls are in flight, what the guest has been
                 * calling, and what name -- if any -- a guest address belongs to.
                 */
                chain: ()=>live()
                    ? [
                        // Suspended first: a call waiting on a callback is the reason
                        // the one running right now is running at all.
                        ...state.callbacks.waiting(kernel.currentThread()),
                        ...state.parking.chain(),
                    ]
                    : [],
                /** @param {number} [count] */
                recent: (count = 12)=>live() ? state.dispatcher.recent(count) : [],
                /**
                 * Keeps the functions named out of the ring of recent calls
                 * (`app.debug.callRingSkip`), none with an empty list.
                 *
                 * @param {string[]} names @returns {string[]} the functions kept out
                 */
                skipInRing: names=>live() ? state.dispatcher.skipInRing(names) : [],
                /** How often each function was called (`app.debug.work`). */
                // cold: as frames stop.
                called: ()=>live() ? state.dispatcher.called() : [],
                /** @param {number} address */
                symbolize: address=>live() ? state.dispatcher.symbolize(address) : null,

                /**
                 * A phase inside the host call being made, for what a layer
                 * above does around the call it was asked for: timed with the
                 * crossing, one in about thirty-two, and weighed as it is
                 * (`Dispatcher.innerBegin`). `begin` answers 0 when it opened
                 * nothing; `end` takes what it answered.
                 */
                innerPhase: Object.freeze({
                    /** @param {string} name @returns {number} */
                    begin: name=>(live() ? state.dispatcher.innerBegin(name) : 0),
                    /** @param {string} name @param {number} weight */
                    end: (name, weight)=>{
                        if (weight !== 0)
                        {
                            state.dispatcher.innerEnd(name, weight);
                        }
                    },
                }),

                /**
                 * Gives a guest address a name for a failure report. A stub already
                 * has one; the trampoline in a synthesised module that jumps to it
                 * is a different address the guest is far more likely to be standing
                 * on, and nothing else knows the two are the same function.
                 *
                 * @param {number} address
                 * @param {string} name
                 */
                label: (address, name)=>{
                    if (live())
                    {
                        state.dispatcher.placed(address, name);
                    }
                },

                /**
                 * Names a span's addresses as a report asks for them, rather than
                 * one by one ahead of time: a module's thousands of exports.
                 *
                 * @param {number} base @param {number} size
                 * @param {(address: number) => string | null} nameAt
                 */
                labelSpan: (base, size, nameAt)=>{
                    if (live())
                    {
                        state.dispatcher.placedSpan(base, size, nameAt);
                    }
                },

                /** @param {number} id */
                dispatch: id=>{
                    if (live())
                    {
                        state.dispatcher.dispatch(id);
                    }
                },
                calls: ()=>live() ? state.dispatcher.calls() : [],
                /**
                 * What the program did till now, all its threads: a report takes one from another.
                 * `named`: the last calls of it, by name.
                 */
                progress: {
                    instructions: ()=>live() ? cpu.instructionCount() : 0,
                    calls: ()=>live() ? state.dispatcher.made() : 0,
                    /** @param {number} count @returns {string[]} */
                    // cold: a report's.
                    named: count=>live() ? state.dispatcher.recent(count) : [],
                },
            };
        },

        /** @returns {import('../../system/contract.js').ModuleDiagnostics} */
        diagnostics(){
            const instance = current;
            if (!instance || instance.disposed)
            {
                return { name: 'bridge', version: '0.1.0', status: 'created', metrics: {} };
            }
            return {
                name: 'bridge',
                version: '0.1.0',
                status: 'ready',
                metrics: {
                    ...instance.dispatcher.figures(),
                    awaitedAnswers: instance.awaitedAnswers(),
                    // Each that held a thread for 8 ms or more, by when.
                    longCalls: instance.longCalls(),
                    // Per-hook, not folded into `hot`: a hook's own share of the
                    // trace is one line among thousands, and whether it is
                    // answering the call or falling through to the guest is
                    // exactly the number a hook's own report reads.
                    hooks: instance.dispatcher.hooks(),
                    ...instance.parking.diagnostics(),
                    ...instance.callbacks.diagnostics(),
                    ...instance.vtables ? instance.vtables.diagnostics() : {},
                    driveSteps: instance.drive.steps,
                    // Their guest calls made through promises instead (`driveGuestCalls` off).
                    driveParked: instance.drive.parked,
                    // The steps answered in place, with no entry into the guest.
                    driveInPlace: instance.drive.inPlace,
                    driveMs: Math.round(instance.drive.ms),
                    driveWorstMs: Math.round(instance.drive.worstMs * 1000) / 1000,
                    driveWorst: instance.drive.worst,
                    // Calls driven past their first step, and the time from each
                    // one's first guest routine to its answer: less `driveMs`,
                    // the guest's own between the steps.
                    driveCalls: instance.drive.calls,
                    driveCallMs: Math.round(instance.drive.callMs),
                    driveWorstCallMs: Math.round(instance.drive.worstCallMs * 1000) / 1000,
                    driveWorstCall: instance.drive.worstCall,
                    failure: instance.failure ? instance.failure.message : null,
                },
                whole: ()=>({
                    ...instance.dispatcher.diagnostics(),
                    get recentDetailed(){
                        return instance.dispatcher.detailed(DETAILED_IN_TABLE);
                    },
                    // The order calls arrived in, not just how many of each.
                    // A program stuck between two functions, or one that took
                    // a branch nobody expected, is legible here and nowhere
                    // else: the histogram says what it did, this says what it
                    // was doing.
                    sequence: instance.dispatcher.recent(80),
                }),
            };
        },

        async dispose(){
            if (current)
            {
                current.disposed = true;
            }
            current = null;
        },
    };
}

/** One graph's worth, for the boundary check and for a test that builds this layer alone. */
export const bridgeModule = createBridgeModule();
