/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Memory access in translated code: the page-flag test before every load
 * and store, the precise fault it leads to, the `stale` exit after a store
 * into a page that holds translated code, and the undo log a differential
 * build records before every store.
 *
 * Every access goes through the wasm memory's own bounds check as well; the
 * page test is what makes a fault precise (a wasm trap unwinds the function
 * and the registers held in locals with it), what makes a store into
 * translated code visible, and what will carry the memory layer's
 * protections. The test is a shift, a halfword load and a branch per access,
 * or per window of accesses (see the groups below).
 */

import { CRT_EFFECTS } from '../helpers.js';
import { registerLocal, shiftCountMask } from './width.js';
import { Body, EMPTY, ValType } from '../wasm/encoder.js';
import { DF } from '../decode/table.js';
import { flagsWritten } from '../decode/flag-word.js';
import { isX87Opcode } from '../decode/decoder.js';
import { Mechanism, NULL_RANGE, Tables, WIDEST, spaceBits, wrappedAddress }
    from '../runtime/layout.js';

export { wrappedAddress };
import { PageFlag, STORE_FLAGS, shutTo } from '../runtime/pages.js';
import { FRAME_CHECK, FRAME_CLOSED, FRAME_ENTRY_BITS, FRAME_OUT, FRAME_SEAM, FRAME_TRIMMED }
    from '@bottlify/cellar';
import { I32, I64 } from './flags.js';
import { Exit, Local, STATE_PARAMS, regionMark } from './region.js';
import { BlockEdges, RESET, WINDOW } from './edges.js';
import { guestOf } from '../region.js';
import { atWorkspaceEnd, closeTables, doublesOver, f64Table, i32Table, lastingI32Table, listOf,
    openTables, optionalTables, u8Table, wordTable } from './workspace.js';
import {
    atTables, codeRangesAt, deltaType, fixedAt, intoRange, mmuAt, offsetPast,
    pageFlagsAt, helperMemory, staleSpanAt,
} from './bases.js';

/** @typedef {import('./workspace.js').Words} Words */
/** @typedef {import('./region.js').RegionEmitter} E */

/**
 * The vector of an untranslated exit that goes back to the host rather than
 * through the epilogue's hash probe (`transfer` probes only a bare
 * untranslated code).
 */
export const HELD = 1;

/**
 * The vector of an untranslated exit a region compiled for the wide precision
 * controls (`wide`) takes when it finds single precision set: back to the
 * host, which runs the instruction and has the runtime translate with the
 * rounding from then on.
 */
export const PRECISION = 2;

/**
 * The vector of an untranslated exit before a call the region would have made
 * as the operation it is (`crt.js`) and leaves to be made as it was: back to
 * the host, which runs the call. Through the hash it would find the call's own
 * block, were that an entry, and leave again for ever - so a block beginning at
 * such a call had no entry, and code a call returns to that begins `call
 * _ftol2_sse` (a float's result made an integer) ran interpreted on every return.
 */
export const MADE = 5;

/**
 * The vector of an untranslated exit before an instruction whose rare case the
 * region leaves to the interpreter - a jump or a call at 64 bits whose target
 * lies past 4 GiB, a quadword made a float under a rounding control other than
 * nearest: back to the host, which runs the instruction. Bare, the exit made a
 * block that begins with such an instruction no entry (through the hash it
 * would find itself), and every import thunk of a 64-bit program, `jmp
 * [rip+slot]`, ran interpreted.
 */
export const RARE = 6;

/** Frame assumptions are used only by the one-memory layouts. */
export const STACK_FRAME_MISS = 7;
/**
 * Below `FAR`, as every vector but a far exit's: at 0x107 a space read it as a far
 * exit to its block 0xff, and a region's RIP went there.
 */
export const FIXED_FRAME_MISS = 8;

/**
 * The vector of an untranslated exit to a target in another 4 GiB block of a
 * space (`spaceLayout`), the instruction done - a return, a jump or a
 * call from the image's code into the system's below 4 GiB, or back: `FAR`
 * plus the target's high half, which the region's RIP (its low half, the
 * block's high one) cannot say: the last vector, so any of an untranslated
 * exit from `FAR` on is one. The runtime puts it back into RIP, and the host
 * enters the other block's runtime there.
 */
export const FAR = 9;

/**
 * Whether an instruction that only reads is left untested, its address wrapped
 * into RAM (`wrapIntoRam`): not under `precise`, nor `checkReads`, where a page
 * the program cannot read faults.
 *
 * @param {{ precise?: boolean, checkReads?: boolean }} context
 */
export function readsWrapped(context){
    return context.precise !== true && context.checkReads !== true;
}

/**
 * Wraps the address in the i32 local `addr` into RAM for a read left
 * untested, as `wrappedAddress` says: with RAM a power of two, one `and`; with
 * any other size, an address inside RAM is left as it is and one past RAM
 * taken into its top, without a branch. Both read RAM where the access would
 * have raised #GP. A RAM of 1.5 or 3 GB tested every read before (the
 * access's page flags loaded and tested, an exit for the fault): a load was 46
 * bytes of wasm. The long-mode emitter wraps its reads the same way.
 *
 * A growing layout (`ramFloor`) wraps by the mask in its `wrap` word, the RAM
 * the memory holds now less one: one load more than the constant `and`, and
 * every executor finds the memory's growth at its next read.
 *
 * @param {import('./region.js').RegionEmitter['b']} b
 * @param {{ ramSize: number, wrap?: number }} layout
 * @param {number} [addr]  the local, the 32-bit emitter's `Local.addr` unless given
 */
function wrapIntoRam(b, layout, addr = Local.addr){
    const { ramSize } = layout;
    if (layout.wrap !== undefined)
    {
        b.localGet(addr);
        wrapMask(b, layout);
        b.op(I32.and).localSet(addr);
        return;
    }
    if ((ramSize & ramSize - 1) === 0)
    {
        b.localGet(addr).i32const(ramSize - 1).op(I32.and).localSet(addr);
        return;
    }
    const below = 2 ** Math.floor(Math.log2(ramSize));
    b.localGet(addr);
    b.localGet(addr).i32const(below - 1).op(I32.and).i32const(ramSize - below | 0).op(I32.add);
    b.localGet(addr).i32const(ramSize | 0).op(I32.ltU);
    b.select().localSet(addr);
}

/**
 * Pushes whether `width` bytes at the address in `addr` are not all in what the space's run
 * (`flatLayout`) holds now (`runTop`) past its first 64 KiB, which no program has: one compare,
 * a sum past either end being larger than all between. The word is read at the function's
 * entry: it only rises, and one gone stale leaves the access to the interpreter. In long mode
 * the whole address is compared (`windowAddress`), or `addr` where that is all of it.
 *
 * @param {E} e @param {number} width @param {number} [at]  the address's local, one of rsp's
 *     type or `addr`
 */
export function pastRun(e, width, at = e.width.bits === 64 ? windowLocal(e) : Local.addr){
    const { b } = e;
    if (e.width.bits === 64)
    {
        b.localGet(at);
        if (at === Local.addr)
        {
            b.op(I64.extendU);
        }
        b.i64const(NULL_RANGE).op(I64.sub);
        b.localGet(e.lazyLocal(ValType.i64, 'runTop'));
        if (width > WIDEST)
        {
            b.i64const(width - WIDEST).op(I64.sub);
        }
        b.op(I64.geU);
        return;
    }
    b.localGet(at).i32const(NULL_RANGE).op(I32.sub);
    b.localGet(e.lazyLocal(ValType.i32, 'runTop'));
    if (width > WIDEST)
    {
        b.i32const(width - WIDEST).op(I32.sub);
    }
    b.op(I32.geU);
}

/**
 * The growing layout's wrap mask (`wrapIntoRam`) on the stack: its word, an
 * absolute address every executor's code reads alike.
 *
 * @param {import('./region.js').RegionEmitter['b']} b
 * @param {{ wrap?: number }} layout
 */
export function wrapMask(b, layout){
    b.i32const(0).loadAt('i32', /** @type {number} */ (layout.wrap));
}

/**
 * The RAM a static reach may count on being inside the memory: a growing
 * layout's floor, the whole RAM otherwise.
 *
 * @param {{ ramSize: number, ramFloor?: number }} layout
 */
export const ramAlways = layout=>layout.ramFloor ?? layout.ramSize;

/**
 * The memarg of an access to the guest's RAM at the i32 address on the stack
 * (`offset` past it): RAM's place in the memory, and `guest`, which the body
 * takes through the frame table (`Body.framed`).
 *
 * @param {E} e @param {number} [offset]
 */
export const ram = (e, offset = 0)=>ramAt(e.layout.ramBase + offset);

/** One record for them all, which the body reads before the next is asked for. */
const MEMARG = { guest: true, offset: 0 };

/** A guest access's memarg at a wasm offset already counting RAM's place (`ram`). @param {number} offset */
export function ramAt(offset){
    MEMARG.offset = offset;
    return MEMARG;
}

/**
 * Whether the current instruction's access goes untested, its address wrapped
 * into RAM. Outside `precise` an instruction that only reads is not tested: the
 * one page flag a read can find is INACCESSIBLE, which only the pages past RAM
 * carry, so its address is wrapped into RAM instead (`wrapIntoRam`), in place of
 * a shift, a load and a branch. A read past the end of guest memory then reads
 * RAM where it raised #GP -- in long mode one past the 4 GiB window too, as a
 * 32-bit address wraps at 4 GiB.
 *
 * @param {E} e @param {boolean} store
 */
export function wrapsRead(e, store){
    return !store && readsWrapped(e.context) && readsOnly(e.current);
}

/**
 * The flags of the page whose index is on the stack, as `type` loads them:
 * on an arm64 host the table's address joined to the index by `or` where its
 * low 20 bits are clear, which an arm64 `orr` takes as an immediate where an
 * offset that large is a constant moved into a register and an add; as the
 * load's offset otherwise, which an x86-64 load takes into its address for
 * nothing (V8 14.6: a store's test 6 instructions with the `or`, 5 without).
 *
 * @param {E} e @param {number | import('../wasm/encoder.js').Placed} table
 * @param {'i32_8u' | 'i32_16u'} type
 */
function loadFlags(e, table, type){
    const { b } = e;
    // A placed table's real address is not known as the code is made.
    if (typeof table === 'number' && (table & 0xfffff) === 0
        && e.context.features?.armHost === true)
    {
        return b.i32const(table | 0).op(I32.or).loadAt(type, 0);
    }
    return b.loadAt(type, table);
}

/**
 * With the address of a `size`-byte access in `addr`: reads the page flags
 * of its first and its last byte into `pflags` and leaves with #GP, before
 * the instruction, when either page is inaccessible.
 *
 * The common case is one test: the flags of the access's page and of the
 * next one, read as a halfword (the last byte lies in one of the two),
 * against INACCESSIBLE -- and for `store` against HAS_CODE and WATCH too
 * (`STORE_FLAGS`), the store's code note and its mark of a watched page made
 * here rather than in a second test in `noteStore`. The bits stand in every
 * byte of the mask, which tests a halfword's two all the same and is one an
 * arm64 `tst` holds in the instruction.
 * Only when a flag is up are the last byte's own flags read, so an access
 * beside an unmapped page or a code page is neither a fault nor a note
 * unless it reaches it.
 *
 * In long mode (`window`, the whole address in `t64`, `windowAddress`) the
 * address's high half is joined to that test: an access past the 4 GiB
 * window finds a flag up, and the test under it faults. One that starts
 * inside the window and ends past it starts on the window's last page, which
 * no RAM reaches (`longLayout`), so its own flags fault it.
 *
 * @param {E} e @param {number} size
 * @param {{ store?: boolean, window?: boolean, whole?: boolean }} [options]
 *     `store` when the access is only written
 *     and its `noteStore` follows with no exit between; `window` for long mode's
 *     address (`windowAddress`); `whole` where, in a space, `addr` is the low half
 *     of the address just put in `whole` (`Body.space`), as `window` implies
 */
export function checkAccess(e, size, options = NO_OPTIONS){
    const { store = false, window = false } = options;
    const { b } = e;
    const stack = e.stackNext;
    const fixed = e.fixedNext;
    const asks = e.asks !== null && e.asksNext;
    e.stackNext = false;
    e.asksNext = false;
    e.fixedNext = -1;
    /** Where the address is held (`pageIndex`): a fixed one is its own page's. */
    const whole = e.space !== null && fixed >= 0 ? fixed : options.whole ?? window;
    // Each access its own delta: its group's (`planned`), the stack's or its fixed
    // frame's, never one an earlier access of the instruction armed.
    unarm(e);
    if (planned(e, size, store))
    {
        // The group's test covered the window too.
        armKnown(e, stack, fixed, size);
        return;
    }
    armKnown(e, stack, fixed, size);
    if (wrapsRead(e, store))
    {
        if (window && !(e.frames === null && e.layout.runBase !== undefined))
        {
            windowTest(e, size);
        }
        if (e.layout.runBase !== undefined && e.frames === null)
        {
            // Nothing of the run is away, and past it lies memory of others': the null
            // pointer's range and all outside the run leave, by one compare. A loose
            // stack's read is tested no more than a pop or a push of it is.
            if ((!stack || e.context.looseStacks !== true)
                && !(fixed >= NULL_RANGE && e.reaches(fixed + size)))
            {
                const asked = asks ? armAsked(e) : -1;
                pastRun(e, size, window || whole === true ? undefined : Local.addr);
                e.openAccessGuard('flagged', EMPTY);
                asked < 0 ? faultHere(e)
                    : askOrFault(e, size, asked, { far: window || whole === true, tested: false });
                e.close();
            }
        }
        else if (e.frames === null || e.layout.wrap !== undefined)
        {
            // Under the frame table an address past the RAM maps to the null frame
            // (`closeFramesPastRam`): nothing to wrap. A growing memory still wraps.
            wrapIntoRam(b, e.layout);
        }
        if (e.frames !== null && e.frames.armed < 0)
        {
            takeFrameEntry(e, size, true, whole);
        }
        return;
    }
    const asked = asks ? armAsked(e) : -1;
    const table = pageFlagsAt(e.layout);
    const noting = store && size <= 16;
    const bits = e.context.shut | (noting ? STORE_FLAGS : 0)
        | (e.context.watchWrites ? PageFlag.WATCH : 0);
    pageIndex(e, 0, whole);
    loadFlags(e, table, size > 1 ? 'i32_16u' : 'i32_8u')
        .localTee(Local.pflags).i32const(size > 1 ? bits * 0x01010101 | 0 : bits).op(I32.and);
    if (window)
    {
        beyond(e);
        b.op(I32.or);
    }
    e.openAccessGuard('flagged', EMPTY);
    if (window)
    {
        beyond(e);
        e.openGuard('beyond', EMPTY);
        faultHere(e);
        e.close();
    }
    if (size > 1)
    {
        pageIndex(e, 0, whole);
        b.loadAt('i32_8u', table);
        pageIndex(e, size - 1, whole);
        b.loadAt('i32_8u', table).op(I32.or).localSet(Local.pflags);
    }
    b.localGet(Local.pflags).i32const(asked < 0 ? e.context.shut
        : shutTo(e.context.given, false)).op(I32.and);
    e.openGuard('inaccessible', EMPTY);
    asked < 0 ? faultHere(e) : notHere(e);
    e.close();
    if (asked >= 0)
    {
        askOrFault(e, size, asked, { far: false, tested: true });
    }
    if (e.context.watchWrites)
    {
        // Both flags together are a persistent watch. Leave before even the first
        // byte so the host can take both snapshots around one interpreter step.
        const armed = PageFlag.WATCH | PageFlag.WRITTEN;
        b.localGet(Local.pflags).i32const(armed).op(I32.and).i32const(armed).op(I32.eq);
        e.openGuard('watch', EMPTY);
        e.exitBefore(e.current.eip, Exit.WATCH);
        e.close();
    }
    if (noting)
    {
        b.localGet(Local.pflags).i32const(STORE_FLAGS).op(I32.and);
        e.openGuard('maybeCode', EMPTY);
        noteCodeStore(e, size);
        e.close();
        e.noted = e.current;
    }
    e.close();
    if (e.frames !== null && e.frames.armed < 0)
    {
        // The pages' flags passed: the frame's entry, its seam looked at (`takeFrameEntry`).
        takeFrameEntry(e, size, false, whole);
    }
}

/** `checkAccess` with no options. */
const NO_OPTIONS = Object.freeze({});

/**
 * Arms the delta the code knows for an access: the stack's, or a fixed address's frame's.
 * @param {E} e @param {boolean} stack @param {number} fixed @param {number} size
 */
function armKnown(e, stack, fixed, size){
    if (stack)
    {
        armStack(e);
    }
    else if (fixed >= 0)
    {
        armFixed(e, fixed, size);
    }
}

/**
 * The exit of an access of `size` bytes that leaves: bytes past a page's end are held, for the
 * interpreter to make or fault byte by byte; an access inside one page faults.
 *
 * @param {E} e @param {number} size
 */
function pushFaultOf(e, size){
    const { b } = e;
    if (!e.framesClosed)
    {
        // A closed page may lie beside the bytes: the interpreter makes the access, or faults it.
        b.i32const(Exit.UNTRANSLATED | HELD << 8);
        return;
    }
    if (size === 1)
    {
        b.i32const(Exit.FAULT | 13 << 8);
        return;
    }
    b.i32const(Exit.UNTRANSLATED | HELD << 8).i32const(Exit.FAULT | 13 << 8);
    crossesPage(e, size);
    b.select();
}

/**
 * The frame's entry for an access of `size` bytes at `addr`, loaded once and armed
 * for it (`roadmap/mmu.md`): bits down, the delta itself. A frame paged out faults;
 * CHECK sends a read to its pages' flags (`testPages`); SEAM sends an access across
 * the frame's end to the interpreter, held, before the instruction as a fault leaves.
 *
 * @param {E} e @param {number} size @param {boolean} testPages
 * @param {boolean | number} whole  where the address is held (`pageIndex`)
 */
function takeFrameEntry(e, size, testPages, whole){
    const { b } = e;
    const frames = /** @type {NonNullable<E['frames']>} */ (e.frames);
    const entry = e.lazyLocal(deltaType(e.layout), 'frameEntry');
    frameSlot(e, whole);
    loadEntry(e).localTee(entry);
    entryLow(e).i32const(FRAME_CHECK | FRAME_SEAM).op(I32.and);
    e.openAccessGuard('frameBits', EMPTY);
    settleEntry(e, size, entry, whole, testPages ? 'test' : 'tested');
    e.openGuard('frameExit', EMPTY);
    const eip = e.current.eip;
    e.blockRetired--;
    e.charge();
    b.i32const(guestOf(eip)).localSet(Local.eip);
    e.exitWithKind(Exit.FAULT, 0, e.flagsLiveAt(eip), pushFaultOf, size);
    e.blockRetired++;
    e.close();
    e.close();
    // Either way its delta now: a memory64's, the address's high half added.
    addHigh(e, entry, whole);
    frames.armed = entry;
}

/**
 * Pushes whether `width` bytes at `addr` run past the end of its 64 KiB frame: its offset
 * in the frame as the top half, against the last that fits (no mask to write).
 *
 * @param {E} e @param {number} width
 */
function crossesFrame(e, width){
    e.b.localGet(Local.addr).i32const(16).op(I32.shl).i32const((0x10000 - width) << 16)
        .op(I32.gtU);
}

/**
 * Pushes whether `width` bytes at `addr`, 4096 at most, run past the end of its page
 * (`crossesFrame`).
 *
 * @param {E} e @param {number} width
 */
function crossesPage(e, width){
    e.b.localGet(Local.addr).i32const(20).op(I32.shl).i32const((0x1000 - width) << 20)
        .op(I32.gtU);
}

/**
 * The entry at the table's slot on the stack, loaded: a dword, a memory64's 8 bytes whole
 * (Cellar's frame-table: never by halves).
 *
 * @param {E} e
 */
export function loadEntry(e){
    return e.b.loadAt(e.layout.entryBytes === 8 ? 'i64' : 'i32',
        /** @type {NonNullable<E['frames']>} */ (e.frames).at);
}

/** The loaded entry on the stack made its low 32 bits, where its bits are. @param {E} e */
function entryLow(e){
    return e.layout.entryBytes === 8 ? e.b.op(I64.wrap) : e.b;
}

/** Pushes the low 32 bits of the entry in `local`. @param {E} e @param {number} local */
function entryOf(e, local){
    e.b.localGet(local);
    return entryLow(e);
}

/** An 8-byte entry's delta: the entry less its bits. */
const DELTA_MASK = BigInt(~FRAME_ENTRY_BITS);
/** An i64's high half, as a mask. */
const HIGH_HALF = -(1n << 32n);

/**
 * The entry in `local` less its bits: the delta an access adds to its address - a
 * memory64's of the whole address, its high half still to add (`addHigh`).
 *
 * @param {E} e @param {number} local
 */
function maskEntry(e, local){
    if (e.layout.entryBytes === 8)
    {
        e.b.localGet(local).i64const(DELTA_MASK).op(I64.and).localSet(local);
        return;
    }
    e.b.localGet(local).i32const(~FRAME_ENTRY_BITS).op(I32.and).localSet(local);
}

/**
 * Adds a space's address's high half to the i64 on the stack: a fixed one's own, else
 * `whole`'s (`Body.space`); none below 4 GiB, nor at 32 bits.
 *
 * @param {E} e @param {boolean | number} whole
 */
function highHalf(e, whole){
    const { b } = e;
    if (!hasHigh(e, whole))
    {
        return;
    }
    if (typeof whole === 'number')
    {
        b.i64const(Math.floor(whole / 2 ** 32) * 2 ** 32).op(I64.add);
        return;
    }
    b.localGet(/** @type {NonNullable<E['space']>} */ (e.space).whole).i64const(HIGH_HALF)
        .op(I64.and).op(I64.add);
}

