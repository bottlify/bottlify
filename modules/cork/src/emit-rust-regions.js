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

import { topologyOf } from './cpuid.js';
import { RUNTIME_HELPERS, kindOfRoutine, routineKinds } from './helpers.js';
import { Answer, WHY, createRustEmitter } from './emit-rust.js';
import { createRustFormer } from './emit-rust-former.js';
import { FrameFallback } from './emit/module.js';
import { NONE_WRITTEN } from './wasm/encoder.js';
import { Tables, mmuAt, pageFlagsAt, usedAt } from './runtime/layout.js';
import { shutTo } from './runtime/pages.js';

/** The exits' kinds by the number the Rust reads (`read_formed` of `form.rs`). */
const KINDS = new Map([['fallthrough', 1], ['jcc', 2], ['jump', 3], ['call', 4], ['indirect', 5],
    ['ret', 6], ['hlt', 7], ['cut', 8], ['refused', 8],
    ['trap', 9], ['loop', 10], ['fault', 11]]);
/** Contexts the Rust has no code for: each asks something of every access or call. */
const LEFT = Object.freeze(['undo',
    'blockProfile', 'countTransfers', 'markBlocks', 'expansion']);
/** What a function's words are, from the answer's sixteenth. */
const FUNCTIONS = 16, FUNCTION_WORDS = 8;
/** The last reason, for which a region is tried once more with tables three times over. */
const ROOM = 'room', ROOMY = 1 << 15;
const NO_COUNTS = new Map();
const NO_LABELS = new Set();

/** @typedef {import('./emit/region.js').ModuleContext} Context */
/** @typedef {import('./region.js').Region} Region */
/** @typedef {NonNullable<Parameters<typeof import('./emit/region.js').emitRegion>[2]>}
 *     EmitOptions */

/** The classes a run may leave out, as bits from the 26th. @param {Set<string>} classes */
const leftOut = classes=>(classes.size === 0 ? 0 : (classes.has('x87') ? 1 << 26 : 0)
    | (classes.has('mmx') ? 1 << 27 : 0) | (classes.has('sse') ? 1 << 28 : 0));

/** By kind, the number the Rust knows a runtime routine by (`ROUTINES` of `tables.rs`). */
const ROUTINES = new Map([...routineKinds(RUNTIME_HELPERS).keys()].map((kind, at)=>[kind, at]));
/** @type {number[][]} */
const NO_ROUTINES = [];

/** The calls of a block made as runtime routines (`helperInstructions`), five words each: the
 * address, which, its word, and the slot and the target of one an import led to; null where one
 * is not of the Rust's table.
 * @param {import('./decode/decoder.js').Instruction[]} instructions */
function routinesOf(instructions){
    let calls = NO_ROUTINES;
    for (let k = 0; k < instructions.length; k++)
    {
        const { helper, thunk, eip } = instructions[k];
        if (helper === undefined || thunk !== undefined)
        {
            continue;
        }
        // All that is formed for the call: at its address, the last of its length.
        let end = k;
        while (instructions[end].length === 0)
        {
            end++;
        }
        const { crt, crtPrecise, crtWord = 0, crtSlot = 0, crtTarget = 0 } =
            instructions.slice(k, end + 1).find(({ op })=>op === 'crt') ?? {};
        const kind = ROUTINES.get(kindOfRoutine(crt ?? helper.name, crtPrecise));
        if (kind === undefined || (crt === 'gscookie' || crt === 'ftol2sse') && crtWord === 0)
        {
            return null;
        }
        calls = calls === NO_ROUTINES ? [] : calls;
        calls.push([eip, kind, crtWord, crtSlot, crtTarget]);
        k = end;
    }
    return calls;
}

