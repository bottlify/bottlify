/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the gates of forming in Rust compare regions by, at both widths: a region formed by either
 * emitter as plain words, bytes and pages, programs that make regions of their own, and conditions
 * to form them under.
 */

import assert from 'node:assert/strict';
import { MODE_64 } from '../decode/decoder.js';
import { Answer, BEFORE, createRustEmitter, wordAt } from '../emit-rust.js';
import { loadRustEmitter } from '../emit-rust-file.js';
import { tellHelpers } from '../emit-rust-helpers.js';
import { opcodeText } from '../emit-rust-opcodes.js';
import { RUNTIME_HELPERS, kindOfRoutine, routineKinds } from '../helpers.js';
import { QUICK_BYTES, fingerprint, maskedFingerprint } from '../fingerprint.js';
import { formRegion } from '../region.js';
import { basesBy } from '../region-told.js';
import { heldTables } from '../runtime/held-reader.js';
import { summaryOf } from '../runtime/summary.js';
import { random } from './sequences.js';

const MODULE = await loadRustEmitter();

export const CODE_AT = 0x1234, EMITTER_AT = (2 << 20) + 0x4560;
export const MARKS = 1 << 12;
/** What a translator's thread is given for all of the Rust: forming fits in it. */
export const ROOM = BEFORE + (840 << 10);
/** The bits of `Asked`'s first word that say the code is read where it runs, and is long mode's. */
export const LIVE = 4;
const LONG = 8, SLOTS_SHUT = 16;
export const PLACES = { code: CODE_AT, marks: 1 << 20 };
const KINDS = ['', 'fallthrough', 'jcc', 'jump', 'call', 'indirect', 'ret', 'hlt', 'cut',
    'trap', 'loop', 'fault', 'refused'];

/** The slot a call of an import's stub goes through. @param {any} last */
const stubOf = last=>(last?.thunk === undefined ? [] : [last.operands[0].disp]);

/** The calls made as a runtime's routine: the address, which of the dictionary's kinds, its word,
 * and the slot and target of one an import led to. @param {readonly any[]} instructions */
const routinesOf = instructions=>{
    const made = instructions.filter(({ helper, thunk })=>helper !== undefined
        && thunk === undefined);
    return [...new Set(made.map(({ eip })=>eip))].map(eip=>{
        const { crt, crtPrecise, crtWord = 0, crtSlot = 0, crtTarget = 0 } =
            made.find(one=>one.eip === eip && one.op === 'crt') ?? {};
        return [eip, KINDS_OF_ROUTINES.indexOf(crt === undefined ? '_ftol2'
            : kindOfRoutine(crt, crtPrecise)), crtWord >>> 0, crtSlot, crtTarget];
    });
};
const KINDS_OF_ROUTINES = [...routineKinds(RUNTIME_HELPERS).keys()];
/** @param {readonly any[]} instructions */
const countedRoutines = instructions=>{
    const calls = routinesOf(instructions);
    return calls.length === 0 ? [] : [calls.length, ...calls.flat()];
};

/** Why a call's callee stayed out of its region, by the number told of it (`Apart`). */
const REASONS = ['', 'blocks', 'bytes', 'shape', 'nested', 'unpredicted', 'translated'];

/** A region as the words of `told.rs`, by the format's description and not by the writer's code.
 * @param {import('../region.js').Region} region @param {32 | 64} bits */
const wordsOf = (region, bits)=>{
    const address = (/** @type {number} */ to)=>(bits === 32 ? [to]
        : [to >>> 0, Math.floor(to / 2 ** 32) >>> 0]);
    return [region.entry, region.blocks.length, ...region.blocks.flatMap(
        ({ start, end, exit, instructions })=>{
            const { kind, predicted, quiet, targets, cold, apart = '', next, table } = exit;
            const stub = stubOf(instructions.at(-1)), routines = countedRoutines(instructions);
            return [start, end, KINDS.indexOf(kind) | (predicted ? 0x100 : 0) | (quiet ? 0x200 : 0)
                | (stub.length > 0 ? 0x400 : 0) | (routines.length > 0 ? 0x800 : 0)
                | targets.reduce((all, to, k)=>all | (cold?.includes(to) ? 1 << 16 + k : 0), 0)
                | REASONS.indexOf(apart) << 24,
            ...address(next), ...routines, ...stub, targets.length, ...targets.flatMap(address),
            table?.entries.length ?? 0, ...table === undefined ? [] : [table.index, table.address,
                ...bits === 32 ? [] : [table.entrySize ?? 4, (table.before ?? -1) + 1],
                ...table.entries]];
        })];
};