/**
 * Whether a memory64's delta takes an address's high half (`highHalf`): one of a space
 * past 4 GiB that may lie past it.
 *
 * @param {E} e @param {boolean | number} whole
 */
const hasHigh = (e, whole)=>e.layout.entryBytes === 8 && e.space !== null && !e.space.low
    && (typeof whole !== 'number' || whole >= 2 ** 32);

/**
 * The high half added to the delta in `local` where it takes one (`hasHigh`).
 *
 * @param {E} e @param {number} local @param {boolean | number} whole
 */
function addHigh(e, local, whole){
    if (hasHigh(e, whole))
    {
        e.b.localGet(local);
        highHalf(e, whole);
        e.b.localSet(local);
    }
}

/**
 * Before a store of `size` bytes at `addr`, whose page flags `checkAccess`
 * left in `pflags`: records the old bytes when the module keeps an undo
 * log, and when the page holds translated code notes the address and
 * raises `stale`, which the block turns into a `stale` exit right after the
 * instruction (`emitStaleExit`) and every other exit folds in.
 *
 * @param {E} e @param {number} size
 */
export function noteStore(e, size){
    const { b } = e;
    if (e.context.undo !== undefined)
    {
        b.localGet(Local.addr).i32const(size).call(e.context.undo);
    }
    const plan = e.memPlan;
    if (plan !== null && e.accessUsed[e.at] !== 0)
    {
        // The group's check at its first access tested this store against
        // code, to the granule.
        if (!plan.store)
        {
            throw new Error(`memory plan: ${e.current.op} at ${e.current.eip.toString(16)} stores`);
        }
        return;
    }
    if (e.noted === e.current)
    {
        e.noted = null;
        return;
    }
    // `checkAccess` left both pages' flags in `pflags`, and a store to a page
    // without code -- nearly every store -- goes on with no call.
    b.localGet(Local.pflags);
    if (size > 16)
    {
        // A state save (fsave, fnstenv): its access was checked at the
        // operand's size, so its last page's flags are read here.
        pageIndex(e, size - 1);
        b.loadAt('i32_8u', pageFlagsAt(e.layout)).op(I32.or);
    }
    // The next page's flag too: a wide access's halfword holds it.
    b.i32const(STORE_FLAGS * 0x01010101).op(I32.and);
    e.openGuard('maybeCode', EMPTY);
    noteCodeStore(e, size);
    e.close();
}

/**
 * The granule test of a store and the `stale` note when it hits code.
 *
 * @param {E} e @param {number} size
 */
function noteCodeStore(e, size){
    const { b } = e;
    // To the granule: the page's flag and then its range, for the store's
    // first byte, its last, and one byte in every granule between -- a state
    // save (`fnsave`) spans several.
    b.localGet(Local.addr).widenGuest().call(e.context.codeHit);
    const granule = 1 << Tables.CODE_GRANULE_SHIFT;
    for (let at = granule; at < size - 1; at += granule)
    {
        b.localGet(Local.addr).i32const(at).op(I32.add).widenGuest()
            .call(e.context.codeHit).op(I32.or);
    }
    if (size > 1)
    {
        b.localGet(Local.addr).i32const(size - 1).op(I32.add).widenGuest()
            .call(e.context.codeHit).op(I32.or);
    }
    e.openGuard('code', EMPTY);
    b.i32const(1).localSet(Local.stale);
    // The span grows rather than being overwritten: one instruction stores
    // into code more than once before the exit after it -- a `rep movs` or
    // `rep stos` element after element, page after page; `pushad` across two
    // pages -- and every page each store reached is code to drop.
    const span = staleSpanAt(e.layout);
    if (span !== undefined)
    {
        // A space's span, as quadwords at a place of its own.
        higher64(e, 0, span);
        higher64(e, size, offsetPast(span, 8));
    }
    else
    {
        higher32(e, 0, e.layout.tables + Tables.STALE_LOW);
        higher32(e, size, e.layout.tables + Tables.STALE_END);
    }
    e.close();
    e.staleCheck = true;
}

/**
 * The unsigned maximum of the word at `offset` and a store's end, or for a `size` of 0 its
 * lowest byte complemented, kept there. The value is made twice: no scratch local is free
 * across every store's emission.
 *
 * @param {E} e @param {number} size @param {number} offset
 */
function higher32(e, size, offset){
    const { b } = e;
    atTables(e.context, b);
    staleBound32(b, size);
    atTables(e.context, b).loadAt('i32', offset);
    staleBound32(b, size);
    atTables(e.context, b).loadAt('i32', offset).op(I32.gtU);
    b.select().storeAt('i32', offset);
}

/** @param {Body} b @param {number} size */
const staleBound32 = (b, size)=>(size === 0 ? b.localGet(Local.addr).i32const(-1).op(I32.xor)
    : b.localGet(Local.addr).i32const(size).op(I32.add));

/** `higher32` of a space's quadwords.
 * @param {E} e @param {number} size @param {number | import('../wasm/encoder.js').Placed} at */
function higher64({ b }, size, at){
    const offset = fixedAt(b, at);
    staleBound64(b, size);
    fixedAt(b, at);
    b.loadAt('i64', offset);
    staleBound64(b, size);
    fixedAt(b, at);
    b.loadAt('i64', offset).op(I64.gtU);
    b.select().storeAt('i64', offset);
}

/** @param {Body} b @param {number} size */
const staleBound64 = (b, size)=>(size === 0
    ? b.localGet(Local.addr).widenGuest().i64const(-1n).op(I64.xor)
    : b.localGet(Local.addr).widenGuest().i64const(size).op(I64.add));

/**
 * Adds the helper `codeHit(address) -> 0|1`: whether the byte lies in
 * translated code -- its page flagged, and its 32-byte granule within the
 * page's code range. A store's every flagged page comes here, so here too a
 * watched page is marked written (`PageFlag.WATCH` to `WRITTEN`, as
 * `markWritten` does): in one compare-and-swap on a memory other executors
 * share, a plain store on one only this one writes.
 *
 * @param {import('../wasm/encoder.js').ModuleBuilder} m
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {boolean} [shared]  whether the memory is shared
 * @returns {number} the function index
 */
export function addCodeHitHelper(m, layout, shared = false){
    // A space's address is its i64 one (`Body.widenGuest`).
    const wide = layout.space !== undefined;
    const type = m.type({ params: [wide ? ValType.i64 : ValType.i32], results: [ValType.i32] });
    const b = new Body();
    const locals = [ValType.i32, ValType.i32, ValType.i32];
    b.memory64 = helperMemory(layout, locals, 1);
    const flags = pageFlagsAt(layout);
    const ranges = codeRangesAt(layout);
    // local 1: the page; local 2: the granule; local 3: the page's flags
    if (wide)
    {
        // Inside the table whatever the address, as `pageIndex` keeps it.
        b.localGet(0).i64const(12n).op(I64.shrU).op(I64.wrap).i32const(spacePagesMask(layout))
            .op(I32.and).localSet(1);
    }
    else
    {
        b.localGet(0).i32const(12).op(I32.shrU).localSet(1);
    }
    b.localGet(1).loadAt('i32_8u', flags).localTee(3)
        .i32const(PageFlag.WATCH).op(I32.and);
    b.if(EMPTY);
    /** The flags with the page marked written. */
    const marked = ()=>b.localGet(3).i32const(~PageFlag.WATCH & 0xff).op(I32.and)
        .i32const(PageFlag.WRITTEN).op(I32.or);
    if (shared)
    {
        b.block(EMPTY);
        b.loop(EMPTY);
        b.localGet(1);
        const at = intoRange(b, flags);
        b.localGet(3);
        marked();
        b.atomic('cmpxchg_i32_8', { offset: at }).localTee(2);
        b.localGet(3).op(I32.eq).brIf(1);
        // Changed under it: tried again while still watched.
        b.localGet(2).localTee(3).i32const(PageFlag.WATCH).op(I32.and).op(I32.eqz).brIf(1);
        b.br(0);
        b.end();
        b.end();
    }
    else
    {
        b.localGet(1);
        const at = intoRange(b, flags);
        marked();
        b.storeAt('i32_8', at);
    }
    b.end();
    b.localGet(3).i32const(PageFlag.HAS_CODE).op(I32.and);
    b.op(I32.eqz);
    b.if(EMPTY);
    b.i32const(0).op(0x0f); // return
    b.end();
    b.localGet(0);
    if (wide)
    {
        b.op(I64.wrap);
    }
    b.i32const(Tables.CODE_GRANULE_SHIFT).op(I32.shrU)
        .i32const(0xfff >>> Tables.CODE_GRANULE_SHIFT).op(I32.and).localSet(2);
    b.localGet(2).localGet(1).i32const(1).op(I32.shl).loadAt('i32_8u', ranges)
        .op(I32.geU);
    b.localGet(2).localGet(1).i32const(1).op(I32.shl)
        .loadAt('i32_8u', offsetPast(ranges, 1))
        .op(I32.ltU);
    b.op(I32.and);
    return m.function(type, locals, b);
}

/**
 * Adds the helper `spanHit(lo, hi) -> 0|1`: whether a store to the bytes `lo`
 * to `hi` reaches translated code -- `codeHit` at `lo`, at every 32 bytes past
 * it and at `hi`, so one byte of every granule the bytes lie in.
 *
 * @param {import('../wasm/encoder.js').ModuleBuilder} m @param {number} codeHit
 * @param {boolean} [wide]  a space's past 4 GiB, its addresses i64 (`addCodeHitHelper`)
 * @returns {number} the function index
 */
export function addSpanHitHelper(m, codeHit, wide = false){
    const address = wide ? ValType.i64 : ValType.i32;
    const ops = wide ? I64 : I32;
    const type = m.type({ params: [address, address], results: [ValType.i32] });
    const b = new Body();
    // local 2: the granules past `lo` still to look at, counted rather than
    // compared, so a span that wraps at 4 GiB ends.
    b.localGet(1).localGet(0).op(ops.sub);
    if (wide)
    {
        b.op(I64.wrap);
    }
    b.i32const(5).op(I32.shrU).localSet(2);
    b.loop(EMPTY);
    b.localGet(0).call(codeHit);
    b.if(EMPTY);
    b.i32const(1).op(0x0f); // return
    b.end();
    b.localGet(2);
    b.if(EMPTY);
    b.localGet(0);
    if (wide)
    {
        b.i64const(32n);
    }
    else
    {
        b.i32const(32);
    }
    b.op(ops.add).localSet(0);
    b.localGet(2).i32const(1).op(I32.sub).localSet(2);
    b.br(1);
    b.end();
    b.end();
    b.localGet(1).call(codeHit);
    return m.function(type, [ValType.i32], b);
}

/** In `windowHit`'s `last`: the code that asks reads the frame table, in a process of one run. */
export const BY_TABLE = 4096;

/**
 * Adds the helper `windowHit(address, last, from, to) -> 0|1`, the test of an
 * access group's window once its pages are flagged (`emitGroupChecks`):
 * whether the page of its first byte or of its byte `last` past it is closed to
 * the code that asks (`shutTo`), or a store to its bytes `from` to `to` past it
 * reaches translated code (none when `from` is past `to`). Flat code asks unless
 * `last` has `BY_TABLE`: a window is no longer, and flat code pays no byte for it.
 *
 * @param {import('../wasm/encoder.js').ModuleBuilder} m
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {number} spanHit
 * @returns {number} the function index
 */
export function addWindowHitHelper(m, layout, spanHit){
    const i32 = ValType.i32;
    // A space's address is its i64 one, the offsets past it i32 still.
    const wide = layout.space !== undefined;
    const type = m.type({ params: [wide ? ValType.i64 : i32, i32, i32, i32], results: [i32] });
    const b = new Body();
    // Over a run, what closes a page to the caller is a local.
    /** @type {number[]} */
    const locals = layout.runBase === undefined ? [] : [i32];
    b.memory64 = helperMemory(layout, locals, 4);
    const flags = pageFlagsAt(layout);
    /** The address and `offset`, the local of one past it, added. @param {number} [offset] */
    const past = offset=>{
        b.localGet(0);
        if (offset !== undefined)
        {
            b.localGet(offset);
            if (wide)
            {
                b.op(I64.extendU);
            }
            b.op(wide ? I64.add : I32.add);
        }
    };
    /** The page of the address past it by the local `offset`. @param {number} [offset] */
    const page = offset=>{
        past(offset);
        if (wide)
        {
            b.i64const(12n).op(I64.shrU).op(I64.wrap).i32const(spacePagesMask(layout)).op(I32.and);
        }
        else
        {
            b.i32const(12).op(I32.shrU);
        }
    };
    page();
    b.loadAt('i32_8u', flags);
    if (layout.runBase !== undefined)
    {
        b.localGet(1).i32const(BY_TABLE).op(I32.and);
        b.if(EMPTY);
        b.i32const(shutTo(layout, false)).localSet(4);
        b.localGet(1).i32const(BY_TABLE).op(I32.xor).localSet(1);
        b.else();
        b.i32const(shutTo(layout, true)).localSet(4);
        b.end();
    }
    page(1);
    b.loadAt('i32_8u', flags);
    b.op(I32.or);
    if (layout.runBase !== undefined)
    {
        b.localGet(4);
    }
    else
    {
        b.i32const(shutTo(layout, false));
    }
    b.op(I32.and);
    b.if(EMPTY);
    b.i32const(1).op(0x0f); // return
    b.end();
    b.localGet(2).localGet(3).op(I32.gtS);
    b.if(EMPTY);
    b.i32const(0).op(0x0f); // return
    b.end();
    past(2);
    past(3);
    b.call(spanHit);
    return m.function(type, locals, b);
}

/**
 * Adds the helper `frameEntry(address, last, entry) -> delta`: the frame entry, which has
 * CHECK, without its bits, and its low bit up where the bytes from the address to `last` past
 * it may not take it: the frame out, trimmed or not mapped; over its end with SEAM; or, where
 * `last` is given as its complement, the page of either end closed.
 *
 * @param {import('../wasm/encoder.js').ModuleBuilder} m
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @returns {number} the function index
 */
export function addFrameEntryHelper(m, layout){
    const { i32, i64 } = ValType;
    const wide = layout.space !== undefined;
    const long = layout.entryBytes === 8;
    const entry = long ? i64 : i32;
    const b = new Body();
    /** The entry's low half, and whether the bytes may not take it. */
    const [low, leaves] = [3, 4];
    const locals = [i32, i32];
    b.memory64 = helperMemory(layout, locals, 3);
    const flags = pageFlagsAt(layout);
    /** @param {boolean} end */
    const pageOf = end=>{
        b.localGet(0);
        if (end)
        {
            b.localGet(1);
            wide ? b.op(I64.extendU).op(I64.add) : b.op(I32.add);
        }
        if (wide)
        {
            b.i64const(12n).op(I64.shrU).op(I64.wrap).i32const(spacePagesMask(layout)).op(I32.and);
        }
        else
        {
            b.i32const(12).op(I32.shrU);
        }
        b.loadAt('i32_8u', flags);
    };
    b.localGet(2);
    long && b.op(I64.wrap);
    b.localTee(low).i32const(FRAME_CHECK | FRAME_CLOSED | FRAME_OUT | FRAME_TRIMMED).op(I32.and)
        .i32const(FRAME_CHECK | FRAME_CLOSED).op(I32.ne).localSet(leaves);
    b.localGet(1).i32const(0).op(I32.ltS);
    b.if(EMPTY);
    b.localGet(1).i32const(-1).op(I32.xor).localSet(1);
    pageOf(false);
    pageOf(true);
    b.op(I32.or).i32const(shutTo(layout, false)).op(I32.and).localGet(leaves).op(I32.or)
        .localSet(leaves);
    b.end();
    // Over the frame's end, against SEAM moved to the compare's bit.
    b.localGet(0);
    wide && b.op(I64.wrap);
    b.i32const(0xffff).op(I32.and).localGet(1).op(I32.add).i32const(0xffff).op(I32.gtU)
        .localGet(low).i32const(Math.log2(FRAME_SEAM)).op(I32.shrU).op(I32.and)
        .localGet(leaves).op(I32.or).localSet(leaves);
    b.localGet(2);
    long ? b.i64const(DELTA_MASK).op(I64.and).localGet(leaves).op(I64.extendU).op(I64.or)
        : b.i32const(~FRAME_ENTRY_BITS).op(I32.and).localGet(leaves).op(I32.or);
    return m.function(m.type({ params: [wide ? i64 : i32, i32, entry], results: [entry] }),
        locals, b);
}

/**
 * The first instruction of a single block that crosses to the other side
 * of a seam. An access straddling it needs both frames even on its own.
 * @param {Group} group @param {number} boundary
 */
export function seamStop(group, boundary){
    const { members, head } = group;
    const below = members[head + 2] < boundary;
    for (let n = head; n >= 0; n = members[n])
    {
        const off = members[n + 2];
        if (off < boundary && off + Math.abs(members[n + 3]) > boundary)
        {
            break;
        }
        if ((off < boundary) !== below && members[n + 1] > 0)
        {
            return members[n + 1];
        }
    }
    return -1;
}

// --- the region's access groups ---

// A clean window covers up to 4096 bytes. Otherwise the interpreter
// starts at its first instruction so faults and code writes stay precise.

// A branch can inherit the check along a path with no host call.
// Other entries check the part they reach from their own register values.

/** Instructions that reach the stack beside their memory operand. */
const STACK_TOO = new Set(['push', 'pop', 'call', 'enter', 'leave', 'pushf', 'popf',
    'pushad', 'popad', 'ret', 'iret']);
/** Integer operations whose memory destination is read and written. */
const INT_RW = new Set([
    'add', 'sub', 'adc', 'sbb', 'and', 'or', 'xor', 'inc', 'dec', 'not', 'neg',
    'shl', 'shr', 'sar', 'rol', 'ror', 'rcl', 'rcr', 'shld', 'shrd',
]);
/** Integer operations whose memory source is read. */
const INT_READ = new Set([
    'mov', 'movzx', 'movsx', 'movsxd', 'add', 'sub', 'adc', 'sbb', 'and', 'or', 'xor', 'cmp',
    'test', 'imul', 'bsf', 'bsr', 'cvttss2si', 'cvtss2si', 'cvttsd2si', 'cvtsd2si',
]);
/** Integer operations that write their first operand and no other register. */
const INT_WRITE_DST = new Set([
    ...INT_RW, 'mov', 'movzx', 'movsx', 'movsxd', 'imul', 'bsf', 'bsr', 'bswap',
    'cvttss2si', 'cvtss2si', 'cvttsd2si', 'cvtsd2si', 'movmskps', 'movmskpd', 'pmovmskb',
]);
/** Integer operations that write no register. */
const INT_PURE = new Set(['cmp', 'test', 'nop', 'bt']);
const X87_LOAD = new Set([
    'fld', 'fild', 'fadd', 'fsub', 'fsubr', 'fmul', 'fdiv', 'fdivr', 'fcom', 'fcomp',
    'fiadd', 'fisub', 'fisubr', 'fimul', 'fidiv', 'fidivr', 'ficom', 'ficomp', 'fldcw',
]);
const X87_STORE = new Set(['fst', 'fstp', 'fist', 'fistp', 'fisttp', 'fnstcw', 'fnstsw']);
const SSE_STORE = new Set([
    'movaps', 'movups', 'movapd', 'movupd', 'movdqa', 'movdqu', 'movss', 'movsd',
    'movlps', 'movlpd', 'movhps', 'movhpd', 'movq', 'movd', 'movntps', 'movntpd', 'movntdq',
]);
/** The string instructions by the pointers they move. */
const STRING_POINTERS = new Map([
    ['movs', [6, 7]], ['cmps', [6, 7]], ['lods', [6]], ['stos', [7]], ['scas', [7]],
]);
/**
 * The accesses each string instruction makes through its pointers, in the
 * order the emitter makes them: `[register, store]`.
 *
 * @type {Map<string, [number, boolean][]>}
 */
const STRING_ACCESSES = new Map([
    ['movs', [[6, false], [7, true]]], ['cmps', [[6, false], [7, false]]], ['lods', [[6, false]]],
    ['stos', [[7, true]]], ['scas', [[7, false]]],
]);
/** What `leave` reads: the saved ebp the frame pointer points at. */
const SAVED_EBP = /** @type {import('../decode/decoder.js').Operand} */ ({
    kind: 'mem', size: 4, base: 5, index: -1, scale: 1, disp: 0, segment: 3, addressSize: 32,
});
/** Long mode's: the saved rbp. */
const SAVED_RBP = /** @type {import('../decode/decoder.js').Operand} */ ({
    ...SAVED_EBP, size: 8, addressSize: 64,
});

/**
 * @typedef {{ base: number, index: number, scale: number, db: number, di: number,
 *     first: number, members: number[], head: number, tail: number, stores: boolean,
 *     lo: number, width: number, origin?: Group,
 *     readsAlone?: boolean }} Group
 *     Members link path offsets to instructions. Entry tests use the delta
 *     of their origin and readsAlone windows need no page flags.
 * @typedef {{ checks: Group[], access: true | null, size: number, store: boolean,
 *     group: Group | null, loose?: boolean, stream?: Stream | null }} Planned
 *     Only accesses to one group or stream can take its frame delta.
 *     Loose reads still need wrapping.
 * @typedef {{ blocks: Map<number, Planned>[], entry: Group[][], inherit: number[],
 *     skips: (Set<number> | undefined)[] }} RegionPlan
 *     Each block inherits windows from one parent. Skips are other branches
 *     whose windows also cover the entry.
 * @typedef {{ first: Words, ways: Words }} Ways
 *     each block's ways in: block s's are `ways[first[s]]` up to `ways[first[s + 1]]`
 * @typedef {{ sym: Int32Array, delta: Float64Array, next: { n: number },
 *     isym?: Int32Array, iscale?: Int32Array, cuts?: Range[] }} Values
 *     what each register holds: a value the planner cannot see into (`sym`),
 *     moved by a known amount (`delta`); in a long-mode loop's plan also
 *     another such value times a scale (`isym`, -1 for none, `iscale`), and
 *     the points where a dword write cut a value to its low half (`cuts`)
 */