/** Why the Rust has no code for a context, or null. @param {any} context */
export function leftFor(context){
    const { layout, given } = context;
    if (context.width.bits !== 32 || layout.address === 'i64' || layout.space !== undefined)
    {
        return 'width';
    }
    if (layout.wrap !== undefined || layout.staleSpan !== undefined
        || layout.stackSafe === undefined || layout.ramFloor !== undefined
        || layout.regs + 32 !== layout.eip || layout.nanFirst !== layout.regs + 1024
        || given.runBase === undefined && context.flat === true)
    {
        return 'layout';
    }
    if (!context.features.simd || context.hash && context.callReturn !== true)
    {
        return 'host';
    }
    return LEFT.find(name=>context[name] !== undefined && context[name] !== false) ?? null;
}

/** A count of regions, the bytes of their code and the time emitting them took.
 * @typedef {{ regions: number, bytes: number, ms: number }} Count */
const none = ()=>({ regions: 0, bytes: 0, ms: 0 });

/** Numbers of the memory as a list: `Array.from` makes an object of each on the way.
 * @param {Uint8Array | Uint32Array} from @param {number} at @param {number} length */
function listed(from, at, length){
    const out = new Array(length);
    for (let k = 0; k < length; k++)
    {
        out[k] = from[at + k];
    }
    return out;
}

/** What an instruction is of, in a word: a region left has a routine, or a form beside it.
 * @param {any} instruction */
function layerOf({ op, operands, prefixes, helper, thunk }){
    return helper !== undefined && thunk === undefined ? 'routine'
        : operands.some((/** @type {any} */ { kind })=>kind === 'xmm' || kind === 'mm') ? 'simd'
            : /^f(?!s$)/.test(op) || op === 'wait' ? 'x87'
                : /^(movs|stos|lods|scas|cmps|rep)/.test(op) && !/^movs[sdx]/.test(op) ? 'string'
                    : prefixes.lock || /^(xchg|xadd|cmpxchg)/.test(op) ? 'locked' : '';
}

/**
 * The Rust as the emitter a thread asks first (`emitFirstBy`), and what came of it.
 *
 * @param {WebAssembly.Memory} memory  a shared one @param {number} place  where it lies in it
 * @param {{ room?: number, module?: WebAssembly.Module, counts?: boolean,
 *     layers?: boolean, guest?: boolean }} [options]
 *     room: the bytes there, `PLACE_BYTES` by default; counts: takes nothing, the JavaScript's
 *     time counted the same way; layers: what each region left needs is counted, in garbage;
 *     guest: the memory is the program's own, whose code it forms where it lies
 */
