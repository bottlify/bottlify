/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * page-helpers - what the module every region imports (`helpers.js`) answers of the memory: whether
 * a store or a window meets a page's flags, and a frame's entry made whole.
 */

import { FRAME_CHECK, FRAME_CLOSED, FRAME_ENTRY_BITS, FRAME_OUT,
    FRAME_SEAM, FRAME_TRIMMED } from '@bottlify/cellar';
import { codeRangesAt, helperMemory, intoRange, offsetPast, pageFlagsAt,
    spacePagesMask } from './bases.js';
import { I32, I64 } from './flags.js';
import { Tables } from '../runtime/layout.js';
import { PageFlag, shutTo } from '../runtime/pages.js';
import { Body, EMPTY, ValType } from '../wasm/encoder.js';
/** An 8-byte entry's delta: the entry less its bits. */
export const DELTA_MASK = BigInt(~FRAME_ENTRY_BITS);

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
