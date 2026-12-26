/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * module-options - what a batch's options and its layout come to for the regions of its module,
 * whichever builds it (`module.js`, `emit-rust-module.js`).
 */

import { flatLayout, mmuAt as mmuFrom, Tables, tablesSize } from '../runtime/layout.js';
import { widthOf } from './width.js';
import { shutTo } from '../runtime/pages.js';

/** @typedef {import('./region.js').ModuleContext} ModuleContext */

/**
 * What a module's regions are emitted under but for where in the module things are, which
 * whoever builds it adds (`prepareModule`, `emit-rust-module.js`); and its memory's bounds.
 *
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} given
 * @param {Parameters<typeof import('./module.js').prepareModule>[2]} features
 * @param {{ shared?: boolean, maxPages?: number }} memory
 * @param {NonNullable<Parameters<typeof import('./module.js').prepareModule>[4]>} options
 */
export function moduleUnder(given, features, memory,
    { undoLog = false, hash = false, trapPort, leaveOut = new Set(), countTransfers = false,
        wide = false, narrow = false, blockProfile = false, precise = false,
        profileCalls = false, callReturn = false, looseStacks = false, atomic = false,
        checkReads = false, watchWrites = false, flat = false, expansion = null,
        markBlocks = false, crossTailCalls = true, checkTransfers = false })
{
    const layout = flat ? flatLayout(given) : given;
    const width = widthOf(layout, features);
    // A region keeps the record between regions and takes the registers a
    // transfer carries as parameters: a layout with no place for the record
    // has none of the state a region leaves in the block.
    if ((layout.flagRecord ?? -1) < 0)
    {
        throw new Error('emit: a layout needs a flag record');
    }
    // Long mode's emitter keeps the vector scratch before its upper registers.
    if (width.bits === 64 && !features.simd)
    {
        throw new Error('emit: a 64-bit layout needs SIMD');
    }
    // At least the guest's RAM (a growing layout's floor), which every memory a
    // module is given holds: the host's compiler then knows a constant address
    // inside it in bounds, and compares a word there in place, where with one
    // page it loaded the word as well (a switch's table entry, x64).
    const ramPages = layout.space !== undefined ? 1
        : Math.ceil(((layout.ramBase ?? 0) + (layout.ramFloor ?? layout.ramSize)) / 65536);
    // No more than the tables' end where they lie inside the RAM (`stateAt`): such a
    // memory grows with the frames given, and holds only its tables when a module is
    // made. Elsewhere the RAM is the bound (a growing memory's floor).
    const tablesEnd = layout.shared === true ? mmuFrom(layout) + Tables.MMU_SIZE
        : layout.tables + tablesSize(layout);
    const heldPages = layout.ramFloor !== undefined ? ramPages
        : Math.min(ramPages, Math.ceil(tablesEnd / 65536));
    const max = memory.maxPages;
    const min = Math.max(1, Math.min(heldPages, max ?? heldPages));
    const shared = memory.shared ?? false;
    const hashed = hash && features.tailCalls;
    /** @type {Omit<ModuleContext, 'm' | 'regionType' | 'entered' | 'math' | 'rdtsc'
     *     | keyof ReturnType<typeof import('./helper-imports.js').importHelpers>> & { checkTransfers?: boolean }} */
    const context = { shut: shutTo(layout, flat), given, width, layout, features, hash: hashed,
        leaveOut };
    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && hashed && checkTransfers)
    {
        context.checkTransfers = true;
    }
    if (trapPort !== undefined)
    {
        context.trapPort = trapPort;
    }
    // A production bundle emits no diagnostic count, whatever it is asked.
    if (callReturn && hashed && !undoLog)
    {
        context.callReturn = true;
    }
    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && countTransfers)
    {
        context.countTransfers = true;
    }
    if (wide)
    {
        context.wide = true;
    }
    else if (narrow)
    {
        context.narrow = true;
    }
    if (precise)
    {
        context.precise = true;
    }
    // A loose stack's access takes rsp's low half for its address and, in a space
    // past 4 GiB, rsp's high half with it (`stackLow`).
    else if (looseStacks && undoLog !== true)
    {
        context.looseStacks = true;
    }
    if (watchWrites)
    {
        context.watchWrites = true;
    }
    if (checkReads)
    {
        context.checkReads = true;
    }
    if (flat)
    {
        if (layout.address === 'i64' || layout.space !== undefined && layout.runBase === undefined)
        {
            throw new Error('emit: flat addressing over a memory64 or a space, whose table is'
                + ' never the identity');
        }
        context.flat = true;
    }
    if (atomic)
    {
        context.atomic = true;
    }
    if (profileCalls && (layout.callProfile ?? -1) >= 0)
    {
        context.profileCalls = true;
    }
    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && blockProfile)
    {
        context.blockProfile = true;
    }
    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && expansion !== null)
    {
        context.expansion = expansion;
    }
    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false && markBlocks)
    {
        context.markBlocks = true;
    }
    if (hashed && !crossTailCalls)
    {
        context.crossTailCalls = false;
    }
    return { context, limits: { min, max, shared } };
}

/**
 * What a region may no longer take for granted of the frames, one bit each: the stack in one
 * run of them, the frames its code addresses fixed, its memory in the space's one run
 * (`inRun`), whose region reads the frame table, or no closed page in a frame it reads there.
 */
export const FrameFallback = Object.freeze({ STACK: 1, FIXED: 2, TABLE: 4, CLOSED: 8 });
