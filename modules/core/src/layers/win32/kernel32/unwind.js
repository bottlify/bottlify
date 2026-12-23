/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { guestFields } from '../../../system/port.js';
import { wholeAddress } from '../common/pointers.js';
import { XMM as XMM_FIRST, callerFrameAt, registersAtEntry } from './routine-frames.js';

/**
 * x64 unwinding: how a 64-bit frame is taken off the stack without running
 * any of its code.
 *
 * A 64-bit thread registers nothing at FS:[0]. What a function does to the
 * stack in its prologue -- the registers it pushes, what it allocates, the
 * frame register it sets -- the compiler writes down once, in the image: a
 * RUNTIME_FUNCTION in the exception directory (`.pdata`) for the function's
 * range of addresses, and an UNWIND_INFO (`.xdata`) holding those steps as
 * codes, in reverse order, with the function's language handler after them.
 * Undoing the codes gives the caller's registers; doing that from the
 * faulting instruction up is how a dispatcher finds every frame and its
 * handler, and how an unwind reaches its target.
 *
 * The layouts and the rules are Microsoft's x64 exception-handling
 * specification: a function with no entry is a leaf, which moved nothing and
 * whose return address is at RSP; inside a prologue only the codes for the
 * instructions already run are undone; inside an epilogue the remaining
 * instructions are simulated, since its codes describe a prologue the
 * epilogue has already half undone, and no handler is called for it.
 */

/** UNWIND_INFO flags, and the handler types RtlVirtualUnwind is asked for. */
export const UNW_FLAG = Object.freeze({ NHANDLER: 0, EHANDLER: 1, UHANDLER: 2, CHAININFO: 4 });

/** The unwind operations. */
const UWOP = Object.freeze({
    PUSH_NONVOL: 0,
    ALLOC_LARGE: 1,
    ALLOC_SMALL: 2,
    SET_FPREG: 3,
    SAVE_NONVOL: 4,
    SAVE_NONVOL_FAR: 5,
    // SAVE_XMM in version 1's first revision; EPILOG in version 2.
    EPILOG: 6,
    SPARE: 7,
    SAVE_XMM128: 8,
    SAVE_XMM128_FAR: 9,
    PUSH_MACHFRAME: 10,
});

/** RUNTIME_FUNCTION: three RVAs, the function's start and end and its unwind data. */
const RUNTIME_FUNCTION_SIZE = 12;

/** RSP's number, as the codes and the encoding name the registers. */
const RSP = 4;
const DIRECTION = 0x400;

/** Chained entries followed at most before the data is taken as damaged. */
const CHAIN_LIMIT = 32;

/**
 * A thread's registers as the unwinder moves them: the sixteen general
 * registers whole, RIP, the flags, and the XMM registers' bytes -- the parts
 * of an x64 CONTEXT an unwind can change.
 *
 * @typedef {Object} UnwindContext
 * @property {bigint[]} gpr     rax..r15, in the encoding's order.
 * @property {number} rip
 * @property {number} eflags
 * @property {Uint8Array} xmm   Sixteen registers of sixteen bytes, shared by a
 *     context's copies: whoever changes one gives its context another array (`setXmm`).
 * @property {number} mxcsr
 */

/**
 * @param {UnwindContext} context
 * @returns {UnwindContext}
 */
export const copyContext = context=>({
    gpr: context.gpr.slice(), rip: context.rip, eflags: context.eflags,
    xmm: context.xmm, mxcsr: context.mxcsr,
});

/**
 * XMM registers of a context changed, from the byte `at` on: a walk copies its
 * context for every frame, and hardly a frame saves one of them.
 *
 * @param {UnwindContext} context @param {number} at @param {Uint8Array} bytes
 */
export const setXmm = (context, at, bytes)=>{
    const xmm = context.xmm.slice();
    xmm.set(bytes, at);
    context.xmm = xmm;
};