// Name the decoded operand so its displacement keeps all its bits. A second
// access is always a push of the same width after reading the operand.
const STACK = 1;
const SAVED = 2;
const OPERAND = 3;
const STORE = 64;
const PUSH_AFTER = 128;

/** @param {number} descriptor */
const accessCount = descriptor=>descriptor === 0 ? 0 : descriptor & PUSH_AFTER ? 2 : 1;

/**
 * The single access a group can take, or zero. The low bits name an operand
 * or one of the two implicit sources.
 * @param {import('../decode/decoder.js').Instruction} ins @param {4 | 8} [word]
 */
function accessOf(ins, word = 4){
    const { op, operands } = ins;
    const dst = operands[0];
    if (ins.prefixes.operand && (op === 'call' || op === 'ret' || op === 'leave'))
    {
        return 0;
    }
    if (op === 'call' && (dst.kind === 'rel' || dst.kind === 'reg'))
    {
        return STACK | STORE;
    }
    if (op === 'ret')
    {
        return STACK;
    }
    if (op === 'leave')
    {
        return SAVED;
    }
    if (op === 'push' && ins.size === word
        && (dst.kind === 'imm' || dst.kind === 'reg' && dst.size === word))
    {
        return STACK | STORE;
    }
    if (op === 'pop' && dst.kind === 'reg' && dst.size === word)
    {
        return STACK;
    }
    let at = -1;
    for (let k = 0; k < operands.length; k++)
    {
        if (operands[k].kind === 'mem')
        {
            if (at >= 0)
            {
                return 0;
            }
            at = k;
        }
    }
    if (at < 0)
    {
        return 0;
    }
    const source = OPERAND + at;
    const mem = operands[at];
    if (mem.addressSize === (word === 8 ? 32 : 16) || mem.segment === 4 || mem.segment === 5
        || ins.prefixes.rep
        || ins.prefixes.repne || ins.prefixes.lock)
    {
        return 0;
    }
    if (isX87Opcode(ins.opcode))
    {
        return X87_LOAD.has(op) ? source
            : X87_STORE.has(op) ? source | STORE : 0;
    }
    if (operands.some(isXmm) && !operands.some(isMm))
    {
        return at > 0 ? source
            : SSE_STORE.has(op) ? source | STORE : 0;
    }
    if (operands.some(isVectorOrSegment))
    {
        return 0;
    }
    if (at === 0)
    {
        if ((op === 'shl' || op === 'shr' || op === 'sar') && operands[1].kind === 'imm'
            && (/** @type {number} */ (operands[1].value) & shiftCountMask(ins.size)) === 0)
        {
            // A shift by a constant zero is no instruction at all to the emitter.
            return 0;
        }
        if (op === 'mov' || op.startsWith('set'))
        {
            return source | STORE;
        }
        return INT_RW.has(op) ? source | STORE
            : op === 'cmp' || op === 'test' ? source : 0;
    }
    return at === 1 && (INT_READ.has(op) || op.startsWith('cmov'))
        ? source : 0;
}

/**
 * A push or call through memory reads the operand and has a separate
 * check for the stack store. A read-modify-write needs the store test.
 *
 * @param {import('../decode/decoder.js').Instruction} ins
 */
export function readsOnly(ins){
    const descriptor = accessOf(ins);
    if (descriptor !== 0 && !(descriptor & STORE))
    {
        return true;
    }
    const { op, operands } = ins;
    return (op === 'jmp' || op === 'call' || op === 'push') && operands[0]?.kind === 'mem';
}

/** @param {import('../decode/decoder.js').Instruction} ins @param {4 | 8} [word] */
function groupAccessesOf(ins, word = 4){
    const { op, operands, prefixes } = ins;
    if (!ins.memory && !STACK_OPS.has(op))
    {
        return 0;
    }
    const dst = operands[0];
    if ((op === 'push' || op === 'call' || op === 'jmp') && dst?.kind === 'mem'
        && dst.size === word && !prefixes.operand && dst.addressSize !== (word === 8 ? 32 : 16)
        && dst.segment !== 4 && dst.segment !== 5)
    {
        return op === 'jmp' ? OPERAND : OPERAND | PUSH_AFTER;
    }
    return accessOf(ins, word);
}

/** The operations that reach the stack with no memory operand. */
const STACK_OPS = new Set(['push', 'pop', 'call', 'ret', 'leave']);

/**
 * The implicit stack slot and saved frame pointer have no decoded operand.
 * @param {import('../decode/decoder.js').Instruction} ins @param {number} descriptor
 * @param {number} word @param {number} k
 */
function operandOf(ins, descriptor, word, k){
    const source = descriptor & (STORE - 1);
    return k > 0 || source === STACK ? null : source === SAVED
        ? (word === 8 ? SAVED_RBP : SAVED_EBP) : ins.operands[source - OPERAND];
}

/** Place of one access, consumed before the next. */
const PLACE = { base: 0, index: 0, scale: 0, store: false, size: 0, disp: 0 };

/**
 * @param {import('../decode/decoder.js').Instruction} ins @param {number} descriptor
 * @param {number} word @param {number} k @param {number} codeBase
 */
function placeOf(ins, descriptor, word, k, codeBase){
    const operand = operandOf(ins, descriptor, word, k);
    PLACE.base = operand === null ? 4 : operand.base ?? -1;
    PLACE.index = operand?.index ?? -1;
    PLACE.scale = PLACE.index < 0 ? 1 : operand?.scale ?? 1;
    PLACE.store = k > 0 || (descriptor & STORE) !== 0;
    PLACE.size = operand?.size ?? word;
    PLACE.disp = operand === null ? (PLACE.store ? -word : 0)
        : smallOf((operand.disp ?? 0) + (operand.rip ? codeBase : 0));
    return PLACE;
}

/**
 * One descriptor per instruction for the region and its loops. The caller
 * keeps this workspace scope open until both functions have been emitted.
 * @param {import('../region.js').Block[]} blocks @param {boolean} long
 * @param {Uint8Array} [known]  a loop's slice for its checked copy
 */
export function describeAccesses(blocks, long, known){
    const startOf = i32Table(blocks.length + 1);
    let longest = 0;
    for (let s = 0; s < blocks.length; s++)
    {
        const length = blocks[s].instructions.length;
        startOf[s + 1] = startOf[s] + length;
        longest = Math.max(longest, length);
    }
    const descriptors = known ?? u8Table(startOf[blocks.length]);
    if (known === undefined)
    {
        const word = long ? 8 : 4;
        for (let s = 0; s < blocks.length; s++)
        {
            const { instructions } = blocks[s];
            for (let i = 0; i < instructions.length; i++)
            {
                descriptors[startOf[s] + i] = groupAccessesOf(instructions[i], word);
            }
        }
    }
    return { startOf, descriptors, longest };
}

/**
 * An entry from outside the parent's path checks the windows it inherits.
 * @param {import('../region.js').Block[]} blocks  in address order
 * @param {{ entry?: number, heads?: Set<number>,
 *     returns?: Map<number, number[]>, reach?: boolean, masked?: boolean,
 *     long?: boolean, readsTested?: boolean, codeBase?: number,
 *     edges?: BlockEdges, sources?: ReturnType<typeof describeAccesses> }} [options]
 *     Heads start new windows. Masked reads are grouped where one costs a test (`readsTested`).
 * @returns {RegionPlan}
 */
export function planRegion(blocks, options = {}){
    openTables();
    try
    {
        // The seam probe needs an owned answer after this scope closes.
        /** @type {number[][]} */
        const members = [];
        const plan = planInTables(blocks, options, members);
        return plan ? plan.snapshot(blocks, members) : {
            blocks: blocks.map(()=>new Map()), entry: blocks.map(()=>[]),
            inherit: blocks.map(()=>-1), skips: [],
        };
    }
    finally
    {
        closeTables();
    }
}

// One slot per instruction. Two checks can only start together on a
// memory push or call, which never takes a single group's frame delta.
const CHECKS = 3, WRITE = 4, LOOSE = 8, DELTA = 16, SIZE = 5, GROUP = 12;
const DROPPED = 1, STORED = 2, FIRST = 4, JOIN = 3;
// During the entry walk the high half names the child covering this store.
const MEMBER = 0xffff, CHILD = 16;

// Each window has an address form, a width and a list of disjoint stores.
// The displacement and the contributions of the two registers need doubles.
const FORM = 0, WIDTH = 1, ORIGIN = 2, NEXT = 3, SPAN = 4, LOCAL = 5;
const LOW = 3, DB = 4, DI = 5, WORDS = 8;
const READS_ONLY = 1 << 14;
const ROWS = 32;

/** One cursor per plan. A lookahead for a stack run reads the table
 * directly and leaves the current instruction selected. */
export class AccessSlots {
    /** @param {Int32Array} slots */
    constructor(slots){
        this.slots = slots;
        this.slot = 0;
        this.start = 0;
        /** @type {Stream[] | undefined} */
        this.streams = undefined;
    }

    /** @param {number} i */
    hasChecks(i){
        return !!(this.slots[this.start + i] & CHECKS);
    }

    /** @param {number} i */
    select(i){
        this.slot = this.slots[this.start + i];
        return this.slot ? this : null;
    }

    get access(){
        return this.size ? true : null;
    }

    get size(){
        return this.slot >> SIZE & 127;
    }

    get store(){
        return !!(this.slot & WRITE);
    }

    get loose(){
        return !!(this.slot & LOOSE);
    }
}

/** A translation cannot move a table already in use. Add chunks as
 * windows appear, including those reached through more than one entry. */
export class WindowPlan extends AccessSlots {
    /** @param {Int32Array} startOf */
    constructor(startOf){
        super(i32Table(startOf[startOf.length - 1]));
        this.startOf = startOf;
        this.entry = i32Table(startOf.length - 1);
        this.inherit = wordTable(this.entry.length, -1);
        this.skip = wordTable(this.entry.length);
        this.skips = wordTable(0);
        this.count = 0;
        /** @type {Int32Array[]} */
        this.rows = [];
        /** @type {Float64Array[]} */
        this.offsets = [];
        /** @type {Float64Array[]} */
        this.spans = [];
        /** Entry windows start with zero register deltas. Only original
         * groups need these columns. @type {Float64Array[]} */
        this.deltas = [];
        this.spanCount = 0;
        /** @type {Int32Array | undefined} */
        this.coverage = undefined;
    }

    /** The checked loop copy has a single block numbered zero.
     * @param {number} block */
    begin(block){
        this.start = this.startOf.length === 2 ? 0 : this.startOf[block];
    }

    /** The two functions share the checks but number their locals separately. */
    resetLocals(){
        for (let id = 1; id <= this.count; id++)
        {
            this.set(id, LOCAL, 0);
        }
    }

    /** @param {number} id @param {number} field */
    get(id, field){
        return this.rows[id >>> 5][(id & 31) * WORDS + field];
    }

    /** @param {number} id @param {number} field @param {number} value */
    set(id, field, value){
        this.rows[id >>> 5][(id & 31) * WORDS + field] = value;
    }

    /** @param {number} id @param {number} field */
    offset(id, field){
        if (field === LOW)
        {
            return this.offsets[id >>> 5][(id & 31) * (WORDS / 2) + LOW];
        }
        return this.deltas[id >>> 5]?.[(id & 31) * 2 + field - DB] ?? 0;
    }

    /** @param {number} base @param {number} index @param {number} scale
     * @param {number} db @param {number} di @param {number} off @param {number} origin */
    add(base, index, scale, db, di, off, origin){
        const id = ++this.count;
        if (id >>> 5 === this.rows.length)
        {
            const words = lastingI32Table(ROWS * WORDS).fill(0);
            this.rows.push(words);
            this.offsets.push(doublesOver(words));
        }
        const form = (base + 1) | (index + 1) << 5 | scale << 10;
        this.set(id, FORM, form | (origin ? this.get(origin, FORM) & READS_ONLY : 0));
        this.set(id, ORIGIN, origin || id);
        const row = this.offsets[id >>> 5];
        const at = (id & 31) * (WORDS / 2);
        row[at + LOW] = off;
        if (db !== 0 || di !== 0)
        {
            const chunk = id >>> 5;
            if (!this.deltas[chunk])
            {
                const words = lastingI32Table(ROWS * 4).fill(0);
                this.deltas[chunk] = doublesOver(words);
            }
            this.deltas[chunk][(id & 31) * 2] = db;
            this.deltas[chunk][(id & 31) * 2 + 1] = di;
        }
        return id;
    }

    /** @param {number} id @param {number} off @param {number} size @param {boolean} store */
    include(id, off, size, store){
        const lo = this.offset(id, LOW);
        const hi = Math.max(lo + this.get(id, WIDTH), off + size);
        this.offsets[id >>> 5][(id & 31) * (WORDS / 2) + LOW] = Math.min(lo, off);
        this.set(id, WIDTH, hi - Math.min(lo, off));
        if (store)
        {
            this.addStore(id, off, off + size);
        }
    }

    /** @param {number} span @param {number} field */
    span(span, field){
        return this.spans[span >>> 5][(span & 31) * 3 + field];
    }

    /** A negative link borrows a child's store list with a change of
     * base. Consecutive pushes collapse to a single interval.
     * @param {number} id @param {number} low @param {number} high @param {number} [child] */
    addStore(id, low, high, child = 0){
        const head = this.get(id, SPAN);
        if (child > 0 && !this.span(child, 2))
        {
            high = low + this.span(child, 1);
            low += this.span(child, 0);
            child = 0;
        }
        if (!child && head > 0 && low <= this.span(head, 1) && high >= this.span(head, 0))
        {
            const row = this.spans[head >>> 5];
            const at = (head & 31) * 3;
            row[at] = Math.min(row[at], low);
            row[at + 1] = Math.max(row[at + 1], high);
            return;
        }
        if (head || child)
        {
            this.coverage ??= lastingI32Table(4096 / 32);
        }
        const span = ++this.spanCount;
        if (span >>> 5 === this.spans.length)
        {
            const words = lastingI32Table(6 * ROWS);
            this.spans.push(doublesOver(words));
        }
        const row = this.spans[span >>> 5];
        const at = (span & 31) * 3;
        row[at] = low;
        row[at + 1] = child || high;
        row[at + 2] = head;
        this.set(id, SPAN, child ? -span : span);
    }

    /** A window covers at most one page's worth of bytes. One bitmap
     * gives all entries their exact union in address order.
     * @param {Int32Array} bits @param {number} head @param {number} shift */
    cover(bits, head, shift){
        while (head)
        {
            const span = Math.abs(head);
            const low = shift + this.span(span, 0);
            const high = this.span(span, 1);
            if (head < 0)
            {
                this.cover(bits, high, low);
            }
            else
            {
                for (let i = low; i < shift + high; i++)
                {
                    bits[i >>> 5] |= 1 << (i & 31);
                }
            }
            head = this.span(span, 2);
        }
    }

    /** @param {number} t @param {number} p */
    takes(t, p){
        for (let at = this.skip[t]; at; at = this.skips[at + 1])
        {
            if (this.skips[at] === p)
            {
                return true;
            }
        }
        return false;
    }

    /** @param {number} t */
    registers(t){
        let mask = 0;
        for (let id = this.entry[t]; id; id = this.get(id, NEXT))
        {
            const form = this.get(id, FORM);
            const base = (form & 31) - 1;
            const index = (form >> 5 & 31) - 1;
            mask |= (base >= 0 ? 1 << base : 0) | (index >= 0 ? 1 << index : 0);
        }
        return mask;
    }

    /**
     * Whether a window goes unlooked at with loose stacks: one off esp. A block's entry window
     * is off the register that carried esp to it, which holds anything where the block is
     * entered otherwise: that one is looked at.
     *
     * @param {number} id
     */
    looseStack(id){
        return (this.get(id, FORM) & 1023) === 5
            && (this.get(this.get(id, ORIGIN), FORM) & 1023) === 5;
    }

    /** Only the standalone planner returns records. It reads the same
     * slots and links as the emitter, before giving the tables back.
     * @param {import('../region.js').Block[]} blocks @param {number[][]} members
     * @returns {RegionPlan} */
    snapshot(blocks, members){
        /** @type {Group[]} */
        const groups = [];
        for (let id = 1; id <= this.count; id++)
        {
            const form = this.get(id, FORM);
            const origin = this.get(id, ORIGIN);
            const list = members[id];
            groups[id] = { base: (form & 31) - 1, index: (form >> 5 & 31) - 1,
                scale: form >> 10 & 15, lo: this.offset(id, LOW), width: this.get(id, WIDTH),
                db: this.offset(id, DB), di: this.offset(id, DI), stores: !!this.get(id, SPAN),
                readsAlone: !!(form & READS_ONLY), origin: groups[origin],
                members: list, head: 0, tail: list.length - 4, first: list[1] };
        }
        /** @type {Map<number, Planned>[]} */
        const plans = [];
        /** @type {Group[][]} */
        const entry = [];
        /** @type {Set<number>[]} */
        const skips = [];
        for (let t = 0; t < blocks.length; t++)
        {
            const plan = new Map();
            plans.push(plan);
            for (let i = 0; i < blocks[t].instructions.length; i++)
            {
                const slot = this.slots[this.startOf[t] + i];
                if (!slot)
                {
                    continue;
                }
                const id = slot >>> GROUP;
                const size = slot >> SIZE & 127;
                const checks = [];
                for (let k = 0; k < (slot & CHECKS); k++)
                {
                    checks.push(groups[k ? this.get(id, NEXT) : id]);
                }
                plan.set(i, { checks, size, access: size ? true : null, store: !!(slot & WRITE),
                    group: slot & DELTA ? groups[id] : null, loose: !!(slot & LOOSE) });
            }
            const tests = [];
            for (let id = this.entry[t]; id; id = this.get(id, NEXT))
            {
                tests.push(groups[id]);
            }
            entry.push(tests);
            for (let at = this.skip[t]; at; at = this.skips[at + 1])
            {
                (skips[t] ??= new Set()).add(this.skips[at]);
            }
        }
        return { blocks: plans, entry, inherit: listOf(this.inherit, blocks.length), skips };
    }
}

/** @param {number[][]} members @param {number} id @param {number} n
 * @param {number} off @param {number} size @param {boolean} store */
function remember(members, id, n, off, size, store){
    const list = members[id] ??= [];
    if (list.length)
    {
        list[list.length - 4] = list.length;
    }
    list.push(-1, n, off, store ? size : -size);
}

/** @param {import('../region.js').Block[]} blocks
 * @param {NonNullable<Parameters<typeof planRegion>[1]>} options
 * @param {number[][]} [members] */
export function planInTables(blocks, options, members){
    return optionalTables(()=>{
        const { startOf, descriptors } = options.sources
            ?? describeAccesses(blocks, !!options.long);
        const plan = new WindowPlan(startOf);
        openTables();
        try
        {
            buildPlan(blocks, options, plan, descriptors, members);
            return plan;
        }
        finally
        {
            closeTables();
        }
    });
}

// An open address remembers its first access until another joins it.
// Popping the path restores the hash bindings visible to the next sibling.
const BASE_SYM = 0, INDEX_SYM = 1, BLOCK = 2, PREVIOUS = 3, ADDRESS = 4, KEPT = 5;
const AT = 6, LENGTH = 7, FIELDS = 14;
const START = 4, BASE_DELTA = 5, INDEX_DELTA = 6;

/** The planner's rows before it has a region. */
/** @type {Int32Array} */
const NO_ROWS = new Int32Array(0);
const NO_TREE = { child: NO_ROWS, sibling: NO_ROWS, depth: NO_ROWS, first: NO_ROWS,
    least: NO_ROWS, save: NO_ROWS };
/** @type {Uint8Array} */
const NO_BYTES = new Uint8Array(0);
/** @type {Float64Array} */
const NO_DOUBLES = new Float64Array(0);

/** The planner's walks, which share what `buildPlan` sets: made once, as a closure made for
 * each region was garbage each left. */