export function rustEmitter(memory, place, { room, module, counts = false, layers = false,
    guest = false } = {})
{
    const rust = createRustEmitter(memory, place, module, room);
    const { exports, words, bytes } = rust;
    const view = new Uint32Array(bytes.buffer);
    const config = exports.config_at() >>> 2;
    const told = { taken: none(), left: none(), formed: none(), why: /** @type {Map<string, number>} */ (new Map()),
        layers: /** @type {Map<string, number>} */ (new Map()) };
    /** @param {Map<string, number>} map @param {string} name */
    const note = (map, name)=>map.set(name, (map.get(name) ?? 0) + 1);

    /** @param {any} context @param {EmitOptions} options */
    const configure = (context, options)=>{
        const { frameFallback = 0, entryTop = 0, checked, precision = context.wide ? 'wide'
            : context.narrow ? 'narrow' : 'mixed' } = options;
        const tabled = context.flat === true && (frameFallback & FrameFallback.TABLE) !== 0;
        const flat = context.flat === true && !tabled;
        const layout = tabled ? context.given : context.layout;
        const placed = layout.placed === true;
        const { math } = context;
        const topology = topologyOf(layout);
        view.set([(flat ? 1 : 0) | (context.hash ? 2 : 0) | (context.looseStacks ? 4 : 0)
            | (!flat && context.given.runBase !== undefined ? 8 : 0) | (placed ? 16 : 0)
            | (frameFallback & FrameFallback.STACK ? 32 : 0)
            | (frameFallback & FrameFallback.FIXED ? 64 : 0) | (context.moved === true ? 128 : 0)
            | (checked ? 256 : 0) | (precision === 'wide' ? 512 : 0)
            | (precision === 'narrow' ? 1024 : 0)
            | (context.features.defaultNaNNegative ? 0 : 2048)
            | (precision === 'narrow' && options.floats ? 4096 : 0)
            | (context.atomic === true ? 8192 : 0) | (context.features.tailCalls ? 16384 : 0)
            | (context.checkReads === true ? 1 << 16 : 0)
            | (context.watchWrites === true ? 1 << 17 : 0) | (layout.shared === true ? 1 << 18 : 0)
            | (context.features.armHost === true ? 1 << 19 : 0)
            | (context.features.armHost ?? !context.features.defaultNaNNegative ? 1 << 20 : 0)
            | (frameFallback & FrameFallback.CLOSED ? 1 << 24 : 0)
            | (options.ownWindows === true ? 1 << 25 : 0) | leftOut(context.leaveOut)
            | (context.precise === true ? 1 << 29 : 0),
        layout.ramBase, layout.ramSize, pageFlagsAt(layout), mmuAt(layout), usedAt(layout),
        layout.tables + Tables.STALE_LOW, layout.regs, (layout.runTop ?? 0) - layout.regs,
        context.stateBase ?? 0, context.tablesBase ?? 0, context.materialise, context.codeHit,
        context.spanHit, context.windowHit, context.transfer ?? 0, context.guestCall ?? 0,
        context.m.nextFunction, tabled ? shutTo(layout, false) : context.shut, context.entered,
        context.sampledCall ?? 0, context.profileCalls ? layout.callProfile : 0,
        entryTop, context.f80ToF64, context.f64ToF80, context.f64ToBcd, context.round,
        context.remainder, math.sin, math.cos, math.tan, math.atan2, math.exp2m1, math.log2,
        math.log1p, context.trapPort ?? 0,
        context.trap ?? 0xffffffff, context.rdtsc,
        layout.interrupt === undefined ? 0 : layout.interrupt - layout.regs,
        context.frameEntry, layout.lockWord ?? 0, context.check?.hook ?? 0,
        context.check?.caller ?? 0, math.libm, context.x87Invalid,
        topology.processors | topology.processor << 8,
        layout.apic !== undefined ? layout.apic - layout.regs
            : context.stateBase !== undefined ? 0xffffffff : 0],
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
            const calls = routinesOf(instructions);
            if (calls === null)
            {
                return 'a routine';
            }
            count += calls.length === 0 ? 0 : 1 + 5 * calls.length;
            count += 7 + exit.targets.length + (exit.table ? 2 + exit.table.entries.length : 0);
            length += end - start;
        }
        const from = exports.input(count, length);
        let word = from >>> 2;
        let byte = from + 4 * count;
        const read = region.read ?? readerOf(region);
        view[word++] = region.entry;
        view[word++] = blocks.length;
        for (const { start, end, exit, instructions } of blocks)
        {
            const last = instructions[instructions.length - 1];
            const stub = last?.thunk === undefined ? undefined : last;
            const calls = /** @type {number[][]} */ (routinesOf(instructions));
            view[word++] = start;
            view[word++] = end;
            view[word++] = /** @type {number} */ (KINDS.get(exit.kind)) | (exit.predicted ? 0x100 : 0)
                | (exit.quiet ? 0x200 : 0) | (stub === undefined ? 0 : 0x400) | coldOf(exit)
                | (calls.length === 0 ? 0 : 0x800);
            view[word++] = exit.next;
            if (calls.length > 0)
            {
                view[word++] = calls.length;
                view.set(calls.flat(), word);
                word += 5 * calls.length;
            }
            if (stub !== undefined)
            {
                view[word++] = /** @type {number} */ (stub.operands[0].disp);
            }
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
        const declared = listed(bytes, words[own], words[own + 1]);
        return m.defined(regionType, declared, body, NONE_WRITTEN, at, undefined);
    };

    /** Has the Rust emit a region, the one it formed last where none is given: null, or why not.
     * `more` is of the configuration's flags.
     * @param {any} context @param {Region | null} region @param {any} options
     * @param {boolean} copies @param {number} more @returns {string | null} */
    const run = (context, region, options, copies, more)=>{
        configure(context, options);
        view[config] |= more;
        const at = region === null ? null : put(region);
        if (typeof at === 'string')
        {
            return at;
        }
        words[0] = words[3] = 0;
        try
        {
            at === null ? exports.emit_kept(copies ? 1 : 0)
                : exports.emit_formed(at.from, at.count, at.length, copies ? 1 : 0);
        }
        catch (e){
            if (!(e instanceof WebAssembly.RuntimeError))
            {
                throw e;
            }
            rust.again();
            return words[0] !== 0 ? WHY[words[0]] : `fault: ${words[3] === 0 ? e.message
                : `${String.fromCharCode(...bytes.subarray(words[2], words[2] + words[3]))}:${
                    words[1]}`}`;
        }
        return words[0] === 0 ? null : WHY[words[0]];
    };

    /** Emits a region into the module, the one the Rust formed last where none is given, or says
     * why not.
     * @param {any} context @param {Region | null} region @param {EmitOptions} options */
    const emit = (context, region, options)=>{
        const { entryTop = 0, copies = true } = options;
        const why = leftFor(context);
        if (why !== null)
        {
            return why;
        }
        const { m } = context;
        let refused = run(context, region, options, copies, 0);
        if (refused === ROOM)
        {
            refused = run(context, region, options, copies, ROOMY);
        }
        if (refused !== null)
        {
            return refused;
        }
        const inHash = context.hash === true;
        const two = words[14] === 2;
        let copiesIndex;
        let own;
        if (m.emitted !== undefined)
        {
            // The module is made in Rust too, and takes the functions from where they lie.
            const first = m.emitted();
            copiesIndex = two ? first + Number(inHash) : -1;
            own = two ? first + Number(!inHash) : first;
        }
        else
        {
            const functionIndex = two && inHash ? m.reserveFunction(context.regionType) : -1;
            copiesIndex = two ? take(context, 0, undefined) : -1;
            own = take(context, two ? 1 : 0, functionIndex < 0 ? undefined : functionIndex);
        }
        const labels = listed(view, words[Answer.LABELS] >>> 2, words[Answer.LABELS_LENGTH]);
        const relaxed = words[12] >>> 2;
        const cut = words[33] + words[35] === 0 ? NO_LABELS : new Set(view.subarray(
            words[34] >>> 2, (words[34] >>> 2) + words[35]));
        const closed = words[33] === 0 ? NO_LABELS : new Set();
        for (let k = 0; k < words[33]; k += 2)
        {
            const pair = (words[32] >>> 2) + k;
            cut.add(view[pair]);
            if (view[pair + 1] !== 0xffffffff)
            {
                closed.add(view[pair + 1]);
            }
        }
        const { unsupported, refusals } = words[Answer.REFUSALS_LENGTH] === 0 ? NONE_REFUSED
            : refusedOf(view, words[Answer.REFUSALS] >>> 2, words[Answer.REFUSALS_LENGTH]);
        const apart = context.check === undefined ? 0 : words[Answer.PRIVATE_LENGTH];
        return { functionIndex: own, copiesIndex, labels, unsupported, refusals,
            ...apart > 0 ? { privateLabels: listed(view, words[Answer.PRIVATE] >>> 2, apart) } : {},
            relaxedReads: words[13] === 0 ? NO_COUNTS
                : new Map(Array.from({ length: words[13] }, (_, k)=>[
                    opcodeText(view[relaxed + 2 * k]), view[relaxed + 2 * k + 1]])),
            instructions: words[Answer.INSTRUCTIONS], cut, closed, entryTop,
            loops: words[Answer.LOOPS], x87Guards: words[36],
            x87RelaxedReads: words[37], fusedCompares: words[Answer.FUSED],
            folds: words[Answer.FOLDS], stackProofs: words[Answer.STACK_PROOFS] | 0 };
    };

    const former = createRustFormer(rust, told.formed, why=>note(told.why, why));

    /** @param {any} context @param {Region | null} region @param {number} length  of its code
     * @param {EmitOptions} options */
    const counted = (context, region, length, options)=>{
        const began = performance.now();
        const made = counts ? 'counted' : emit(context, region, options);
        if (typeof made === 'string')
        {
            note(told.why, made);
            emitter.why = made;
            return null;
        }
        told.taken.regions++;
        told.taken.bytes += length;
        told.taken.ms += performance.now() - began;
        return made;
    };

    /** @type {import('./emit/region.js').Emitter} */
    const emitter = {
        why: '',
        ask: (context, region, options)=>counted(context, region, region.bytes, options),
        left(region, ms){
            told.left.regions++;
            told.left.bytes += region.bytes;
            told.left.ms += ms;
            if (!layers)
            {
                return;
            }
            const lacks = new Set(region.blocks.flatMap(block=>block.instructions.map(layerOf)));
            lacks.delete('');
            note(told.layers, [...lacks].sort().join(' + ') || 'none');
        },
    };
    return { emitter, told, rust,
        /** Tells the Rust what a region of the context is emitted under. */
        configure,
        /** Whether batches are to have it form their regions too. */
        forms: guest && !counts,
        former,
        /** Emits the region the Rust formed last, or says why not. */
        emitKept: (/** @type {any} */ context, /** @type {EmitOptions} */ options)=>
            emit(context, null, options),
        /** The same as the emitter it is: counted, null where it is the JavaScript's.
         * @param {any} context @param {EmitOptions} options */
        emitFormed: (context, options)=>counted(context, null, former.region.bytes, options),
        /** What was told since it was last asked, as a message carries it. */
        take(){
            const { taken, left, formed, why, layers: needs } = told;
            const out = { taken: { ...taken }, left: { ...left },
                formed: { ...formed }, why: [...why],
                layers: [...needs] };
            Object.assign(taken, none());
            Object.assign(left, none());
            Object.assign(formed, none());
            why.clear();
            needs.clear();
            return out;
        } };
}

/** @param {number} byte */
const hex = byte=>byte.toString(16).padStart(2, '0');

/** Why an instruction was left out (`Refused` of `region.rs`), and the ways its block is come to
 * (`entryKinds` of `region.js`), by their bits. */
const REFUSED = ['step-null', 'no-known-state', 'no-lowering'];
const WAYS = ['region-entry', 'call-return', 'fall-through', 'branch-target'];
const NONE_REFUSED = { unsupported: NO_COUNTS, refusals: NO_COUNTS };

/** The instructions left out, counted by opcode, and by opcode and why. @param {Uint32Array} view
 * @param {number} at @param {number} count */
function refusedOf(view, at, count){
    const unsupported = new Map();
    const refusals = new Map();
    for (let k = at; k < at + 4 * count; k += 4)
    {
        const opcode = opcodeText(view[k]);
        const ways = WAYS.filter((_, bit)=>view[k + 2] >> bit & 1).join('+') || 'indirect-target';
        const key = `${opcode} (${REFUSED[view[k + 1]]}; ${ways}; entry-${
            view[k + 3] ? 'known' : 'unknown'})`;
        unsupported.set(opcode, (unsupported.get(opcode) ?? 0) + 1);
        refusals.set(key, (refusals.get(key) ?? 0) + 1);
    }
    return { unsupported, refusals };
}

/** By an opcode's bits from the 13th and from the 9th (`Ins.opcode` of `decode.rs`). */
const PREFIXES = ['', '66 ', 'f3 ', 'f2 '];
/** @type {Record<number, string>} */
const MAPS = { 9: '38 ', 10: '3a ' };

/** An opcode as the decoder names it. @param {number} opcode */
function opcodeText(opcode){
    if (opcode & 0x8000)
    {
        return `${hex(0xd8 | opcode >> 8 & 7)} ${hex(opcode & 255)}`;
    }
    const map = opcode >> 9 & 15;
    const start = `${PREFIXES[opcode >> 13]}${opcode & 256 ? '0f ' : ''}${MAPS[map] ?? ''}`;
    return `${start}${hex(opcode & 255)}${map > 0 && map < 9 ? ` /${map - 1}` : ''}`;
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