/** What a region is formed under, as a run tells it. @typedef {{ maxBlocks: number,
 *     maxBytes: number, stops: number[], shut: number[], marks?: Uint8Array,
 *     callTargets?: Map<number, number[]>, bases?: [number, number][],
 *     slotHelpers?: boolean }} Under
 *     `marks`: a byte per four of code, wrapping, not zero where code was jumped to; `bases`:
 *     what the program's registers hold */
/** @type {Under} */
export const PLAIN = { maxBlocks: 128, maxBytes: 8192, stops: [], shut: [] };
/** @typedef {{ name: string, code: Uint8Array, at: number, entry: number, top?: number,
 *     under?: Under, beside?: number[],
 *     bits?: 32 | 64, helpers?: readonly import('../helpers.js').RuntimeHelper[] }} Case
 *     `beside`: where regions that run begin; `helpers`: the runtime's functions, not the usual */

/** The guest's bytes: past the code they read as `hlt`. @param {Case} asked */
export const readerOf = ({ code, at })=>(/** @type {number} */ address)=>code[address - at] ?? 0xf4;

/** What `formRegion` is given to form a case.
 * @param {Case} asked @returns {NonNullable<Parameters<typeof formRegion>[2]>} */
export function optionsOf({ bits = 32, helpers,
    under: { shut, marks, bases, ...under } = PLAIN })
{
    return { ...under, helpers, ...bits === 64 && { mode: MODE_64 },
        translatable: address=>!shut.includes(address >>> 12),
        ...bases && { baseOf: basesBy(bases) },
        ...marks && { ran: address=>marks[address >>> 2 & marks.length - 1] > 0 } };
}

/** @param {Case} asked */
export const reference = asked=>keptOf(formRegion(readerOf(asked), asked.entry, optionsOf(asked)),
    asked.top ?? 0, asked.bits);

/** All that is told and kept of a region. @param {import('../region.js').Region} region
 * @param {number} top @param {32 | 64} [bits] */
export function keptOf(region, top, bits = 32){
    const sources = /** @type {{ start: number, bytes: Uint8Array }[]} */ (region.sources);
    const pages = (/** @type {any} */ set)=>Array.from({ length: set.size }, (_, k)=>set.at(k));
    return { words: wordsOf(region, bits), bytes: region.bytes, full: region.full === true,
        moved: region.moved === true, stops: region.stops ?? [],
        bases: (region.bases ?? []).flat(),
        summary: [...summaryOf(region, top)], refused: [...region.refused],
        hash: region.hash, pages: pages(region.pages), reads: pages(region.reads),
        granted: pages(region.formable),
        sources: sources.flatMap(one=>[one.start, one.bytes.length]),
        sourceBytes: Buffer.concat(sources.map(one=>one.bytes)).toString('hex') };
}

/** @param {ReturnType<typeof createRustEmitter>} rust */
export function answered({ exports, formed: words, bytes }){
    exports.tell_kept();
    const list = (/** @type {number} */ at, by = 1)=>Array.from(new Uint32Array(bytes.buffer,
        4 * words[at], words[at + 1] * by));
    const hex = (/** @type {number} */ at)=>words[at].toString(16).padStart(8, '0');
    return { words: list(Answer.WASM), bytes: words[Answer.BYTES], full: words[Answer.FULL] !== 0,
        moved: words[4] !== 0, stops: list(5), bases: list(31, 2), summary: list(7),
        refused: [...list(12).reduce((all, opcode)=>all.set(opcodeText(opcode),
            (all.get(opcodeText(opcode)) ?? 0) + 1), new Map())],
        hash: hex(Answer.HASH) + hex(Answer.HASH + 1), pages: list(Answer.PAGES),
        reads: list(Answer.READS), granted: list(Answer.GRANTED),
        sources: list(Answer.SOURCES, 2),
        sourceBytes: Buffer.from(bytes.subarray(4 * words[Answer.SOURCE_BYTES],
            4 * words[Answer.SOURCE_BYTES] + words[Answer.SOURCE_BYTES_LENGTH])).toString('hex') };
}

/** The held tables as `Held` of `stops.rs` is told them, their mask apart.
 * @param {ReturnType<typeof import('../runtime/entries.js').createEntries>} entries
 * @param {ReturnType<typeof import('../runtime/region-facts.js').createRegionFacts>} facts @param {ArrayBufferLike} buffer */
