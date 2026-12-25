/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The trial emitter in Rust inside the JavaScript one: a region the JavaScript formed is offered
 * to the Rust first, whose functions go into the same module, and one it leaves is the
 * JavaScript's. The module is the same bytes either way (`emit-digest --rust`), so a batch may
 * mix the two.
 */

import { Answer, WHY, createRustEmitter } from './emit-rust.js';
import { OPERATIONS } from './emit-rust.bytes.js';
import { FrameFallback, emitFirstBy } from './emit/region.js';
import { NONE_WRITTEN } from './wasm/encoder.js';
import { Tables, mmuAt, pageFlagsAt, usedAt } from './runtime/layout.js';
import { shutTo } from './runtime/pages.js';

/** The exits' kinds by the number the Rust reads (`read_formed` of `form.rs`). */
const KINDS = new Map([['fallthrough', 1], ['jcc', 2], ['jump', 3], ['call', 4], ['indirect', 5],
    ['ret', 6], ['hlt', 7], ['cut', 8], ['refused', 8]]);
/** Contexts the Rust has no code for: each asks something of every access or call. */
const LEFT = Object.freeze(['precise', 'undo', 'watchWrites', 'checkReads', 'check',
    'blockProfile', 'countTransfers', 'markBlocks', 'expansion']);
/** What a function's words are, from the answer's sixteenth. */
const FUNCTIONS = 16, FUNCTION_WORDS = 8;
const NO_COUNTS = new Map();
const NO_LABELS = new Set();

/** @typedef {import('./emit/region.js').ModuleContext} Context */
/** @typedef {import('./region.js').Region} Region */
/** @typedef {NonNullable<Parameters<typeof import('./emit/region.js').emitRegion>[2]>}
 *     EmitOptions */

/** Why the Rust has no code for a context, or null. @param {any} context */
function leftFor(context){
    const { layout, given } = context;
    if (context.width.bits !== 32 || layout.address === 'i64' || layout.space !== undefined)
    {
        return 'width';
    }
    if (layout.interrupt !== undefined || layout.wrap !== undefined
        || layout.staleSpan !== undefined || layout.stackSafe === undefined
        || layout.ramFloor !== undefined || (layout.placed === true) !== (layout.shared === true)
        || layout.regs + 32 !== layout.eip || context.leaveOut.size > 0
        || given.runBase === undefined && context.flat === true)
    {
        return 'layout';
    }
    const { simd, armHost } = context.features;
    if (!simd || armHost === true || context.hash && context.callReturn !== true)
    {
        return 'host';
    }
    return LEFT.find(name=>context[name] !== undefined && context[name] !== false) ?? null;
}

/**
 * Offers the regions emitted on this thread to the Rust.
 *
 * @param {WebAssembly.Memory} memory  a shared one @param {number} place  where it lies in it
 */
