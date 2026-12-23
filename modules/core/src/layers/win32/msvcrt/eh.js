/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * C++ exceptions, as the compiler lays them out and the runtime runs them.
 *
 * A `throw` compiles to a call to `_CxxThrowException` with the object and a
 * description of its type, and that raises an ordinary structured exception
 * with the code 0xE06D7363 carrying both. Every function with a `try` or an
 * object to destroy registers a frame on the same chain `__try` uses, whose
 * handler is a small stub of the compiler's that loads EAX with the function's
 * tables and jumps here. So nothing about C++ needs a dispatcher of its own:
 * the system walk finds the frames, and this is what each of them answers.
 *
 * The frame the compiler pushes:
 *
 *     -0x04  the stack pointer the function's body runs at
 *     +0x00  previous frame
 *     +0x04  the handler stub
 *     +0x08  the state: which objects are alive and which try block is entered
 *
 * and every funclet the tables name -- a destructor to run, a catch block --
 * addresses the function's locals through EBP set to the frame plus 0x0c.
 *
 * What a frame answers, in the order the runtime does it:
 *
 * - Being unwound, it runs the destructors of every object still alive, from
 *   its state back to the empty one, and declines the exception.
 * - Otherwise it looks for a catch among the try blocks around its state,
 *   innermost first, comparing each handler's type with every type the thrown
 *   object can be caught as. On a match: the frames below are unwound, the
 *   catch object is built in the frame, the objects the try block's own scope
 *   made are destroyed, the catch block runs -- on the stack below the throw,
 *   where the thrown object still lives -- and the function goes on at the
 *   address the block returns, on the stack the block itself recorded. The
 *   thrown object is destroyed when the block ends, unless the block threw it
 *   again.
 *
 * A structured exception that is not a C++ one reaches a `catch (...)` only
 * in code built to allow it, and passes through a translator first when the
 * program installed one.
 */

import { Disposition, EH_UNWINDING, EXCEPTION_EXIT_UNWIND, EXCEPTION_NONCONTINUABLE, RECORD }
    from '../kernel32/seh.js';
import { wholeAddress } from '../common/pointers.js';
import { struct } from '../../../system/layout.js';
import { cdecl } from './cdecl.js';

/** The exception code every C++ throw raises: 0xE0 followed by "msc". */
export const EH_EXCEPTION_NUMBER = 0xe06d7363;

/** What the dispatcher calls of a C++ frame, by its three or four names. @param {string} name */
export const frameHandlerSig = name=>`EXCEPTION_DISPOSITION ${name}(EHExceptionRecord *pExcept, `
    + 'EHRegistrationNode *pRN, void *pContext, DispatcherContext *pDC)';

/** What the first parameter of such an exception says, one per compiler generation. */
export const EH_MAGIC = Object.freeze({ V1: 0x19930520, V2: 0x19930521, V3: 0x19930522 });

/** The frame a C++ function registers. */
export const EH_FRAME = Object.freeze({
    SAVED_ESP: -0x04,
    PREVIOUS: 0x00,
    HANDLER: 0x04,
    STATE: 0x08,
    /** What EBP is, relative to the frame, while a funclet runs. */
    EBP: 0x0c,
});

/** No object alive and no try block entered. */
const EMPTY_STATE = -1;

/** FuncInfo, the tables the stub hands over in EAX. */
const FUNC_INFO = Object.freeze({
    MAGIC: 0, MAX_STATE: 4, UNWIND_MAP: 8, TRY_BLOCKS: 12, TRY_MAP: 16,
    ES_TYPE_LIST: 28, EH_FLAGS: 32,
});

/** EHFlags: built with /EHs, so a catch (...) does not take a structured exception. */
const FI_EHS = 1;

/** Sizes of the table entries. */
const UNWIND_ENTRY = 8;
const TRY_ENTRY = Object.freeze({
    LOW: 0, HIGH: 4, CATCH_HIGH: 8, CATCHES: 12, HANDLERS: 16, SIZE: 20,
});
const HANDLER = Object.freeze({ ADJECTIVES: 0, TYPE: 4, CATCH_OBJECT: 8, ADDRESS: 12, SIZE: 16 });
const THROW_INFO = Object.freeze({ ATTRIBUTES: 0, UNWIND: 4, CATCHABLE_TYPES: 12 });
const CATCHABLE = Object.freeze({
    PROPERTIES: 0, TYPE: 4, MDISP: 8, PDISP: 12, VDISP: 16, SIZE: 20, COPY: 24,
});

/** A type descriptor's decorated name begins after two words. */
const TYPE_NAME = 8;