function newPlanner(){
    /** @type {import('../region.js').Block[]} */
    let blocks = [];
    /** @type {WindowPlan} */
    let plan;
    let descriptors = NO_BYTES;
    /** @type {number[][] | undefined} */
    let members;
    let masked = false;
    let long = false;
    let readsTested = false;
    let codeBase = 0;
    /** @type {4 | 8} */
    let word = 4;
    let regs = 0;
    /** @type {Ways | null} */
    let into = null;
    let startOf = NO_ROWS, slots = NO_ROWS, sym = NO_ROWS, buckets = NO_ROWS;
    /** @type {Words} */
    let inherit = NO_ROWS;
    /** By block: the tree the walk goes down. @type {Record<'child' | 'sibling' | 'depth'
     *     | 'first' | 'least' | 'save', Words>} */
    let { child, sibling, depth, first, least, save } = NO_TREE;
    /** @type {Words} */
    let extra = NO_ROWS;
    let forks = 0;
    let delta = NO_DOUBLES;
    /** @type {Values} */
    let values;
    /** @type {Int32Array[]} */
    const scratch = [];
    /** @type {Float64Array[]} */
    const offsets = [];
    let open = 0;
    // Alias rows live only down the current path. A split can still
    // extend a window opened above it through the old base.
    let aliases = NO_DOUBLES;
    let used = 0;
    // The block whose entry is planned, the first value its registers start with, and the
    // last window it was given.
    let s = 0;
    let initial = 0;
    let tail = 0;
    /** @param {number} g @param {number} field */
    const get = (g, field)=>scratch[g >>> 5][(g & 31) * FIELDS + field];
    /** @param {number} g @param {number} field @param {number} value */
    const set = (g, field, value)=>{
        scratch[g >>> 5][(g & 31) * FIELDS + field] = value;
    };
    /** @param {number} base @param {number} index @param {number} scale */
    const hash = (base, index, scale)=>(base * 31 + index * 7 + scale) & (buckets.length - 1);
    /** @param {number} base @param {number} index @param {number} scale */
    const find = (base, index, scale)=>{
        for (let g = buckets[hash(base, index, scale)]; g; g = get(g, PREVIOUS))
        {
            if (get(g, BASE_SYM) === base && get(g, INDEX_SYM) === index
                && (get(g, ADDRESS) >> 10 & 15) === scale)
            {
                return g;
            }
        }
        return 0;
    };
    /** @param {number} t */
    const split = t=>{
        for (let r = 1; r < regs; r++)
        {
            for (let q = 0; q < r; q++)
            {
                if (values.sym[q] === values.sym[r])
                {
                    if (used === aliases.length)
                    {
                        const more = f64Table(Math.max(32, used * 2));
                        more.set(aliases);
                        aliases = more;
                    }
                    const own = values.next.n++;
                    aliases[used++] = own;
                    aliases[used++] = values.sym[r];
                    aliases[used++] = values.delta[r];
                    aliases[used++] = depth[t];
                    values.sym[r] = own;
                    values.delta[r] = 0;
                    break;
                }
            }
        }
    };
    /** @param {number} row */
    const preserve = row=>{
        sym.set(values.sym, row * regs);
        delta.set(values.delta, row * regs);
    };
    /** @param {number} row */
    const restore = row=>{
        for (let r = 0; r < regs; r++)
        {
            values.sym[r] = sym[row * regs + r];
            values.delta[r] = delta[row * regs + r];
        }
    };
    // Wrapped reads without a frame lookup may wait for a store
    // indefinitely. Their slots form a chain until the group qualifies.
    /** @param {number} g @param {number} id */
    const bind = (g, id)=>{
        let at = get(g, AT);
        while (at)
        {
            const next = at < 0 ? 0 : slots[at - 1];
            const slot = id ? id << JOIN | (next ? 0 : FIRST)
                | (get(g, LENGTH) > 0 ? STORED : 0) : 0;
            if (at < 0)
            {
                extra[~at] = slot;
            }
            else
            {
                slots[at - 1] = slot;
            }
            at = next;
        }
        if (members)
        {
            if (id)
            {
                members[id] = members[-g];
            }
            delete members[-g];
        }
    };
    /** @param {number} openRow */
    const pop = openRow=>{
        if (!get(openRow, KEPT))
        {
            bind(openRow, 0);
        }
        const bucket = hash(get(openRow, BASE_SYM), get(openRow, INDEX_SYM),
            get(openRow, ADDRESS) >> 10);
        buckets[bucket] = get(openRow, PREVIOUS);
    };
    /** @param {number} t @param {number} fork */
    const walk = (t, fork)=>{
        const mark = open;
        const old = used;
        if (inherit[t] >= 0)
        {
            split(t);
        }
        let a = first[t];
        const { instructions } = blocks[t];
        for (let i = 0; i < instructions.length; i++)
        {
            const ins = instructions[i];
            const n = startOf[t] + i;
            const descriptor = descriptors[n];
            for (let k = 0; k < accessCount(descriptor); k++)
            {
                const { base, index, scale, store, disp, size } =
                    placeOf(ins, descriptor, word, k, codeBase);
                const b = base < 0 ? -1 : values.sym[base];
                const j = index < 0 ? -1 : values.sym[index];
                const db = base < 0 ? 0 : values.delta[base];
                const di = index < 0 ? 0 : values.delta[index];
                let off = disp + db + di * scale;
                let g = find(b, j, scale);
                let by = off;
                let alias = b;
                for (let m = used - 4; !g && m >= 0; m -= 4)
                {
                    if (aliases[m] === alias)
                    {
                        alias = aliases[m + 1];
                        by += aliases[m + 2];
                        const older = find(alias, j, scale);
                        if (older && depth[get(older, BLOCK)] < aliases[m + 3])
                        {
                            g = older;
                            off = by;
                        }
                    }
                }
                const at = k ? ~a++ : n;
                let id = g && get(g, KEPT);
                let reuse = 0;
                if (g)
                {
                    const low = id ? plan.offset(id, LOW)
                        : offsets[g >>> 5][(g & 31) * (FIELDS / 2) + START];
                    const width = id ? plan.get(id, WIDTH) : Math.abs(get(g, LENGTH));
                    if (Math.max(low + width, off + size) - Math.min(low, off) > 4096)
                    {
                        // An out-of-range access shadows the old binding.
                        // Only a sibling can need it again.
                        if (get(g, BLOCK) === t && get(g, BASE_SYM) === b)
                        {
                            reuse = g;
                            if (!id)
                            {
                                bind(g, 0);
                            }
                        }
                        g = id = 0;
                    }
                }
                const fresh = !g;
                if (fresh)
                {
                    off = disp + db + di * scale;
                    g = reuse || ++open;
                    if (g >>> 5 === scratch.length)
                    {
                        const words = i32Table(ROWS * FIELDS);
                        scratch.push(words);
                        offsets.push(doublesOver(words));
                    }
                    const bucket = hash(b, j, scale);
                    set(g, BASE_SYM, b);
                    set(g, INDEX_SYM, j);
                    set(g, ADDRESS, base + 1 | (index + 1) << 5 | scale << 10);
                    set(g, BLOCK, t);
                    if (!reuse)
                    {
                        set(g, PREVIOUS, buckets[bucket]);
                        buckets[bucket] = g;
                    }
                    set(g, KEPT, 0);
                    set(g, AT, 0);
                    set(g, LENGTH, store ? size : -size);
                    const row = offsets[g >>> 5];
                    const pos = (g & 31) * (FIELDS / 2);
                    row[pos + START] = off;
                    row[pos + BASE_DELTA] = db;
                    row[pos + INDEX_DELTA] = di;
                }
                // Reads at addresses the code fixes need no window: their frame's delta is
                // the function's, checked where it is loaded (`armFixed`).
                const fixed = b < 0 && j < 0 && (!long || off >= 0 && off < 2 ** 32)
                    && (off & 0xffff) <= 0x10000 - size;
                if (!id && (masked && store || !fresh && (!masked || readsTested && !fixed)))
                {
                    const form = get(g, ADDRESS);
                    const row = offsets[g >>> 5];
                    const pos = (g & 31) * (FIELDS / 2);
                    const low = row[pos + START];
                    id = plan.add((form & 31) - 1, (form >> 5 & 31) - 1, form >> 10,
                        row[pos + BASE_DELTA], row[pos + INDEX_DELTA], low, 0);
                    set(g, KEPT, id);
                    // Until entries are built the original row can hold the
                    // symbol, opening block and current entry's list head.
                    plan.set(id, ORIGIN, get(g, BASE_SYM));
                    plan.set(id, NEXT, get(g, BLOCK));
                    if (!fresh)
                    {
                        const length = get(g, LENGTH);
                        bind(g, id);
                        plan.include(id, low, Math.abs(length), length > 0);
                    }
                }
                else if (!id)
                {
                    if (!fresh)
                    {
                        const row = offsets[g >>> 5];
                        const pos = (g & 31) * (FIELDS / 2) + START;
                        const low = row[pos];
                        row[pos] = Math.min(low, off);
                        set(g, LENGTH, row[pos] - Math.max(low - get(g, LENGTH), off + size));
                        slots[n] = get(g, AT);
                    }
                    set(g, AT, k ? at : n + 1);
                    if (members)
                    {
                        remember(members, -g, n, off, size, store);
                    }
                }
                if (id)
                {
                    plan.include(id, off, size, store);
                    if (members)
                    {
                        remember(members, id, n, off, size, store);
                    }
                    const slot = id << JOIN | (fresh ? FIRST : 0) | (store ? STORED : 0);
                    if (k)
                    {
                        extra[~at] = slot;
                    }
                    else
                    {
                        slots[n] = slot;
                    }
                }
            }
            effect(ins, values, false, word);
            // Once the last register carrying a symbol is overwritten,
            // no descendant can join it. Earlier splits can only reach
            // bindings opened above this block.
            while (open > mark)
            {
                const b = get(open, BASE_SYM);
                const j = get(open, INDEX_SYM);
                if ((b < 0 || values.sym.includes(b)) && (j < 0 || values.sym.includes(j)))
                {
                    break;
                }
                pop(open--);
            }
        }
        if (save[t] >= 0)
        {
            preserve(forks + save[t]);
        }

        for (let c = child[t]; c >= 0; c = sibling[c])
        {
            const branch = sibling[c] >= 0;
            if (branch)
            {
                preserve(fork);
            }
            walk(c, fork + +branch);
            if (branch)
            {
                restore(fork);
            }
        }
        used = old;
        while (open > mark)
        {
            pop(open--);
        }
    };
    /** A shortcut has to cover each member, including other accesses
     * of the same instruction that share the window.
     * @param {number} from @param {number} by @param {number} off @param {number} size
     * @param {number} n @param {number} second */
    const checkWays = (from, by, off, size, n, second)=>{
        if (!into)
        {
            return;
        }
        for (let w = into.first[s]; w < into.first[s + 1]; w++)
        {
            if (into.ways[w] >= 0)
            {
                continue;
            }
            const p = ~into.ways[w];
            const reg = (forks + save[p]) * regs + from;
            let inside = false;
            const accesses = from >= 0 && by < 0 ? accessCount(descriptors[n]) : 0;
            for (let k = 0; k < accesses && !inside; k++)
            {
                const g = ((k ? extra[second] : slots[n]) & MEMBER) >> JOIN;
                const low = g ? plan.offset(g, LOW) : 0;
                inside = !!g && !(plan.get(g, FORM) & 992)
                    && plan.get(g, ORIGIN) === sym[reg] && depth[plan.get(g, NEXT)] <= depth[p]
                    && delta[reg] + off >= low
                    && delta[reg] + off + size <= low + plan.get(g, WIDTH);
            }
            if (!inside)
            {
                into.ways[w] = 0;
            }
        }
    };
    /** @param {number} t @param {number} fork */
    const visit = (t, fork)=>{
        const { instructions } = blocks[t];
        let a = first[t];
        for (let i = 0; i < instructions.length; i++)
        {
            const ins = instructions[i];
            const n = startOf[t] + i;
            const descriptor = descriptors[n];
            const begin = a;
            for (let k = 0; k < accessCount(descriptor); k++)
            {
                const joined = k ? extra[a++] : slots[n];
                const g = (joined & MEMBER) >> JOIN;
                if (!g || depth[plan.get(g, NEXT)] >= depth[s])
                {
                    continue;
                }
                const { base, index, scale, store, disp, size } =
                    placeOf(ins, descriptor, word, k, codeBase);
                const from = base < 0 ? -1 : values.sym[base] - initial;
                const by = index < 0 ? -1 : values.sym[index] - initial;
                if (from >= regs || by >= regs)
                {
                    slots[n] |= DROPPED;
                    continue;
                }
                const off = disp + (base < 0 ? 0 : values.delta[base])
                    + (index < 0 ? 0 : values.delta[index] * scale);
                checkWays(from, by, off, size, n, begin);
                // Windows of the same origin stay consecutive in first-use order.
                const pair = (from + 1) | (by + 1) << 5;
                let id = plan.get(g, LOCAL);
                let last = 0;
                while (id && plan.get(id, ORIGIN) === g && (plan.get(id, FORM) & 1023) !== pair)
                {
                    last = id;
                    id = plan.get(id, NEXT);
                }
                if (!id || plan.get(id, ORIGIN) !== g)
                {
                    const made = plan.add(from, by, scale, 0, 0, off, g);
                    if (!last)
                    {
                        plan.set(g, LOCAL, made);
                        last = tail;
                    }
                    if (last)
                    {
                        plan.set(last, NEXT, made);
                    }
                    else
                    {
                        plan.entry[s] = made;
                    }
                    plan.set(made, NEXT, id);
                    if (!id)
                    {
                        tail = made;
                    }
                    id = made;
                }
                plan.include(id, off, size, false);
                if (store)
                {
                    // A child's first store fixes the translation of all its
                    // offsets. Every member carries its nearest entry upwards.
                    const owner = joined >>> CHILD;
                    if (!plan.get(id, SPAN))
                    {
                        plan.set(id, LOCAL, off);
                    }
                    if (!owner)
                    {
                        plan.addStore(id, off, off + size);
                    }
                    else if (plan.get(owner, LOCAL) >= 0)
                    {
                        const shift = off - (plan.offset(owner, LOW) + plan.get(owner, LOCAL));
                        plan.addStore(id, shift, 0, plan.get(owner, SPAN));
                        plan.set(owner, LOCAL, -1);
                    }
                    const link = (joined & MEMBER) | id << CHILD;
                    if (k)
                    {
                        extra[a - 1] = link;
                    }
                    else
                    {
                        slots[n] = link;
                    }
                }
                if (members)
                {
                    remember(members, id, n, off, size, store);
                }
            }
            effect(ins, values, false, word);
        }
        for (let c = child[t]; c >= 0; c = sibling[c])
        {
            if (least[c] >= depth[s])
            {
                continue;
            }
            const branch = sibling[c] >= 0;
            if (branch)
            {
                preserve(fork);
            }
            visit(c, fork + +branch);
            if (branch)
            {
                restore(fork);
            }
        }
    };

    /** @param {import('../region.js').Block[]} regionBlocks
     * @param {NonNullable<Parameters<typeof planRegion>[1]>} options
     * @param {WindowPlan} windows @param {Uint8Array} accesses @param {number[][]} [answer] */
    const build = (regionBlocks, options, windows, accesses, answer)=>{
        blocks = regionBlocks;
        plan = windows;
        descriptors = accesses;
        members = answer;
        const { entry = blocks[0]?.start ?? 0, heads, returns, reach = true } = options;
        ({ masked = false, long = false, readsTested = false, codeBase = 0 } = options);
        word = long ? 8 : 4;
        regs = long ? 16 : 8;
        const count = blocks.length;
        ({ startOf, inherit, slots } = plan);
        into = reach && count > 1 ? inheritance(blocks, entry, heads,
            options.edges ?? new BlockEdges(blocks, returns ?? new Map(), false), inherit) : null;
        child = wordTable(count, -1);
        sibling = wordTable(count, -1);
        depth = wordTable(count);
        first = wordTable(count + 1);
        least = wordTable(count);
        save = wordTable(count, -1);
        let saves = 0;
        for (let t = count - 1; t >= 0; t--)
        {
            const p = inherit[t];
            if (p >= 0)
            {
                sibling[t] = child[p];
                child[p] = t;
            }
        }
        // A block needs its end values only for a branch or a possible
        // shortcut past another block's entry test.
        forks = 0;
        for (let t = 0; t < count; t++)
        {
            const p = inherit[t];
            depth[t] = p < 0 ? 0 : depth[p] + 1;

            least[t] = p < 0 ? 0 : least[p] + +(sibling[t] >= 0);
            forks = Math.max(forks, least[t]);
            let at = first[t];
            for (let n = startOf[t]; n < startOf[t + 1]; n++)
            {
                at += descriptors[n] >>> 7;
            }
            first[t + 1] = at;
            if (!into || p < 0)
            {
                continue;
            }
            for (let w = into.first[t]; w < into.first[t + 1]; w++)
            {
                const from = into.ways[w] >> 1;
                if (!(into.ways[w] & 1) || from === p || from >= t || loopsOnto(blocks[from]))
                {
                    continue;
                }
                let c = p;
                while (c >= 0 && c !== from && !blocks[c].instructions.some(interrupts))
                {
                    c = inherit[c];
                }
                if (c === from)
                {
                    into.ways[w] = ~from;
                    if (save[from] < 0)
                    {
                        save[from] = saves++;
                    }
                }
            }
        }
        for (let t = 0; t < count; t++)
        {
            least[t] = depth[t];
        }
        sym = i32Table((forks + saves) * regs);
        delta = f64Table(sym.length);
        values = registerValues(regs);
        // The slot holds the first membership until all entries have been
        // visited. Only a memory push or call has a second membership.
        extra = wordTable(first[count]);
        buckets = i32Table(2 ** Math.ceil(Math.log2(Math.max(8, count * 2))));
        scratch.length = offsets.length = 0;
        open = 0;
        aliases = f64Table(0);
        used = 0;
        for (let t = 0; t < count; t++)
        {
            if (inherit[t] < 0)
            {
                freshValues(values);
                walk(t, 0);
            }
        }
        const origins = plan.count;
        for (let g = 1; g <= origins; g++)
        {
            if (masked && !plan.get(g, SPAN))
            {
                plan.set(g, FORM, plan.get(g, FORM) | READS_ONLY);
            }
        }
        // The shallowest origin below each block tells every entry which
        // subtrees it must visit. A parent always precedes its children.
        for (let t = count - 1; t >= 0; t--)
        {
            let a = first[t];
            for (let n = startOf[t]; n < startOf[t + 1]; n++)
            {
                for (let k = 0; k < accessCount(descriptors[n]); k++)
                {
                    const g = (k ? extra[a++] : slots[n]) >> JOIN;
                    if (g)
                    {
                        least[t] = Math.min(least[t], depth[plan.get(g, NEXT)]);
                    }
                }
            }
            const p = inherit[t];
            if (p >= 0)
            {
                least[p] = Math.min(least[p], least[t]);
            }
        }
        s = count;
        initial = 0;
        tail = 0;
        let skips = 0;
        while (s-- > 0)
        {
            if (least[s] >= depth[s])
            {
                continue;
            }
            tail = 0;
            initial = values.next.n;
            freshValues(values);
            visit(s, 0);
            for (let id = plan.entry[s]; id; id = plan.get(id, NEXT))
            {
                plan.set(plan.get(id, ORIGIN), LOCAL, 0);
                // Only the low twelve bits of the difference survive in a page.
                plan.set(id, LOCAL, (plan.get(id, LOCAL) - plan.offset(id, LOW)) & 4095);
            }
            if (into && tail)
            {
                for (let w = into.first[s]; w < into.first[s + 1]; w++)
                {
                    if (into.ways[w] < 0)
                    {
                        skips++;
                    }
                }
            }
        }
        if (into && skips)
        {
            plan.skips = lastingI32Table(2 * skips + 1);
            let at = 1;
            for (let t = 0; t < count; t++)
            {
                if (!plan.entry[t])
                {
                    continue;
                }
                for (let w = into.first[t]; w < into.first[t + 1]; w++)
                {
                    if (into.ways[w] < 0)
                    {
                        plan.skips[at] = ~into.ways[w];
                        plan.skips[at + 1] = plan.skip[t];
                        plan.skip[t] = at;
                        at += 2;
                    }
                }
            }
        }
        for (let g = 1; g <= origins; g++)
        {
            plan.set(g, ORIGIN, g);
            plan.set(g, NEXT, 0);
        }
        for (let t = 0; t < count; t++)
        {
            const { instructions } = blocks[t];
            let a = first[t];
            for (let i = 0; i < instructions.length; i++)
            {
                const n = startOf[t] + i;
                const descriptor = descriptors[n];
                const made = accessCount(descriptor);
                if (!made)
                {
                    continue;
                }
                const group = (slots[n] & MEMBER) >> JOIN;
                let check = 0;
                let checks = 0;
                let flags = 0;
                let all = true;
                let same = true;
                for (let k = 0; k < made; k++)
                {
                    const joined = k ? extra[a++] : slots[n];
                    const g = (joined & MEMBER) >> JOIN;
                    const kept = !!g;
                    all &&= kept && !(joined & DROPPED);
                    same &&= g === group;
                    if (kept && (joined & FIRST))
                    {
                        if (check)
                        {
                            plan.set(check, NEXT, g);
                        }
                        check ||= g;
                        checks++;
                    }
                    flags |= joined & STORED ? WRITE : 0;
                    flags |= g && plan.get(g, FORM) & READS_ONLY ? LOOSE : 0;
                }
                if (all)
                {
                    const size = operandOf(instructions[i], descriptor, word, 0)?.size ?? word;
                    flags |= size << SIZE;
                    if (same && !STACK_TOO.has(instructions[i].op))
                    {
                        flags |= DELTA;
                        check = group;
                    }
                }
                slots[n] = check << GROUP | checks | (all ? flags : 0);
            }
        }
        blocks = [];
        members = undefined;
        into = null;
        scratch.length = offsets.length = 0;
    };
    return build;
}

let buildPlan = newPlanner();
atWorkspaceEnd(()=>{
    buildPlan = newPlanner();
});

/** @param {import('../decode/decoder.js').Instruction} ins */
const interrupts = ins=>HOST_OPS.has(ins.op) || isX87Opcode(ins.opcode);

/**
 * The instructions that may reach the host and come back into the function:
 * a call, a port write, an interrupt -- after which the pages' flags may not
 * be what a test found.
 */
export const HOST_OPS = new Set(['call', 'out', 'outs', 'in', 'ins', 'int', 'int1', 'int3',
    'into', 'syscall', 'sysenter', 'hlt']);

/**
 * Only the chosen way in may skip the entry test. Prefer a sole predecessor,
 * then the preceding block, then the first earlier block that jumps here.
 * A jump back or a self-loop invalidates the register offsets.
 * @param {import('../region.js').Block[]} blocks @param {number} entry
 * @param {Set<number> | undefined} heads
 * @param {BlockEdges} edges
 * @param {Words} inherit
 * @returns {Ways}
 */