export function emitByRust(memory, place){
    const rust = createRustEmitter(memory, place);
    const { exports, words, bytes } = rust;
    const view = new Uint32Array(memory.buffer);
    const config = exports.config_at() >>> 2;
    /** What it took and left, by why; and where the time went. */
    const told = { taken: 0, bytes: 0, ms: 0, left: /** @type {Map<string, number>} */ (new Map()) };
    /** @param {string} why */
    const leave = why=>{
        told.left.set(why, (told.left.get(why) ?? 0) + 1);
        return null;
    };

    /** @param {any} context @param {EmitOptions} options */
    const configure = (context, options)=>{
        const { frameFallback = 0, entryTop = 0, checked, precision = context.wide ? 'wide'
            : context.narrow ? 'narrow' : 'mixed' } = options;
        const tabled = context.flat === true && (frameFallback & FrameFallback.TABLE) !== 0;
        const flat = context.flat === true && !tabled;
        const layout = tabled ? context.given : context.layout;
        const placed = layout.placed === true;
        const { math } = context;
        view.set([(flat ? 1 : 0) | (context.hash ? 2 : 0) | (context.looseStacks ? 4 : 0)
            | (!flat && context.given.runBase !== undefined ? 8 : 0) | (placed ? 16 : 0)
            | (frameFallback & FrameFallback.STACK ? 32 : 0)
            | (frameFallback & FrameFallback.FIXED ? 64 : 0) | (checked ? 128 : 0)
            | (precision === 'wide' ? 256 : 0) | (precision === 'narrow' ? 512 : 0)
            | (context.features.defaultNaNNegative ? 0 : 1024),
        layout.ramBase, layout.ramSize, pageFlagsAt(layout), mmuAt(layout), usedAt(layout),
        layout.tables + Tables.STALE_LOW, layout.regs, (layout.runTop ?? 0) - layout.regs,
        context.stateBase ?? 0, context.tablesBase ?? 0, context.materialise, context.codeHit,
        context.spanHit, context.windowHit, context.transfer ?? 0, context.guestCall ?? 0,
        context.m.nextFunction, tabled ? shutTo(layout, false) : context.shut, context.entered,
        context.sampledCall ?? 0, context.profileCalls ? layout.callProfile : 0,
        entryTop, context.f80ToF64, context.f64ToF80, context.f64ToBcd, context.round,
        context.remainder, math.sin, math.cos, math.tan, math.atan2, math.exp2m1, math.log2,
        math.log1p],
        config);
    };

    /** The region's words and bytes in the emitter's room: their place and counts, or why not.
     * @param {Region} region */
    const put = region=>{
        const { blocks } = region;
        if (blocks.length === 0)
        {
            return 'no blocks';
        }
        let count = 2;
        let length = 0;
        for (const { start, end, exit, instructions } of blocks)
        {
            if (!KINDS.has(exit.kind))
            {
                return `exit: ${exit.kind}`;
            }
            if (instructions.some(one=>one.thunk !== undefined || one.helper !== undefined))
            {
                return 'call: a routine or a stub';
            }
            count += 6 + exit.targets.length + (exit.table ? 2 + exit.table.entries.length : 0);
            length += end - start;
        }
        const from = exports.input(count, length);
        let word = from >>> 2;
        let byte = from + 4 * count;
        const read = region.read ?? readerOf(region);
        view[word++] = region.entry;
        view[word++] = blocks.length;
        for (const { start, end, exit } of blocks)
        {
            view[word++] = start;
            view[word++] = end;
            view[word++] = /** @type {number} */ (KINDS.get(exit.kind)) | (exit.predicted ? 0x100 : 0)
                | (exit.quiet ? 0x200 : 0) | coldOf(exit);
            view[word++] = exit.next;
            view[word++] = exit.targets.length;
            for (let k = 0; k < exit.targets.length; k++)
            {
                view[word++] = exit.targets[k];
            }
            const { table } = exit;
            view[word++] = table?.entries.length ?? 0;
            if (table)
            {
                view[word++] = table.index;
                view[word++] = table.address;
                view.set(table.entries, word);
                word += table.entries.length;
            }
            for (let address = start; address < end; address++)
            {
                bytes[byte++] = read(address);
            }
        }
        return { from, count, length };
    };

    /** @param {any} context @param {number} k @param {number | undefined} at */
    const take = ({ m, regionType }, k, at)=>{
        const own = FUNCTIONS + FUNCTION_WORDS * k;
        const body = m.draft(words[own + 3] + 1);
        body.reserve(words[own + 3]);
        body.buffer.set(bytes.subarray(words[own + 2], words[own + 2] + words[own + 3]));
        body.size = words[own + 3] - 1;
        for (let n = 0; n < words[own + 5]; n++)
        {
            body.hint(view[(words[own + 4] >>> 2) + n]);
        }
        const calls = words[own + 7] & 0x7fffffff;
        for (let n = 0; n < calls; n++)
        {
            body.noteCall(view[(words[own + 6] >>> 2) + n]);
        }
        body.ranged = words[own + 7] >>> 31 !== 0;
        const declared = Array.from(bytes.subarray(words[own], words[own] + words[own + 1]));
        return m.defined(regionType, declared, body, NONE_WRITTEN, at, undefined);
    };

    emitFirstBy((context, region, options)=>{
        const { entryTop = 0, copies = true, frameFallback = 0, ownWindows = false,
            floats = false } = options;
        const why = floats ? 'floats'
            : ownWindows || frameFallback & FrameFallback.CLOSED ? 'frames' : leftFor(context);
        if (why !== null)
        {
            return leave(why);
        }
        const began = performance.now();
        const { m } = context;
        configure(context, options);
        const put_ = put(region);
        if (typeof put_ === 'string')
        {
            return leave(put_);
        }
        if (exports.emit_formed(put_.from, put_.count, put_.length, copies ? 1 : 0) !== 0)
        {
            return leave(words[0] === 1 || words[0] === 5
                ? `${WHY[words[0]]}: ${OPERATIONS[words[1]]}` : WHY[words[0]]);
        }
        const inHash = context.hash === true;
        const two = words[14] === 2;
        const functionIndex = two && inHash ? m.reserveFunction(context.regionType) : -1;
        const copiesIndex = two ? take(context, 0, undefined) : -1;
        const own = take(context, two ? 1 : 0, functionIndex < 0 ? undefined : functionIndex);
        const labels = Array.from(view.subarray(words[Answer.LABELS] >>> 2,
            (words[Answer.LABELS] >>> 2) + words[Answer.LABELS_LENGTH]));
        const relaxed = words[12] >>> 2;
        const cut = words[33] + words[35] === 0 ? NO_LABELS : new Set(view.subarray(
            words[34] >>> 2, (words[34] >>> 2) + words[35]));
        const closed = words[33] === 0 ? NO_LABELS : new Set();
        for (let k = 0; k < words[33]; k += 2)
        {
            const at = (words[32] >>> 2) + k;
            cut.add(view[at]);
            if (view[at + 1] !== 0xffffffff)
            {
                closed.add(view[at + 1]);
            }
        }
        told.taken++;
        told.bytes += put_.length;
        told.ms += performance.now() - began;
        return { functionIndex: own, copiesIndex, labels, unsupported: NO_COUNTS,
            refusals: NO_COUNTS, relaxedReads: words[13] === 0 ? NO_COUNTS
                : new Map(Array.from({ length: words[13] }, (_, k)=>[
                    opcodeText(view[relaxed + 2 * k]), view[relaxed + 2 * k + 1]])),
            instructions: words[Answer.INSTRUCTIONS], cut, closed, entryTop,
            loops: words[Answer.LOOPS], x87Guards: words[36],
            x87RelaxedReads: words[37], fusedCompares: words[38],
            folds: words[Answer.FOLDS], stackProofs: words[Answer.STACK_PROOFS] | 0 };
    });
    return told;
}

/** @param {number} byte */
const hex = byte=>byte.toString(16).padStart(2, '0');

/** An opcode as the decoder names it. @param {number} opcode */
function opcodeText(opcode){
    return `${opcode & 256 ? '0f ' : ''}${hex(opcode & 255)}${
        opcode >> 9 ? ` /${(opcode >> 9) - 1}` : ''}`;
}

/** By its targets' places, those an exit left as cold. @param {any} exit */
const coldOf = ({ cold, targets })=>(cold === undefined ? 0
    : targets.reduce((/** @type {number} */ bits, /** @type {number} */ to, /** @type {number} */ k)=>
        (cold.includes(to) ? bits | 1 << 16 + k : bits), 0));

/** @param {any} region  one that keeps the bytes it was read from */
const readerOf = region=>(/** @type {number} */ address)=>{
    const held = region.sources.find((/** @type {any} */ { start, bytes })=>address >= start
        && address < start + bytes.length);
    return held === undefined ? 0xf4 : held.bytes[address - held.start];
};
