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
import { isX87Opcode } from '../decode/decoder.js';
import { Tables, spaceBits, wrappedAddress } from '../runtime/layout.js';

export { wrappedAddress };
import { PageFlag, STORE_FLAGS } from '../runtime/pages.js';
import { FRAME_CHECK, FRAME_CLOSED, FRAME_ENTRY_BITS, FRAME_OUT, FRAME_SEAM, FRAME_TRIMMED }
    from '@bottlify/cellar';
import { I32, I64 } from './flags.js';
import { Exit, Local } from './region.js';
import { blockIndex, guestOf } from '../region.js';
import { closeTables, f64Table, i32Table, openTables, u8Table } from './workspace.js';
import {
    atTables, codeRangesAt, deltaType, fixedAt, intoRange, memory64Of, mmuAt, offsetPast,
    pageFlagsAt, scratchLocals, staleSpanAt,
} from './bases.js';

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
 * The growing layout's wrap mask (`wrapIntoRam`) on the stack: its word, an
 * absolute address every executor's code reads alike.
 *
 * @param {import('./region.js').RegionEmitter['b']} b
 * @param {{ wrap?: number }} layout
 */
export function wrapMask(b, layout){
    b.i32const(0).load('i32', { offset: /** @type {number} */ (layout.wrap) });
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
export const ram = (e, offset = 0)=>({ guest: true, offset: e.layout.ramBase + offset });

/** A guest access's memarg at a wasm offset already counting RAM's place (`ram`). @param {number} offset */
export const ramAt = offset=>({ guest: true, offset });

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
 * Stores whose code note `checkAccess` already made, by the instruction they
 * belong to: `noteStore` for that instruction only keeps the undo log.
 *
 * @type {WeakMap<E, object>}
 */
const noted = new WeakMap();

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
 * @param {{ counted?: boolean, store?: boolean, window?: boolean, whole?: boolean }} [options]
 *     `counted` false inside a `rep` loop, where the instruction is not counted and a
 *     fault leaves at it without uncounting; `store` when the access is only written
 *     and its `noteStore` follows with no exit between; `window` for long mode's
 *     address (`windowAddress`); `whole` where, in a space, `addr` is the low half
 *     of the address just put in `whole` (`Body.space`), as `window` implies
 */
export function checkAccess(e, size, options = NO_OPTIONS){
    const { counted = true, store = false, window = false } = options;
    const { b } = e;
    const stack = e.stackNext;
    const fixed = e.fixedNext;
    e.stackNext = false;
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
        if (window)
        {
            windowTest(e, size, counted);
        }
        if (e.frames === null || e.layout.wrap !== undefined)
        {
            // Under the frame table an address past the RAM maps to the null frame
            // (`closeFramesPastRam`): nothing to wrap. A growing memory still wraps.
            wrapIntoRam(b, e.layout);
        }
        if (e.frames !== null && e.frames.armed < 0)
        {
            takeFrameEntry(e, size, counted, true, whole);
        }
        return;
    }
    const table = pageFlagsAt(e.layout);
    const noting = store && size <= 16;
    const bits = PageFlag.INACCESSIBLE | (noting ? STORE_FLAGS : 0);
    pageIndex(e, 0, whole);
    loadFlags(e, table, size > 1 ? 'i32_16u' : 'i32_8u')
        .localTee(Local.pflags).i32const(size > 1 ? bits * 0x01010101 : bits).op(I32.and);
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
        faultHere(e, counted);
        e.close();
    }
    if (size > 1)
    {
        pageIndex(e, 0, whole);
        b.loadAt('i32_8u', table);
        pageIndex(e, size - 1, whole);
        b.loadAt('i32_8u', table).op(I32.or).localSet(Local.pflags);
    }
    b.localGet(Local.pflags).i32const(PageFlag.INACCESSIBLE).op(I32.and);
    e.openGuard('inaccessible', EMPTY);
    faultHere(e, counted);
    e.close();
    if (noting)
    {
        b.localGet(Local.pflags).i32const(STORE_FLAGS).op(I32.and);
        e.openGuard('maybeCode', EMPTY);
        noteCodeStore(e, size);
        e.close();
        noted.set(e, e.current);
    }
    e.close();
    if (e.frames !== null && e.frames.armed < 0)
    {
        // The pages' flags passed: the frame's entry, its seam looked at (`takeFrameEntry`).
        takeFrameEntry(e, size, counted, false, whole);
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
 * The frame's entry for an access of `size` bytes at `addr`, loaded once and armed
 * for it (`roadmap/mmu.md`): bits down, the delta itself. A frame paged out faults;
 * CHECK sends a read to its pages' flags (`testPages`); SEAM sends an access across
 * the frame's end to the interpreter, held, before the instruction as a fault leaves.
 *
 * @param {E} e @param {number} size @param {boolean} counted @param {boolean} testPages
 * @param {boolean | number} whole  where the address is held (`pageIndex`)
 */
function takeFrameEntry(e, size, counted, testPages, whole){
    const { b } = e;
    const frames = /** @type {NonNullable<E['frames']>} */ (e.frames);
    const entry = e.lazyLocal(deltaType(e.layout), 'frameEntry');
    frameSlot(e, whole);
    loadEntry(e).localTee(entry);
    entryLow(e).i32const(FRAME_CHECK | FRAME_SEAM).op(I32.and);
    e.openAccessGuard('frameBits', EMPTY);
    // Whether the access may leave, in one test inline: its frame away, its bytes past a
    // seam, or (for a read) its pages' flags up as `checkAccess` reads them, its next page
    // too. Which exit it takes, rare, is the shared helper's (`addFrameHitHelper`): inline
    // it was most of the bytes of every access, and a call in place of this test cost a
    // load chase in a frame with SEAM a fifth of its time.
    entryOf(e, entry).i32const(FRAME_OUT | FRAME_TRIMMED).op(I32.and);
    if (size > 1)
    {
        crossesFrame(e, size);
        b.op(I32.or);
    }
    if (testPages)
    {
        entryOf(e, entry).i32const(FRAME_CHECK).op(I32.and);
        b.if(ValType.i32);
        pageIndex(e, 0, whole);
        loadFlags(e, pageFlagsAt(e.layout), size > 1 ? 'i32_16u' : 'i32_8u')
            .i32const(size > 1 ? PageFlag.INACCESSIBLE * 0x0101 : PageFlag.INACCESSIBLE)
            .op(I32.and);
        b.else().i32const(0).end().op(I32.or);
    }
    e.openGuard('frameHit', EMPTY);
    const code = e.lazyLocal(ValType.i32, 'frameCode');
    helperAddress(e, whole);
    entryOf(e, entry).i32const(size).i32const(testPages ? 1 : 0)
        .call(e.context.frameHit).localTee(code);
    e.openGuard('frameExit', EMPTY);
    const eip = e.current.eip;
    if (counted)
    {
        e.blockRetired--;
    }
    e.charge();
    b.i32const(guestOf(eip)).localSet(Local.eip);
    e.exitWithKind(Exit.FAULT, 0, e.flagsLiveAt(eip), ()=>b.localGet(code));
    if (counted)
    {
        e.blockRetired++;
    }
    e.close();
    e.close();
    maskEntry(e, entry);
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
 * Pushes the access's address as the page helpers take it: in a space its whole i64
 * one (`pageIndex`'s), below 4 GiB `addr`.
 *
 * @param {E} e @param {boolean | number} whole  where the address is held (`pageIndex`)
 */
function helperAddress(e, whole){
    const { b } = e;
    if (e.space === null)
    {
        b.localGet(Local.addr);
    }
    else if (typeof whole === 'number')
    {
        b.i64const(BigInt(whole));
    }
    else if (whole)
    {
        b.localGet(e.space.whole);
    }
    else
    {
        b.localGet(e.space.whole).i64const(HIGH_HALF).op(I64.and)
            .localGet(Local.addr).op(I64.extendU).op(I64.or);
    }
}

/**
 * The entry at the table's slot on the stack, loaded: a dword, a memory64's 8 bytes whole
 * (Cellar's frame-table: never by halves).
 *
 * @param {E} e
 */
export function loadEntry(e){
    return e.b.load(e.layout.entryBytes === 8 ? 'i64' : 'i32',
        { offset: /** @type {NonNullable<E['frames']>} */ (e.frames).at });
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
        b.i64const(BigInt(Math.floor(whole / 2 ** 32) * 2 ** 32)).op(I64.add);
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
    if (plan !== null && plan.used)
    {
        // The group's check at its first access tested this store against
        // code, to the granule.
        if (!plan.store)
        {
            throw new Error(`memory plan: ${e.current.op} at ${e.current.eip.toString(16)} stores`);
        }
        return;
    }
    if (noted.get(e) === e.current)
    {
        noted.delete(e);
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
        /** @param {() => void} value @param {number | import('../wasm/encoder.js').Placed} at */
        const higher64 = (value, at)=>{
            const offset = fixedAt(b, at);
            value();
            fixedAt(b, at);
            b.loadAt('i64', offset);
            value();
            fixedAt(b, at);
            b.loadAt('i64', offset).op(I64.gtU);
            b.select().storeAt('i64', offset);
        };
        higher64(()=>b.localGet(Local.addr).widenGuest().i64const(-1n).op(I64.xor), span);
        higher64(()=>b.localGet(Local.addr).widenGuest().i64const(BigInt(size)).op(I64.add),
            offsetPast(span, 8));
        e.close();
        e.staleCheck = true;
        return;
    }
    const low = e.layout.tables + Tables.STALE_LOW;
    const end = e.layout.tables + Tables.STALE_END;
    // Unsigned maxima of the complemented lowest byte and of the end, each
    // read twice: no scratch local is free across every store's emission.
    const higher = (/** @type {() => void} */ value, /** @type {number} */ offset)=>{
        atTables(e.context, b);
        value();
        atTables(e.context, b).loadAt('i32', offset);
        value();
        atTables(e.context, b).loadAt('i32', offset).op(I32.gtU);
        b.select().storeAt('i32', offset);
    };
    higher(()=>b.localGet(Local.addr).i32const(-1).op(I32.xor), low);
    higher(()=>b.localGet(Local.addr).i32const(size).op(I32.add), end);
    e.close();
    e.staleCheck = true;
}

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
    b.memory64 = memory64Of(layout, scratchLocals(locals, 1));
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

/**
 * Adds the helper `windowHit(address, last, from, to) -> 0|1`, the test of an
 * access group's window once its pages are flagged (`emitGroupChecks`):
 * whether the page of its first byte or of its byte `last` past it is
 * inaccessible, or a store to its bytes `from` to `to` past it reaches
 * translated code (none when `from` is past `to`).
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
    /** @type {number[]} */
    const locals = [];
    b.memory64 = memory64Of(layout, scratchLocals(locals, 4));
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
    page(1);
    b.loadAt('i32_8u', flags);
    b.op(I32.or).i32const(PageFlag.INACCESSIBLE).op(I32.and);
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
 * Adds the helper an access calls where its frame's entry may make it leave
 * (`takeFrameEntry`), given its address (`helperAddress`), the entry's low 32 bits, the
 * size and whether to test the pages (a read's). It answers 0 where the access goes on
 * through the entry's delta, else the exit's code: #GP for an inaccessible page (tested)
 * or a frame out or trimmed, held to the host where the bytes run past a seam's frame end.
 * @param {import('../wasm/encoder.js').ModuleBuilder} m
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @returns {number} the function index
 */
export function addFrameHitHelper(m, layout){
    const i32 = ValType.i32;
    // A space's address is its i64 one (`helperAddress`).
    const wide = layout.space !== undefined;
    const type = m.type({ params: [wide ? ValType.i64 : i32, i32, i32, i32], results: [i32] });
    const b = new Body();
    /** @type {number[]} */
    const locals = [];
    b.memory64 = memory64Of(layout, scratchLocals(locals, 4));
    const flags = pageFlagsAt(layout);
    const fault = Exit.FAULT | 13 << 8;
    /** The page of the access's first byte, or of its last. @param {boolean} last */
    const page = last=>{
        b.localGet(0);
        if (last)
        {
            b.localGet(2).i32const(1).op(I32.sub);
            if (wide)
            {
                b.op(I64.extendU);
            }
            b.op(wide ? I64.add : I32.add);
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
    b.localGet(3);
    b.if(EMPTY);
    b.localGet(1).i32const(FRAME_CHECK).op(I32.and);
    b.if(EMPTY);
    page(false);
    page(true);
    b.op(I32.or).i32const(PageFlag.INACCESSIBLE).op(I32.and);
    b.localGet(1).i32const(FRAME_OUT | FRAME_TRIMMED).op(I32.and).op(I32.or);
    b.if(EMPTY).i32const(fault).op(0x0f).end();
    b.end();
    b.else();
    b.localGet(1).i32const(FRAME_OUT | FRAME_TRIMMED).op(I32.and);
    b.if(EMPTY).i32const(fault).op(0x0f).end();
    b.end();
    b.localGet(1).i32const(FRAME_SEAM).op(I32.and).i32const(0).op(I32.ne);
    b.localGet(0);
    if (wide)
    {
        b.op(I64.wrap);
    }
    b.i32const(0xffff).op(I32.and).i32const(0x10000).localGet(2).op(I32.sub)
        .op(I32.gtU).op(I32.and);
    b.if(EMPTY).i32const(Exit.UNTRANSLATED | HELD << 8).op(0x0f).end();
    b.i32const(0);
    return m.function(type, locals, b);
}

/** The numbers of an access in a group's `list`: its block, instruction, off, size, and 1
 * for a store - a list, where an object for each access was most of planning's garbage. */
export const LISTED = 5;

/** Whether a group's `list` holds a store. @param {number[]} list */
function storesIn(list){
    for (let n = 4; n < list.length; n += LISTED)
    {
        if (list[n] === 1)
        {
            return true;
        }
    }
    return false;
}

/** `storeSpans`' answer, overwritten by each call: first and last byte, pair by pair. */
/** @type {number[]} */
const SPANS = [];

/**
 * The bytes a group's stores write, past its window's first, as the fewest
 * spans: stores that touch or overlap are one span. In `SPANS`, the count of
 * pairs answered; the stores are sorted there in place, by an insertion sort
 * (a group holds a few).
 *
 * @param {number[]} list  a group's (`LISTED`) @param {number} lo
 * @returns {number}  how many spans `SPANS` holds
 */
function storeSpans(list, lo){
    let count = 0;
    for (let n = 0; n < list.length; n += LISTED)
    {
        if (list[n + 4] === 0)
        {
            continue;
        }
        const from = list[n + 2] - lo;
        const to = from + list[n + 3] - 1;
        let at = count++;
        for (; at > 0 && SPANS[2 * at - 2] > from; at--)
        {
            SPANS[2 * at] = SPANS[2 * at - 2];
            SPANS[2 * at + 1] = SPANS[2 * at - 1];
        }
        SPANS[2 * at] = from;
        SPANS[2 * at + 1] = to;
    }
    let spans = 0;
    for (let k = 0; k < count; k++)
    {
        const from = SPANS[2 * k];
        const to = SPANS[2 * k + 1];
        if (spans > 0 && from <= SPANS[2 * spans - 1] + 1)
        {
            SPANS[2 * spans - 1] = Math.max(SPANS[2 * spans - 1], to);
        }
        else
        {
            SPANS[2 * spans] = from;
            SPANS[2 * spans + 1] = to;
            spans++;
        }
    }
    return spans;
}

// --- the region's access groups ---
//
// Most accesses go off a register the code does not change in between -- a
// frame through esp or ebp, a struct through one pointer, an array through a
// base and an index -- or off an address in the instruction. Such a group's
// accesses lie in a window known from the register values at its first
// access, and a window of at most 4096 bytes spans at most two pages. So the
// group is checked once, at its first access: the flags of its page and the
// next against INACCESSIBLE and, for a group that stores, HAS_CODE and WATCH
// -- then, only when one is up, the window's own pages and the stores'
// granules, through `codeHit`, which marks a watched page written and goes
// on. A clean window leaves every access of the group with no test at all.
// A window that would fault or note a store into code leaves the region
// before that first access, untranslated, and the interpreter runs on from
// there with a check on every access: the fault is raised at its
// instruction and the note made at its store, as they would be here.
//
// A group reaches past its block into the blocks that take their windows
// from it (`planRegion`): what is accessible changes inside a run only in the
// host's trap, which no such edge crosses, and a store into code leaves at
// once. The planner follows what each register holds -- a value it cannot
// see into, moved by known amounts, copied by `mov` and `lea` -- so a frame
// through esp and ebp is one window, and so is a struct whose pointer moved
// to another register. A block entered any other way -- the dispatch,
// another region, the host -- tests, before its first instruction, the part
// of those windows it and the blocks after it reach, placed from what the
// registers hold at its start, and leaves untranslated there when it is not
// clean. The plan is made from the decoded operands before the region is
// emitted, and the emitter's own calls are held to it -- an access the plan
// did not foresee, or a store it took for a load, is an error rather than a
// check left out.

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
 * @typedef {{ joined: Int32Array, count: number, groups: Growing[] }} Accesses
 *     the walk's accesses, by their place in its order, as a table of the plan's scope:
 *     the group each joined (by `n`, in `groups`) times two, plus one for a store; its
 *     block and instruction are where `firstOf` and `countOf` place it, its size is
 *     `groupAccessesOf`'s again, and its group's `list` holds the rest
 * @typedef {{ base: number, index: number, scale: number, db: number, di: number,
 *     first: number, list: number[], lo: number, width: number, origin?: Group,
 *     framesOnly?: boolean }} Group
 *     a window as tested: its accesses in `list`, `LISTED` numbers each (block,
 *     instruction, off, size, 1 for a store); `base` and `index` the registers it is computed from
 *     there, `db` and `di` their offsets from those values; an entry's window
 *     names the group it tests again (`origin`), whose frame it finds; one only
 *     a frame table needs (`framesOnly`, reads where reads go untested) tests
 *     no page flags
 * @typedef {Group & { block: number, depth: number, baseSym: number, indexSym: number,
 *     hi: number, n: number }} Growing
 *     a group being planned: the block it begins in, that block's depth in
 *     the tree of blocks taking windows, the values it follows, and its number
 * @typedef {{ checks: Group[], access: true | null, size: number, store: boolean,
 *     used: boolean, group: Group | null, loose?: boolean, stream?: Stream | null }} Planned
 *     `group`: the one group all the instruction's accesses joined, whose frame's
 *     delta its accesses add (`framed`); null where they joined more than one;
 *     `loose`: a group of them tests no flags (`framesOnly`), so the
 *     instruction's reads are wrapped into RAM as untested reads are;
 *     `stream`: in a loop's unchecked copy, the one stream the instruction's
 *     accesses go by, whose delta its window test found (`emitStreamWindow`)
 * @typedef {{ blocks: Map<number, Planned>[], entry: Group[][], inherit: number[],
 *     skips: (Set<number> | undefined)[] }} RegionPlan
 *     per block: its instructions' plans, the windows tested when it is entered
 *     other than from the block it takes them from, that block (-1 for none), and
 *     the blocks further up its chain whose jumps into it pass its test too
 *     (`passersBy`)
 * @typedef {{ base: number, index: number, scale: number, disp: number, size: number,
 *     store: boolean }} Place
 * @typedef {{ first: Int32Array, ways: Int32Array }} Ways
 *     each block's ways in: block s's are `ways[first[s]]` up to `ways[first[s + 1]]`
 * @typedef {{ sym: number[], delta: number[], next: { n: number }, isym?: number[],
 *     iscale?: number[], cuts?: Cut[] }} Values
 *     what each register holds: a value the planner cannot see into (`sym`),
 *     moved by a known amount (`delta`); in a long-mode loop's plan also
 *     another such value times a scale (`isym`, -1 for none, `iscale`), and
 *     the points where a dword write cut a value to its low half (`cuts`)
 * @typedef {{ sym: number, isym: number, iscale: number, d: number }} Cut
 *     a value a dword write took or made: the model holds it only while it
 *     lies in [0, 2^32)
 */

/** `accessOf`'s answer, overwritten by each call: a caller takes what it needs at once. */
const ACCESS = { operand: /** @type {import('../decode/decoder.js').Operand | null} */ (null),
    size: 0, store: false, stack: 0 };

/**
 * `ACCESS` holding an access.
 * @param {import('../decode/decoder.js').Operand | null} operand @param {number} size
 * @param {boolean} store @param {number} stack
 */
function accessAt(operand, size, store, stack){
    ACCESS.operand = operand;
    ACCESS.size = size;
    ACCESS.store = store;
    ACCESS.stack = stack;
    return ACCESS;
}

/**
 * `ACCESS` holding an access of a memory operand.
 * @param {import('../decode/decoder.js').Operand} mem @param {boolean} store
 */
const memoryAccess = (mem, store)=>accessAt(mem, mem.size, store, 0);

/**
 * The one access an instruction makes that a group can take, or null.
 *
 * @param {import('../decode/decoder.js').Instruction} ins
 * @param {4 | 8} [word]  the stack's slot: 8 in long mode, whose addresses a
 *     32-bit address size truncates (such an access is left to its own test)
 * @returns {{ operand: import('../decode/decoder.js').Operand | null, size: number,
 *     store: boolean, stack: number } | null}
 *     `stack`: the access's offset from esp for a push or pop, else 0
 */
function accessOf(ins, word = 4){
    const { op, operands } = ins;
    const dst = operands[0];
    if (ins.prefixes.operand && (op === 'call' || op === 'ret' || op === 'leave'))
    {
        return null;
    }
    if (op === 'call' && (dst.kind === 'rel' || dst.kind === 'reg'))
    {
        return accessAt(null, word, true, -word);
    }
    if (op === 'ret')
    {
        return accessAt(null, word, false, 0);
    }
    if (op === 'leave')
    {
        return accessAt(word === 8 ? SAVED_RBP : SAVED_EBP, word, false, 0);
    }
    if (op === 'push' && ins.size === word
        && (dst.kind === 'imm' || dst.kind === 'reg' && dst.size === word))
    {
        return accessAt(null, word, true, -word);
    }
    if (op === 'pop' && dst.kind === 'reg' && dst.size === word)
    {
        return accessAt(null, word, false, 0);
    }
    let at = -1;
    for (let k = 0; k < operands.length; k++)
    {
        if (operands[k].kind === 'mem')
        {
            if (at >= 0)
            {
                return null;
            }
            at = k;
        }
    }
    if (at < 0)
    {
        return null;
    }
    const mem = operands[at];
    if (mem.addressSize === (word === 8 ? 32 : 16) || mem.segment === 4 || mem.segment === 5
        || ins.prefixes.rep
        || ins.prefixes.repne || ins.prefixes.lock)
    {
        return null;
    }
    if (isX87Opcode(ins.opcode))
    {
        return X87_LOAD.has(op) ? memoryAccess(mem, false)
            : X87_STORE.has(op) ? memoryAccess(mem, true) : null;
    }
    if (operands.some(isXmm) && !operands.some(isMm))
    {
        return at > 0 ? memoryAccess(mem, false)
            : SSE_STORE.has(op) ? memoryAccess(mem, true) : null;
    }
    if (operands.some(isVectorOrSegment))
    {
        return null;
    }
    if (at === 0)
    {
        if ((op === 'shl' || op === 'shr' || op === 'sar') && operands[1].kind === 'imm'
            && (/** @type {number} */ (operands[1].value) & shiftCountMask(ins.size)) === 0)
        {
            // A shift by a constant zero is no instruction at all to the emitter.
            return null;
        }
        if (op === 'mov' || op.startsWith('set'))
        {
            return memoryAccess(mem, true);
        }
        return INT_RW.has(op) ? memoryAccess(mem, true)
            : op === 'cmp' || op === 'test' ? memoryAccess(mem, false) : null;
    }
    return at === 1 && (INT_READ.has(op) || op.startsWith('cmov'))
        ? memoryAccess(mem, false) : null;
}

/**
 * Whether an instruction's memory operand is only read: an instruction whose
 * one access reads (`accessOf`), or a `jmp`, `call` or `push` through memory,
 * which reads its operand and stores, if at all, only to the stack -- a store
 * with a check of its own. A read and write of one operand (`add [m], r`) is
 * not: the read's test is the write's.
 *
 * @param {import('../decode/decoder.js').Instruction} ins
 */
export function readsOnly(ins){
    if (accessOf(ins)?.store === false)
    {
        return true;
    }
    const { op, operands } = ins;
    return (op === 'jmp' || op === 'call' || op === 'push') && operands[0]?.kind === 'mem';
}

/**
 * The accesses of an instruction a group can take: `accessOf`'s one, or the
 * two of a `push`, `call` or `jmp` through memory -- the operand read, then
 * the push.
 *
 * @param {import('../decode/decoder.js').Instruction} ins @param {4 | 8} [word]  (`accessOf`)
 * @param {number} [codeBase]  (`placeOf`)
 * @returns {number}  how many, in `PLACES` from its first slot
 */
function groupAccessesOf(ins, word = 4, codeBase = 0){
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
        placeOf(0, dst, word, false, 0, codeBase);
        if (op === 'jmp')
        {
            return 1;
        }
        placeOf(1, null, word, true, -word, codeBase);
        return 2;
    }
    const access = accessOf(ins, word);
    if (access === null)
    {
        return 0;
    }
    placeOf(0, access.operand, access.size, access.store, access.stack, codeBase);
    return 1;
}

/** The operations that reach the stack with no memory operand. */
const STACK_OPS = new Set(['push', 'pop', 'call', 'ret', 'leave']);

/**
 * `groupAccessesOf`'s answer, overwritten by each call, as columns of its (at most two)
 * places: a caller reads them before asking again. `disp` in doubles, as some are.
 */
const PLACES = { base: new Int32Array(2), index: new Int32Array(2), scale: new Int32Array(2),
    disp: new Float64Array(2), size: new Int32Array(2), store: new Uint8Array(2) };

/**
 * Where an access lies, into slot `k` of `PLACES`: its registers, scale and displacement.
 *
 * @param {number} k
 * @param {import('../decode/decoder.js').Operand | null} operand  null: the stack's slot
 * @param {number} size @param {boolean} store @param {number} stack  (`accessOf`)
 * @param {number} codeBase  the code block's (`spaceLayout`): a RIP-relative operand's
 *     displacement is its offset in it, its window's place in the space past it
 */
function placeOf(k, operand, size, store, stack, codeBase){
    const index = operand === null ? -1 : operand.index ?? -1;
    PLACES.base[k] = operand === null ? 4 : operand.base ?? -1;
    PLACES.index[k] = index;
    PLACES.scale[k] = index < 0 ? 1 : /** @type {import('../decode/decoder.js').Operand} */ (operand).scale ?? 1;
    PLACES.disp[k] = operand === null ? stack : (operand.disp ?? 0) + (operand.rip ? codeBase : 0);
    PLACES.size[k] = size;
    PLACES.store[k] = store ? 1 : 0;
}

/**
 * `PLACES`' slot `k` as a place of its own, for the few callers that keep them.
 * @param {number} k @returns {Place}
 */
function placeAt(k){
    return { base: PLACES.base[k], index: PLACES.index[k], scale: PLACES.scale[k],
        disp: smallOf(PLACES.disp[k]), size: PLACES.size[k], store: PLACES.store[k] === 1 };
}

/**
 * The access groups of a region's blocks (see the section's head): per
 * block, the plan of each instruction -- the groups checked before it and
 * its own access -- and the windows to test when the block is entered other
 * than from the block it takes them from.
 *
 * @param {import('../region.js').Block[]} blocks  in address order
 * @param {{ entry?: number, heads?: Set<number>,
 *     returns?: Map<number, number[]>, reach?: boolean, masked?: boolean,
 *     long?: boolean, frames?: boolean, codeBase?: number }} [options]  entry:
 *     the region's entry; heads: blocks that take none (the region's loop
 *     heads); returns: by ret block, the return
 *     addresses it jumps to (`inlineReturns`); reach: false keeps every group
 *     within its block; masked: a read is wrapped into RAM rather than tested
 *     (`checkAccess`): a group that only reads is no window, and a store is
 *     one on its own; long: long mode's sixteen registers and quadword stack slots;
 *     frames: the accesses go through a frame table, and a window of reads is one;
 *     codeBase: the code block's, a RIP-relative access's window there (`placeOf`)
 * @returns {RegionPlan}
 */
export function planRegion(blocks, options = {}){
    openTables();
    try
    {
        return planInTables(blocks, options);
    }
    finally
    {
        closeTables();
    }
}

/**
 * `planRegion` in a scope of tables. The walk makes each instruction's accesses
 * together, so by instruction (numbered from its block's `startOf`) its first in
 * `accesses` and how many say which they are.
 *
 * @param {import('../region.js').Block[]} blocks
 * @param {NonNullable<Parameters<typeof planRegion>[1]>} options
 * @returns {RegionPlan}
 */
function planInTables(blocks, options){
    const { entry = blocks[0]?.start ?? 0, heads = new Set(),
        returns = new Map(), reach = true, masked = false, long = false, frames = false,
        codeBase = 0 } = options;
    const word = /** @type {4 | 8} */ (long ? 8 : 4);
    const regs = long ? 16 : 8;
    const count = blocks.length;
    /** @type {{ into?: Ways }} */
    const ways = {};
    const inherit = reach ? inheritance(blocks, entry, heads, returns, ways)
        : blocks.map(()=>-1);
    // Most blocks take nothing and give nothing: what each keeps is made
    // only when it has something to keep.
    /** @type {(number[] | undefined)[]} */
    const children = [];
    for (let s = 0; s < count; s++)
    {
        if (inherit[s] >= 0)
        {
            (children[inherit[s]] ??= []).push(s);
        }
    }
    const startOf = i32Table(count + 1);
    for (let s = 0; s < count; s++)
    {
        startOf[s + 1] = startOf[s] + blocks[s].instructions.length;
    }
    const firstOf = i32Table(startOf[count]);
    const countOf = u8Table(startOf[count]);
    const next = { n: 0 };
    /** @type {Growing[]} */
    const groups = [];
    // As many as the walk makes, counted first: sized for the two an instruction may make
    // (`PLACES`), the tables took a large region near a worker's fixed range.
    let most = 0;
    for (let s = 0; s < count; s++)
    {
        const { instructions } = blocks[s];
        for (let i = 0; i < instructions.length; i++)
        {
            most += groupAccessesOf(instructions[i], word, codeBase);
        }
    }
    /** @type {Accesses} */
    const accesses = { joined: i32Table(most), count: 0, groups };
    /**
     * Values split off at a block's start (`split`): the value each was, the
     * amount it was moved by, and that block's depth.
     * @type {Map<number, { sym: number, delta: number, depth: number }>}
     */
    const aliases = new Map();
    // Two registers holding one value at the start of a block that takes
    // windows were made so before it, which an entry from elsewhere does not
    // keep: a group begun in the block or after it that took both would be
    // tested from one and trusted for the other. All but the first are given
    // values of their own, aliases of what they held, and a group begun
    // before the block is still reached through an alias (its accesses there
    // are the entry test's).
    /** @param {Values} values @param {number} depth */
    const split = (values, depth)=>{
        const { sym, delta } = values;
        for (let r = 1; r < regs; r++)
        {
            for (let q = 0; q < r; q++)
            {
                if (sym[q] === sym[r])
                {
                    const own = values.next.n++;
                    aliases.set(own, { sym: sym[r], delta: delta[r], depth });
                    sym[r] = own;
                    delta[r] = 0;
                    break;
                }
            }
        }
    };
    /** By block, its depth in the tree of blocks taking windows. */
    const depths = i32Table(count);
    /** By block, whether it was walked, and what the registers hold at its end. */
    const walked = u8Table(count);
    const endSym = i32Table(count * regs);
    const endDelta = f64Table(count * regs);
    /** By depth in the tree of blocks taking windows, the values a walk down it holds there:
     * a walk is depth first, so each is free again when the next block at its depth starts.
     * @type {Values[]} */
    const atDepth = [];
    /** `values` copied into the ones of `depth`. @param {Values} values @param {number} depth */
    const copyAt = (values, depth)=>{
        const into = atDepth[depth] ??= { sym: new Array(regs), delta: new Array(regs), next };
        for (let r = 0; r < regs; r++)
        {
            into.sym[r] = values.sym[r];
            into.delta[r] = values.delta[r];
        }
        into.next = values.next;
        return into;
    };
    /**
     * @param {number} s @param {Values} values @param {Map<number, Growing>} open
     * @param {number} depth
     */
    const walk = (s, values, open, depth)=>{
        depths[s] = depth;
        if (depth > 0)
        {
            split(values, depth);
        }
        const { instructions } = blocks[s];
        for (let i = 0; i < instructions.length; i++)
        {
            const ins = instructions[i];
            const made = groupAccessesOf(ins, word, codeBase);
            firstOf[startOf[s] + i] = accesses.count;
            countOf[startOf[s] + i] = made;
            for (let k = 0; k < made; k++)
            {
                const base = PLACES.base[k];
                const index = PLACES.index[k];
                const scale = PLACES.scale[k];
                const disp = smallOf(PLACES.disp[k]);
                const size = PLACES.size[k];
                const store = PLACES.store[k] === 1;
                const baseSym = base < 0 ? -1 : values.sym[base];
                const indexSym = index < 0 ? -1 : values.sym[index];
                const db = base < 0 ? 0 : values.delta[base];
                const di = index < 0 ? 0 : values.delta[index];
                let off = disp + db + di * scale;
                const key = groupKey(baseSym, indexSym, scale);
                let group = open.get(key);
                if (group === undefined && aliases.size > 0)
                {
                    // A group begun before the block that split the value off.
                    let by = off;
                    for (let alias = aliases.get(baseSym); alias !== undefined;
                        alias = aliases.get(alias.sym))
                    {
                        by += alias.delta;
                        const older = open.get(groupKey(alias.sym, indexSym, scale));
                        if (older !== undefined && older.depth < alias.depth)
                        {
                            group = older;
                            off = by;
                            break;
                        }
                    }
                }
                if (group === undefined
                    || Math.max(group.hi, off + size) - Math.min(group.lo, off) > 4096)
                {
                    off = disp + db + di * scale;
                    group = { base, index, scale, db, di, first: i, block: s, depth, baseSym,
                        indexSym, list: [], lo: off, hi: off + size, width: 0, n: groups.length };
                    groups.push(group);
                    open.set(key, group);
                }
                group.lo = Math.min(group.lo, off);
                group.hi = Math.max(group.hi, off + size);
                group.list.push(s, i, off, size, store ? 1 : 0);
                accesses.joined[accesses.count++] = group.n * 2 + (store ? 1 : 0);
            }
            effect(ins, values, false, word);
        }
        walked[s] = 1;
        for (let r = 0; r < regs; r++)
        {
            endSym[s * regs + r] = values.sym[r];
            endDelta[s * regs + r] = values.delta[r];
        }
        // The last child goes on with the values and groups themselves:
        // nothing after it needs them.
        const kids = children[s] ?? NO_TARGETS;
        for (let k = 0; k < kids.length; k++)
        {
            const last = k === kids.length - 1;
            walk(kids[k], last ? values : copyAt(values, depth + 1), last ? open : new Map(open),
                depth + 1);
        }
    };
    for (let s = 0; s < count; s++)
    {
        if (inherit[s] < 0)
        {
            walk(s, freshValues(next, regs), new Map(), 0);
        }
    }
    // A window's test costs what one access's does, where its exit is the
    // block's one and its slow test out of line; a single access's own test
    // carries its fault's exit and its code note inline, and the `stale` exit
    // after the instruction. Where reads are wrapped into RAM (`masked`) a
    // window is a store's, even of one access, and a read is never one.
    // Under a frame table (`frames`) a window of reads is one too: its frame
    // found once, its accesses adding the delta, where each would look it up.
    const kept = u8Table(groups.length);
    for (let g = 0; g < groups.length; g++)
    {
        const { list } = groups[g];
        let stores = false;
        for (let a = 0; a < list.length && !stores; a += LISTED)
        {
            stores = list[a + 4] === 1;
        }
        const two = list.length >= 2 * LISTED;
        if (masked ? stores || (frames && two) : two)
        {
            kept[g] = 1;
            groups[g].framesOnly = masked && !stores;
        }
    }
    // What each block's entry test covers: every access of a kept group in
    // the block or after it whose window was opened before it (`reaches`).
    const reached = u8Table(count);
    for (let block = 0; block < count; block++)
    {
        for (let n = startOf[block]; n < startOf[block + 1]; n++)
        {
            for (let a = firstOf[n]; a < firstOf[n] + countOf[n]; a++)
            {
                const group = groups[accesses.joined[a] >> 1];
                for (let s = block; kept[group.n] === 1 && s !== group.block && s >= 0;
                    s = inherit[s])
                {
                    reached[s] = 1;
                }
            }
        }
    }
    /** Accesses left to their own test, by `n` (`entryTests`). */
    const dropped = u8Table(accesses.count);
    const planning = { blocks, children, inherit, accesses, startOf, firstOf, countOf, kept,
        next, word, codeBase, copyAt, leads: u8Table(count) };
    /** @type {Group[][]} */
    const entries = [];
    for (let s = 0; s < count; s++)
    {
        entries.push(reached[s] === 0 ? NO_TESTS : entryTests(planning, s, dropped));
    }
    /** @type {(Map<number, Planned> | undefined)[]} */
    const plans = [];
    /** @param {number} s @param {number} i */
    const at = (s, i)=>{
        const plan = plans[s] ??= new Map();
        let slot = plan.get(i);
        if (slot === undefined)
        {
            slot = { checks: [], access: null, size: 0, store: false, used: false, group: null,
                loose: false };
            plan.set(i, slot);
        }
        return slot;
    };
    for (let g = 0; g < groups.length; g++)
    {
        if (kept[g] === 1)
        {
            const group = groups[g];
            group.width = group.hi - group.lo;
            at(group.block, group.first).checks.push(group);
        }
    }
    for (let s = 0; s < count; s++)
    {
        const { instructions } = blocks[s];
        for (let i = 0; i < instructions.length; i++)
        {
            const made = countOf[startOf[s] + i];
            if (made === 0)
            {
                continue;
            }
            // Every access of the instruction in a kept group, of one size: the
            // plan cannot tell two of them apart, so it takes all or none.
            const first = firstOf[startOf[s] + i];
            const group = groups[accesses.joined[first] >> 1];
            groupAccessesOf(instructions[i], word, codeBase);
            let all = true;
            let stores = false;
            let same = true;
            let loose = false;
            for (let a = first; a < first + made && all; a++)
            {
                const joined = groups[accesses.joined[a] >> 1];
                all = kept[joined.n] === 1 && dropped[a] === 0
                    && PLACES.size[a - first] === PLACES.size[0];
                stores ||= (accesses.joined[a] & 1) === 1;
                same &&= joined === group;
                loose ||= joined.framesOnly === true;
            }
            if (all)
            {
                const slot = at(s, i);
                slot.access = true;
                slot.size = PLACES.size[0];
                slot.store = stores;
                // A delta only for an instruction whose one access is the plan's: one that
                // also reads or writes the stack (`push [m]`, `pop [m]`, `call [m]`)
                // checks that access through the plan too, and must not take its delta.
                slot.group = same && !STACK_TOO.has(instructions[i].op) ? group : null;
                slot.loose = loose;
            }
        }
    }
    const skips = ways.into === undefined ? []
        : passersBy({ blocks, inherit, into: ways.into, entries, depths, walked, endSym, endDelta,
            regs, accesses, startOf, firstOf, countOf, kept });
    /** @type {Map<number, Planned>[]} */
    const byBlock = [];
    for (let s = 0; s < count; s++)
    {
        byBlock.push(plans[s] ?? NO_PLAN);
    }
    return { blocks: byBlock, entry: entries, inherit, skips };
}

/**
 * The instructions that may reach the host and come back into the function:
 * a call, a port write, an interrupt -- after which the pages' flags may not
 * be what a test found.
 */
export const HOST_OPS = new Set(['call', 'out', 'outs', 'in', 'ins', 'int', 'int1', 'int3',
    'into', 'syscall', 'sysenter', 'hlt']);

/**
 * By block, the blocks above the one it takes windows from whose jumps into it
 * go past its entry test as that one's way in does. A block a branch reaches
 * both straight from a block and through the blocks after it -- `lea esi, [esp
 * + 0x10]`, `jl`, `lea esi, [esp + 0x3c]`, then `mov edi, [esi]`, as `std::min`
 * on references compiles -- took its windows from the last of them and tested
 * them again on the branch, at every step of 3DMark06's path search. The branch
 * goes past the test where its block is on the chain the windows came down
 * (each block taking from the one before), and every access the test covers
 * lies, by what the registers hold at the branch, inside a group already tested
 * at that block or above it: `[esi]` with esi `esp + 0x10` inside the stack's
 * group that `mov [esp + 0x10], esi` began. The blocks between reach no host
 * (whose call may change the pages' flags) and hold no x87 instruction (the
 * stack's shape is the chain's at the block's start).
 *
 * @param {{ blocks: import('../region.js').Block[], inherit: number[], into: Ways,
 *     entries: Group[][], depths: Int32Array, walked: Uint8Array, endSym: Int32Array,
 *     endDelta: Float64Array, regs: number, accesses: Accesses, startOf: Int32Array,
 *     firstOf: Int32Array, countOf: Uint8Array, kept: Uint8Array }} plan
 *     `planInTables`' tables: by block, its depth, whether it was walked and the registers'
 *     values at its end; by instruction, its accesses; by group, whether it is kept
 * @returns {(Set<number> | undefined)[]}
 */
function passersBy(plan){
    const { blocks, inherit, into, entries, depths, walked, endSym, endDelta, regs, accesses,
        startOf, firstOf, countOf, kept } = plan;
    /** @type {(Set<number> | undefined)[]} */
    const skips = [];
    /** @type {(boolean | undefined)[]} */
    const plain = [];
    /** Whether a block reaches no host and holds no x87 instruction. @param {number} c */
    const quiet = c=>(plain[c] ??= !blocks[c].instructions.some(ins=>HOST_OPS.has(ins.op)
        || isX87Opcode(ins.opcode)));
    /**
     * Whether every access a window covers lies, from what the registers hold at
     * block p's end, inside a group tested at p or above.
     * @param {Group} window @param {number} p
     */
    const covered = (window, p)=>{
        if (walked[p] === 0 || window.index >= 0 || window.base < 0)
        {
            return false;
        }
        const sym = endSym[p * regs + window.base];
        const moved = endDelta[p * regs + window.base];
        const { list } = window;
        for (let w = 0; w < list.length; w += LISTED)
        {
            const block = list[w];
            const i = list[w + 1];
            const off = list[w + 2];
            const size = list[w + 3];
            const first = firstOf[startOf[block] + i];
            let inside = false;
            for (let a = first; a < first + countOf[startOf[block] + i] && !inside; a++)
            {
                const group = accesses.groups[accesses.joined[a] >> 1];
                inside = kept[group.n] === 1 && group.index < 0 && group.baseSym === sym
                    && group.depth <= depths[p]
                    && moved + off >= group.lo && moved + off + size <= group.hi;
            }
            if (!inside)
            {
                return false;
            }
        }
        return true;
    };
    for (let t = 0; t < entries.length; t++)
    {
        const windows = entries[t];
        if (windows.length === 0 || inherit[t] < 0)
        {
            continue;
        }
        for (let w = into.first[t]; w < into.first[t + 1]; w++)
        {
            const p = into.ways[w] >> 1;
            if ((into.ways[w] & 1) === 0 || p === inherit[t] || p === t || loopsOnto(blocks[p])
                || p > t)
            {
                continue;
            }
            let c = inherit[t];
            while (c >= 0 && c !== p && quiet(c))
            {
                c = inherit[c];
            }
            let all = c === p;
            for (let k = 0; k < windows.length && all; k++)
            {
                all = covered(windows[k], p);
            }
            if (all)
            {
                (skips[t] ??= new Set()).add(p);
            }
        }
    }
    return skips;
}

/**
 * A plan for a second function emitted from it (a region's copies): the
 * instructions' slots anew, whose `used` the emitting marks; the groups and the
 * accesses, which nothing writes, shared.
 *
 * @param {RegionPlan} plan
 * @returns {RegionPlan}
 */
export function copyPlan(plan){
    return {
        ...plan,
        blocks: plan.blocks.map(slots=>(slots === NO_PLAN ? slots
            : new Map([...slots].map(([i, slot])=>[i, { ...slot }])))),
    };
}

/** The plan of a block with no access planned; read, never written. */
/** @type {Map<number, Planned>} */
const NO_PLAN = new Map();
/** @type {Group[]} */
const NO_TESTS = [];
/** @type {number[]} */
const NO_TARGETS = [];

/**
 * A group's key: the values its base and index hold, and its scale. Below 2^28 for
 * the values a region has, a small integer the engine keeps unboxed, where a key past
 * 2^30 was a number made for each access; the few past that, from 2^28 up.
 *
 * @param {number} baseSym @param {number} indexSym @param {number} scale
 */
function groupKey(baseSym, indexSym, scale){
    const shift = 31 - Math.clz32(scale);
    return baseSym + 1 < 0x1000 && indexSym + 1 < 0x4000
        ? ((baseSym + 1) * 0x4000 + indexSym + 1) * 4 + shift
        : 2 ** 28 + ((baseSym + 1) * 0x1000000 + indexSym + 1) * 4 + shift;
}

/**
 * The access groups of one block's instructions, by the instruction each
 * group is checked at and the instruction each access belongs to.
 *
 * @param {import('../decode/decoder.js').Instruction[]} instructions
 * @returns {Map<number, Planned>}
 */
export function planBlock(instructions){
    // Planned, never tracked: no stack transition of its own.
    const block = { start: 0, end: 0, instructions, x87Stack: -1, x87Reset: -1, x87Reads: false,
        exit: { kind: /** @type {'cut'} */ ('cut'), targets: [], next: 0, backEdge: false } };
    return planRegion([block], { reach: false }).blocks[0];
}

/**
 * Which block each block takes windows from, or -1. Every other way into
 * the block -- the dispatch, another region, the way on past a trap, another
 * block of the region -- goes through its entry test, so the choice is only
 * of the way in the test is spared: the one way in where there is one; else,
 * unless a jump back reaches the block too, the block before it, else the
 * first block before it that jumps there. A call carries windows into its
 * callee with its push, and a formed-in return back to the block after the
 * call; a switch's jump carries none (it is taken from within its
 * instruction), nor a trap's way on, whose host call may change what is
 * accessible. The entry and a block that loops onto itself take none, and the
 * latter gives none either (its registers at its end are many turns'); a
 * jump back carries none.
 *
 * @param {import('../region.js').Block[]} blocks @param {number} entry
 * @param {Set<number>} heads
 * @param {Map<number, number[]>} returns  by ret block's start: the return
 *     addresses it jumps to inside the region
 * @param {{ into?: Ways }} [out]  given, each block's ways in, as `2 * p + 1` for
 *     one from block p that carries windows and `2 * p` for one that does not
 * @returns {number[]}
 */
function inheritance(blocks, entry, heads, returns, out = undefined){
    const count = blocks.length;
    /** @type {number[]} */
    const inherit = new Array(count).fill(-1);
    if (count < 2)
    {
        return inherit;
    }
    const index = blockIndex(blocks);
    const loops = u8Table(count);
    for (let s = 0; s < count; s++)
    {
        loops[s] = loopsOnto(blocks[s]) ? 1 : 0;
    }
    // Each block's ways in, counted and then written (`Ways`).
    const first = i32Table(count + 1);
    /** @type {Int32Array} */
    let ways = first;
    /** @param {number} p @param {number | undefined} target @param {boolean} carries */
    const edge = (p, target, carries)=>{
        const s = target === undefined ? undefined : index.get(target);
        if (s !== undefined)
        {
            if (ways === first)
            {
                first[s + 1]++;
            }
            else
            {
                ways[first[s]++] = 2 * p + (carries ? 1 : 0);
            }
        }
    };
    const edges = ()=>{
        for (let p = 0; p < count; p++)
        {
            const block = blocks[p];
            const { kind, targets, next, table } = block.exit;
            if (kind === 'fallthrough' || kind === 'jump' || kind === 'call')
            {
                // The block after a call is reached by the callee's return.
                edge(p, targets[0], true);
            }
            else if (kind === 'jcc' || kind === 'loop')
            {
                edge(p, targets[0], true);
                edge(p, targets[1] ?? next, true);
            }
            else if (kind === 'trap')
            {
                edge(p, next, false);
            }
            const back = returns.get(block.start) ?? NO_TARGETS;
            for (let k = 0; k < back.length; k++)
            {
                edge(p, back[k], true);
            }
            const cases = table?.entries ?? NO_TARGETS;
            for (let k = 0; k < cases.length; k++)
            {
                edge(p, cases[k], false);
            }
        }
    };
    edges();
    for (let s = 0; s < count; s++)
    {
        first[s + 1] += first[s];
    }
    ways = i32Table(first[count]);
    // Written from each block's first way on, which leaves `first[s]` at the next one's.
    edges();
    for (let s = count; s > 0; s--)
    {
        first[s] = first[s - 1];
    }
    first[0] = 0;
    const into = { first, ways };
    if (out !== undefined)
    {
        out.into = into;
    }
    /** Whether a block takes its windows from its one way in. */
    const sole = u8Table(count);
    for (let s = 0; s < count; s++)
    {
        if (first[s] === first[s + 1] || loops[s] === 1 || heads.has(s)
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
            sole[s] = 1;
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
    // A chain that closes on itself (a loop whose blocks each take from the
    // one before) is cut at a block that had a choice: the one that took its
    // windows from a single way in keeps them.
    // Only a block taking from one after it can close one.
    // 1: on the chain being followed, 2: followed before.
    const seen = new Uint8Array(count);
    for (let s = inherit.some((p, t)=>p > t) ? 0 : count; s < count; s++)
    {
        /** @type {number[]} */
        const path = [];
        let t = s;
        while (t >= 0 && seen[t] === 0)
        {
            seen[t] = 1;
            path.push(t);
            t = inherit[t];
        }
        if (t >= 0 && seen[t] === 1)
        {
            const cycle = path.slice(path.indexOf(t));
            inherit[cycle.find(c=>!sole[c]) ?? cycle[0]] = -1;
        }
        path.forEach(p=>{
            seen[p] = 2;
        });
    }
    return inherit;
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

/**
 * A block's entry test: windows over the accesses it reaches (`reaches`), in the
 * block and the blocks that take their windows from it, each placed from
 * what a register holds at the block's start -- found by following the code
 * from that start alone, never from what the block's way in from the one it
 * takes from put in the registers, so the test holds however the block was
 * entered. An access no register at the start leads to is `dropped` to its
 * own test.
 *
 * @param {{ blocks: import('../region.js').Block[], children: (number[] | undefined)[],
 *     inherit: number[], accesses: Accesses, startOf: Int32Array, firstOf: Int32Array,
 *     countOf: Uint8Array, kept: Uint8Array, next: { n: number }, word: 4 | 8,
 *     codeBase: number, copyAt: (values: Values, depth: number) => Values,
 *     leads: Uint8Array }} planning
 *     the region's blocks, which take from which, each instruction's accesses and
 *     whether their groups are kept (`planInTables`), the stack's slot (`planRegion`'s
 *     `long`), the code block, where the values at a depth are copied, and a table by
 *     block for each test's own use
 * @param {number} s @param {Uint8Array} dropped  by access
 * @returns {Group[]}
 */
function entryTests(planning, s, dropped){
    const { blocks, children, inherit, accesses, startOf, firstOf, countOf, kept, next, word,
        codeBase, copyAt, leads } = planning;
    const regs = word === 8 ? 16 : 8;
    const values = freshValues(next, regs);
    const first = values.sym[0];
    /** The register a value was in at the start, or -1. @param {number} sym */
    const held = sym=>(sym >= first && sym < first + regs ? sym - first : -1);
    /**
     * Whether the test covers an access: one of a kept group, in this block or below it,
     * whose window was opened above it.
     * @param {number} a  the access, by its place (`Accesses`) @param {number} block  its
     */
    const reaches = (a, block)=>{
        const group = accesses.groups[accesses.joined[a] >> 1];
        if (kept[group.n] === 0)
        {
            return false;
        }
        for (let t = block; t !== group.block && t >= 0; t = inherit[t])
        {
            if (t === s)
            {
                return true;
            }
        }
        return false;
    };
    /** One window per group and register: each within its group's 4096 bytes, by
     * `(base + 1, index + 1, scale)`. */
    /** @type {Map<Growing, Map<number, Group & { hi: number }>>} */
    const windows = new Map();
    // Only the blocks below this one that hold an access it reaches, and the
    // ways down to them, are followed: nothing else adds a window or drops an
    // access, and a region's chain of blocks each taking from the one before
    // was followed to its end from every block of it.
    // By block, 1: it or one below it holds such an access, 2: none does. One table for
    // every block's test, cleared: one each was a table of blocks for every block.
    leads.fill(0);
    /** @param {number} t @returns {boolean} */
    const needed = t=>{
        if (leads[t] === 0)
        {
            let holds = false;
            for (let n = startOf[t]; n < startOf[t + 1] && !holds; n++)
            {
                for (let a = firstOf[n]; a < firstOf[n] + countOf[n] && !holds; a++)
                {
                    holds = reaches(a, t);
                }
            }
            leads[t] = holds || children[t]?.some(needed) === true ? 1 : 2;
        }
        return leads[t] === 1;
    };
    /** @param {number} t @param {Values} at @param {number} depth */
    const visit = (t, at, depth)=>{
        const { instructions } = blocks[t];
        for (let i = 0; i < instructions.length; i++)
        {
            const ins = instructions[i];
            const made = countOf[startOf[t] + i];
            if (made > 0)
            {
                groupAccessesOf(ins, word, codeBase);
            }
            for (let k = 0; k < made; k++)
            {
                const a = firstOf[startOf[t] + i] + k;
                if (!reaches(a, t))
                {
                    continue;
                }
                const base = PLACES.base[k];
                const index = PLACES.index[k];
                const scale = PLACES.scale[k];
                const size = PLACES.size[k];
                const group = accesses.groups[accesses.joined[a] >> 1];
                const from = base < 0 ? -1 : held(at.sym[base]);
                const by = index < 0 ? -1 : held(at.sym[index]);
                if ((base >= 0 && from < 0) || (index >= 0 && by < 0))
                {
                    dropped[a] = 1;
                    continue;
                }
                const off = smallOf(PLACES.disp[k]) + (base < 0 ? 0 : at.delta[base])
                    + (index < 0 ? 0 : at.delta[index] * scale);
                let own = windows.get(group);
                if (own === undefined)
                {
                    own = new Map();
                    windows.set(group, own);
                }
                const key = ((from + 1) * 32 + by + 1) * 16 + scale;
                let window = own.get(key);
                if (window === undefined)
                {
                    window = { base: from, index: by, scale, db: 0, di: 0, first: 0, list: [],
                        lo: off, hi: off + size, width: 0, origin: group,
                        framesOnly: group.framesOnly };
                    own.set(key, window);
                }
                window.list.push(t, i, off, size, accesses.joined[a] & 1);
                window.lo = Math.min(window.lo, off);
                window.hi = Math.max(window.hi, off + size);
                window.width = window.hi - window.lo;
            }
            effect(ins, at, false, word);
        }
        const kids = children[t] ?? NO_TARGETS;
        for (let k = 0; k < kids.length; k++)
        {
            if (needed(kids[k]))
            {
                visit(kids[k], copyAt(at, depth + 1), depth + 1);
            }
        }
    };
    visit(s, values, 0);
    /** @type {Group[]} */
    const tests = [];
    windows.forEach(own=>own.forEach(window=>tests.push(window)));
    return tests;
}

/**
 * The registers -- eight, or long mode's sixteen -- holding values of their own.
 *
 * @param {{ n: number }} next  the count the values are numbered from
 * @param {number} [regs]
 * @returns {Values}
 */
function freshValues(next, regs = 8){
    const n = next.n;
    next.n += regs;
    // A loop, not `Array.from` with a mapping function: that is V8's generic path,
    // a twelfth as fast, and every block's plan starts from these.
    const sym = new Array(regs);
    const delta = new Array(regs);
    for (let r = 0; r < regs; r++)
    {
        sym[r] = n + r;
        delta[r] = 0;
    }
    return { sym, delta, next };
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
 * Null where esp changes in a way neither follows.
 *
 * @param {import('../region.js').Block} block @param {4 | 8} word
 * @param {(instruction: import('../decode/decoder.js').Instruction) => boolean} moves
 * @returns {{ delta: number, low: number, high: number }[] | null}
 */
export function stackWindow(block, word, moves){
    const values = startWindow(word === 8 ? 16 : 8);
    let entry = values.sym[4];
    let low = 0;
    let high = 0;
    /** @type {{ delta: number, low: number, high: number }[]} */
    const segments = [];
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
            segments.push({ delta: before, low, high });
            startWindow(word === 8 ? 16 : 8);
            entry = values.sym[4];
            low = 0;
            high = 0;
            continue;
        }
        if (values.sym[4] !== entry)
        {
            return null;
        }
        low = Math.min(low, values.delta[4]);
        high = Math.max(high, values.delta[4]);
    }
    segments.push({ delta: values.delta[4], low, high });
    return segments;
}

/**
 * `stackWindow`'s values, started again at each segment: nothing keeps them. The
 * amounts in doubles, as some are (`smallOf`), which a plain array kept once it
 * met one, each read of it a number made anew from then on.
 */
const WINDOW_VALUES = { sym: /** @type {number[]} */ ([]),
    delta: /** @type {number[]} */ (/** @type {unknown} */ (new Float64Array(16))),
    next: { n: 0 } };

/**
 * `WINDOW_VALUES` as `freshValues({ n: 0 }, regs)` makes them.
 * @param {number} regs @returns {Values}
 */
function startWindow(regs){
    const { sym, delta, next } = WINDOW_VALUES;
    sym.length = regs;
    for (let r = 0; r < regs; r++)
    {
        sym[r] = r;
        delta[r] = 0;
    }
    next.n = regs;
    return WINDOW_VALUES;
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

/** @param {Values} values @returns {Values} */
function copyValues(values){
    return { sym: values.sym.slice(), delta: values.delta.slice(), next: values.next };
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
    const values = freshValues({ n: 0 }, word === 8 ? 16 : 8);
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
    const values = freshValues({ n: 0 }, word === 8 ? 16 : 8);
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
    const isym = /** @type {number[]} */ (values.isym);
    const iscale = /** @type {number[]} */ (values.iscale);
    const cuts = /** @type {Cut[]} */ (values.cuts);
    if (dst?.kind !== 'reg' || (dst.size !== 4 && !(dst.size === 8 && op === 'lea')))
    {
        return false;
    }
    const r = /** @type {number} */ (dst.reg);
    /** @param {number} at */
    const cut = at=>cuts.push({ sym: sym[at], isym: isym[at], iscale: iscale[at], d: delta[at] });
    if ((op === 'add' || op === 'sub') && src.kind === 'imm' || op === 'inc' || op === 'dec')
    {
        cut(r);
        delta[r] += op === 'inc' ? 1 : op === 'dec' ? -1
            : (op === 'add' ? 1 : -1) * /** @type {number} */ (src.value);
        cut(r);
        return true;
    }
    if (op === 'mov' && src.kind === 'reg' && src.size === 4)
    {
        cut(/** @type {number} */ (src.reg));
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
        cut(r);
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

/**
 * Pushes long mode's sum of a group's registers and `start`: the quadword's
 * (`wide`), or the dword of their low halves an access's own address sums
 * (`emitAddress`), which the host computes once for both.
 *
 * @param {E} e @param {{ base: number, index: number, scale: number }} group
 * @param {number} start @param {boolean} wide
 */
function groupSum(e, { base, index, scale }, start, wide){
    const { b } = e;
    const ops = wide ? I64 : I32;
    /** @param {number} r */
    const register = r=>{
        b.localGet(registerLocal(e, r));
        if (!wide)
        {
            b.op(I64.wrap);
        }
    };
    if (base >= 0)
    {
        register(base);
    }
    if (index >= 0)
    {
        register(index);
        if (scale > 1)
        {
            if (wide)
            {
                b.i64const(BigInt(Math.log2(scale)));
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
    if (wide)
    {
        b.i64const(BigInt(start));
    }
    else
    {
        b.i32const(start | 0);
    }
    if (base >= 0 || index >= 0)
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
 * @param {E} e @param {Group[]} checks @param {number} [at]
 */
export function emitGroupChecks(e, checks, at = -1){
    if (e.context.looseStacks === true)
    {
        // A window off esp alone is a thread's stack, where no translated
        // code lies while the module is loose: neither a fault nor a code
        // store to find. The esp of a guest that moved it elsewhere goes
        // unwatched, which the runtime's `noteStack` accepts.
        checks = checks.filter(group=>!looseStackGroup(e, group));
        if (checks.length === 0)
        {
            return;
        }
    }
    const { b } = e;
    const table = pageFlagsAt(e.layout);
    // Held: the epilogue's hash probe would find this very address's entry
    // and tail-call it, whose check leaves again with nothing retired -- for
    // ever, the budget untouched. Back at the host, the interpreter runs it.
    const exit = ()=>{
        if (at >= 0)
        {
            e.exitAt(at, Exit.UNTRANSLATED, HELD);
            return;
        }
        e.blockRetired--;
        e.exitAt(e.current.eip, Exit.UNTRANSLATED, HELD);
        e.blockRetired++;
    };
    // Every window here leaves the same way: where there would be more than
    // one such exit, each window not clean branches to a single one (an exit
    // is the larger part of a test, the x87 stack's write-back with it).
    const shared = checks.length > 1 || checks.length === 1 && storesIn(checks[0].list);
    /** Leaves when the condition on the stack is not zero. @param {string} name */
    const leaveIf = name=>{
        if (shared)
        {
            b.unlikely().brIf(e.depthOf('windowHeld'));
            return;
        }
        e.openAccessGuard(name, EMPTY);
        exit();
        e.close();
    };
    if (shared)
    {
        e.open('windowsClean', EMPTY);
        e.open('windowHeld', EMPTY);
    }
    /** The deltas a window here found, which the other windows of its group are held to. */
    const found = new Set();
    for (const group of checks)
    {
        // The window's first byte: the registers now are their version's
        // value moved by what the block did to them since.
        const start = group.lo - group.db - group.di * group.scale;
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
            groupSum(e, group, start, true);
            if (e.space !== null)
            {
                // A space's: the whole sum where its frame and its pages' flags are
                // (`frameSlot`, `pageIndex`), and past the space rather than past 4 GiB.
                b.localTee(e.space.whole);
            }
            b.i64const(32n).op(I64.shrU).localSet(Local.t64);
            groupSum(e, group, start, false);
            b.localSet(Local.addr);
            b.localGet(Local.t64);
            highBeyond(e);
        }
        else
        {
            if (group.base >= 0)
            {
                b.localGet(registerLocal(e, group.base));
            }
            else
            {
                b.i32const(0);
            }
            if (group.index >= 0)
            {
                b.localGet(registerLocal(e, group.index)).i32const(group.scale).op(I32.mul)
                    .op(I32.add);
            }
            b.i32const(start | 0).op(I32.add).localSet(Local.addr);
        }
        if (e.frames !== null && group.framesOnly === true)
        {
            if (e.width.bits === 64)
            {
                // The window's high half, left for the flags' test: past 4 GiB it leaves.
                leaveIf('beyond');
            }
            if (e.layout.wrap !== undefined)
            {
                // A growing memory's reads are wrapped into RAM as untested reads are
                // (`checkAccess`): so is the window, whose last byte must still follow
                // its first.
                const end = e.lazyLocal(ValType.i32, 'runEnd');
                b.localGet(Local.addr).i32const(group.width - 1).op(I32.add).localSet(end);
                wrapIntoRam(b, e.layout);
                wrapIntoRam(b, e.layout, end);
                b.localGet(end).localGet(Local.addr).op(I32.sub).i32const(group.width - 1)
                    .op(I32.ne);
                leaveIf('split');
            }
        }
        if (e.frames !== null)
        {
            const delta = e.frameDelta(group.origin ?? group);
            const first = found.has(delta) ? e.lazyLocal(deltaType(e.layout), 'runDelta')
                : delta;
            // A window whose pages are tested below need not leave for a closed page
            // elsewhere in its frame; one of reads alone tests them with its frame.
            checkedWindow(e, group.width, first, true,
                group.framesOnly === true ? 'test' : 'tested');
            if (first !== delta)
            {
                b.localGet(first).localGet(delta).op(e.layout.entryBytes === 8 ? I64.ne : I32.ne)
                    .op(I32.or);
            }
            leaveIf('frames');
            found.add(delta);
            if (group.framesOnly === true)
            {
                continue;
            }
        }
        // The common case is one test, as for a single access: the flags of
        // the window's page and the next, read as a halfword (the window lies
        // in the two), against INACCESSIBLE -- and against HAS_CODE and WATCH
        // for a group that stores. Only when a flag is up are the window's own
        // pages and the stores' granules looked at.
        const stores = storesIn(group.list);
        const bits = PageFlag.INACCESSIBLE | (stores ? STORE_FLAGS : 0);
        pageIndex(e, 0, true);
        loadFlags(e, table, 'i32_16u').i32const(bits * 0x01010101).op(I32.and);
        if (e.width.bits === 64)
        {
            b.op(I32.or);
        }
        // Out of line: a window seldom finds a flag up, and its test inline
        // was most of the bytes of a region's stack accesses.
        e.openAccessGuard('window', EMPTY);
        if (e.width.bits === 64)
        {
            b.localGet(Local.t64);
            highBeyond(e);
            leaveIf('beyond');
        }
        const spans = storeSpans(group.list, group.lo);
        // No store: an empty span, from 1 to 0.
        b.localGet(Local.addr).widenGuest().i32const(group.width - 1)
            .i32const(spans > 0 ? SPANS[0] : 1).i32const(spans > 0 ? SPANS[1] : 0)
            .call(e.context.windowHit);
        for (let k = 1; k < spans; k++)
        {
            b.localGet(Local.addr).i32const(SPANS[2 * k]).op(I32.add).widenGuest()
                .localGet(Local.addr).i32const(SPANS[2 * k + 1]).op(I32.add).widenGuest()
                .call(e.context.spanHit).op(I32.or);
        }
        leaveIf('window');
        e.close();
    }
    if (shared)
    {
        b.br(e.depthOf('windowsClean'));
        e.close();
        exit();
        e.close();
    }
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
 * The accesses of a self-looping block that go off registers moved by a
 * fixed stride a turn, as streams, with the plan the unchecked copy is
 * emitted under and how many turns one test of the streams covers; null
 * when no access qualifies.
 *
 * @param {import('../decode/decoder.js').Instruction[]} instructions
 * @param {boolean} [long]  long mode's: sixteen registers, quadword pointers
 * @param {number} [codeBase]  the code block's (`placeOf`)
 * @returns {{ plan: Map<number, Planned>, streams: Stream[], turns: number,
 *     forward: boolean, ranges: Range[] } | null}  `forward`: planned for DF clear;
 *     `ranges` the values the turns must keep in [0, 2^32) (long mode's dword writes)
 */
export function planLoop(instructions, long = false, codeBase = 0){
    const word = long ? 8 : 4;
    // A string instruction moves its pointers by its size a turn while DF is
    // clear, and a loop that writes no DF keeps it as it was found: such a
    // loop is planned for DF clear, and its window test takes DF too.
    const forward = instructions.every(ins=>(ins.flagsWritten & DF) === 0);
    const values = freshValues({ n: 0 }, long ? 16 : 8);
    const { sym: initial } = copyValues(values);
    const { delta } = values;
    if (long)
    {
        values.isym = new Array(16).fill(-1);
        values.iscale = new Array(16).fill(1);
        values.cuts = [];
    }
    const isym = values.isym ?? [];
    const iscale = values.iscale ?? [];
    /**
     * An access's registers as the turn found them: its base's and index's
     * values, a base that is itself a sum (`isym`) taking the index's place.
     *
     * @param {number} base @param {number} index @param {number} scale
     * @returns {{ base: number, index: number, scale: number } | null}
     */
    const rootsOf = (base, index, scale)=>{
        if (base >= 0 && (isym[base] ?? -1) >= 0)
        {
            return index >= 0 ? null : { base: initial.indexOf(values.sym[base]),
                index: initial.indexOf(isym[base]), scale: iscale[base] };
        }
        if (index >= 0 && (isym[index] ?? -1) >= 0)
        {
            return null;
        }
        return { base: base < 0 ? -1 : initial.indexOf(values.sym[base]),
            index: index < 0 ? -1 : initial.indexOf(values.sym[index]), scale };
    };
    /** @type {{ i: number, base: number, index: number, scale: number, off: number,
     *     size: number, store: boolean }[]} */
    const found = [];
    /** How many accesses each instruction makes that a stream could take. */
    const made = instructions.map(()=>0);
    instructions.forEach((ins, i)=>{
        const accesses = loopAccessesOf(ins, forward, word, codeBase);
        made[i] = accesses.length;
        for (let k = 0; k < accesses.length; k++)
        {
            const { base, index, scale, disp, size, store } = accesses[k];
            // Off the values registers held as the turn found them, moved by
            // known amounts -- each by the register that held it then.
            const roots = rootsOf(base, index, scale);
            if (roots !== null && (base < 0 || roots.base >= 0)
                && (index < 0 && (base < 0 || (isym[base] ?? -1) < 0) || roots.index >= 0))
            {
                const off = disp + (base >= 0 ? delta[base] : 0)
                    + (index >= 0 ? delta[index] * scale : 0);
                found.push({ i, base: roots.base, index: roots.index, scale: roots.scale, off,
                    size, store });
            }
        }
        if (!long || !longWrite(ins, values))
        {
            effect(ins, values, forward, word);
        }
    });
    /** A register holding its own value of the turn's start, moved by `delta`. @param {number} r */
    const fixed = r=>r < 0 || values.sym[r] === initial[r] && (isym[r] ?? -1) < 0;
    /** @param {{ base: number, index: number, scale: number }} a */
    const keyOf = a=>`${a.base}.${a.index}.${a.scale}`;
    /** @type {Map<string, Stream>} */
    const streams = new Map();
    /** @type {Map<number, Planned>} */
    const plan = new Map();
    for (const access of found)
    {
        if (!fixed(access.base) || !fixed(access.index))
        {
            continue;
        }
        const stride = (access.base >= 0 ? delta[access.base] : 0)
            + (access.index >= 0 ? delta[access.index] * access.scale : 0);
        let stream = streams.get(keyOf(access));
        if (stream === undefined)
        {
            stream = { base: access.base, index: access.index, scale: access.scale,
                lo: access.off, hi: access.off + access.size, stride, store: false };
            streams.set(keyOf(access), stream);
        }
        stream.lo = Math.min(stream.lo, access.off);
        stream.hi = Math.max(stream.hi, access.off + access.size);
        stream.store ||= access.store;
        stream.tested ||= !readsOnly(instructions[access.i])
            || STRING_ACCESSES.has(instructions[access.i].op);
        const entry = plan.get(access.i);
        plan.set(access.i, { checks: [], access: true, size: access.size,
            store: access.store || entry?.store === true, used: false, group: null,
            stream: entry === undefined || entry.stream === stream ? stream : null });
    }
    const kept = [...streams.values()].filter(stream=>stream.hi - stream.lo <= 4096
        && Math.abs(stream.stride) <= 4096);
    if (kept.length === 0)
    {
        return null;
    }
    const keptKeys = new Set(kept.map(keyOf));
    for (const i of [...plan.keys()])
    {
        // Every access of the instruction in a kept stream: the plan cannot
        // tell the two of a movs or a cmps apart, so it takes both or neither.
        const mine = found.filter(a=>a.i === i);
        if (mine.length !== made[i] || !mine.every(a=>fixed(a.base) && fixed(a.index)
            && keptKeys.has(keyOf(a))))
        {
            plan.delete(i);
        }
    }
    const widest = Math.max(...kept.map(stream=>Math.abs(stream.stride)));
    const turns = widest === 0 ? 1 << 16 : 1 + Math.floor(4096 / widest);
    const strings = forward && instructions.some(ins=>STRING_POINTERS.has(ins.op));
    return { plan, streams: kept, turns, forward: strings,
        ranges: rangesOf(values.cuts ?? [], initial, fixed, delta) };
}

/**
 * A loop's cuts (`longWrite`) by the registers their values go off as the
 * turn found them: the span of the values each pair of registers takes in a
 * turn, and how far they move a turn. A cut off a register the turn does not
 * move by a stride is on no stream's way, and left out.
 *
 * @param {Cut[]} cuts @param {number[]} initial
 * @param {(r: number)=>boolean} fixed @param {number[]} delta
 * @returns {Range[]}
 */
function rangesOf(cuts, initial, fixed, delta){
    /** @type {Map<string, Range>} */
    const ranges = new Map();
    for (const { sym, isym, iscale, d } of cuts)
    {
        const base = initial.indexOf(sym);
        const index = isym < 0 ? -1 : initial.indexOf(isym);
        if (base < 0 || isym >= 0 && index < 0 || !fixed(base) || !fixed(index))
        {
            continue;
        }
        const scale = index < 0 ? 1 : iscale;
        const key = `${base}.${index}.${scale}`;
        const range = ranges.get(key);
        if (range === undefined)
        {
            ranges.set(key, { base, index, scale, lo: d, hi: d,
                stride: delta[base] + (index < 0 ? 0 : delta[index] * scale) });
        }
        else
        {
            range.lo = Math.min(range.lo, d);
            range.hi = Math.max(range.hi, d);
        }
    }
    return [...ranges.values()];
}

/**
 * The accesses of an instruction a loop's streams can take: those a group
 * takes (`groupAccessesOf`), or with DF known clear the element accesses of
 * a string instruction with no repeat, off esi and edi.
 *
 * @param {import('../decode/decoder.js').Instruction} ins
 * @param {boolean} forward @param {4 | 8} [word]  (`accessOf`)
 * @returns {Place[]}
 */
function loopAccessesOf(ins, forward, word = 4, codeBase = 0){
    const strings = STRING_ACCESSES.get(ins.op);
    if (strings !== undefined)
    {
        const { prefixes } = ins;
        if (!forward || prefixes.rep || prefixes.repne || prefixes.lock || prefixes.address
            || ins.operands.some(o=>o.kind === 'mem' && (o.segment === 4 || o.segment === 5)))
        {
            return [];
        }
        return strings.map(([base, store])=>({ base, index: -1, scale: 1, disp: 0,
            size: ins.size, store }));
    }
    const count = groupAccessesOf(ins, word, codeBase);
    return count === 0 ? [] : count === 1 ? [placeAt(0)] : [placeAt(0), placeAt(1)];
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
                b.localGet(registerLocal(e, stream.index)).i64const(BigInt(stream.scale))
                    .op(I64.mul).op(I64.add);
            }
            b.i64const(BigInt(from)).op(I64.add).localTee(Local.t64)
                .localGet(Local.t64).i64const(BigInt(width - 1)).op(I64.add).op(I64.or)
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
                // A stream that only reads, where reads go untested: its reach
                // inside RAM is all the unchecked copy needs, a read there being
                // the one its address wrapped into RAM makes -- one compare, where
                // the pages' flags were three loads. A growing layout's RAM is
                // what its wrap word says now: the mask less the width, plus two.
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
                if (e.frames !== null)
                {
                    streamFrame(e, stream, width, 'leave');
                    b.op(I32.or);
                }
                continue;
            }
        }
        if (width - 1 > 8192)
        {
            // Three pages' flags cover no more.
            throw new Error(`emit: a stream window of ${width} bytes`);
        }
        const bits = PageFlag.INACCESSIBLE | (stream.store ? PageFlag.HAS_CODE : 0);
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
            b.localGet(registerLocal(e, range.index)).i64const(BigInt(range.scale))
                .op(I64.mul).op(I64.add);
        }
        b.localTee(Local.t64).i64const(BigInt(range.lo + Math.min(0, span))).op(I64.add)
            .localGet(Local.t64).i64const(BigInt(range.hi + Math.max(0, span))).op(I64.add)
            .op(I64.or).i64const(BigInt(spaceBits(e.layout))).op(I64.shrU).op(I64.wrap)
            .op(I32.or);
    }
    b.op(I32.eqz);
}

/**
 * Whether a group is a window off esp alone in a loose module: one checked nowhere, whose
 * accesses add the stack's delta. A window a block's entry tests again is judged by the
 * group it stands for (`origin`), whose accesses add that group's delta: by the register
 * holding its value at the entry, a window off a register moved into esp (an `alloca`)
 * would go unchecked there, its delta loaded on no way in.
 *
 * @param {E} e @param {Group} window
 */
const looseStackGroup = (e, window)=>{
    const group = window.origin ?? window;
    return e.context.looseStacks === true && group.base === 4 && group.index < 0;
};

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
    plan.used = true;
    if (e.frames !== null)
    {
        e.frames.armed = planDelta(e, plan);
    }
    // A read a group that tests no flags took: wrapped into RAM as an untested read
    // is (`checkAccess`), with the group's delta where the instruction has one.
    return store || plan.loose !== true;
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
    if (plan.group !== null && !looseStackGroup(e, plan.group))
    {
        return e.frameDeltas.get(plan.group) ?? -1;
    }
    return plan.stream != null ? e.frameDeltas.get(plan.stream) ?? -1 : -1;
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
    checkedWindow(e, width, e.frameDelta(stream), true, pages);
}

/**
 * The widest window one frame table entry vouches for (`checkedWindow`): its frame and,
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
 * Pushes whether `width` bytes from `addr` may not take the first frame's entry,
 * which goes into `first` without its bits: it has CHECK (but for a closed page
 * elsewhere in the frame, as `pages` says), or SEAM and the bytes run past the
 * frame's end. A window that left for any closed page of its frame (a heap's top,
 * committed in part) left at every entry, its loop run on the interpreter.
 *
 * @param {E} e @param {number} width @param {number} first
 * @param {boolean | number} [whole]  where the address is held @param {ClosedPages} [pages]
 */
function checkedWindow(e, width, first, whole = false, pages = 'leave'){
    const { b } = e;
    frameSlot(e, whole);
    loadEntry(e).localTee(first);
    entryLow(e).i32const(FRAME_CHECK | FRAME_SEAM).op(I32.and);
    b.unlikely().if(ValType.i32);
    if (pages === 'leave')
    {
        entryOf(e, first).i32const(FRAME_CHECK).op(I32.and);
    }
    else
    {
        // CHECK for any reason but CLOSED alone: paged out, trimmed, not mapped. The
        // compare's 0 or 1 and the entry is CHECK's bit.
        entryOf(e, first).i32const(FRAME_CHECK | FRAME_CLOSED | FRAME_OUT | FRAME_TRIMMED)
            .op(I32.and).i32const(FRAME_CHECK | FRAME_CLOSED).op(I32.ne);
        entryOf(e, first).op(I32.and);
        if (pages === 'test')
        {
            closedUnder(e, first, width, whole);
            b.op(I32.or);
        }
    }
    if (width > 1)
    {
        // SEAM's bit, by the compare's 0 or 1.
        entryOf(e, first).i32const(1).op(I32.shrU);
        crossesFrame(e, width);
        b.op(I32.and).op(I32.or);
    }
    maskEntry(e, first);
    b.else().i32const(0).end();
    // Either way its delta now, of the whole address: its high half added.
    addHigh(e, first, whole);
}

/**
 * Pushes whether a closed page lies under a `width`-byte window at `addr` in a frame whose
 * entry `first` holds (0 without CHECK). A page found open stays known open (`openPage`,
 * plus one) until the run leaves or a call comes back (`loadState`), so a loop's turns in
 * it load no flags. The program closes a page in a host call, which the run leaves for;
 * another executor's close is found at this one's next slice, as a frame it remaps is.
 *
 * @param {E} e @param {number} first @param {number} width @param {boolean | number} whole
 */
function closedUnder(e, first, width, whole){
    const { b } = e;
    const [low, high, open, shut] = /** @type {const} */ (['pageLow', 'pageHigh', 'openPage',
        'pagesShut']).map(use=>e.lazyLocal(ValType.i32, use));
    const table = pageFlagsAt(e.layout);
    entryOf(e, first).i32const(FRAME_CHECK).op(I32.and);
    b.if(ValType.i32);
    pageIndex(e, 0, whole);
    b.localTee(low);
    pageIndex(e, width - 1, whole);
    b.localTee(high).op(I32.ne);
    b.localGet(low).i32const(1).op(I32.add).localGet(open).op(I32.ne).op(I32.or);
    b.if(ValType.i32);
    b.localGet(low);
    loadFlags(e, table, 'i32_8u');
    b.localGet(high);
    loadFlags(e, table, 'i32_8u').op(I32.or).i32const(PageFlag.INACCESSIBLE).op(I32.and)
        .localTee(shut);
    b.op(I32.eqz).localGet(low).localGet(high).op(I32.eq).op(I32.and);
    b.if(EMPTY);
    b.localGet(low).i32const(1).op(I32.add).localSet(open);
    b.end();
    b.localGet(shut);
    b.else().i32const(0).end();
    b.else().i32const(0).end();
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
        e.space.low = false;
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
        e.b.lookUpFrame(e.frames, 0);
    }
    if (e.layout.ramBase !== 0)
    {
        e.b.i32const(e.layout.ramBase).op(I32.add);
    }
}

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
 * (`placedAddress`), for a run of accesses on its page.
 *
 * @param {E} e @param {number} pointer @param {'to' | 'from'} use
 */
export function placedPointer(e, pointer, use){
    // A memory64's place is an i64 (`Body.memory64`).
    const local = e.lazyLocal(e.layout.address === 'i64' ? ValType.i64 : ValType.i32, use);
    e.b.localGet(pointer);
    placedAddress(e);
    e.b.localSet(local);
    return local;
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
        // A RIP-relative address of a code block past 4 GiB names a frame past 65 535.
        const page = (/** @type {number} */ at)=>(e.space !== null
            ? Math.floor(at / 4096) & spacePagesMask(e.layout) : Math.floor(at / 4096));
        e.frames.armed = e.fixedFrameDelta(Math.floor(address / 0x10000),
            [page(address), page(address + size - 1)]);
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
    entryOf(e, local).i32const(FRAME_CHECK | FRAME_CLOSED | FRAME_OUT | FRAME_TRIMMED)
        .op(I32.and).i32const(FRAME_CHECK | FRAME_CLOSED).op(I32.ne);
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
        b.i32const(PageFlag.INACCESSIBLE).op(I32.and).op(I32.or);
    }
    b.else().i32const(0).end();
}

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
        windowAddress(e, ()=>e.b.localGet(registerLocal(e, 4)));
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
    checkAccess(e, size, { window: e.width.bits === 64 && !low, whole: e.width.bits === 64 });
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
            e.b.i64const(BigInt(below)).op(I64.sub);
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
 * Long mode's address of an access, the i64 `pushAddress` pushes, into `addr`
 * as its low 32 bits, the whole of it kept (`windowLocal`) for the access's
 * `checkAccess` (`window`) to fault (#GP) where any of its bytes lies past the
 * space, as the processor faults on an address no page maps there.
 *
 * @param {E} e @param {() => void} pushAddress
 */
export function windowAddress(e, pushAddress){
    pushAddress();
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
    const bits = spaceBits(e.layout);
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
    if (e.space !== null && whole)
    {
        b.localGet(e.space.whole);
        if (delta !== 0)
        {
            b.i64const(BigInt(delta)).op(I64.add);
        }
        b.i64const(12n).op(I64.shrU).op(I64.wrap).i32const(spacePagesMask(e.layout)).op(I32.and);
        return;
    }
    b.localGet(Local.addr);
    if (delta !== 0)
    {
        b.i32const(delta).op(I32.add);
    }
    if (e.space !== null)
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
 * @param {E} e @param {number} size @param {boolean} counted
 */
function windowTest(e, size, counted){
    const { b } = e;
    // Past the space where its last byte is: one compare, unsigned, which takes
    // an address near 2^64 (a negative pointer) as past it too.
    b.localGet(windowLocal(e))
        .i64const(BigInt(2 ** spaceBits(e.layout) - Math.max(size, 1))).op(I64.gtU);
    e.openAccessGuard('window', EMPTY);
    faultHere(e, counted);
    e.close();
}

/**
 * Leaves with #GP at the current instruction, `counted` as `checkAccess` has it.
 *
 * @param {E} e @param {boolean} counted
 */
function faultHere(e, counted){
    if (counted)
    {
        e.exitBefore(e.current.eip, Exit.FAULT, 13);
    }
    else
    {
        e.exitAt(e.current.eip, Exit.FAULT, 13);
    }
}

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