function inheritance(blocks, entry, heads, edges, inherit){
    const count = blocks.length;
    const { order, placed, first: start, to, use } = edges;
    const loops = u8Table(count);
    for (let s = 0; s < count; s++)
    {
        loops[s] = loopsOnto(blocks[s]) ? 1 : 0;
    }
    // Each block's ways in, counted and then written (`Ways`).
    const first = wordTable(count + 1);
    for (let e = 0; e < start[count]; e++)
    {
        if (use[e] & (WINDOW | RESET))
        {
            first[placed[to[e]] + 1]++;
        }
    }
    for (let s = 0; s < count; s++)
    {
        first[s + 1] += first[s];
    }
    const ways = wordTable(first[count]);
    // The first predecessor in emitting order wins a tie. Keep repeated ways.
    for (let p = 0; p < count; p++)
    {
        const from = order[p];
        for (let e = start[from]; e < start[from + 1]; e++)
        {
            if (use[e] & (WINDOW | RESET))
            {
                ways[first[placed[to[e]]]++] = 2 * p + (use[e] & WINDOW ? 1 : 0);
            }
        }
    }
    for (let s = count; s > 0; s--)
    {
        first[s] = first[s - 1];
    }
    first[0] = 0;
    for (let s = 0; s < count; s++)
    {
        if (first[s] === first[s + 1] || loops[s] === 1 || heads?.has(s)
            || blocks[s].start === entry)
        {
            continue;
        }
        let one = true;
        let later = false;
        let before = -1;
        let lowest = -1;
        for (let w = first[s]; w < first[s + 1]; w++)
        {
            const way = ways[w];
            const p = way >> 1;
            one &&= p === ways[first[s]] >> 1;
            later ||= p >= s;
            if ((way & 1) === 1 && p !== s && loops[p] === 0 && p < s)
            {
                before = p === s - 1 ? p : before;
                lowest = lowest < 0 || p < lowest ? p : lowest;
            }
        }
        if (lowest < 0)
        {
            continue;
        }
        if (one)
        {
            inherit[s] = lowest;
        }
        // A block a jump back reaches besides may be a loop's head, whose
        // turns would all pay the test, or the join of a way that comes back
        // rarely: it chooses none.
        else if (!later)
        {
            inherit[s] = before >= 0 ? before : lowest;
        }
    }
    // Both choices are strictly earlier blocks, so a cycle is impossible.
    return { first, ways };
}

/**
 * Whether a block's branch goes back to its own start: a loop onto itself,
 * whose turns come back past its entry (a wasm loop of its own, `emitBlock`).
 *
 * @param {import('../region.js').Block} block
 */
function loopsOnto(block){
    return block.exit.targets[0] === block.start
        && (block.exit.kind === 'jcc' || block.exit.kind === 'loop' || block.exit.kind === 'jump');
}

/** Each entry starts with distinct register values.
 * @param {Values} values */
function freshValues(values){
    const { sym, delta, next } = values;
    for (let r = 0; r < sym.length; r++)
    {
        sym[r] = next.n++;
        delta[r] = 0;
    }
    return values;
}

/** Instructions that move the stack pointer by what they push, pop or name. */
const STACK_MOVERS = new Set(['push', 'pop', 'call', 'ret', 'enter', 'leave', 'pushf',
    'popf', 'pusha', 'popa', 'iret']);

/**
 * Whether an instruction writes esp (rsp): a stack operation, or esp as a
 * register it writes.
 *
 * @param {import('../decode/decoder.js').Instruction} instruction
 */
function writesStack(instruction){
    const { op, operands } = instruction;
    return STACK_MOVERS.has(op) || isStackPointer(operands[0])
        || (op === 'xchg' || op === 'xadd' || op === 'cmpxchg') && isStackPointer(operands[1]);
}

/**
 * Whether an operand is esp or sp, whole or in part (ah is reg 4 of a byte's). The
 * predicates on operands are made once, here, not a function at every instruction.
 * @param {import('../decode/decoder.js').Operand | undefined} operand
 */
export const isStackPointer = operand=>operand?.kind === 'reg' && operand.reg === 4
    && operand.size >= 2;
/** @param {import('../decode/decoder.js').Operand} operand */
export const isXmm = operand=>operand.kind === 'xmm';
/** @param {import('../decode/decoder.js').Operand} operand */
export const isMm = operand=>operand.kind === 'mm';
/** @param {import('../decode/decoder.js').Operand} operand */
const isVectorOrSegment = operand=>operand.kind === 'mm' || operand.kind === 'xmm'
    || operand.kind === 'seg';

/**
 * Extent of the stack pointer and its constant-offset operands, by segment: the
 * first relative to the block's entry, each later one to esp as an instruction
 * that moves it anywhere (`moves`) left it, where the stack is proven again.
 * All later segments start at zero, so their union and the last delta suffice.
 * @param {import('../region.js').Block} block @param {4 | 8} word
 * @param {(instruction: import('../decode/decoder.js').Instruction) => boolean} moves
 * @param {Float64Array} rows @param {number} at @param {Values} values
 * @returns {boolean} false where esp changes in a way neither follows
 */
export function stackWindow(block, word, moves, rows, at, values){
    freshValues(values);
    let entry = values.sym[4];
    let low = 0;
    let high = 0;
    let reset = false;
    for (let q = 0; q < block.instructions.length; q++)
    {
        const instruction = block.instructions[q];
        for (let m = 0; m < instruction.operands.length; m++)
        {
            const operand = instruction.operands[m];
            if (operand.kind === 'mem' && operand.base === 4 && (operand.index ?? -1) < 0)
            {
                const from = values.delta[4] + (operand.disp ?? 0);
                low = Math.min(low, from);
                high = Math.max(high, from + operand.size);
            }
        }
        const before = values.delta[4];
        const sym = values.sym[4];
        if (instruction.op !== 'hlt')
        {
            effect(instruction, values, false, word);
        }
        if (!writesStack(instruction))
        {
            // What `effect` does not model it forgets whole; esp it did not touch.
            values.sym[4] = sym;
            values.delta[4] = before;
        }
        if (moves(instruction))
        {
            // Proven again after it (`RegionEmitter.checkStack`): a new segment.
            if (!reset)
            {
                rows[at] = low;
                rows[at + 1] = high;
                low = 0;
                high = 0;
                reset = true;
            }
            freshValues(values);
            entry = values.sym[4];
            continue;
        }
        if (values.sym[4] !== entry)
        {
            return false;
        }
        low = Math.min(low, values.delta[4]);
        high = Math.max(high, values.delta[4]);
    }
    const extent = reset ? at + 2 : at;
    rows[extent] = low;
    rows[extent + 1] = high;
    rows[at + 4] = values.delta[4];
    rows[at + 5] = reset ? 2 : 1;
    return true;
}

/** @param {number} regs @returns {Values} */
export function registerValues(regs){
    return { sym: i32Table(regs), delta: f64Table(regs), next: { n: 0 } };
}

/**
 * A number the decoder gives, as a small integer where it is one: its operands'
 * fields hold doubles (some values pass 2^30), and a double stored into the
 * planner's registers turned their arrays to doubles, each read of them then a
 * number made anew.
 *
 * @param {number} value
 */
function smallOf(value){
    return (value | 0) === value ? value | 0 : value;
}

/** The tests of an address's low bits a block remembers (`alignedAlready`). */
const ALIGNED_KEPT = 8;
/** By register, what it holds against the start of the block being emitted, and what of the
 * block was followed; the addresses found on a 16-byte boundary, by what they are made of. */
const ALIGNED = {
    values: { sym: new Int32Array(16), delta: new Float64Array(16), next: { n: 0 } },
    upTo: 0, count: 0, base: new Int32Array(ALIGNED_KEPT), index: new Int32Array(ALIGNED_KEPT),
    form: new Int32Array(ALIGNED_KEPT), low: new Float64Array(ALIGNED_KEPT),
};

/** A block's code begins: nothing is known of what its registers hold. */
export function forgetAligned(){
    ALIGNED.upTo = -1;
}

/**
 * Whether a long-mode operand's address is known to lie on a 16-byte boundary: one of the same
 * registers, moved since by a known amount or not at all, was tested before in this block and
 * went on. If not, the test about to be made is remembered.
 *
 * @param {E} e @param {import('../decode/decoder.js').Operand} operand
 */
export function alignedAlready(e, operand){
    const { instructions } = e.region.blocks[e.blockIndex];
    const { values, base: bases, index: indexes, form: forms, low } = ALIGNED;
    if (ALIGNED.upTo < 0)
    {
        values.next.n = 0;
        freshValues(values);
        ALIGNED.upTo = 0;
        ALIGNED.count = 0;
    }
    for (; ALIGNED.upTo < e.at; ALIGNED.upTo++)
    {
        effect(instructions[ALIGNED.upTo], values, false, 8);
    }
    const { base = -1, index = -1, scale = 1, disp = 0, segment = -1 } = operand;
    const { sym, delta } = values;
    const from = base < 0 ? -1 : sym[base];
    const by = index < 0 ? -1 : sym[index];
    // In long mode FS and GS alone have a base.
    const form = index < 0 ? 0 : scale;
    const own = segment === 4 || segment === 5 ? segment << 4 : 0;
    const at = (base < 0 ? 0 : delta[base]) + (index < 0 ? 0 : delta[index] * scale) + disp;
    for (let k = 0; k < Math.min(ALIGNED.count, ALIGNED_KEPT); k++)
    {
        if (bases[k] === from && indexes[k] === by && forms[k] === (form | own)
            && (at - low[k]) % 16 === 0)
        {
            return true;
        }
    }
    const k = ALIGNED.count++ % ALIGNED_KEPT;
    bases[k] = from;
    indexes[k] = by;
    forms[k] = form | own;
    low[k] = at;
    return false;
}

/** Operations that write no general register. */
const FLAGS_ONLY = new Set(['cld', 'std', 'clc', 'stc', 'cmc', 'sahf']);
/** By operation, whether `effect` knows what it writes from the operation alone. */
/** @type {Map<string, boolean>} */
const KNOWN_OPS = new Map();

/**
 * What an instruction does to the registers the planner follows: a push, a
 * pop and an add, sub, inc or dec of a register by a constant move it by a
 * known amount; a `mov` from another register and a `lea` off one copy that
 * register's value with the offset; a write it cannot follow gives the
 * register a value of its own; an operation not known here gives every
 * register one.
 *
 * @param {import('../decode/decoder.js').Instruction} ins
 * @param {Values} values
 * @param {boolean} [forward]  DF is known clear: a string instruction with no
 *     repeat moves its pointers by its size rather than starting them afresh
 * @param {4 | 8} [word]  a register's width and the stack's slot: in long mode
 *     only a quadword write moves a register by a known amount, a dword one
 *     giving it a value of its own (it zero-extends)
 */
function effect(ins, values, forward = false, word = 4){
    const { op, operands, prefixes } = ins;
    const dst = operands[0], src = operands[1];
    const { sym, delta } = values;
    const reg32 = dst?.kind === 'reg' && dst.size === word ? /** @type {number} */ (dst.reg) : -1;
    const from = src?.kind === 'reg' && src.size === word ? /** @type {number} */ (src.reg) : -1;
    const pointers = STRING_POINTERS.get(op);
    if (pointers !== undefined && !prefixes.address)
    {
        const repeat = prefixes.rep || prefixes.repne;
        for (let k = 0; k < pointers.length; k++)
        {
            const r = pointers[k];
            if (forward && !repeat)
            {
                delta[r] += ins.size;
            }
            else
            {
                bumpReg(values, r);
            }
        }
        if (repeat)
        {
            bumpReg(values, 1);
        }
        if (op === 'lods')
        {
            bumpReg(values, 0);
        }
        return;
    }
    if (op === 'push' && (ins.size === word || ins.size === 2) && dst.kind !== 'seg')
    {
        delta[4] -= ins.size;
        return;
    }
    if (op === 'pop' && reg32 >= 0)
    {
        delta[4] += word;
        bumpReg(values, reg32);
        return;
    }
    if ((op === 'pushf' || op === 'popf' || op === 'call' || op === 'ret') && !prefixes.operand)
    {
        // A call pushes its return address; a return pops it, and imm16 more.
        delta[4] += op === 'pushf' || op === 'call' ? -word
            : word + (op === 'ret' && dst?.kind === 'imm'
                ? smallOf(/** @type {number} */ (dst.value)) : 0);
        return;
    }
    if (op === 'leave' && !prefixes.operand)
    {
        copyReg(values, 4, 5, word);
        bumpReg(values, 5);
        return;
    }
    if ((op === 'add' || op === 'sub') && reg32 >= 0 && src.kind === 'imm')
    {
        delta[reg32] += (op === 'add' ? 1 : -1) * smallOf(/** @type {number} */ (src.value));
        return;
    }
    if ((op === 'inc' || op === 'dec') && reg32 >= 0)
    {
        delta[reg32] += op === 'inc' ? 1 : -1;
        return;
    }
    if (op === 'mov' && reg32 >= 0 && from >= 0)
    {
        copyReg(values, reg32, from, 0);
        return;
    }
    if (op === 'xchg' && reg32 >= 0 && from >= 0)
    {
        const held = sym[reg32], by = delta[reg32];
        const heldIndex = values.isym?.[reg32] ?? -1, heldScale = values.iscale?.[reg32] ?? 1;
        copyReg(values, reg32, from, 0);
        sym[from] = held;
        delta[from] = by;
        if (values.isym && values.iscale)
        {
            values.isym[from] = heldIndex;
            values.iscale[from] = heldScale;
        }
        return;
    }
    if (op === 'lea' && reg32 >= 0)
    {
        if ((src.base ?? -1) >= 0 && (src.index ?? -1) < 0
            && src.addressSize !== (word === 8 ? 32 : 16) && !src.rip)
        {
            copyReg(values, reg32, /** @type {number} */ (src.base), smallOf(src.disp ?? 0));
        }
        else
        {
            bumpReg(values, reg32);
        }
        return;
    }
    if (op === 'crt')
    {
        // A C runtime operation (`crt.js`): what it writes, and esp as it moves it.
        const { writes, esp } = CRT_EFFECTS[/** @type {import('../helpers.js').Crt} */ (ins.crt)];
        for (let m = 0; m < writes.length; m++)
        {
            const r = writes[m];
            bumpReg(values, r);
        }
        if (esp === null)
        {
            bumpReg(values, 4);
        }
        else
        {
            delta[4] += esp;
        }
        return;
    }
    if (op === 'cdq' || op === 'cwde')
    {
        bumpReg(values, op === 'cdq' ? 2 : 0);
        return;
    }
    if ((op === 'imul' && operands.length === 1) || op === 'mul' || op === 'div'
        || op === 'idiv' || op === 'rdtsc')
    {
        // edx:eax.
        bumpReg(values, 0);
        bumpReg(values, 2);
        return;
    }
    if (op === 'loop' || op === 'loope' || op === 'loopne')
    {
        if (prefixes.address)
        {
            bumpReg(values, 1);
        }
        else
        {
            delta[1]--;
        }
        return;
    }
    if (FLAGS_ONLY.has(op))
    {
        return;
    }
    let byOp = KNOWN_OPS.get(op);
    if (byOp === undefined)
    {
        byOp = INT_WRITE_DST.has(op) || INT_PURE.has(op) || op.startsWith('j')
            || op.startsWith('set') || op.startsWith('cmov');
        KNOWN_OPS.set(op, byOp);
    }
    const known = byOp || isX87Opcode(ins.opcode) || operands.some(isXmm);
    if (!known || op === 'push' || op === 'pop')
    {
        for (let r = 0; r < sym.length; r++)
        {
            bumpReg(values, r);
        }
        return;
    }
    if (dst?.kind === 'reg' && !INT_PURE.has(op))
    {
        bumpReg(values, /** @type {number} */ (dst.reg));
    }
}

/**
 * The registers a block leaves holding other values than it found (`effect`),
 * as a mask: one moved and moved back -- `add ebx, 4`, `sub ebx, 4` -- holds
 * its own again, one popped or written from memory never does.
 *
 * @param {import('../decode/decoder.js').Instruction[]} instructions
 * @param {4 | 8} [word]  (`effect`)
 */
export function registersChanged(instructions, word = 4){
    openTables();
    try
    {
        const values = freshValues(registerValues(word === 8 ? 16 : 8));
        for (let k = 0; k < instructions.length; k++)
        {
            const ins = instructions[k];
            effect(ins, values, false, word);
        }
        let mask = 0;
        for (let r = 0; r < values.sym.length; r++)
        {
            mask |= values.sym[r] !== r || values.delta[r] !== 0 ? 1 << r : 0;
        }
        return mask;
    }
    finally
    {
        closeTables();
    }
}

/**
 * By instruction of a block, each memory operand's registers as the values
 * they hold there (`effect`), as a key, null for an operand not in memory:
 * two operands off one register across a write of it -- `[rdx + 4]`,
 * `add rdx, 8`, `[rdx]` -- have keys of their own.
 *
 * @param {import('../decode/decoder.js').Instruction[]} instructions
 * @param {4 | 8} [word]  (`effect`)
 * @returns {(string | null)[][]}
 */
export function operandValues(instructions, word = 4){
    openTables();
    try
    {
        const values = freshValues(registerValues(word === 8 ? 16 : 8));
        /** @param {number | undefined} r */
        const held = r=>((r ?? -1) < 0 ? '-'
            : `${values.sym[/** @type {number} */ (r)]}+${values.delta[/** @type {number} */ (r)]}`);
        return instructions.map(ins=>{
            const keys = ins.operands.map(operand=>(operand.kind === 'mem'
                ? `${held(operand.base)},${held(operand.index)},${operand.scale ?? 1},`
                    + `${operand.segment ?? -1}` : null));
            effect(ins, values, false, word);
            return keys;
        });
    }
    finally
    {
        closeTables();
    }
}

/**
 * Long mode's writes a loop's plan follows besides `effect`'s: a dword `add`,
 * `sub`, `inc` or `dec` by a constant, a dword `mov` from a register and a
 * `lea` of one or two registers (a quadword one too) keep the value they move,
 * where `effect` gives a dword write a value of its own. A dword write cuts
 * its value to the low half, which the model holds only while the values it
 * took and made lie in [0, 2^32): each such value is a cut, tested before the
 * turns with the streams (`emitStreamWindow`). False for any other write,
 * left to `effect`.
 *
 * @param {import('../decode/decoder.js').Instruction} ins
 * @param {Values} values  with `isym`, `iscale` and `cuts`
 */
function longWrite(ins, values){
    const { op, operands } = ins;
    const dst = operands[0], src = operands[1];
    const { sym, delta } = values;
    const isym = /** @type {Int32Array} */ (values.isym);
    const iscale = /** @type {Int32Array} */ (values.iscale);
    if (dst?.kind !== 'reg' || (dst.size !== 4 && !(dst.size === 8 && op === 'lea')))
    {
        return false;
    }
    const r = /** @type {number} */ (dst.reg);
    if ((op === 'add' || op === 'sub') && src.kind === 'imm' || op === 'inc' || op === 'dec')
    {
        cut(values, r);
        delta[r] += op === 'inc' ? 1 : op === 'dec' ? -1
            : (op === 'add' ? 1 : -1) * /** @type {number} */ (src.value);
        cut(values, r);
        return true;
    }
    if (op === 'mov' && src.kind === 'reg' && src.size === 4)
    {
        cut(values, /** @type {number} */ (src.reg));
        copyReg(values, r, /** @type {number} */ (src.reg), 0);
        return true;
    }
    if (op !== 'lea' || src.addressSize === 32 || src.rip)
    {
        return false;
    }
    const base = src.base ?? -1;
    const index = src.index ?? -1;
    const scale = index < 0 ? 1 : src.scale ?? 1;
    const disp = src.disp ?? 0;
    if (base >= 0 && index < 0 || base < 0 && index >= 0 && scale === 1)
    {
        copyReg(values, r, base >= 0 ? base : index, disp);
    }
    else if (base >= 0 && index >= 0 && isym[base] < 0 && isym[index] < 0)
    {
        delta[r] = delta[base] + delta[index] * scale + disp;
        isym[r] = sym[index];
        iscale[r] = scale;
        sym[r] = sym[base];
    }
    else
    {
        bumpReg(values, r);
        return true;
    }
    if (dst.size === 4)
    {
        cut(values, r);
    }
    return true;
}

/**
 * A register given a value of its own.
 *
 * @param {Values} values @param {number} r
 */
function bumpReg(values, r){
    values.sym[r] = values.next.n++;
    values.delta[r] = 0;
    if (values.isym)
    {
        values.isym[r] = -1;
    }
}

/**
 * A register given another's value, moved by `by`.
 *
 * @param {Values} values @param {number} r @param {number} from @param {number} by
 */
function copyReg(values, r, from, by){
    values.sym[r] = values.sym[from];
    values.delta[r] = values.delta[from] + by;
    if (values.isym && values.iscale)
    {
        values.isym[r] = values.isym[from];
        values.iscale[r] = values.iscale[from];
    }
}

/** @param {E} e @param {number} r @param {boolean} wide */
function sumRegister(e, r, wide){
    e.b.localGet(registerLocal(e, r));
    if (!wide)
    {
        e.b.op(I64.wrap);
    }
}

/**
 * Pushes long mode's sum of a group's registers and `start`: the quadword's
 * (`wide`), or the dword of their low halves an access's own address sums
 * (`emitAddress`), which the host computes once for both.
 *
 * @param {E} e @param {number} base @param {number} index @param {number} scale
 * @param {number} start @param {boolean} wide
 */
function groupSum(e, base, index, scale, start, wide){
    const { b } = e;
    const ops = wide ? I64 : I32;
    if (base >= 0)
    {
        sumRegister(e, base, wide);
    }
    if (index >= 0)
    {
        sumRegister(e, index, wide);
        if (scale > 1)
        {
            if (wide)
            {
                b.i64const(Math.log2(scale));
            }
            else
            {
                b.i32const(Math.log2(scale));
            }
            b.op(ops.shl);
        }
        if (base >= 0)
        {
            b.op(ops.add);
        }
    }
    const moved = base >= 0 || index >= 0;
    if (moved && (wide ? start : start | 0) === 0)
    {
        return;
    }
    if (wide)
    {
        b.i64const(start);
    }
    else
    {
        b.i32const(start | 0);
    }
    if (moved)
    {
        b.op(ops.add);
    }
}