/** HandlerType adjectives. */
const HT = Object.freeze({ CONST: 1, VOLATILE: 2, UNALIGNED: 4, REFERENCE: 8 });

/** CatchableType properties. */
const CT = Object.freeze({ SIMPLE: 1, BY_REFERENCE_ONLY: 2, VIRTUAL_BASE: 4 });

/** ThrowInfo attributes. */
const TI = Object.freeze({ CONST: 1, VOLATILE: 2, UNALIGNED: 4 });

/** Walks that could otherwise follow a damaged table for ever end here. */
const WALK_LIMIT = 4096;

/**
 * @typedef {Object} CxxEhHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(address: number) => boolean} isMapped
 * @property {() => Record<string, number>} registers
 * @property {(steps: import('../../../system/steps.js').Steps) => any} run
 *           Runs steps that call the program: `seh.run`.
 * @property {(registers: Record<string, number>, options?: { below?: number }) => any} continueAt
 * @property {() => any} currentThread
 * @property {(what: { code: number, flags?: number, address: number, parameters?: number[] })
 *              => Promise<{ handled: boolean, registers?: Record<string, number> }>} raise
 *           Raises on the running thread and settles only if the exception is
 *           continued; a catch continues elsewhere and nothing handling it
 *           ends the process.
 * @property {(targetFrame: number, address: number, options?: { record?: number,
 *              registers?: Record<string, number>, thread?: any })
 *              => import('../../../system/steps.js').Steps} unwindSteps
 * @property {(message: string) => void} abort  How `terminate` ends the process.
 * @property {() => any} park  The answer of a call that does not return, for
 *           the ones that end the process from where they stand.
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {(bytes: number) => number} allocate  Guest memory for a thread's
 *           block of the runtime's state, the first time it is asked for.
 */

/**
 * The runtime's state each thread keeps where the program can reach it, as
 * vcruntime's per-thread block lays it out: the structured exception
 * translator `_set_se_translator` installed for the thread, then the record
 * and context of the exception a catch block is handling (`__current_exception`
 * and `__current_exception_context` answer their addresses, what
 * `std::current_exception` reads) and the count of exceptions thrown and not
 * yet caught (`__processing_throw`, `std::uncaught_exceptions`), two slots on.
 */
/**
 * The key the 32-bit runtime's table carries vcruntime's per-thread accessors
 * under: msvcrt.dll exports none of them, and the universal runtime and
 * vcruntime140 take them from here.
 */
export const UNIVERSAL_EH = Symbol('universal exception state');
/**
 * The key the table carries `(thread) => number` under, the translator
 * `_set_se_translator` installed for a thread or zero: the 64-bit frame
 * handlers (`eh64.js`) read what this one setter keeps.
 */
export const TRANSLATOR_OF = Symbol('structured exception translator');

/**
 * A thread's exception state, as vcruntime's per-thread block keeps it: the
 * translator, a slot this runtime does not use, the record and context a
 * catch block handles, and the count in flight - each pointer a pointer wide,
 * as the universal runtime's accessors hand them to a 64-bit program too.
 */
const THREAD_DATA = struct([['TRANSLATOR', 'ptr'], [null, 'ptr'], ['CURRENT_EXCEPTION', 'ptr'],
    ['CURRENT_CONTEXT', 'ptr'], ['PROCESSING_THROW', 'i32']]);

/**
 * One catch the thread is inside.
 *
 * @typedef {Object} Caught
 * @property {number} object      The thrown object.
 * @property {number} throwInfo
 * @property {number} frame       The frame whose block is running.
 * @property {number} tryLow      Which try block of that frame, by its range.
 * @property {number} catchHigh
 * @property {boolean} rethrown   Thrown on again by the block, so it is the
 *                                next catch's object to destroy, not this one's.
 * @property {number} savedEsp    The frame's saved stack before the block ran.
 */

/**
 * @param {CxxEhHost} host
 */