export function heldWords(entries, facts, buffer){
    const { keyMask, keys, rows, facts: pages } = heldTables(entries, facts, buffer);
    return { mask: keyMask, words: [keys.length, rows.length, pages.length, ...[keys, rows, pages]
        .flatMap(places=>places.map(at=>(at < 0 ? at : wordAt(at))))] };
}

/** Has the Rust form a case, its code and marks put where `places` say, and answers why not.
 * @param {ReturnType<typeof createRustEmitter>} rust @param {Case} asked
 * @param {{ code: number, marks: number }} places
 * @param {[number, number]} [how]  the first two words of `Asked`; under `LIVE` the words that
 *     tell where the code lies are at `places.code` already, as long as `asked.code` */
export function formHere(rust, asked, places, how = [0, 0]){
    (how[0] & LIVE) === 0 && rust.bytes.set(asked.code, places.code);
    const { maxBlocks, maxBytes, stops, shut, marks, callTargets, bases = [],
        slotHelpers = true } = asked.under
        ?? PLAIN;
    const long = asked.bits === 64;
    marks && rust.bytes.set(marks, places.marks);
    const words = [how[0] | (long ? LONG | (slotHelpers ? 0 : SLOTS_SHUT) : 0), how[1], maxBlocks,
        maxBytes, marks ? wordAt(places.marks) : 0,
        marks ? marks.length - 1 : 0, stops.length, ...stops, shut.length, ...shut,
        ...long ? [bases.length, ...bases.flat()] : [],
        ...[...callTargets ?? []].flatMap(([site, seen])=>[site, seen.length, ...seen])];
    const at = rust.exports.input(words.length, 0);
    new Uint32Array(rust.bytes.buffer, 4 * at, words.length).set(words);
    return rust.exports.form_region(wordAt(places.code), asked.code.length, asked.at, asked.entry,
        asked.top ?? 0, at, words.length);
}

/** @param {Iterable<Case>} regions */
export function compare(regions){
    const pages = Math.ceil((EMITTER_AT + ROOM) / 65536);
    const rust = createRustEmitter(new WebAssembly.Memory({ initial: pages, maximum: pages,
        shared: true }), EMITTER_AT, MODULE, ROOM);
    let taken = 0;
    /** @type {Record<string, number>} */
    const left = {};
    for (const asked of regions)
    {
        assert.ok(asked.helpers === undefined || tellHelpers(rust.exports,
            new Uint32Array(rust.bytes.buffer), asked.helpers, asked.bits), asked.name);
        if (formHere(rust, asked, PLACES) !== 0)
        {
            const why = rust.refusal(rust.formed).replace(/ at .*/, '');
            left[why] = (left[why] ?? 0) + 1;
            continue;
        }
        assert.deepEqual(answered(rust), reference(asked), asked.name);
        taken++;
    }
    return { taken, left };
}

export const FUNCTIONS = 48, APART = 0x180, FLOW_AT = 0x401000, SLOTS_AT = FUNCTIONS * APART;

/** The registers whose tables a program of long mode has. */
const BASES = [1, 2, 3, 6, 7];

/** Functions some pages apart that call one another, branch near and to far code, of long mode past
 * its 4 GiB too, and return: what the corpus's small images have little of.
 * @param {number} seed @param {32 | 64} [bits] @returns {Case} */