/**
 * The groups checked at the instruction about to be emitted: each window's
 * pages tested once, and the instruction left untranslated when one would
 * fault or a store would land in code. With `at`, the windows a block takes
 * from the one before it, tested at its start when it is entered otherwise:
 * a window not clean leaves there, with nothing of the block run.
 *
 * @param {E} e @param {WindowPlan} plan @param {number} [block] @param {number} [at]
 */
export function emitGroupChecks(e, plan, block = -1, at = -1){
    const head = block < 0 ? plan.slot >>> GROUP : plan.entry[block];
    const firstCheck = block < 0 && !(plan.slot & CHECKS) ? 0 : head;
    let count = 0;
    let shared = false;
    for (let id = firstCheck; id; id = plan.get(id, NEXT))
    {
        if (e.context.looseStacks !== true || !plan.looseStack(id))
        {
            count++;
            // Long mode's window leaves past its space too: one way out for the two.
            shared ||= count > 1 || !!plan.get(id, SPAN) || e.width.bits === 64;
        }
    }
    if (count === 0)
    {
        return;
    }
    const { b } = e;
    const table = pageFlagsAt(e.layout);
    if (shared)
    {
        e.open('windowsClean', EMPTY);
        e.open('windowHeld', EMPTY);
    }
    // Entry windows of one origin are consecutive. Only the first sets its delta.
    let previous = -1;
    // The one a region that asks sets, or its complement where the next window only holds to it.
    let asked = 0;
    for (let id = firstCheck; id; id = plan.get(id, NEXT))
    {
        if (e.context.looseStacks === true && plan.looseStack(id))
        {
            continue;
        }
        const form = plan.get(id, FORM);
        const base = (form & 31) - 1;
        const index = (form >> 5 & 31) - 1;
        const scale = form >> 10 & 15;
        const readsAlone = !!(form & READS_ONLY);
        const width = plan.get(id, WIDTH);
        const lo = plan.offset(id, LOW);
        const start = lo - plan.offset(id, DB) - plan.offset(id, DI) * scale;
        const own = e.width.bits === 64 ? start : start >>> 0;
        if (e.frames === null && readsAlone && base < 0 && index < 0
            && own >= NULL_RANGE && e.reaches(own + width))
        {
            continue;
        }
        if (e.width.bits === 64)
        {
            // Long mode's quadword registers: a window past the 4 GiB one is
            // not clean (the interpreter faults its access). Its high half is
            // tested with the page flags, at one branch: a window that starts
            // inside 4 GiB and ends past it starts on the last page, which no
            // RAM reaches (`longLayout`), so it is flagged INACCESSIBLE. The
            // high half, of the quadword sum, is kept in `t64`; the low one is
            // the sum of the registers' low halves, as the accesses' own
            // addresses are (`emitAddress`), which the host computes once.
            groupSum(e, base, index, scale, start, true);
            if (e.space !== null)
            {
                // A space's: the whole sum where its frame and its pages' flags are
                // (`frameSlot`, `pageIndex`), and past the space rather than past 4 GiB.
                b.localTee(e.space.whole);
            }
            if (e.frames === null && readsAlone && e.layout.runBase !== undefined)
            {
                // One compare of the whole address, its high half with it.
                b.localSet(windowLocal(e));
                groupSum(e, base, index, scale, start, false);
                b.localSet(Local.addr);
                asked = groupAsks(e, plan, id, asked);
                pastRun(e, width);
                leaveOrAsk(e, at, shared, width, asked);
                continue;
            }
            b.i64const(32n).op(I64.shrU).localSet(Local.t64);
            groupSum(e, base, index, scale, start, false);
            b.localSet(Local.addr);
            b.localGet(Local.t64);
            highBeyond(e);
        }
        else
        {
            if (base >= 0)
            {
                b.localGet(registerLocal(e, base));
            }
            else
            {
                b.i32const(0);
            }
            if (index >= 0)
            {
                b.localGet(registerLocal(e, index)).i32const(scale).op(I32.mul)
                    .op(I32.add);
            }
            if ((start | 0) !== 0)
            {
                b.i32const(start | 0).op(I32.add);
            }
            b.localSet(Local.addr);
        }
        if (e.frames === null && readsAlone)
        {
            asked = groupAsks(e, plan, id, asked);
            pastRun(e, width);
            leaveOrAsk(e, at, shared, width, asked);
            continue;
        }
        if (e.frames !== null && readsAlone)
        {
            if (e.width.bits === 64)
            {
                // The window's high half, left for the flags' test: past 4 GiB it leaves.
                leaveWindowIf(e, at, shared, 'beyond');
            }
            if (e.layout.wrap !== undefined)
            {
                // A growing memory's reads are wrapped into RAM as untested reads are
                // (`checkAccess`): so is the window, whose last byte must still follow
                // its first.
                const end = e.lazyLocal(ValType.i32, 'runEnd');
                b.localGet(Local.addr).i32const(width - 1).op(I32.add).localSet(end);
                wrapIntoRam(b, e.layout);
                wrapIntoRam(b, e.layout, end);
                b.localGet(end).localGet(Local.addr).op(I32.sub).i32const(width - 1)
                    .op(I32.ne);
                leaveWindowIf(e, at, shared, 'split');
            }
        }
        if (e.frames !== null)
        {
            const origin = plan.get(id, ORIGIN);
            let delta = plan.get(origin, LOCAL);
            if (!delta)
            {
                delta = e.localTypes.length + STATE_PARAMS;
                e.localTypes.push(deltaType(e.layout));
                plan.set(origin, LOCAL, delta);
            }
            const first = previous === delta ? e.lazyLocal(deltaType(e.layout), 'runDelta')
                : delta;
            // A window whose pages are tested below need not leave for a closed page
            // elsewhere in its frame; one of reads alone tests them with its frame.
            // Taken where it is found, in the branch for an entry with a bit: merged with
            // the common way's 0 it was hinted twice.
            openWindow(e, width, first, true, readsAlone ? 'test' : 'tested', EMPTY);
            leaveWindowIf(e, at, shared, 'frames');
            closeWindow(e, first, true);
            if (first !== delta)
            {
                b.localGet(first).localGet(delta).op(e.layout.entryBytes === 8 ? I64.ne : I32.ne);
                leaveWindowIf(e, at, shared, 'runs');
            }
            previous = delta;
            if (readsAlone)
            {
                continue;
            }
        }
        // The common case is one test, as for a single access: the flags of
        // the window's page and the next, read as a halfword (the window lies
        // in the two), against INACCESSIBLE -- and against HAS_CODE and WATCH
        // for a group that stores. Only when a flag is up are the window's own
        // pages and the stores' granules looked at.
        const stores = plan.get(id, SPAN);
        const bits = e.context.shut | (stores ? STORE_FLAGS : 0);
        asked = groupAsks(e, plan, id, asked);
        pageIndex(e, 0, true);
        loadFlags(e, table, 'i32_16u').localTee(Local.pflags)
            .i32const(bits * 0x01010101 | 0).op(I32.and);
        if (e.width.bits === 64)
        {
            b.op(I32.or);
        }
        orAsked(e, asked);
        // Out of line: a window seldom finds a flag up, and its test inline
        // was most of the bytes of a region's stack accesses.
        e.openAccessGuard('window', EMPTY);
        if (e.width.bits === 64)
        {
            b.localGet(Local.t64);
            highBeyond(e);
            leaveWindowIf(e, at, shared, 'beyond');
        }
        if (asked !== 0)
        {
            // A page held for another thread's read is closed by its flag alone.
            b.localGet(Local.pflags).i32const(shutTo(e.context.given, false)).op(I32.and);
            leaveWindowIf(e, at, shared, 'inaccessible');
            askFrame(e, width, asked < 0 ? ~asked : asked, TESTED | (asked < 0 ? SAME : 0),
                at, shared);
        }
        // The next page's flag matters only to a window that reaches it: a stack's last
        // page lies before a closed one, and each store there made the call below.
        b.localGet(Local.pflags).i32const(asked === 0 ? bits
            : stores ? STORE_FLAGS : 0).op(I32.and);
        crossesPage(e, width);
        b.op(I32.or);
        e.openGuard('windowPages', EMPTY);
        e.countMechanism(Mechanism.WINDOW_HIT);
        b.localGet(Local.addr).widenGuest()
            .i32const(width - 1 | (e.context.given.runBase === undefined
                || e.context.flat && asked === 0 ? 0 : BY_TABLE));
        if (stores > 0 && !plan.span(stores, 2))
        {
            b.i32const(plan.span(stores, 0) - lo).i32const(plan.span(stores, 1) - lo - 1)
                .call(e.context.windowHit);
        }
        else if (stores)
        {
            const coverage = /** @type {Int32Array} */ (plan.coverage);
            plan.cover(coverage.fill(0), stores, -lo);
            let first = true;
            for (let i = 0; i < width; i++)
            {
                if (!(coverage[i >>> 5] & 1 << (i & 31)))
                {
                    continue;
                }
                const from = i;
                while (i + 1 < width && coverage[(i + 1) >>> 5] & 1 << ((i + 1) & 31))
                {
                    i++;
                }
                if (first)
                {
                    b.i32const(from).i32const(i).call(e.context.windowHit);
                    first = false;
                }
                else
                {
                    b.localGet(Local.addr).i32const(from).op(I32.add).widenGuest()
                        .localGet(Local.addr).i32const(i).op(I32.add).widenGuest()
                        .call(e.context.spanHit).op(I32.or);
                }
            }
        }
        else
        {
            b.i32const(1).i32const(0).call(e.context.windowHit);
        }
        leaveWindowIf(e, at, shared, 'window');
        e.close();
        e.close();
    }
    if (shared)
    {
        b.br(e.depthOf('windowsClean'));
        e.close();
        exitWindow(e, at);
        e.close();
    }
}

/**
 * The delta of the group whose window `id` is looked at next, its home's until asked: the
 * local where this window sets it, made that here; its complement where one before it of the
 * same origin did, whose frame this one's must be; 0 for a region that asks nothing.
 *
 * @param {E} e @param {WindowPlan} plan @param {number} id @param {number} before
 */
function groupAsks(e, plan, id, before){
    if (e.asks === null)
    {
        return 0;
    }
    const origin = plan.get(id, ORIGIN);
    let delta = plan.get(origin, LOCAL);
    if (!delta)
    {
        delta = e.localTypes.length + STATE_PARAMS;
        e.localTypes.push(ValType.i32);
        plan.set(origin, LOCAL, delta);
    }
    if (delta === before || ~delta === before)
    {
        return ~delta;
    }
    atHome(e, delta);
    return delta;
}

/** Ors into the look at a window whether one before it of its origin lay off its home.
 * @param {E} e @param {number} asked  `groupAsks`'s answer */
function orAsked(e, asked){
    if (asked < 0)
    {
        e.b.localGet(~asked).i32const(/** @type {number} */ (e.layout.runBase)).op(I32.xor)
            .op(I32.or);
    }
}

/**
 * Leaves a window of reads past the run, as the condition on the stack says, or asks for its
 * frame (`groupAsks`).
 * @param {E} e @param {number} at @param {boolean} shared @param {number} width
 * @param {number} asked
 */
function leaveOrAsk(e, at, shared, width, asked){
    if (asked === 0)
    {
        return leaveWindowIf(e, at, shared, 'run');
    }
    orAsked(e, asked);
    e.openAccessGuard('run', EMPTY);
    if (e.width.bits === 64)
    {
        beyond(e);
        leaveWindowIf(e, at, shared, 'beyond');
    }
    askFrame(e, width, asked < 0 ? ~asked : asked, asked < 0 ? SAME : 0, at, shared);
    e.close();
}

/** How a page is asked for: for an access ALONE, not a group's window; to be the SAME frame as
 * the window's before; the pages' flags TESTED by the caller. */
const ALONE = 1, SAME = 2, TESTED = 4;

/** Leaves, as the condition on the stack says, for bytes `askFrame` found no frame for.
 * @param {E} e @param {number} how @param {number} at @param {boolean} shared */
function leaveAsked(e, how, at, shared){
    if (!(how & ALONE))
    {
        leaveWindowIf(e, at, shared, 'frames');
        return;
    }
    e.openGuard('frames', EMPTY);
    notHere(e);
    e.close();
}

/**
 * Asks where the page of the `width` bytes at `addr`, off its home or past the run, lies: the
 * delta by the frame table goes into `local`, or is held to the one there (SAME). It leaves
 * (`leaveAsked`) where the bytes lie in two frames apart or a page is closed or put out. No
 * helper is called: V8 saves every register about a call. It holds as the table's do
 * (`takeFrameEntry`).
 *
 * @param {E} e @param {number} width @param {number} local
 * @param {number} how  ALONE, SAME and TESTED @param {number} [at] @param {boolean} [shared]
 */
function askFrame(e, width, local, how, at = 0, shared = false){
    const { b } = e;
    const same = (how & SAME) !== 0;
    const { given } = e.context;
    const found = same ? e.lazyLocal(ValType.i32, 'runDelta') : local;
    e.countMechanism(Mechanism.ASKED);
    b.localGet(Local.addr).i32const(16).op(I32.shrU).i32const(2).op(I32.shl)
        .loadAt('i32', mmuAt(given)).localTee(found).i32const(FRAME_ENTRY_BITS).op(I32.and);
    e.openGuard('frameBits', EMPTY);
    b.localGet(found).i32const(FRAME_CHECK).op(I32.and);
    e.openGuard('checked', EMPTY);
    notClosedAlone(e, found);
    if (!(how & TESTED))
    {
        for (const byte of width > 1 ? [0, width - 1] : [0])
        {
            pageIndex(e, byte);
            b.loadAt('i32_8u', pageFlagsAt(given)).i32const(shutTo(given, false)).op(I32.and)
                .op(I32.or);
        }
    }
    leaveAsked(e, how, at, shared);
    e.close();
    if (width > 1)
    {
        crossesFrame(e, width);
        b.localGet(found).i32const(Math.log2(FRAME_SEAM)).op(I32.shrU).op(I32.and);
        leaveAsked(e, how, at, shared);
    }
    b.localGet(found).i32const(~FRAME_ENTRY_BITS).op(I32.and).localSet(found);
    e.close();
    if (given.ramBase !== 0)
    {
        b.localGet(found).i32const(given.ramBase).op(I32.add).localSet(found);
    }
    if (same)
    {
        b.localGet(found).localGet(local).op(I32.ne);
        leaveAsked(e, how, at, shared);
    }
}

/** The delta of a page at its home: where the run lies, the page asked for lying anywhere, below
 * it too. @param {E} e @param {number} local */
const atHome = (e, local)=>e.b.i32const(/** @type {number} */ (e.layout.runBase)).localSet(local);

/** The local a single access's delta is asked into, armed and made its home's. @param {E} e */
function armAsked(e){
    const asks = /** @type {NonNullable<E['asks']>} */ (e.asks);
    asks.armed = e.lazyLocal(ValType.i32, 'asked');
    e.b.frames = asks;
    atHome(e, asks.armed);
    return asks.armed;
}

/** Asks for the single access at `addr`, or faults it. `far`, it may lie past 4 GiB, a miss the
 * frame table answers; `tested` as `askFrame`'s.
 * @param {E} e @param {number} size @param {number} local
 * @param {{ far: boolean, tested: boolean }} how */
function askOrFault(e, size, local, { far, tested }){
    if (far && e.width.bits === 64)
    {
        beyond(e);
        e.openGuard('beyond', EMPTY);
        faultHere(e);
        e.close();
    }
    askFrame(e, Math.max(size, 1), local, ALONE | (tested ? TESTED : 0));
}

/**
 * The plan's say of the instruction about to be emitted, or null: a region that asks takes an
 * access whose group finds it no delta of its own (`planDelta`) as one no group took, `push [m]`
 * among them, whose slot names no group.
 *
 * @template {object | null} T @param {E} e @param {T} plan @returns {T | null}
 */
export function plannedHere(e, plan){
    return e.asks !== null && plan instanceof WindowPlan && plan.access !== null
        && !(plan.slot & DELTA) ? null : plan;
}

/**
 * Leaves a window not clean, as the condition on the stack says. Hinted unlikely where no
 * guard holds it: inside one it is out of line already (`openAccessGuard`), and V8 keeps
 * each hint for the module's life.
 * @param {E} e @param {number} at @param {boolean} shared @param {string} name
 */
function leaveWindowIf(e, at, shared, name){
    if (shared)
    {
        if (e.guardAt < 0)
        {
            e.b.unlikely();
        }
        e.b.brIf(e.depthOf('windowHeld'));
        return;
    }
    e.openAccessGuard(name, EMPTY);
    exitWindow(e, at);
    e.close();
}

/**
 * HELD keeps the hash probe from returning here with nothing retired.
 * @param {E} e @param {number} at
 */
function exitWindow(e, at){
    // One that asks finds what there is to find: a window it leaves for is a false alarm.
    const vector = e.asks === null ? missVector(e, HELD) : HELD;
    if (at >= 0)
    {
        e.exitAt(at, Exit.UNTRANSLATED, vector);
        return;
    }
    e.blockRetired--;
    e.exitAt(e.current.eip, Exit.UNTRANSLATED, vector);
    e.blockRetired++;
}

// --- a loop's access streams ---
//
// A block that loops onto itself moves the registers its accesses go off by
// the same amount every turn when it changes them only by push, pop, a
// constant add, sub, inc or dec, a copy from one that moves so, or a string
// instruction's element (by its size: the loop is planned for DF clear, and
// its test finds DF set not clean). Each such group of accesses (one base,
// one index, one scale) is then a stream: its window moves by a fixed stride
// a turn. The turns a stride of at most 4096 bytes takes span at most three
// pages beyond the window, so the pages the next `turns` of every stream
// reach are tested once, before them -- against INACCESSIBLE, and against
// code, at the page, for a stream with a store -- and those turns run a copy
// of the body with no test on the streams' accesses (`emitHoistedLoop` in
// `region.js`). A window that is not clean, or turns spent, go back to the
// test; a window not clean runs the checked copy to the loop's end. An access
// off a register the block changes in another way is left to its own test.

/**
 * @typedef {{ base: number, index: number, scale: number, lo: number, hi: number,
 *     stride: number, store: boolean, tested?: boolean }} Stream
 *     tested: some access of it is a read tested where reads go untested (a string
 *     instruction's), which a page's flags fault
 * @typedef {{ base: number, index: number, scale: number, lo: number, hi: number,
 *     stride: number }} Range
 *     the values a long-mode loop's dword writes cut (`longWrite`), off a base and an
 *     index register as the turn found them: from `lo` to `hi` past them in a turn
 */

/**
 * A loop can share a test across turns when its accesses move at fixed strides.
 * @param {import('../decode/decoder.js').Instruction[]} instructions
 * @param {boolean} [long]  long mode's: sixteen registers, quadword pointers
 * @param {number} [codeBase]  the code block's (`placeOf`)
 * @param {Uint8Array} [descriptors]  the block's slice of the region's descriptors
 * @returns {{ plan: AccessSlots, streams: Stream[], turns: number,
 *     forward: boolean, ranges: Range[] } | null}
 */
export function planLoop(instructions, long = false, codeBase = 0, descriptors){
    const word = long ? 8 : 4;
    const plan = new AccessSlots(i32Table(instructions.length));
    const { slots } = plan;
    openTables();
    try
    {
        const values = freshValues(registerValues(long ? 16 : 8));
        const { sym, delta } = values;
        if (long)
        {
            values.isym = i32Table(16).fill(-1);
            values.iscale = i32Table(16).fill(1);
            values.cuts = [];
        }
        let forward = true;
        let strings = false;
        for (let i = 0; i < instructions.length; i++)
        {
            forward &&= !(flagsWritten(instructions[i]) & DF);
        }
        // Group by entry register pair immediately. Once the stride is
        // known we can discard whole streams and resolve the two-access slots.
        /** @type {(Stream & { id: number })[]} */
        const streams = [];
        for (let i = 0; i < instructions.length; i++)
        {
            const ins = instructions[i];
            const string = STRING_ACCESSES.get(ins.op);
            strings ||= STRING_POINTERS.has(ins.op);
            const descriptor = descriptors?.[i] ?? groupAccessesOf(ins, word);
            const made = string === undefined ? accessCount(descriptor)
                : forward && streamableString(ins) ? string.length : 0;
            let ids = 0;
            let flags = 0;
            let found = 0;
            for (let k = 0; k < made; k++)
            {
                const { base, index, scale, disp, size, store } = string === undefined
                    ? placeOf(ins, descriptor, word, k, codeBase)
                    : stringPlace(string[k], ins.size);
                const extra = base < 0 ? -1 : values.isym?.[base] ?? -1;
                if (index >= 0 && (extra >= 0 || (values.isym?.[index] ?? -1) >= 0))
                {
                    continue;
                }
                const root = base < 0 ? -1 : sym[base];
                const by = index < 0 ? extra : sym[index];
                if (root >= sym.length || by >= sym.length)
                {
                    continue;
                }
                const factor = extra < 0 ? scale : /** @type {Int32Array} */ (values.iscale)[base];
                const off = disp + (base >= 0 ? delta[base] : 0)
                    + (index >= 0 ? delta[index] * scale : 0);
                let id = findForm(streams, root, by, factor);
                if (id < 0)
                {
                    id = streams.length;
                    streams.push({ base: root, index: by, scale: factor, lo: off, hi: off + size,
                        stride: 0, store: false, id: 0 });
                }
                const stream = streams[id];
                stream.lo = Math.min(stream.lo, off);
                stream.hi = Math.max(stream.hi, off + size);
                stream.store ||= store;
                stream.tested ||= !readsOnly(ins) || string !== undefined;
                // At most 17 bases by 17 indices by four scales.
                ids |= (id + 1) << (k * 11);
                flags = size << 1 | (store ? 1 : flags & 1);
                found++;
            }
            if (found === made)
            {
                slots[i] = ids << 8 | flags;
            }
            if (!long || !longWrite(ins, values))
            {
                effect(ins, values, forward, word);
            }
        }
        let count = 0;
        let widest = 0;
        for (let i = 0; i < streams.length; i++)
        {
            const stream = streams[i];
            const { base, index, scale } = stream;
            if (!fixedRegister(values, base) || !fixedRegister(values, index))
            {
                continue;
            }
            const stride = (base < 0 ? 0 : delta[base]) + (index < 0 ? 0 : delta[index] * scale);
            if (stream.hi - stream.lo <= 4096 && Math.abs(stride) <= 4096)
            {
                stream.stride = stride;
                widest = Math.max(widest, Math.abs(stride));
                stream.id = ++count;
            }
        }
        if (!count)
        {
            return null;
        }
        for (let i = 0; i < slots.length; i++)
        {
            const pair = slots[i] >>> 8;
            if (!pair)
            {
                continue;
            }
            const one = streams[(pair & 2047) - 1].id;
            const two = pair >>> 11 ? streams[(pair >>> 11) - 1].id : one;
            const flags = slots[i] & 255;
            slots[i] = one && two ? (one === two ? one << GROUP : 0)
                | (flags >> 1) << SIZE | (flags & 1 ? WRITE : 0) : 0;
        }
        for (let i = 0; i < streams.length; i++)
        {
            const stream = streams[i];
            if (stream.id)
            {
                streams[stream.id - 1] = stream;
            }
        }
        streams.length = count;
        plan.streams = streams;
        const turns = widest === 0 ? 1 << 16 : 1 + Math.floor(4096 / widest);
        return { plan, streams, turns, forward: forward && strings, ranges: rangesOf(values) };
    }
    finally
    {
        closeTables();
    }
}