/**
 * RSP as an address, whole: a stack is below 4 GiB as the kernel lays them
 * out, and an unwind does not count on it.
 *
 * @param {UnwindContext} context
 */
export const stackOf = context=>Number(BigInt.asUintN(64, context.gpr[RSP]));

/**
 * The function entry found for an address.
 *
 * @typedef {Object} FunctionEntry
 * @property {number} imageBase
 * @property {number} entry      The RUNTIME_FUNCTION's own address.
 * @property {number} begin      Absolute.
 * @property {number} end        Absolute, past the last byte.
 * @property {number} unwindInfo Absolute.
 */

/**
 * What undoing one frame found.
 *
 * @typedef {Object} Unwound
 * @property {number} handler      The language handler, absolute; zero for none.
 * @property {number} handlerData  Where its data begins, past the handler's RVA.
 * @property {number} establisher  The frame's establisher frame.
 */

/**
 * @typedef {Object} UnwindHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(address: number) => { base: number, size: number,
 *     table: { address: number, size: number } | null } | null} imageOf
 *     The image an address lies in and its exception directory, an RVA and a
 *     size; null outside every image.
 * @property {(address: number) => (import('./routine-faults.js').Routine | null)} [routineOf]
 *     The routine of ours an address lies in: guest code with no unwind data of its own.
 * @property {(read: (at: number) => number, address: number) => any} [instructionAt]
 *     The instruction there, decoded.
 */

/**
 * How a routine of the program's that finds a range's entry is called, RCX and
 * RDX given: answers RAX.
 *
 * @typedef {(entry: number, rcx: number, rdx: number) => Generator<any, bigint, any>} Ask
 */
/** Where the thread's stack rests: for a lookup with nothing laid below it. @type {Ask} */
const asked = function*(entry, rcx, rdx){
    return yield { entry, args: [rcx, rdx], wide: true };
};

/**
 * How many slots an operation takes, its own included.
 *
 * @param {number} op @param {number} info @param {number} version
 */
const slotsOf = (op, info, version)=>{
    switch (op)
    {
        case UWOP.ALLOC_LARGE:
            return info === 0 ? 2 : 3;
        case UWOP.SAVE_NONVOL:
        case UWOP.SAVE_XMM128:
            return 2;
        case UWOP.SAVE_NONVOL_FAR:
        case UWOP.SAVE_XMM128_FAR:
        case UWOP.SPARE:
            return 3;
        case UWOP.EPILOG:
            return version >= 2 ? 1 : 2;
        default:
            return 1;
    }
};

/**
 * @param {UnwindHost} host
 */