export function flowProgram(seed, bits = 32){
    const long = bits === 64, SLOT = bits / 8;
    const next = random(seed);
    const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
    const code = new Uint8Array(SLOTS_AT + SLOT * FUNCTIONS
        + (long ? 16 * BASES.length : 0)).fill(0xcc);
    const u32 = (/** @type {number} */ value)=>[value, value >> 8, value >> 16, value >> 24];
    for (let slot = 0; slot < FUNCTIONS; slot++)
    {
        code.set(u32(pick(8) === 0 ? 0 : FLOW_AT + pick(FUNCTIONS) * APART),
            SLOTS_AT + SLOT * slot);
        long && code.set(u32(pick(8) === 0 ? 1 : 0), SLOTS_AT + SLOT * slot + 4);
    }
    // Of long mode, tables of four cases from a base, one a register.
    const TABLES_AT = SLOTS_AT + SLOT * FUNCTIONS;
    for (let k = 0; k < (long ? 4 * BASES.length : 0); k++)
    {
        code.set(u32(pick(FUNCTIONS) * APART - TABLES_AT - (k & ~3) * 4), TABLES_AT + 4 * k);
    }
    for (let f = 0; f < FUNCTIONS; f++)
    {
        let at = f * APART;
        const from = at;
        const put = (/** @type {number[]} */ ...bytes)=>{
            code.set(bytes, at);
            at += bytes.length;
        };
        const any = ()=>(long && pick(20) === 0 ? pick(2) * 0x7f000000 - 0x600000
            : pick(FUNCTIONS) * APART);
        // By its address, or from the end of the instruction.
        const slot = ()=>u32(SLOTS_AT + SLOT * pick(FUNCTIONS) + (long ? -at - 6 : FLOW_AT));
        if (f > 0 && pick(6) === 0)
        {
            // An import's stub.
            put(0xff, 0x25, ...slot());
            continue;
        }
        for (let left = 1 + pick(f === 0 ? 24 : 9); left > 0; left--)
        {
            put(...long ? [0xff, 0xc0 + pick(4)] : [0x40 + pick(4)], 0x8b, 0x44, 0x24, 4 * pick(8));
            const kind = pick(10);
            const target = kind < 4 ? any() : from;
            // A near jump may land in an instruction: on other code, or on none.
            // jcc near ahead, jcc anywhere, call, call through a register, a jump back.
            kind < 2 ? put(0x0f, 0x80 + pick(16), ...u32(target - at - 6))
                : kind < 5 ? put(0xe8, ...u32(any() - at - 5))
                    : kind < 6 ? pick(2) === 0 ? put(0xff, 0xd0)
                        : put(0xff, 0x15, ...slot())
                        : kind < 9 ? put(0x70 + pick(16), pick(6))
                            : put(0x75, from - at - 2 & 0xff);
        }
        if (long && pick(4) === 0)
        {
            const which = pick(BASES.length), base = BASES[which];
            // lea base, [rip + its table or another's], or the base as the program has it.
            pick(4) === 0 && put(0x48, 0x8d, 5 | base << 3,
                ...u32(TABLES_AT + 16 * (pick(3) === 0 ? pick(BASES.length) : which) - at - 7));
            // and eax, 3; or a compare of al, eax or rax and a ja past the jump.
            put(...[[0x83, 0xe0, 3], [0x3c, 3, 0x77, 9], [0x83, 0xf8, 3, 0x77, 9],
                [0x48, 0x83, 0xf8, 3, 0x77, 9]][pick(4)]);
            // movsxd rax, [base + rax*4]; add rax, base; jmp rax
            put(0x48, 0x63, 4, 0x80 | base, 0x48, 1, 0xc0 | base << 3, 0xff, 0xe0);
        }
        pick(5) === 0 ? put(0xe9, ...u32(any() - at - 5)) : put(0xc3);
    }
    return { name: `flow${seed}`, code, at: FLOW_AT, entry: FLOW_AT, bits,
        ...long && { under: { ...PLAIN, bases: BASES.map((reg, k)=>
            /** @type {[number, number]} */ ([reg, FLOW_AT + TABLES_AT + 16 * k])) } } };
}

/** Regions under conditions of their own: stops at their instructions, blocks and callees, a page
 * no code is formed on, caps that cut them, and a stop where a cap cut.
 * @param {Iterable<Case>} regions @param {number} seed */