/** @param {Values} values @param {number} r */
function fixedRegister(values, r){
    return r < 0 || values.sym[r] === r && (values.isym?.[r] ?? -1) < 0;
}

/** @param {Range[]} rows @param {number} base @param {number} index @param {number} scale */
function findForm(rows, base, index, scale){
    for (let i = 0; i < rows.length; i++)
    {
        const row = rows[i];
        if (row.base === base && row.index === index && row.scale === scale)
        {
            return i;
        }
    }
    return -1;
}

/** A cut of a value no entry register holds cannot constrain a stream.
 * @param {Values} values @param {number} at */
function cut(values, at){
    const base = values.sym[at];
    const index = /** @type {Int32Array} */ (values.isym)[at];
    if (base >= values.sym.length || index >= values.sym.length)
    {
        return;
    }
    const scale = index < 0 ? 1 : /** @type {Int32Array} */ (values.iscale)[at];
    const rows = /** @type {Range[]} */ (values.cuts);
    const i = findForm(rows, base, index, scale);
    const d = values.delta[at];
    if (i < 0)
    {
        rows.push({ base, index, scale, lo: d, hi: d, stride: 0 });
    }
    else
    {
        rows[i].lo = Math.min(rows[i].lo, d);
        rows[i].hi = Math.max(rows[i].hi, d);
    }
}

/** @param {Values} values */
function rangesOf(values){
    const rows = values.cuts ?? [];
    let count = 0;
    for (let i = 0; i < rows.length; i++)
    {
        const { base, index, scale } = rows[i];
        if (fixedRegister(values, base) && fixedRegister(values, index))
        {
            rows[i].stride = values.delta[base] + (index < 0 ? 0 : values.delta[index] * scale);
            rows[count++] = rows[i];
        }
    }
    rows.length = count;
    return rows;
}

/** @param {import('../decode/decoder.js').Instruction} ins */
function streamableString(ins){
    const { prefixes } = ins;
    return !prefixes.rep && !prefixes.repne && !prefixes.lock && !prefixes.address
        && !ins.operands.some(o=>o.kind === 'mem' && (o.segment === 4 || o.segment === 5));
}

/** @param {[number, boolean]} access @param {number} size */
function stringPlace(access, size){
    PLACE.base = access[0];
    PLACE.index = -1;
    PLACE.scale = 1;
    PLACE.disp = 0;
    PLACE.size = size;
    PLACE.store = access[1];
    return PLACE;
}

/**
 * Leaves 1 on the stack when every page the streams reach in the next
 * `turns` turns is accessible, and holds no code where a stream stores; 0
 * otherwise. Each stream's reach is at most 8192 bytes, so its first page,
 * the one 4096 bytes on and its last cover it. A watched page a stream
 * stores to is marked written then (`codeHit`), before any of its stores.
 *
 * @param {E} e @param {Stream[]} streams @param {number} turns
 * @param {boolean} [forward]  the streams move as they do with DF clear: 0
 *     when it is set
 * @param {Range[]} [ranges]  values the turns cut to 32 bits: 0 unless each
 *     lies in [0, 2^32) through the turns
 */
export function emitStreamWindow(e, streams, turns, forward = false, ranges = []){
    const { b } = e;
    const table = pageFlagsAt(e.layout);
    if (forward)
    {
        b.localGet(Local.flags).i32const(DF).op(I32.and);
    }
    else
    {
        b.i32const(0);
    }
    const long = e.width.bits === 64;
    for (const stream of streams)
    {
        const span = (turns - 1) * stream.stride;
        const from = stream.lo + Math.min(0, span);
        const width = stream.hi - stream.lo + Math.abs(span);
        if (long)
        {
            // Long mode's registers are quadwords: the reach lies inside the
            // 4 GiB window, or the window is not clean.
            if (stream.base >= 0)
            {
                b.localGet(registerLocal(e, stream.base));
            }
            else
            {
                b.i64const(0n);
            }
            if (stream.index >= 0)
            {
                b.localGet(registerLocal(e, stream.index)).i64const(stream.scale)
                    .op(I64.mul).op(I64.add);
            }
            b.i64const(from).op(I64.add).localTee(Local.t64)
                .localGet(Local.t64).i64const(width - 1).op(I64.add).op(I64.or)
                .i64const(32n).op(I64.shrU);
            highBeyond(e);
            b.op(I32.or);
            b.localGet(Local.t64).op(I64.wrap).localSet(Local.addr);
            if (e.space !== null)
            {
                // A space's frames and pages are found by the whole address (`frameSlot`).
                b.localGet(Local.t64).localSet(e.space.whole);
            }
        }
        else
        {
            if (stream.base >= 0)
            {
                b.localGet(registerLocal(e, stream.base));
            }
            else
            {
                b.i32const(0);
            }
            if (stream.index >= 0)
            {
                b.localGet(registerLocal(e, stream.index)).i32const(stream.scale).op(I32.mul)
                    .op(I32.add);
            }
            b.i32const(from | 0).op(I32.add).localSet(Local.addr);
            if (!stream.store && stream.tested !== true && readsWrapped(e.context)
                && width <= ramAlways(e.layout))
            {
                // A stream that only reads, where reads go untested: its reach in one
                // run of frames with no page closed is all the unchecked copy needs. With
                // no frame table, inside RAM, a read there being the one its address
                // wrapped into RAM makes -- one compare, where the pages' flags were
                // three loads. A growing layout's RAM is what its wrap word says now: the
                // mask less the width, plus two.
                if (e.frames !== null)
                {
                    streamFrame(e, stream, width, 'leave');
                    b.op(I32.or);
                }
                if (e.frames === null && e.layout.runBase !== undefined)
                {
                    pastRun(e, width);
                    b.op(I32.or);
                }
                else if (e.frames === null || e.layout.wrap !== undefined)
                {
                    b.localGet(Local.addr);
                    if (e.layout.wrap !== undefined)
                    {
                        wrapMask(b, e.layout);
                        b.i32const(width - 2).op(I32.sub);
                    }
                    else
                    {
                        b.i32const(e.layout.ramSize - width + 1 | 0);
                    }
                    b.op(I32.geU).op(I32.or);
                }
                continue;
            }
        }
        if (width - 1 > 8192)
        {
            // Three pages' flags cover no more.
            throw new Error(`emit: a stream window of ${width} bytes`);
        }
        const bits = e.context.shut | (stream.store ? PageFlag.HAS_CODE : 0);
        const reach = [0, Math.min(4096, width - 1), width - 1];
        reach.forEach((at, k)=>{
            pageIndex(e, at, true);
            loadFlags(e, table, 'i32_8u');
            if (k > 0)
            {
                b.op(I32.or);
            }
        });
        if (stream.store)
        {
            // A watched page is marked written here, every page the turns may
            // reach, and the turns run untested as on pages written already:
            // left to the checked copy, a loop filling a watched buffer ran
            // every store tested to its end, three times as slow. Out of the
            // way: few pages are watched, and its calls inline had the host's
            // compiler spill the loop's registers on the way every window
            // test takes (a Crysis loop's head stored eleven to its frame).
            b.localTee(Local.pflags).i32const(PageFlag.WATCH).op(I32.and);
            b.unlikely().if(EMPTY);
            for (const at of reach)
            {
                b.localGet(Local.addr);
                if (at !== 0)
                {
                    b.i32const(at).op(I32.add);
                }
                b.widenGuest().call(e.context.codeHit).drop();
            }
            b.end();
            b.localGet(Local.pflags);
        }
        // This stream's flagged pages, into the word under it.
        b.i32const(bits).op(I32.and).op(I32.or);
        if (e.frames !== null)
        {
            streamFrame(e, stream, width, 'tested');
            b.op(I32.or);
        }
    }
    for (const range of ranges)
    {
        const span = (turns - 1) * range.stride;
        b.localGet(registerLocal(e, range.base));
        if (range.index >= 0)
        {
            b.localGet(registerLocal(e, range.index)).i64const(range.scale)
                .op(I64.mul).op(I64.add);
        }
        b.localTee(Local.t64).i64const(range.lo + Math.min(0, span)).op(I64.add)
            .localGet(Local.t64).i64const(range.hi + Math.max(0, span)).op(I64.add)
            .op(I64.or).i64const(reachBits(e)).op(I64.shrU).op(I64.wrap)
            .op(I32.or);
    }
    b.op(I32.eqz);
}

/**
 * An access the block's plan took into a group: nothing to emit, the group's
 * check having covered it. Answers false for an access outside the plan.
 *
 * @param {E} e @param {number} size @param {boolean} store
 */
function planned(e, size, store){
    const plan = e.memPlan;
    if (plan === null || plan.access === null)
    {
        return false;
    }
    // The one memory operand may be read twice (comiss reads it for each
    // flag); any access of another size is not the one planned.
    if (size !== plan.size || (store && !plan.store))
    {
        throw new Error(`memory plan: ${e.current.op} at ${e.current.eip.toString(16)}`
            + ` accesses ${size}${store ? ' (store)' : ''}, not as planned`);
    }
    e.accessUsed[e.at] = 1;
    if (e.frames !== null)
    {
        e.frames.armed = planDelta(e, plan);
    }
    else if (e.asks !== null && planDelta(e, plan) >= 0)
    {
        e.asks.armed = planDelta(e, plan);
        e.b.frames = e.asks;
    }
    // A read a group that tests no flags took: wrapped into RAM as an untested read
    // is (`checkAccess`), with the group's delta where the instruction has one. Flat,
    // the group's look at the run's ends was all of its test.
    return store || plan.loose !== true || e.frames === null;
}

/**
 * The local of the frame delta the memory plan arms its access with (`planned`), or
 * -1: the group's, made at its check before the instruction, or a loop's stream's.
 * A window off esp in a loose module is checked nowhere (`emitGroupChecks`), so it
 * finds its own frame, or the stack's through esp itself (`armStack`).
 *
 * @param {E} e @param {NonNullable<E['memPlan']>} plan
 */
function planDelta(e, plan){
    if (plan instanceof WindowPlan)
    {
        const id = plan.slot >>> GROUP;
        return plan.slot & DELTA && !(e.context.looseStacks === true && plan.looseStack(id))
            ? plan.get(id, LOCAL) || -1 : -1;
    }
    const stream = plan.streams?.[(plan.slot >>> GROUP) - 1];
    return stream ? e.frameDeltas.get(stream) ?? -1 : -1;
}

/**
 * The delta local a planned access of the current instruction takes and then needs
 * no address but its low half (`planned`), or -1: none planned, none found, or a read
 * of a group that tests no flags, which `checkAccess` goes on to test.
 *
 * @param {E} e @param {boolean} store
 */
export function plannedDelta(e, store){
    const plan = e.memPlan;
    return e.frames === null || plan === null || plan.access === null
        || (!store && plan.loose === true) ? -1 : planDelta(e, plan);
}

/**
 * Whether the access `prepare` is about to check adds a delta known without its address:
 * the stack's or its fixed frame's (`armKnown`), as `stackNext` and `fixedNext` say.
 *
 * @param {E} e @param {number} size
 */
export function armsKnown(e, size){
    return e.frames !== null && (e.stackNext ? !e.stackRebased : e.fixedNext >= 0
        && !(e.frameFallback & 2) && (e.fixedNext & 0xffff) <= 0x10000 - size);
}

/** The constant `leftUnwritten` marks its place with, the local's number after it. */
export const UNWRITTEN_MARK = 0x6b5b1e57;

/**
 * A scratch local the emitter leaves unwritten here, taking it that nothing reads it before
 * its next write: marked in a test's build, where `unwritten.itest.js` proves it.
 * @param {E} e @param {number} local
 */
export function leftUnwritten(e, local){
    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && e.context.markUnwritten)
    {
        e.b.i32const(UNWRITTEN_MARK).drop().i32const(local).drop();
    }
}

/**
 * Whether an access off esp a group took needs no address of its own: its test is the
 * group's and its delta known, so nothing but the access asks where it lies.
 *
 * @param {E} e @param {number} size @param {boolean} store
 */
export function addressUnasked(e, size, store){
    const plan = e.memPlan;
    if (plan === null || plan.access === null || e.context.undo !== undefined)
    {
        return false;
    }
    // A read of a group that tests no flags is wrapped into RAM by its address.
    const tested = store || plan.loose !== true;
    return e.frames === null ? tested
        : (planDelta(e, plan) >= 0 || armsKnown(e, size))
            && (tested || e.layout.wrap === undefined && wrapsRead(e, store));
}

/**
 * Pushes whether the turns' reach, `width` bytes from `addr`, lies in frames
 * apart in the RAM; the first frame's delta, which every access of the turns
 * then adds (`planned`), into the stream's local. The reach is at most two
 * frames (`planLoop`'s turns), so its two ends' entries the same mean one run.
 *
 * @param {E} e @param {Stream} stream @param {number} width
 * @param {ClosedPages} pages
 */
function streamFrame(e, stream, width, pages){
    if (width > FRAME_REACH)
    {
        throw new Error(`emit: a stream window of ${width} bytes, past what one frame's entry`
            + ' vouches for');
    }
    const first = e.frameDelta(stream);
    openWindow(e, width, first, true, pages, ValType.i32);
    e.b.else().i32const(0);
    closeWindow(e, first, true);
}

/**
 * The widest window one frame table entry vouches for (`openWindow`): its frame and,
 * where the entry has no SEAM, the next one, which a window no wider than a frame reaches.
 */
export const FRAME_REACH = 0x10000;

/**
 * How a window takes a frame with a closed page, whose entry has CHECK with CLOSED its
 * one reason, and whose open pages are read in place (Cellar's frame-table): `tested`,
 * the caller tests the window's pages after; `test`, they are tested here, the window
 * lying in two pages; `leave`, the window leaves, its pages tested nowhere.
 *
 * @typedef {'tested' | 'test' | 'leave'} ClosedPages
 */

/**
 * Whether `width` bytes from `addr` may not take the first frame's entry, which goes into
 * `first` without its bits: CHECK (a closed page as `pages` says), or SEAM and the bytes
 * run past the frame's end. Pushed inside the branch for an entry with a bit, of `type`,
 * which `closeWindow` ends.
 * @param {E} e @param {number} width @param {number} first
 * @param {boolean | number} whole  where the address is held @param {ClosedPages} pages
 * @param {number} type
 */
function openWindow(e, width, first, whole, pages, type){
    frameSlot(e, whole);
    loadEntry(e).localTee(first);
    entryLow(e).i32const(FRAME_CHECK | FRAME_SEAM).op(I32.and);
    e.openAccessGuard('frameBits', type);
    settleEntry(e, width, first, whole, pages);
}

/**
 * Makes the entry with a bit in `local` the delta of `width` bytes at `addr` and pushes whether
 * they may not take it. SEAM alone, as a stack's last frame has, asks whether they run past the
 * frame's end. CHECK is rare, and a call kept for it had V8 save registers about it, never made:
 * a region takes no frame of its to have a closed page, leaves where one has, and is formed
 * again asking `frameEntry` (`FrameFallback.CLOSED`), whose answer has the low bit up for no.
 *
 * @param {E} e @param {number} width @param {number} local
 * @param {boolean | number} whole  where the address is held @param {ClosedPages} pages
 */
function settleEntry(e, width, local, whole, pages){
    const { b } = e;
    const long = e.layout.entryBytes === 8;
    entryOf(e, local).i32const(FRAME_CHECK).op(I32.and);
    if (pages === 'leave' || !e.framesClosed)
    {
        if (width > 1)
        {
            crossesFrame(e, width);
            b.op(I32.or);
        }
        // Without CHECK the bit it has is SEAM.
        b.localGet(local);
        long ? b.i64const(BigInt(FRAME_SEAM)).op(I64.xor) : b.i32const(FRAME_SEAM).op(I32.xor);
        b.localSet(local);
        return;
    }
    b.if(deltaType(e.layout));
    pushGuest(e, whole);
    b.i32const(pages === 'test' ? ~(width - 1) : width - 1).localGet(local)
        .call(e.context.frameEntry);
    b.else().localGet(local);
    long ? b.i64const(BigInt(FRAME_SEAM)).op(I64.xor) : b.i32const(FRAME_SEAM).op(I32.xor);
    if (width > 1)
    {
        crossesFrame(e, width);
        long ? b.op(I64.extendU).op(I64.or) : b.op(I32.or);
    }
    b.end().localTee(local);
    entryLow(e).i32const(1).op(I32.and);
}

/** Pushes the address a helper takes (`frameEntry`), as `pageIndex` finds it.
 * @param {E} e @param {boolean | number} whole */
function pushGuest(e, whole){
    const { b } = e;
    if (e.layout.space === undefined)
    {
        b.localGet(Local.addr);
    }
    else if (typeof whole === 'number')
    {
        b.i64const(BigInt(whole));
    }
    else if (e.space !== null && whole && !e.space.flat)
    {
        b.localGet(e.space.whole);
    }
    else
    {
        b.localGet(Local.addr).op(I64.extendU);
    }
}

/** The end of `openWindow`'s branch.
 * @param {E} e @param {number} first @param {boolean | number} whole */
function closeWindow(e, first, whole){
    e.close();
    // Either way its delta now, of the whole address: its high half added.
    addHigh(e, first, whole);
}

/**
 * Pushes whether the entry in `local` is other than CHECK with CLOSED its one reason: a
 * frame paged out, trimmed or not mapped, where it has CHECK.
 *
 * @param {E} e @param {number} local
 */
function notClosedAlone(e, local){
    entryOf(e, local).i32const(FRAME_CHECK | FRAME_CLOSED | FRAME_OUT | FRAME_TRIMMED)
        .op(I32.and).i32const(FRAME_CHECK | FRAME_CLOSED).op(I32.ne);
}

/**
 * Emits code every address of which lies below 4 GiB, as its emitter has tested:
 * in a space, its frames are found by the address alone (`Body.space`'s `low`),
 * not with a whole address another access left.
 *
 * @template T @param {E} e @param {() => T} emit
 * @returns {T}
 */
export function belowFourGiB(e, emit){
    if (e.space === null)
    {
        return emit();
    }
    e.space.low = true;
    try
    {
        return emit();
    }
    finally
    {
        e.space.low = e.space.flat;
    }
}

/**
 * The memory's address of the guest address on the stack: its frame's delta
 * added where the frame table is (`roadmap/mmu.md`), then the RAM's place. What
 * a bulk copy or fill, or a helper handed an address, takes in place of a
 * guest access's own (`Body.framed`); the bytes from it lie in the address's
 * frame, which the caller has seen to.
 *
 * @param {E} e
 */
export function placedAddress(e){
    if (e.frames !== null)
    {
        // The delta its check armed, where one did (`Body.framed`).
        e.b.framed(undefined, false, 0);
    }
    else
    {
        e.b.guestAddress(undefined, undefined);
    }
    const base = e.b.settled(e.layout.ramBase);
    if (base !== 0)
    {
        e.b.i32const(base).op(I32.add);
    }
}

/** What in an entry says its frame's bytes are not where it points. */
const AWAY = FRAME_OUT | FRAME_TRIMMED;

/**
 * Takes the frame of the i32 guest address in `pointer` for accesses made with no check of
 * their own (`inFrame`), and pushes whether it is away: not filled yet, paged out or
 * trimmed, which the page flags do not say. The entry is loaded once, for the test and for
 * the delta: loaded again, another thread may have put the frame out since, and what is
 * written goes to the null frame and is lost.
 *
 * @param {E} e @param {number} pointer
 */
export function takeFrame(e, pointer){
    const { b } = e;
    if (e.frames === null)
    {
        b.i32const(0);
        return;
    }
    const entry = e.frameDelta(pointer);
    b.localGet(pointer).frameSlot();
    loadEntry(e).localTee(entry);
    entryLow(e).i32const(AWAY).op(I32.and);
    maskEntry(e, entry);
}