export function createUnwinder(host){
    const { guest } = host;

    /**
     * Tables a program added for code it made at run time
     * (RtlAddFunctionTable): an array of entries relative to its own base.
     *
     * @type {{ table: number, count: number, base: number }[]}
     */
    const dynamic = [];

    /**
     * Ranges a program describes by a routine it is asked at each lookup
     * (RtlInstallFunctionTableCallback) - how a JIT names the code it
     * makes - and tables it may grow in place (RtlAddGrowableFunctionTable),
     * each entry relative to the range's base.
     *
     * @type {{ id: number, base: number, end: number, callback: number,
     *     context: number }[]}
     */
    const callbacks = [];
    /** @type {Map<number, { table: number, count: number, max: number, base: number,
     *     end: number }>} */
    const growable = new Map();
    let nextGrowable = 0x7f0000;

    /**
     * The entry of a table of `count` sorted RUNTIME_FUNCTIONs at `table`
     * whose range holds `rva`, by bisection.
     *
     * @param {number} table @param {number} count @param {number} rva
     * @returns {number} the entry's address, or zero
     */
    const search = (table, count, rva)=>{
        let low = 0;
        let high = count - 1;
        while (low <= high)
        {
            const middle = (low + high) >>> 1;
            const at = table + middle * RUNTIME_FUNCTION_SIZE;
            if (rva < guest.u32(at))
            {
                high = middle - 1;
            }
            else if (rva >= guest.u32(at + 4))
            {
                low = middle + 1;
            }
            else
            {
                return at;
            }
        }
        return 0;
    };

    /**
     * @param {number} imageBase @param {number} entry
     * @returns {FunctionEntry}
     */
    const entryAt = (imageBase, entry)=>{
        imageBase = wholeAddress(imageBase);
        entry = wholeAddress(entry);
        // RUNTIME_FUNCTION_INDIRECT: a part of a function the linker moved
        // away (a cold block) is described by the function's own entry,
        // whose RVA its UnwindData holds with the low bit set. The system's
        // lookup answers that entry, so a caller reading UNWIND_INFO there
        // never reads it from an odd address.
        const unwindData = guest.u32(entry + 8);
        if ((unwindData & 1) !== 0)
        {
            entry = imageBase + ((unwindData & ~1) >>> 0);
        }
        return {
            imageBase,
            entry,
            begin: imageBase + guest.u32(entry),
            end: imageBase + guest.u32(entry + 4),
            unwindInfo: imageBase + guest.u32(entry + 8),
        };
    };

    /**
     * RtlLookupFunctionEntry: the entry for the function holding `pc`, from
     * its image's exception directory or a table added at run time.
     *
     * @param {number} pc
     * @returns {FunctionEntry | null}
     */
    const lookup = pc=>{
        const at = wholeAddress(pc);
        const image = host.imageOf(at);
        if (image && image.table && image.table.size >= RUNTIME_FUNCTION_SIZE)
        {
            const found = search(image.base + image.table.address,
                Math.floor(image.table.size / RUNTIME_FUNCTION_SIZE), at - image.base >>> 0);
            if (found !== 0)
            {
                return entryAt(image.base, found);
            }
        }
        for (const { table, count, base } of dynamic)
        {
            const found = at >= base ? search(table, count, at - base >>> 0) : 0;
            if (found !== 0)
            {
                return entryAt(base, found);
            }
        }
        for (const { table, count, base, end } of growable.values())
        {
            const found = at >= base && at < end ? search(table, count, at - base >>> 0) : 0;
            if (found !== 0)
            {
                return entryAt(base, found);
            }
        }
        return null;
    };

    /** The callback range holding `pc`, or undefined. @param {number} pc */
    const callbackFor = pc=>callbacks.find(range=>wholeAddress(pc) >= range.base
        && wholeAddress(pc) < range.end);

    /**
     * The lookup a dispatch makes: the tables, then the routine of the
     * callback range holding `pc`, which answers a RUNTIME_FUNCTION relative
     * to the range's base or NULL.
     *
     * @param {number} pc @param {Ask} [ask]
     * @returns {Generator<any, FunctionEntry | null, any>}
     */
    const resolve = function*(pc, ask = asked){
        const found = lookup(pc);
        const range = found ? undefined : callbackFor(pc);
        if (!range)
        {
            return found;
        }
        // RAX whole: the RUNTIME_FUNCTION may lie past 4 GiB with the code.
        const entry = Number(BigInt.asUintN(64,
            yield* ask(range.callback, wholeAddress(pc), range.context)));
        return entry === 0 ? null : entryAt(range.base, entry);
    };

    /**
     * Whether code at `pc` is any image's, or a table added at run time
     * describes it: a frame whose return leads anywhere else is past the
     * last one the program's code made.
     *
     * @param {number} pc
     */
    const known = pc=>host.imageOf(wholeAddress(pc)) !== null || lookup(pc) !== null
        || callbackFor(pc) !== undefined;

    /** A register holding a stack address, whole. @param {UnwindContext} context @param {number} index */
    const addressIn = (context, index)=>Number(BigInt.asUintN(64, context.gpr[index]));

    /**
     * The return a frame ends in: RIP from the stack, the stack past it.
     *
     * @param {UnwindContext} context
     */
    const returnFrom = context=>{
        const rsp = stackOf(context);
        context.rip = Number(guest.u64(rsp));
        context.gpr[RSP] = BigInt(rsp + 8);
    };

    /**
     * Whether the instructions at `pc` are the rest of an epilogue: `add rsp, n` or
     * `lea rsp, [frame register + n]` at most once, pops of non-volatile registers, then a
     * return or a jump out of the function, all the specification allows. If so `context` is
     * left as it is once they have run; the code is read to its end first.
     *
     * @param {FunctionEntry} fn @param {number} pc @param {UnwindContext} context
     * @param {number} frameRegister
     * @returns {boolean}
     */
    const epilogue = (fn, pc, context, frameRegister)=>{
        const code = guestFields(guest, wholeAddress(pc), 48);
        let at = 0;
        /** @param {number} offset */
        const s8 = offset=>code.getInt8(offset);
        /** @param {number} offset */
        const s32 = offset=>code.getInt32(offset, true);
        /** @param {number} offset */
        const byte = offset=>offset < code.byteLength ? code.getUint8(offset) : -1;
        const wide = (byte(at) & 0xf8) === 0x48;
        /** The register the stack pointer is made from, and what is added to it. */
        let base = RSP;
        let displacement = 0;
        if (wide && byte(at + 1) === 0x83 && byte(at + 2) === 0xc4)
        {
            displacement = s8(at + 3);
            at += 4;
        }
        else if (wide && byte(at + 1) === 0x81 && byte(at + 2) === 0xc4)
        {
            displacement = s32(at + 3);
            at += 7;
        }
        else if (wide && (byte(at) & 4) === 0 && byte(at + 1) === 0x8d
            && (byte(at + 2) & 0x38) === 0x20 && (byte(at + 2) & 0xc0) !== 0xc0)
        {
            // lea rsp, [base + displacement]: only through the frame register.
            const modrm = byte(at + 2);
            base = (modrm & 7) | ((byte(at) & 1) << 3);
            const mod = modrm >> 6;
            if (frameRegister === 0 || base !== frameRegister || (modrm & 7) === 4)
            {
                return false;
            }
            displacement = mod === 1 ? s8(at + 3) : mod === 2 ? s32(at + 3) : 0;
            at += 3 + (mod === 1 ? 1 : mod === 2 ? 4 : 0);
        }
        const pops = at;
        let popped = 0;
        for (;; popped++)
        {
            const rex = (byte(at) & 0xf0) === 0x40 ? byte(at) : 0;
            const op = byte(at + (rex ? 1 : 0));
            if (op < 0x58 || op > 0x5f || (rex & 0x0e) !== 0)
            {
                break;
            }
            at += rex ? 2 : 1;
        }
        const op = byte(at);
        const rexOp = (byte(at) & 0xf0) === 0x40 ? byte(at + 1) : -1;
        const target = (/** @type {number} */ length, /** @type {number} */ distance)=>
            pc + at + length + distance;
        const outside = (/** @type {number} */ address)=>address < fn.begin || address >= fn.end;
        const ends = op === 0xc3
            || op === 0xc2
            || op === 0xf3 && byte(at + 1) === 0xc3
            || op === 0xe9 && outside(target(5, s32(at + 1)))
            || op === 0xeb && outside(target(2, s8(at + 1)))
            // jmp [rip + n], or through a register: a tail call.
            || op === 0xff && (byte(at + 1) === 0x25 || (byte(at + 1) & 0xf8) === 0xe0)
            || rexOp === 0xff && (byte(at + 2) === 0x25 || (byte(at + 2) & 0xf8) === 0xe0);
        if (!ends)
        {
            return false;
        }
        context.gpr[RSP] = BigInt(addressIn(context, base) + displacement);
        for (at = pops; popped > 0; popped--)
        {
            const rex = (byte(at) & 0xf0) === 0x40 ? byte(at) : 0;
            const rsp = stackOf(context);
            context.gpr[(byte(at + (rex ? 1 : 0)) - 0x58) | ((rex & 1) << 3)] = guest.u64(rsp);
            context.gpr[RSP] = BigInt(rsp + 8);
            at += rex ? 2 : 1;
        }
        returnFrom(context);
        return true;
    };

    /**
     * RtlVirtualUnwind: undoes the frame of `fn` that `context` stands in at
     * `pc`, leaving the caller's registers in it.
     *
     * @param {number} type  Which handler is wanted: UNW_FLAG.EHANDLER, UHANDLER, or NHANDLER.
     * @param {FunctionEntry} fn
     * @param {number} pc
     * @param {UnwindContext} context
     * @returns {Unwound}
     */
    const virtualUnwind = (type, fn, pc, context)=>{
        const header = (/** @type {number} */ info)=>{
            const at = wholeAddress(info);
            const first = guest.u8(at);
            const frame = guest.u8(at + 3);
            return {
                version: first & 7, flags: first >> 3, prolog: guest.u8(at + 1),
                count: guest.u8(at + 2), frameRegister: frame & 15, frameOffset: frame >> 4,
            };
        };
        let info = fn.unwindInfo;
        let head = header(info);
        const at = wholeAddress(pc);
        const inPrologue = at >= fn.begin && at - fn.begin < head.prolog;
        let prologOffset = inPrologue ? at - fn.begin : Infinity;
        let establisher = stackOf(context);

        if (!inPrologue)
        {
            if (head.frameRegister !== 0)
            {
                establisher = addressIn(context, head.frameRegister) - head.frameOffset * 16;
            }
            if (epilogue(fn, at, context, head.frameRegister))
            {
                return { handler: 0, handlerData: 0, establisher };
            }
        }

        let machineFrame = false;
        for (let chained = 0; ; chained++)
        {
            const codes = guestFields(guest, wholeAddress(info) + 4, head.count * 2 + 8);
            const slot = (/** @type {number} */ index)=>codes.getUint16(index * 2, true);
            const far = (/** @type {number} */ index)=>(slot(index) | slot(index + 1) << 16) >>> 0;
            let setsFrame = false;
            for (let index = 0; head.frameRegister !== 0 && index < head.count; index++)
            {
                const item = slot(index);
                if ((item >> 8 & 15) === UWOP.SET_FPREG && (item & 255) <= prologOffset)
                {
                    setsFrame = true;
                    break;
                }
            }
            // Saves are addressed from the frame base: the frame register's
            // value less its offset once it is set, RSP before that.
            const frame = setsFrame
                ? addressIn(context, head.frameRegister) - head.frameOffset * 16
                : stackOf(context);
            for (let index = 0; index < head.count;)
            {
                const item = slot(index);
                const offset = item & 255;
                const op = item >> 8 & 15;
                const opInfo = item >> 12;
                const size = slotsOf(op, opInfo, head.version);
                if (offset > prologOffset)
                {
                    index += size;
                    continue;
                }
                const rsp = stackOf(context);
                switch (op)
                {
                    case UWOP.PUSH_NONVOL:
                        context.gpr[opInfo] = guest.u64(rsp);
                        context.gpr[RSP] = BigInt(rsp + 8);
                        break;
                    case UWOP.ALLOC_LARGE:
                        context.gpr[RSP] = BigInt(rsp + (opInfo === 0 ? slot(index + 1) * 8
                            : far(index + 1)));
                        break;
                    case UWOP.ALLOC_SMALL:
                        context.gpr[RSP] = BigInt(rsp + opInfo * 8 + 8);
                        break;
                    case UWOP.SET_FPREG:
                        establisher = addressIn(context, head.frameRegister)
                            - head.frameOffset * 16;
                        context.gpr[RSP] = BigInt(establisher);
                        break;
                    case UWOP.SAVE_NONVOL:
                        context.gpr[opInfo] = guest.u64(frame + slot(index + 1) * 8);
                        break;
                    case UWOP.SAVE_NONVOL_FAR:
                        context.gpr[opInfo] = guest.u64(frame + far(index + 1));
                        break;
                    case UWOP.SAVE_XMM128:
                        setXmm(context, opInfo * 16,
                            guest.snapshot(frame + slot(index + 1) * 16, 16));
                        break;
                    case UWOP.SAVE_XMM128_FAR:
                        setXmm(context, opInfo * 16,
                            guest.snapshot(frame + far(index + 1), 16));
                        break;
                    case UWOP.PUSH_MACHFRAME:
                    {
                    // An interrupt's frame: RIP, CS, EFLAGS, RSP, SS, after an
                    // error code when the info says one was pushed.
                        const base = rsp + (opInfo === 1 ? 8 : 0);
                        context.rip = Number(guest.u64(base));
                        context.eflags = Number(BigInt.asUintN(32, guest.u64(base + 16)));
                        context.gpr[RSP] = guest.u64(base + 24);
                        machineFrame = true;
                        break;
                    }
                    default:
                    // EPILOG and SPARE describe nothing a prologue did.
                        break;
                }
                index += size;
            }
            if ((head.flags & UNW_FLAG.CHAININFO) === 0 || chained >= CHAIN_LIMIT)
            {
                break;
            }
            // The rest is the primary entry's, whose prologue has run in full.
            fn = entryAt(fn.imageBase, info + 4 + (head.count + 1 & ~1) * 2);
            info = fn.unwindInfo;
            head = header(info);
            prologOffset = Infinity;
        }

        let handler = 0;
        let handlerData = 0;
        if (!inPrologue && (head.flags & type) !== 0 && type !== UNW_FLAG.NHANDLER)
        {
            const handlerAt = info + 4 + (head.count + 1 & ~1) * 2;
            handler = fn.imageBase + guest.u32(handlerAt);
            handlerData = handlerAt + 4;
        }
        if (!machineFrame)
        {
            returnFrom(context);
        }
        return { handler, handlerData, establisher };
    };

    /**
     * One frame off a leaf -- a function with no entry, which moved nothing.
     *
     * @param {UnwindContext} context
     */
    const unwindLeaf = context=>returnFrom(context);

    /**
     * The registers as a routine of ours was entered with them, RSP at its return address, from
     * where its bytes say it has them (`routine-frames.js`).
     *
     * @param {UnwindContext} context @param {number} [args]  its arguments, for those that
     *     came in registers to be back too
     * @returns {boolean}  false, the context as it was, where `rip` is in none, or what it did
     *     with a register is not known
     */
    const enterRoutine = (context, args = 0)=>{
        const pc = wholeAddress(context.rip);
        const routine = host.routineOf?.(pc) ?? null;
        const { instructionAt } = host;
        const found = routine && instructionAt ? callerFrameAt(
            at=>instructionAt(address=>guest.u8(address), at), routine, pc, { args }) : null;
        if (found === null)
        {
            return false;
        }
        const rsp = stackOf(context);
        context.gpr = registersAtEntry(found, context.gpr, rsp, at=>guest.u64(at), BigInt);
        for (const { reg, at } of found.kept)
        {
            if (reg >= XMM_FIRST && at !== undefined)
            {
                const words = new DataView(context.xmm.buffer, context.xmm.byteOffset);
                const place = (reg - XMM_FIRST) * 16;
                words.setBigUint64(place, guest.u64(rsp + at), true);
                words.setBigUint64(place + 8, guest.u64(rsp + at + 8), true);
            }
        }
        // A copy downwards is stopped with the direction set, which its caller never has.
        context.eflags &= ~DIRECTION;
        return true;
    };

    /**
     * One frame off a routine of ours, which has no entry in a table and need not be a leaf.
     *
     * @param {UnwindContext} context
     * @returns {boolean}  as `enterRoutine`
     */
    const unwindRoutine = context=>{
        const entered = enterRoutine(context);
        if (entered)
        {
            returnFrom(context);
        }
        return entered;
    };

    return {
        lookup,
        resolve,
        /**
         * Whether a lookup of `pc` waits on a program's callback.
         *
         * @param {number} pc
         */
        asksCallback: pc=>callbackFor(pc) !== undefined,
        /**
         * The base of the image an address lies in, zero outside every image.
         *
         * @param {number} pc
         */
        imageBase: pc=>host.imageOf(wholeAddress(pc))?.base ?? 0,
        virtualUnwind,
        unwindLeaf,
        unwindRoutine,
        enterRoutine,
        /** @param {number} pc */
        routineOf: pc=>host.routineOf?.(wholeAddress(pc)) ?? null,
        known,

        /**
         * A function entry built from its RUNTIME_FUNCTION pointer, for
         * RtlVirtualUnwind, which is handed the entry rather than the address.
         *
         * @param {number} imageBase @param {number} entry
         */
        entryAt: (imageBase, entry)=>entryAt(imageBase, entry),

        /**
         * RtlAddFunctionTable: entries for code made at run time.
         *
         * @param {number} table @param {number} count @param {number} base
         */
        add(table, count, base){
            if (count === 0 || dynamic.some(added=>added.table === wholeAddress(table)))
            {
                return false;
            }
            dynamic.push({ table: wholeAddress(table), count: count >>> 0,
                base: wholeAddress(base) });
            return true;
        },

        /**
         * RtlDeleteFunctionTable: a table RtlAddFunctionTable added, or a
         * callback range by its identifier.
         *
         * @param {number} table
         */
        remove(table){
            const at = dynamic.findIndex(added=>added.table === wholeAddress(table));
            if (at >= 0)
            {
                dynamic.splice(at, 1);
                return true;
            }
            const range = callbacks.findIndex(added=>added.id === wholeAddress(table));
            if (range >= 0)
            {
                callbacks.splice(range, 1);
                return true;
            }
            return false;
        },

        /**
         * RtlInstallFunctionTableCallback: the identifier's low two bits must
         * both be set - which keeps it apart from a table's address - and the
         * range must hold something.
         *
         * @param {number} id @param {number} base @param {number} length
         * @param {number} callback @param {number} context
         */
        install(id, base, length, callback, context){
            if ((id & 3) !== 3 || length === 0 || callback === 0
                || callbacks.some(added=>added.id === wholeAddress(id)))
            {
                return false;
            }
            callbacks.push({ id: wholeAddress(id), base: wholeAddress(base),
                end: wholeAddress(base) + (length >>> 0), callback: wholeAddress(callback),
                context: wholeAddress(context) });
            return true;
        },

        /**
         * RtlAddGrowableFunctionTable: `count` of the `max` entries at `table`
         * are in use, for the code from `base` to `end`; answers its handle.
         *
         * @param {number} table @param {number} count @param {number} max
         * @param {number} base @param {number} end
         */
        addGrowable(table, count, max, base, end){
            const handle = nextGrowable;
            nextGrowable += 0x10;
            growable.set(handle, { table: wholeAddress(table), count: Math.min(count, max) >>> 0,
                max: max >>> 0, base: wholeAddress(base), end: wholeAddress(end) });
            return handle;
        },

        /** RtlGrowFunctionTable. @param {number} handle @param {number} count */
        grow(handle, count){
            const held = growable.get(handle >>> 0);
            if (held && count >>> 0 >= held.count && count >>> 0 <= held.max)
            {
                held.count = count >>> 0;
            }
        },

        /** RtlDeleteGrowableFunctionTable. @param {number} handle */
        deleteGrowable: handle=>void growable.delete(handle >>> 0),
    };
}