export function* conditioned(regions, seed){
    const next = random(seed);
    const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
    for (const one of regions)
    {
        const long = one.bits === 64;
        const form = (/** @type {object} */ under)=>formRegion(
            readerOf(one), one.entry, { ...under, ...long && { mode: MODE_64 } });
        const plain = form({});
        const starts = plain.blocks.flatMap(({ start, exit, instructions })=>[start,
            ...exit.targets, ...instructions.map(({ eip })=>eip)])
            // None runs past 4 GiB, to be stopped or seen there.
            .filter(to=>to >= 0 && to < 2 ** 32);
        const caps = pick(3) === 0 ? { maxBlocks: 1 + pick(40), maxBytes: 1 + pick(150) }
            : { maxBlocks: 128, maxBytes: 8192 };
        const cuts = form(caps).blocks.filter(({ exit })=>exit.kind === 'cut').map(({ end })=>end);
        const stops = Array.from({ length: pick(4) }, ()=>starts[pick(starts.length)]);
        const page = starts[pick(starts.length)] >>> 12;
        // Where its indirect calls and far branches were seen to go, or that they were looked at.
        const sites = plain.blocks.flatMap(({ exit, instructions })=>{
            const last = instructions.at(-1);
            const far = exit.kind === 'jcc' || exit.kind === 'indirect' && last?.op === 'call';
            return far && last !== undefined && pick(2) === 0 ? [{ last, exit }] : [];
        });
        const callTargets = new Map(pick(2) === 0 ? [] : sites.map(({ last, exit })=>[last.eip,
            pick(4) === 0 ? [] : exit.kind === 'jcc'
                ? exit.targets.slice(0, 1).filter(to=>starts.includes(to))
                : Array.from({ length: 1 + pick(4) }, ()=>starts[pick(starts.length)])]));
        // Some of what the region reaches ran, from little of it to nearly all.
        const share = next();
        const marks = pick(2) === 0 ? undefined : new Uint8Array(MARKS);
        marks && starts.forEach(start=>{
            marks[start >>> 2 & MARKS - 1] = next() < share ? 1 : 0;
        });
        yield { ...one, top: pick(8), under: { stops: [...stops, ...cuts],
            shut: pick(3) === 0 && page !== one.entry >>> 12 ? [page] : [], ...caps,
            marks, callTargets, ...long ? { slotHelpers: pick(2) === 0, bases: one.under?.bases
                ?? Array.from({ length: 16 }, (_, reg)=>
                /** @type {[number, number]} */ ([reg, pick(4) === 0 ? pick(2 ** 31)
                        : one.at + pick(one.code.length)])).filter(()=>pick(3) > 0) } : {} } };
    }
}

/** A program some of whose functions are a runtime's: each told by a print of one of the shapes the
 * dictionary has - whole, or its spans some bytes apart, some of them masked, its first bytes
 * looked at first, told apart by the code a displacement in it leads to, with a word it was linked
 * with - and one or two that are not there for each that is.
 * @param {Case} one @param {(n: number) => number} pick */
export function withHelpers(one, pick){
    const kinds = [...routineKinds(RUNTIME_HELPERS).values()]
        .filter(({ bits = 32 })=>bits === (one.bits ?? 32));
    const read = (/** @type {number} */ address)=>one.code[address - one.at] ?? 0;
    const print = (/** @type {number} */ from)=>{
        const spans = [[0, 1 + pick(40)]];
        pick(3) === 0 && spans.push([spans[0][1] + 1 + pick(4), 1 + pick(12)]);
        const masks = pick(2) === 0 ? []
            : Array.from({ length: 1 + pick(4) }, ()=>pick(spans[0][1]))
                .sort((a, b)=>a - b).filter((at, i, all)=>at !== all[i - 1]);
        const head = [[0, Math.min(QUICK_BYTES, spans[0][1])]];
        return { spans, masks, hash: maskedFingerprint(read, from, spans, masks),
            quick: maskedFingerprint(read, from, head, masks) };
    };
    const helpers = Array.from({ length: 1 + pick(9) }, (_, k)=>{
        const from = one.at + APART * pick(FUNCTIONS);
        const { name, does, lead, body, precise, bits, wordRip } = kinds[pick(kinds.length)];
        const its = { name: does === undefined ? name : `own ${k}`, does, lead, body, precise,
            bits, wordRip,
            // What these two do is by that word.
            ...does?.startsWith('gscookie') || does === 'ftol2sse' || pick(3) === 0
                ? { word: pick(30) } : {} };
        const { spans, masks, hash, quick } = print(from);
        const told = pick(2) === 0
            ? { length: spans[0][1], hash: fingerprint(read, from, spans[0][1]) }
            : { spans, masks, hash, quick, length: spans[spans.length - 1][0]
                + spans[spans.length - 1][1] };
        const at = pick(20), to = from + at + 4 + new DataView(Uint8Array.from([0, 1, 2, 3],
            n=>read(from + at + n)).buffer).getInt32(0, true);
        const offset = pick(3);
        const via = pick(4) > 0 || !('quick' in told) ? {}
            : { via: { ...print(to + offset), at, offset, name: 'to', length: 0 } };
        return /** @type {any} */ ({ ...its, ...told, ...via,
            ...pick(4) === 0 ? { hash: '0123456789abcdef' } : {} });
    });
    helpers.splice(pick(helpers.length), 0, ...pick(2) === 0 ? RUNTIME_HELPERS : []);
    return { ...one, helpers };
}