/**
 * `takeFrame` for the `bytes` (a local, not 0) from `pointer` on: pushes too whether a frame
 * they go on into is away or does not lie next in the RAM.
 *
 * @param {E} e @param {number} pointer @param {number} bytes
 */
export function takeFrames(e, pointer, bytes){
    const { b } = e;
    takeFrame(e, pointer);
    if (e.frames === null)
    {
        return;
    }
    const wide = e.layout.entryBytes === 8;
    const away = e.lazyLocal(ValType.i32, 'runAway');
    const at = e.lazyLocal(ValType.i32, 'runAt');
    const last = e.lazyLocal(ValType.i32, 'runEnd');
    b.localSet(away);
    b.localGet(pointer).i32const(16).op(I32.shrU).localSet(at);
    b.localGet(pointer).localGet(bytes).op(I32.add).i32const(1).op(I32.sub)
        .i32const(16).op(I32.shrU).localSet(last);
    b.block(EMPTY);
    b.loop(EMPTY);
    b.localGet(at).localGet(last).op(I32.geU).brIf(1);
    b.localGet(at).i32const(1).op(I32.add).localTee(at).i32const(wide ? 3 : 2).op(I32.shl);
    loadEntry(e).localGet(e.frameDelta(pointer)).op(wide ? I64.xor : I32.xor);
    if (wide)
    {
        b.i64const(DELTA_MASK | BigInt(AWAY)).op(I64.and).i64const(0n).op(I64.ne);
    }
    else
    {
        b.i32const(~FRAME_ENTRY_BITS | AWAY).op(I32.and);
    }
    b.localGet(away).op(I32.or).localTee(away).op(I32.eqz).brIf(0);
    b.end();
    b.end();
    b.localGet(away);
}

/**
 * Emits accesses whose addresses lie in the frame `takeFrame` took for `pointer`.
 *
 * @template T @param {E} e @param {number} pointer @param {() => T} emit
 * @returns {T}
 */
export function inFrame(e, pointer, emit){
    if (e.frames === null)
    {
        unarm(e);
        return emit();
    }
    e.frames.armed = e.frameDelta(pointer);
    try
    {
        return emit();
    }
    finally
    {
        e.frames.armed = -1;
    }
}

/** `placedAddress` of an address in the frame `takeFrame` took for `pointer`.
 * @param {E} e @param {number} pointer */
export function placedIn(e, pointer){
    if (e.frames !== null)
    {
        e.frames.armed = e.frameDelta(pointer);
    }
    else
    {
        unarm(e);
    }
    placedAddress(e);
    unarm(e);
}

/**
 * The end of the addresses the code may fix a read at: every 32-bit one where the frame
 * table and the page flags answer for each, the RAM's end where the memory is the RAM.
 *
 * @param {E} e
 */
export const fixedEnd = e=>(e.frames !== null && e.layout.wrap === undefined ? 2 ** 32
    : e.layout.ramSize);

/** Pushes no place, for a helper handed none: 0, a memory64's i64. @param {E} e */
export function noPlace(e){
    if (e.layout.address === 'i64')
    {
        e.b.i64const(0n);
    }
    else
    {
        e.b.i32const(0);
    }
}

/**
 * A local holding the memory's address of the guest address in `pointer`
 * (`placedAddress`) in the frame taken for it (`takeFrame`), for a run of accesses on its
 * page.
 *
 * @param {E} e @param {number} pointer @param {'to' | 'from'} use
 */
export function placedPointer(e, pointer, use){
    // A memory64's place is an i64 (`Body.memory64`).
    const local = e.lazyLocal(e.layout.address === 'i64' ? ValType.i64 : ValType.i32, use);
    e.b.localGet(pointer);
    inFrame(e, pointer, ()=>placedAddress(e));
    e.b.localSet(local);
    return local;
}

/**
 * Pushes how many bytes the place of the guest address in `to` lies past that of `from`, both
 * in frames taken (`takeFrame`): one frame may lie at two addresses, so a copy that overlaps
 * itself is told by the memory. Of a memory64 the low half, which says no less often that two
 * runs overlap. Flat, every frame lies at its home and the addresses say it.
 *
 * @param {E} e @param {number} to @param {number} from
 */
export function leadOf(e, to, from){
    const { b } = e;
    for (const pointer of [to, from])
    {
        b.localGet(pointer);
        if (e.frames !== null)
        {
            placedIn(e, pointer);
        }
    }
    if (e.frames !== null && e.layout.address === 'i64')
    {
        b.op(I64.sub).op(I64.wrap);
        return;
    }
    b.op(I32.sub);
}

/**
 * No delta armed for the next access: one an earlier access of the instruction
 * armed (`framed` leaves it for the instruction's other accesses of its address)
 * belongs to another address.
 *
 * @param {E} e
 */
function unarm(e){
    if (e.frames !== null)
    {
        e.frames.armed = -1;
    }
    else
    {
        e.b.frames = null;
    }
}

/**
 * The next access is through the stack pointer: it adds the stack's delta
 * (`RegionEmitter.stackDelta`) unless its group found one. A stack lies in one
 * run of frames (`roadmap/mmu.md`), so no access of it crosses a seam.
 *
 * @param {E} e
 */
export function armStack(e){
    if (!e.stackRebased && e.frames !== null && e.frames.armed < 0)
    {
        e.usesStackDelta = true;
        e.frames.armed = e.stackDelta();
    }
}

/** The guest page an address the code fixes lies on: a RIP-relative address of a code block past
 * 4 GiB names a frame past 65 535. @param {E} e @param {number} at */
const pageAt = (e, at)=>(e.space !== null ? Math.floor(at / 4096) & spacePagesMask(e.layout)
    : Math.floor(at / 4096));

/**
 * The next access is of `size` bytes at `address`, which the code fixes: it
 * adds its frame's delta, loaded where the registers are (`fixedFrameDelta`),
 * unless its group found one or it runs past its frame's end.
 *
 * @param {E} e @param {number} address @param {number} size
 */
export function armFixed(e, address, size){
    if (!(e.frameFallback & 2) && e.frames !== null && e.frames.armed < 0
        && (address & 0xffff) <= 0x10000 - size)
    {
        e.frames.armed = e.fixedFrameDelta(Math.floor(address / 0x10000),
            pageAt(e, address), pageAt(e, address + size - 1));
    }
}

/**
 * Pushes whether a frame the code addresses fixed, its entry in `local`, may not be
 * taken: CHECK for any reason but CLOSED alone, or a closed page among `pages`, the
 * pages its fixed accesses reach. A fixed read where reads go untested tests no page
 * of its own, so these are tested where its delta is loaded; a frame that held one
 * closed page elsewhere left every region addressing it at its entry.
 *
 * @param {E} e @param {number} local @param {Iterable<number>} pages
 */
export function fixedFrameMiss(e, local, pages){
    const { b } = e;
    // The pages looked at only under CHECK: the common entry is one test.
    entryOf(e, local).i32const(FRAME_CHECK).op(I32.and);
    b.unlikely().if(ValType.i32);
    notClosedAlone(e, local);
    let first = true;
    for (const page of pages)
    {
        b.i32const(page);
        loadFlags(e, pageFlagsAt(e.layout), 'i32_8u');
        if (!first)
        {
            b.op(I32.or);
        }
        first = false;
    }
    if (!first)
    {
        b.i32const(e.context.shut).op(I32.and).op(I32.or);
    }
    b.else().i32const(0).end();
}

/** How `checkAccess` tests a stack access: a dword's address, rsp's low half, the whole of it. */
const STACK_32 = Object.freeze({ window: false, whole: false });
const STACK_LOW = Object.freeze({ window: false, whole: true });
const STACK_WIDE = Object.freeze({ window: true, whole: true });

/**
 * Sets `addr` to the stack pointer and checks a `size`-byte access there.
 *
 * @param {E} e @param {number} size
 */
export function stackAccess(e, size){
    const low = e.width.bits === 64
        && (e.memPlan?.access != null || e.context.looseStacks === true);
    if (low)
    {
        // A stream's window test covered it, the window included; or the
        // stack is loose, its accesses tested no more than esp's are at 32
        // bits: rsp's low half addresses it, and an rsp a program moved past
        // the 4 GiB window reads there rather than faulting.
        stackLow(e, 0);
    }
    else if (e.width.bits === 64)
    {
        e.b.localGet(registerLocal(e, 4));
        windowAddress(e);
    }
    else
    {
        e.b.localGet(registerLocal(e, 4)).localSet(Local.addr);
    }
    if (e.context.looseStacks === true)
    {
        // Its own delta, not one an earlier access of the instruction left armed.
        unarm(e);
        planned(e, size, false);
        armStack(e);
        return;
    }
    e.stackNext = true;
    // rsp's low half has no window to test.
    checkAccess(e, size, e.width.bits !== 64 ? STACK_32 : low ? STACK_LOW : STACK_WIDE);
}

/**
 * Long mode's untested stack address, rsp less `below`, into `addr` as its low
 * half - and, in a space past 4 GiB, the whole of it into `whole` where anything
 * looks the address up (`Body.space`): the last access before it may have left
 * another there (a store through a pointer past 4 GiB, then a `ret` reading below
 * it), and a push below a 4 GiB line of the space borrows from the high half.
 *
 * @param {E} e @param {number} below
 */
export function stackLow(e, below){
    const rsp = registerLocal(e, 4);
    if (e.space !== null && (e.stackRebased || e.context.looseStacks !== true))
    {
        // The whole of it, where its frame and pages are found, one past the space
        // inside their tables; the low half its own 32-bit sum, as in 4 GiB, which
        // the host folds into the access. A loose stack's access, not rebased, is
        // tested nowhere and adds the stack's delta or its group's (`armStack`,
        // `planned`), which the low half alone takes.
        e.b.localGet(rsp);
        if (below !== 0)
        {
            e.b.i64const(below).op(I64.sub);
        }
        e.b.localSet(e.space.whole);
    }
    e.b.localGet(rsp).op(I64.wrap);
    if (below !== 0)
    {
        e.b.i32const(below).op(I32.sub);
    }
    e.b.localSet(Local.addr);
}

/**
 * Long mode's address of an access, the i64 on the stack, into `addr`
 * as its low 32 bits, the whole of it kept (`windowLocal`) for the access's
 * `checkAccess` (`window`) to fault (#GP) where any of its bytes lies past the
 * space, as the processor faults on an address no page maps there.
 *
 * @param {E} e
 */
export function windowAddress(e){
    e.b.localTee(windowLocal(e)).op(I64.wrap).localSet(Local.addr);
}

/**
 * Where `windowAddress` keeps the whole address: `t64`, or in a space `whole`,
 * where its page and frame are found too (`Body.space`).
 *
 * @param {E} e
 */
const windowLocal = e=>e.space?.whole ?? Local.t64;

/**
 * The bits of an address code may reach: its space's, and in flat code over a run the 32 its
 * run lies in, everything past them left for a region that reads the table.
 *
 * @param {E} e
 */
const reachBits = e=>(e.space?.flat ? 32 : spaceBits(e.layout));

/**
 * Pushes, as an i32, whether the address `windowAddress` kept lies past the
 * space: its bits from the space's (`spaceBits`, 32 for 4 GiB) on.
 *
 * @param {E} e
 */
function beyond(e){
    e.b.localGet(windowLocal(e)).i64const(32n).op(I64.shrU);
    highBeyond(e);
}

/**
 * The i64 address's high half on the stack made, as an i32, whether the address
 * lies past the space: the half itself in 4 GiB, its bits from the space's on in a
 * larger one - a mask, where a shift by the space's bits had the host's compiler
 * cut the i64 to 32 bits in an instruction of its own.
 *
 * @param {E} e
 */
function highBeyond(e){
    e.b.op(I64.wrap);
    const bits = reachBits(e);
    if (bits > 32)
    {
        e.b.i32const(-(2 ** (bits - 32))).op(I32.and);
    }
}

/**
 * Pushes the index of the page holding `addr` + `delta`, its byte in the page flags;
 * a space's is the whole address's page (`Body.space`). `whole`: true, the address
 * in `whole`; a number, the address the code fixes; false, in `addr` with `whole`'s
 * high half. ponytail: an access across a space's 4 GiB line finds its last byte's
 * page below the line; an i64 sum when a program keeps data across one.
 *
 * @param {E} e @param {number} [delta] @param {boolean | number} [whole]
 */
function pageIndex(e, delta = 0, whole = false){
    const { b } = e;
    if (e.space !== null && typeof whole === 'number')
    {
        b.i32const((whole + delta) / 4096 & spacePagesMask(e.layout));
        return;
    }
    if (e.space !== null && whole && !e.space.flat)
    {
        b.localGet(e.space.whole);
        if (delta !== 0)
        {
            b.i64const(delta).op(I64.add);
        }
        b.i64const(12n).op(I64.shrU).op(I64.wrap).i32const(spacePagesMask(e.layout)).op(I32.and);
        return;
    }
    b.localGet(Local.addr);
    if (delta !== 0)
    {
        b.i32const(delta).op(I32.add);
    }
    if (e.space !== null && !e.space.flat)
    {
        // The whole address's page (`Body.space`) with the pages `addr` lies from
        // its low half - none where it is that half, and the engine sees so
        // (`Body.widenGuest`). Inside the table whatever the address: one past the
        // space faults on its own test, after its flags are read.
        b.localGet(e.space.whole).op(I64.wrap).op(I32.xor).i32const(12).op(I32.shrU)
            .localGet(e.space.whole).i64const(12n).op(I64.shrU).op(I64.wrap)
            .i32const(spacePagesMask(e.layout)).op(I32.and).op(I32.xor);
        return;
    }
    b.i32const(12).op(I32.shrU);
}

/**
 * Pushes the offset of `addr`'s entry in the frame table (`Body.frameSlot`). Where
 * `whole` holds the address (`checkAccess`'s `whole`), from it alone: its bits from
 * 16 on as four bytes an entry, in one shift and one mask, the mask keeping an
 * address past the space inside the table as `pageIndex` keeps it.
 *
 * @param {E} e @param {boolean | number} whole  where the address is held (`pageIndex`)
 */
function frameSlot(e, whole){
    // Four bytes an entry, a memory64's eight.
    const width = e.layout.entryBytes ?? 4;
    if (e.space !== null && typeof whole === 'number')
    {
        e.b.i32const(Math.floor(whole / 0x10000) * width & e.space.frameMask);
        return;
    }
    if (e.space !== null && whole)
    {
        e.b.localGet(e.space.whole).i64const(width === 8 ? 13n : 14n).op(I64.shrU)
            .op(I64.wrap).i32const(e.space.frameMask).op(I32.and);
        return;
    }
    e.b.localGet(Local.addr).frameSlot();
}

/**
 * Leaves with #GP where the `size`-byte access whose whole address
 * `windowAddress` kept reaches past the space: a test of its own, for an access
 * the page flags do not test.
 *
 * @param {E} e @param {number} size
 */
function windowTest(e, size){
    const { b } = e;
    // Past the space where its last byte is: one compare, unsigned, which takes
    // an address near 2^64 (a negative pointer) as past it too.
    b.localGet(windowLocal(e))
        .i64const(2 ** reachBits(e) - Math.max(size, 1)).op(I64.gtU);
    e.openAccessGuard('window', EMPTY);
    faultHere(e);
    e.close();
}

/**
 * The vector of a way out at an access, `vector` with the region's mark above it where it is
 * flat over a run: one that keeps missing it is told from the others its instruction was
 * formed into (`runMissed`).
 *
 * @param {E} e @param {number} vector
 */
const missVector = (e, vector)=>(e.context.flat === true && e.layout.runBase !== undefined
    ? vector | regionMark(guestOf(e.region.entry)) << 8 : vector);

/** `faultHere` at a page that is closed or not there, which no other way to memory finds either:
 * no miss of the region that asked. @param {E} e */
const notHere = e=>e.exitBefore(e.current.eip, Exit.FAULT, 13);

/** Leaves with #GP at the current instruction. @param {E} e */
const faultHere = e=>e.exitBefore(e.current.eip, Exit.FAULT, missVector(e, 13));

/**
 * Whether a store at `addr`, the stack pointer moved down by a push, goes
 * untested (`looseStacks`): an instruction whose other access the plan
 * could not take -- `push [m]`, `call [m]` -- has its push left out of the
 * plan too, and would otherwise test it on its own.
 *
 * @param {E} e @param {number} size
 */
export function looseStackStore(e, size){
    if (e.context.looseStacks !== true)
    {
        return false;
    }
    unarm(e);
    planned(e, size, true);
    armStack(e);
    return true;
}

/**
 * After an instruction that stored: leaves `stale` with EIP at the next
 * instruction when the store went into a code page.
 *
 * @param {E} e @param {number} next
 */
export function emitStaleExit(e, next){
    e.b.localGet(Local.stale);
    e.openGuard('stale', EMPTY);
    e.exitAt(next, Exit.STALE);
    e.close();
}

/**
 * The undo helper a differential module carries: `(address, size)` appends
 * an entry of the address, the size and the sixteen bytes at the address to
 * the ring at `layout.tables + Tables.UNDO_RING`, counting in `UNDO_HEAD`.
 * Sixteen bytes are read whatever the size: the ring's reader uses `size`,
 * and the bytes past a store at the very end of RAM are the tables.
 *
 * @param {import('../wasm/encoder.js').ModuleBuilder} m
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @returns {number} the function index
 */
export function addUndoHelper(m, layout){
    if (layout.shared === true)
    {
        // A differential build's, on one executor: its ring is that one's tables.
        throw new Error('emit: the undo log is under one executor\'s layout, not the shared one');
    }
    if (layout.address === 'i64')
    {
        // A differential build's diagnostic: its ring keeps 32-bit places.
        throw new Error('emit: the undo log is a memory32\'s');
    }
    const type = m.type({ params: [ValType.i32, ValType.i32], results: [] });
    const head = layout.tables + Tables.UNDO_HEAD;
    const ring = layout.tables + Tables.UNDO_RING;
    // locals: 0 address, 1 size, 2 slot
    const body = new Body();
    body.i32const(0).loadAt('i32', head)
        .i32const(Tables.UNDO_ENTRIES - 1).op(I32.and)
        .i32const(Tables.UNDO_ENTRY).op(0x6c).localSet(2);
    body.localGet(2).localGet(0).storeAt('i32', ring);
    body.localGet(2).localGet(1).storeAt('i32', ring + 4);
    // Each half of the old bytes where its frame lies (`roadmap/mmu.md`).
    /** @param {number} at */
    const placed = at=>{
        body.localGet(0);
        if (at !== 0)
        {
            body.i32const(at).op(I32.add);
        }
        body.localTee(1).localGet(1).i32const(16).op(I32.shrU).i32const(2).op(I32.shl)
            .loadAt('i32', mmuAt(layout)).i32const(~FRAME_ENTRY_BITS).op(I32.and)
            .op(I32.add);
    };
    body.localGet(2);
    placed(0);
    body.load('i64', { offset: layout.ramBase, align: 0 }).storeAt('i64', ring + 8);
    body.localGet(2);
    placed(8);
    body.load('i64', { offset: layout.ramBase, align: 0 }).storeAt('i64', ring + 16);
    body.i32const(0).i32const(0).loadAt('i32', head).i32const(1).op(I32.add)
        .storeAt('i32', head);
    return m.function(type, [ValType.i32], body);
}

/**
 * The entries a run left in the undo ring, oldest first, and whether the
 * ring wrapped (in which case the oldest entries are gone and the reader
 * must fall back to whole-memory comparison).
 *
 * @param {WebAssembly.Memory} memory
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @returns {{ entries: { address: number, size: number, old: Uint8Array }[], wrapped: boolean }}
 */
export function readUndoLog(memory, layout){
    const view = new DataView(memory.buffer);
    const head = view.getUint32(layout.tables + Tables.UNDO_HEAD, true);
    const wrapped = head > Tables.UNDO_ENTRIES;
    const count = Math.min(head, Tables.UNDO_ENTRIES);
    const first = wrapped ? head - Tables.UNDO_ENTRIES : 0;
    const entries = [];
    for (let i = 0; i < count; i++)
    {
        const slot = layout.tables + Tables.UNDO_RING + ((first + i) & (Tables.UNDO_ENTRIES - 1))
            * Tables.UNDO_ENTRY;
        const size = view.getUint32(slot + 4, true);
        entries.push({
            address: view.getUint32(slot, true),
            size,
            old: new Uint8Array(memory.buffer.slice(slot + 8, slot + 8 + size)),
        });
    }
    return { entries, wrapped };
}

/**
 * Clears the undo ring's count.
 *
 * @param {WebAssembly.Memory} memory
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 */
export function resetUndoLog(memory, layout){
    new DataView(memory.buffer).setUint32(layout.tables + Tables.UNDO_HEAD, 0, true);
}

/**
 * The spans the entries cover, merged and sorted: what a differential run
 * compares and restores.
 *
 * @param {{ address: number, size: number }[]} entries
 * @returns {{ start: number, end: number }[]}
 */
export function spansOf(entries){
    const sorted = entries.map(({ address, size })=>({ start: address, end: address + size }))
        .sort((a, b)=>a.start - b.start);
    /** @type {{ start: number, end: number }[]} */
    const out = [];
    for (const span of sorted)
    {
        const last = out[out.length - 1];
        if (last && span.start <= last.end)
        {
            last.end = Math.max(last.end, span.end);
        }
        else
        {
            out.push({ ...span });
        }
    }
    return out;
}

/**
 * The page indices of a layout's space, less one: a space's page index is kept
 * inside its flags by it (`pageIndex`).
 *
 * @param {{ space?: number }} layout
 */
const spacePagesMask = layout=>(layout.space ?? 2 ** 32) / 4096 - 1;