export function createCxxExceptions(host){
    // The i386's frames, tables and thrown objects: every field a dword; the
    // thread's block at the process's width.
    const { guest } = host;
    const { ptr, setPtr } = guest;
    const THREAD = THREAD_DATA.at(guest.pointerSize);

    /**
     * The catches each thread is inside, innermost last.
     *
     * @type {WeakMap<object, Caught[]>}
     */
    const caughtBy = new WeakMap();
    /** @param {any} thread */
    const caught = thread=>{
        let list = caughtBy.get(thread);
        if (!list)
        {
            list = [];
            caughtBy.set(thread, list);
        }
        return list;
    };

    /**
     * Each thread's block (`THREAD_DATA`), placed the first time the thread
     * needs one, and the one for the runtime's calls made with no thread.
     *
     * @type {WeakMap<object, number>}
     */
    const blocks = new WeakMap();
    let threadless = 0;
    /** @param {any} thread @returns {number} */
    const threadData = thread=>{
        const known = thread !== null && typeof thread === 'object' ? blocks.get(thread)
            : threadless || undefined;
        if (known !== undefined)
        {
            return known;
        }
        const at = wholeAddress(host.allocate(THREAD.SIZE));
        guest.fill(at, 0, THREAD.SIZE);
        if (thread !== null && typeof thread === 'object')
        {
            blocks.set(thread, at);
        }
        else
        {
            threadless = at;
        }
        return at;
    };
    /** @param {any} thread @returns {number} its translator, zero for none */
    const translatorOf = thread=>{
        const at = blocks.get(thread);
        return at === undefined ? 0 : ptr(at + THREAD.TRANSLATOR);
    };
    /** Exceptions thrown on the thread and not yet caught. @param {any} thread */
    const inFlight = thread=>guest.u32(threadData(thread) + THREAD.PROCESSING_THROW);
    /** @param {any} thread @param {number} count */
    const setInFlight = (thread, count)=>
        guest.set32(threadData(thread) + THREAD.PROCESSING_THROW, Math.max(0, count));

    let terminateHandler = 0;
    let unexpectedHandler = 0;

    /**
     * What each thread is running for an exception that another may not leave:
     * a destructor of an unwind (no C++ one), and the thrown object's own copy
     * and destructor (none at all). `stack` is what the call was given.
     *
     * @type {WeakMap<object, { stack: number, any: boolean }[]>}
     */
    const closed = new WeakMap();
    /**
     * @param {import('../../../system/steps.js').GuestCall} call @param {boolean} any
     * @returns {import('../../../system/steps.js').Steps}
     */
    const enclosed = function*(call, any){
        const stack = call.stackAtRest ?? 0;
        const inside = { stack, any };
        // One given a stack below this one's was left by a jump.
        closed.set(call.thread, [...(closed.get(call.thread) ?? [])
            .filter(one=>one.stack > stack), inside]);
        const answer = yield call;
        closed.set(call.thread, (closed.get(call.thread) ?? []).filter(one=>one !== inside));
        return answer;
    };

    /** @param {number} at */
    const funcInfo = at=>{
        const magic = guest.u32(at + FUNC_INFO.MAGIC) & 0x1fffffff;
        return {
            magic,
            maxState: guest.i32(at + FUNC_INFO.MAX_STATE),
            unwindMap: guest.u32(at + FUNC_INFO.UNWIND_MAP),
            tryBlocks: guest.u32(at + FUNC_INFO.TRY_BLOCKS),
            tryMap: guest.u32(at + FUNC_INFO.TRY_MAP),
            ehFlags: magic >= EH_MAGIC.V3 ? guest.u32(at + FUNC_INFO.EH_FLAGS) : 0,
        };
    };

    /** @param {number} magic */
    const knownMagic = magic=>magic >= EH_MAGIC.V1 && magic <= EH_MAGIC.V3;

    /** @param {number} descriptor */
    const typeName = descriptor=>(descriptor === 0
        ? ''
        : guest.cstr(descriptor + TYPE_NAME, 256));

    /**
     * Where a base lives inside an object: the member displacement, then,
     * for a virtual base, the offset its vbtable holds.
     *
     * @param {number} object
     * @param {number} catchable
     */
    const adjust = (object, catchable)=>{
        const mdisp = guest.i32(catchable + CATCHABLE.MDISP);
        const pdisp = guest.i32(catchable + CATCHABLE.PDISP);
        const vdisp = guest.i32(catchable + CATCHABLE.VDISP);
        let at = (object + mdisp) >>> 0;
        if (pdisp >= 0)
        {
            const vbtable = guest.u32(object + pdisp);
            at = (at + guest.i32(vbtable + vdisp) + pdisp) >>> 0;
        }
        return at;
    };

    /**
     * Whether a handler takes a thrown type, by the compiler's own rule: the
     * same descriptor or the same decorated name, and the thrown object's
     * qualifiers all present on the handler.
     *
     * @param {number} handler
     * @param {number} catchable
     * @param {number} throwInfo
     */
    const matches = (handler, catchable, throwInfo)=>{
        const wanted = guest.u32(handler + HANDLER.TYPE);
        if (wanted === 0 || typeName(wanted) === '')
        {
            return true;
        }
        const offered = guest.u32(catchable + CATCHABLE.TYPE);
        if (wanted !== offered && typeName(wanted) !== typeName(offered))
        {
            return false;
        }
        const adjectives = guest.u32(handler + HANDLER.ADJECTIVES);
        const properties = guest.u32(catchable + CATCHABLE.PROPERTIES);
        const attributes = guest.u32(throwInfo + THROW_INFO.ATTRIBUTES);
        if ((properties & CT.BY_REFERENCE_ONLY) !== 0 && (adjectives & HT.REFERENCE) === 0)
        {
            return false;
        }
        for (const [thrown, taken] of [
            [TI.CONST, HT.CONST], [TI.VOLATILE, HT.VOLATILE], [TI.UNALIGNED, HT.UNALIGNED],
        ])
        {
            if ((attributes & thrown) !== 0 && (adjectives & taken) === 0)
            {
                return false;
            }
        }
        return true;
    };

    /** @param {number} handler */
    const isEllipsis = handler=>{
        const wanted = guest.u32(handler + HANDLER.TYPE);
        return wanted === 0 || typeName(wanted) === '';
    };

    /** @param {number} frame */
    const stateOf = frame=>guest.i32(frame + EH_FRAME.STATE);

    /**
     * Runs the destructors between the frame's state and `target`, each after
     * the state has been moved past it -- so a destructor that throws does not
     * find its own object still alive when the dispatcher comes back here.
     *
     * @param {number} frame
     * @param {ReturnType<typeof funcInfo>} info
     * @param {number} target
     * @param {{ thread: any, stackAtRest: number }} how
     */
    const unwindTo = function*(frame, info, target, how){
        let state = stateOf(frame);
        for (let guard = 0; state !== target && state >= 0 && state < info.maxState
            && guard < WALK_LIMIT; guard++)
        {
            const entry = info.unwindMap + state * UNWIND_ENTRY;
            const next = guest.i32(entry);
            const action = guest.u32(entry + 4);
            guest.set32(frame + EH_FRAME.STATE, next);
            if (action !== 0 && host.isMapped(action))
            {
                yield* enclosed({
                    entry: action,
                    args: [],
                    thread: how.thread,
                    stackAtRest: how.stackAtRest,
                    registers: { ebp: frame + EH_FRAME.EBP },
                }, false);
            }
            state = next;
        }
    };

    /**
     * Destroys a thrown object with the destructor its type named.
     *
     * @param {number} object
     * @param {number} throwInfo
     * @param {{ thread: any, stackAtRest?: number }} how
     */
    const destroy = function*(object, throwInfo, how){
        if (object === 0 || throwInfo === 0)
        {
            return;
        }
        const destructor = guest.u32(throwInfo + THROW_INFO.UNWIND);
        if (destructor !== 0 && host.isMapped(destructor))
        {
            yield* enclosed({
                entry: destructor, args: [], thread: how.thread,
                stackAtRest: how.stackAtRest, registers: { ecx: object },
            }, true);
        }
    };

    /**
     * Builds the catch block's own object in its frame: a reference is a
     * pointer to the thrown object, a plain type is copied, and a class with
     * a copy constructor is constructed by it.
     *
     * @param {number} frame
     * @param {number} handler
     * @param {number} catchable
     * @param {number} object
     * @param {{ thread: any, stackAtRest: number }} how
     */
    const buildCatchObject = function*(frame, handler, catchable, object, how){
        const displacement = guest.i32(handler + HANDLER.CATCH_OBJECT);
        if (catchable === 0 || displacement === 0 || isEllipsis(handler))
        {
            return;
        }
        const into = (frame + EH_FRAME.EBP + displacement) >>> 0;
        const adjectives = guest.u32(handler + HANDLER.ADJECTIVES);
        const properties = guest.u32(catchable + CATCHABLE.PROPERTIES);
        const size = guest.u32(catchable + CATCHABLE.SIZE);
        const copy = guest.u32(catchable + CATCHABLE.COPY);
        if ((adjectives & HT.REFERENCE) !== 0)
        {
            guest.set32(into, adjust(object, catchable));
            return;
        }
        if ((properties & CT.SIMPLE) !== 0)
        {
            guest.copy(into, object, size);
            // A pointer is caught as the base it is being caught as.
            if (size === 4 && guest.u32(into) !== 0)
            {
                guest.set32(into, adjust(guest.u32(into), catchable));
            }
            return;
        }
        const source = adjust(object, catchable);
        if (copy === 0 || !host.isMapped(copy))
        {
            guest.copy(into, source, size);
            return;
        }
        yield* enclosed({
            entry: copy,
            args: (properties & CT.VIRTUAL_BASE) !== 0 ? [source, 1] : [source],
            thread: how.thread,
            stackAtRest: how.stackAtRest,
            registers: { ecx: into },
        }, true);
    };

    /**
     * The catches of `frame` that an exception escaping into this try block
     * leaves behind: every one deeper on the stack, and those of this frame
     * whose try block this one encloses. Their thrown objects are destroyed
     * unless they are the one being caught now, or were thrown on.
     *
     * @param {any} thread
     * @param {number} frame
     * @param {number} tryLow
     * @param {number} catchHigh
     * @param {number} object
     * @param {{ thread: any, stackAtRest: number }} how
     */
    const abandon = function*(thread, frame, tryLow, catchHigh, object, how){
        const list = caught(thread);
        while (list.length > 0)
        {
            const last = list[list.length - 1];
            const inner = last.frame < frame
                || (last.frame === frame && tryLow <= last.tryLow && last.catchHigh <= catchHigh);
            if (!inner)
            {
                break;
            }
            list.pop();
            // The block's own stack is gone with it, and so is the value it
            // wrote into the frame's slot on entry: the frame goes back to the
            // stack it stood on before that block ran.
            if (last.frame === frame)
            {
                guest.set32(frame + EH_FRAME.SAVED_ESP, last.savedEsp);
            }
            if (!last.rethrown && last.object !== object)
            {
                yield* destroy(last.object, last.throwInfo, how);
            }
        }
    };

    /**
     * The catch was found: everything that happens between finding it and
     * the thread going on after the block.
     *
     * @param {Object} found
     * @param {number} found.record
     * @param {number} found.context
     * @param {number} found.frame
     * @param {ReturnType<typeof funcInfo>} found.info
     * @param {number} found.tryEntry
     * @param {number} found.handler
     * @param {number} found.catchable  Zero for a catch (...) of a foreign exception.
     * @param {number} found.object
     * @param {number} found.throwInfo
     * @param {Record<string, number>} found.entry  Registers when the handler was called.
     * @param {{ thread: any, stackAtRest: number }} found.how
     * @returns {import('../../../system/steps.js').Steps}
     */
    const catchIt = function*(found){
        const { record, context, frame, info, tryEntry, handler, catchable, object, throwInfo,
            entry, how } = found;
        const { thread } = how;
        const tryLow = guest.i32(tryEntry + TRY_ENTRY.LOW);
        const tryHigh = guest.i32(tryEntry + TRY_ENTRY.HIGH);
        const catchHigh = guest.i32(tryEntry + TRY_ENTRY.CATCH_HIGH);

        yield* host.unwindSteps(frame, guest.u32(handler + HANDLER.ADDRESS), {
            record, registers: { ...entry, esp: how.stackAtRest }, thread,
        });
        // The record is the exception's, and it is still being handled: a
        // catch block that rethrows raises it again, not an unwinding copy.
        guest.set32(record + RECORD.FLAGS,
            guest.u32(record + RECORD.FLAGS) & ~(EH_UNWINDING | EXCEPTION_EXIT_UNWIND));

        yield* buildCatchObject(frame, handler, catchable, object, how);
        yield* unwindTo(frame, info, tryLow, how);
        guest.set32(frame + EH_FRAME.STATE, tryHigh + 1);

        yield* abandon(thread, frame, tryLow, catchHigh, object, how);
        const list = caught(thread);
        // The stack the function goes on at once the block is done, and the
        // line under which everything the thread was doing is over: the
        // function body's own stack, or -- for a try inside a catch block of
        // this frame that is still running -- that block's, which it wrote
        // into the same slot when it began. A catch block writes its own
        // stack there too, for exactly that case, so the value is kept here
        // and put back before the function goes on.
        const saved = guest.u32(frame + EH_FRAME.SAVED_ESP);
        /** @type {Caught} */
        const mine = {
            object, throwInfo, frame, tryLow, catchHigh, rethrown: false, savedEsp: saved,
        };
        list.push(mine);
        setInFlight(thread, inFlight(thread) - 1);
        // The exception the block handles is the thread's current one while it
        // runs, the one before it again once it is done.
        const block = threadData(thread);
        const outer = [ptr(block + THREAD.CURRENT_EXCEPTION), ptr(block + THREAD.CURRENT_CONTEXT)];
        setPtr(block + THREAD.CURRENT_EXCEPTION, record);
        setPtr(block + THREAD.CURRENT_CONTEXT, context);

        const continuation = (yield {
            entry: guest.u32(handler + HANDLER.ADDRESS),
            args: [],
            thread,
            stackAtRest: how.stackAtRest,
            registers: { ebp: frame + EH_FRAME.EBP },
        }) >>> 0;

        setPtr(block + THREAD.CURRENT_EXCEPTION, outer[0]);
        setPtr(block + THREAD.CURRENT_CONTEXT, outer[1]);
        // The block ended by returning, so it is still the innermost catch.
        const at = list.lastIndexOf(mine);
        if (at >= 0)
        {
            list.splice(at, 1);
        }
        if (!mine.rethrown)
        {
            yield* destroy(object, throwInfo, how);
        }
        guest.set32(frame + EH_FRAME.SAVED_ESP, saved);
        return host.continueAt({
            eip: continuation, esp: saved, ebp: frame + EH_FRAME.EBP,
        }, { below: saved });
    };

    /**
     * The handler every C++ frame's stub jumps to, with the function's tables
     * in EAX.
     *
     * @param {number[]} args  record, frame, context, dispatcher
     */
    const frameSteps = function*([record, frame, context]){
        const entry = host.registers();
        const thread = host.currentThread();
        const info = funcInfo(entry.ecx >>> 0);
        const how = { thread, stackAtRest: (entry.esp - 0x10 & ~0xf) >>> 0 };
        const at = wholeAddress(frame);
        const flags = guest.u32(wholeAddress(record) + RECORD.FLAGS);

        if (!knownMagic(info.magic))
        {
            host.divergence?.('__CxxFrameHandler',
                `the frame's tables carry magic 0x${info.magic.toString(16)}, which no `
                + 'compiler this runtime knows emits; the frame catches nothing');
            return Disposition.CONTINUE_SEARCH;
        }

        const left = (closed.get(thread) ?? []).filter(one=>one.stack < at);
        if ((flags & EH_UNWINDING) !== 0)
        {
            // Unwound past: a structured exception's way out of a destructor, or a jump's.
            closed.set(thread, (closed.get(thread) ?? []).filter(one=>!left.includes(one)));
            if (info.maxState > 0)
            {
                yield* unwindTo(at, info, EMPTY_STATE, how);
            }
            return Disposition.CONTINUE_SEARCH;
        }
        const code = guest.u32(wholeAddress(record) + RECORD.CODE);
        const parameters = guest.u32(wholeAddress(record) + RECORD.PARAMETER_COUNT);
        const isCxx = code === EH_EXCEPTION_NUMBER && parameters >= 3
            && knownMagic(guest.u32(wholeAddress(record) + RECORD.INFORMATION));
        if (left.some(one=>one.any || isCxx))
        {
            return yield* terminating('an exception left what the runtime ran to handle another',
                thread);
        }
        if (info.tryBlocks === 0)
        {
            return Disposition.CONTINUE_SEARCH;
        }

        const state = stateOf(at);

        const translator = translatorOf(thread);
        if (!isCxx && translator !== 0)
        {
            // The program's translator turns a structured exception into a C++
            // one by throwing it. If it returns instead, the exception goes on
            // as it was.
            const pointers = (how.stackAtRest - 8) >>> 0;
            guest.set32(pointers, record >>> 0);
            guest.set32(pointers + 4, context >>> 0);
            yield {
                entry: translator, args: [code, pointers], thread,
                stackAtRest: pointers,
            };
        }

        const object = isCxx ? guest.u32(wholeAddress(record) + RECORD.INFORMATION + 4) : 0;
        const throwInfo = isCxx ? guest.u32(wholeAddress(record) + RECORD.INFORMATION + 8) : 0;
        const catchables = throwInfo === 0 ? 0 : guest.u32(throwInfo + THROW_INFO.CATCHABLE_TYPES);
        const catchableCount = catchables === 0 ? 0 : Math.min(guest.u32(catchables), WALK_LIMIT);

        for (let block = 0; block < Math.min(info.tryBlocks, WALK_LIMIT); block++)
        {
            const tryEntry = info.tryMap + block * TRY_ENTRY.SIZE;
            if (state < guest.i32(tryEntry + TRY_ENTRY.LOW)
                || state > guest.i32(tryEntry + TRY_ENTRY.HIGH))
            {
                continue;
            }
            const handlers = guest.u32(tryEntry + TRY_ENTRY.HANDLERS);
            const count = Math.min(guest.u32(tryEntry + TRY_ENTRY.CATCHES), WALK_LIMIT);
            for (let index = 0; index < count; index++)
            {
                const handler = handlers + index * HANDLER.SIZE;
                if (!isCxx)
                {
                    // A foreign exception is caught only by a catch (...), and
                    // not at all by code built to leave them alone.
                    if (isEllipsis(handler) && (info.ehFlags & FI_EHS) === 0)
                    {
                        return yield* catchIt({ record: record >>> 0, context: context >>> 0,
                            frame: at, info, tryEntry, handler,
                            catchable: 0, object: 0, throwInfo: 0, entry, how });
                    }
                    continue;
                }
                for (let type = 0; type < catchableCount; type++)
                {
                    const catchable = guest.u32(catchables + 4 + type * 4);
                    if (matches(handler, catchable, throwInfo))
                    {
                        return yield* catchIt({ record: record >>> 0, context: context >>> 0,
                            frame: at, info, tryEntry, handler,
                            catchable, object, throwInfo, entry, how });
                    }
                }
            }
        }
        return Disposition.CONTINUE_SEARCH;
    };

    /** @param {number[]} args  as `frameSteps` takes them */
    const frameHandler = args=>host.run(frameSteps(args));

    /**
     * Ends the process the way `terminate` does: the program's own handler
     * first, then abort.
     *
     * @param {string} why @param {any} thread
     * @returns {import('../../../system/steps.js').Steps}
     */
    const terminating = function*(why, thread){
        if (terminateHandler !== 0)
        {
            yield { entry: terminateHandler, args: [], thread };
        }
        host.abort(why);
        return new Promise(()=>{});
    };
    /** @param {string} why */
    const terminate = why=>host.run(terminating(why, host.currentThread()));

    // The stub reaches here by a jump with the tables in EAX, and the trap
    // needs EAX for itself: `preserveResult` has the stub move it to ECX first.
    const frameHandlerEntry = {
        sig: frameHandlerSig('__CxxFrameHandler'), convention: 'cdecl', preserveResult: true,
        handler: frameHandler,
    };

    /**
     * The routine `_setjmp3` names for a C++ frame: a longjmp back
     * into it destroys the objects the frame made since the mark, down
     * to the state the mark was set in. The buffer carries the frame's
     * tables as its first word of unwind data.
     *
     * Exported under both spellings: msvcrt.spec names it undecorated, which is
     * what a library linked by the Microsoft toolchain imports, and another
     * toolchain's import library asks for the stdcall-decorated name.
     */
    const cxxLongjmpUnwind = {
        sig: 'void __CxxLongjmpUnwind(jmp_buf *env)',
        /** @param {number[]} args */
        handler: ([buffer])=>{
            const at = wholeAddress(buffer);
            const entry = host.registers();
            const frame = guest.u32(at + 24);
            const info = funcInfo(guest.u32(at + 40));
            return host.run((function*(){
                yield* unwindTo(frame, info, guest.i32(at + 28), {
                    thread: host.currentThread(),
                    stackAtRest: (entry.esp - 0x10 & ~0xf) >>> 0,
                });
                return 0;
            })());
        },
    };

    /** The thread's own: a translator is set for each thread. */
    const setTranslator = {
        sig: '_se_translator_function _set_se_translator(_se_translator_function seTransFunction)',
        convention: 'cdecl',
        /** @param {number[]} args */
        handler: ([handler])=>{
            const slot = threadData(host.currentThread()) + THREAD.TRANSLATOR;
            const previous = ptr(slot);
            setPtr(slot, wholeAddress(handler));
            return previous;
        },
    };

    /** @param {string} sig @param {number} offset */
    const slotOfThread = (sig, offset)=>cdecl(sig, ()=>threadData(host.currentThread()) + offset);

    return {
        frameHandler,

        table: {
            /**
             * Where the calling thread keeps the record and context of the
             * exception its catch block handles and the count of exceptions
             * in flight: always the same addresses for a thread.
             */
            [UNIVERSAL_EH]: {
                __current_exception: slotOfThread('void **__current_exception(void)',
                    THREAD.CURRENT_EXCEPTION),
                __current_exception_context: slotOfThread(
                    'void **__current_exception_context(void)', THREAD.CURRENT_CONTEXT),
                __processing_throw: slotOfThread('int *__processing_throw(void)',
                    THREAD.PROCESSING_THROW),
                // The C name the universal runtime gave the translator's setter.
                _set_se_translator: setTranslator,
            },
            [TRANSLATOR_OF]: translatorOf,

            /**
             * Reached from the compiler's stub for the frame, with the
             * function's tables in EAX. The three spellings are three
             * compiler generations reading the same tables; the later ones
             * add fields the magic number announces.
             */
            __CxxFrameHandler: frameHandlerEntry,
            __CxxFrameHandler2: frameHandlerEntry,
            __CxxFrameHandler3: frameHandlerEntry,

            /**
             * A `throw`. With neither argument it is `throw;`, which throws
             * the object of the innermost catch the thread is inside -- and
             * with no catch to be inside, there is nothing to rethrow and the
             * program terminates.
             */
            _CxxThrowException: {
                sig: 'void _CxxThrowException(void *pExceptionObject, _ThrowInfo *pThrowInfo)',
                /** @param {number[]} args */
                handler: ([object, throwInfo])=>{
                    const thread = host.currentThread();
                    let thrown = wholeAddress(object);
                    let info = wholeAddress(throwInfo);
                    if (info === 0)
                    {
                        const list = caught(thread);
                        const current = list[list.length - 1];
                        if (!current)
                        {
                            return terminate('throw; with no exception being handled');
                        }
                        current.rethrown = true;
                        thrown = current.object;
                        info = current.throwInfo;
                    }
                    setInFlight(thread, inFlight(thread) + 1);
                    return host.raise({
                        code: EH_EXCEPTION_NUMBER,
                        flags: EXCEPTION_NONCONTINUABLE,
                        address: host.registers().eip,
                        parameters: [EH_MAGIC.V1, thrown, info],
                    });
                },
            },

            '__CxxLongjmpUnwind@4': cxxLongjmpUnwind,
            __CxxLongjmpUnwind: cxxLongjmpUnwind,

            /**
             * The thrown object a C++ exception's record carries, destroyed by
             * the destructor its throw information names; any other
             * exception carries none, and is left alone.
             */
            __DestructExceptionObject: {
                sig: 'void __DestructExceptionObject(EXCEPTION_RECORD *record)',
                convention: 'cdecl',
                /** @param {number[]} args */
                handler: ([record])=>{
                    const at = wholeAddress(record);
                    if (at === 0 || guest.u32(at + RECORD.CODE) !== EH_EXCEPTION_NUMBER
                        || guest.u32(at + RECORD.PARAMETER_COUNT) !== 3
                        || !knownMagic(guest.u32(at + RECORD.INFORMATION)))
                    {
                        return 0;
                    }
                    return host.run((function*(){
                        yield* destroy(guest.u32(at + RECORD.INFORMATION + 4),
                            guest.u32(at + RECORD.INFORMATION + 8),
                            { thread: host.currentThread() });
                        return 0;
                    })());
                },
            },

            /** A C name in msvcrt.dll. */
            __uncaught_exception: {
                sig: 'bool __uncaught_exception(void)',
                convention: 'cdecl',
                handler: ()=>(inFlight(host.currentThread()) > 0 ? 1 : 0),
            },

            '?set_terminate@@YAP6AXXZP6AXXZ@Z': {
                sig: 'terminate_function set_terminate(terminate_function)',
                convention: 'cdecl',
                /** @param {number[]} args */
                handler: ([handler])=>{
                    const previous = terminateHandler;
                    terminateHandler = handler >>> 0;
                    return previous;
                },
            },

            '?set_unexpected@@YAP6AXXZP6AXXZ@Z': {
                sig: 'unexpected_function set_unexpected(unexpected_function)',
                convention: 'cdecl',
                /** @param {number[]} args */
                handler: ([handler])=>{
                    const previous = unexpectedHandler;
                    unexpectedHandler = handler >>> 0;
                    return previous;
                },
            },

            /**
             * msvcrt.dll exports this one under its C++ name only; the C name
             * is a later runtime's, and an import by it never binds here. A
             * 64-bit build decorates its pointer with an E.
             */
            [guest.pointerSize === 8
                ? '?_set_se_translator@@YAP6AXIPEAU_EXCEPTION_POINTERS@@@ZP6AXI0@Z@Z'
                : '?_set_se_translator@@YAP6AXIPAU_EXCEPTION_POINTERS@@@ZP6AXI0@Z@Z']:
                setTranslator,

            /**
             * The process ends with exit code 3, the runtime's own, and the
             * call never returns.
             */
            abort: {
                sig: 'void abort(void)',
                convention: 'cdecl',
                handler: ()=>{
                    host.abort('abort');
                    return host.park();
                },
            },

            /**
             * A failed assert() in a release-linked program: the runtime's
             * message, then the process ends as abort ends it.
             */
            _assert: {
                sig: 'void _assert(const char *message, const char *file, unsigned line)',
                convention: 'cdecl',
                /** @param {number[]} args */
                handler: ([message, file, line])=>{
                    const text = guest.cstr(message, 1024);
                    host.abort(`Assertion failed: ${text}, file ${
                        guest.cstr(file, 260)}, line ${line >>> 0}`);
                    return host.park();
                },
            },

            '?terminate@@YAXXZ': {
                sig: 'void terminate(void)',
                convention: 'cdecl',
                handler: ()=>terminate('terminate'),
            },
        },
    };
}
