/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * summary-lists - a region's summary as lists: read off its blocks the plain way, and read
 * back from its words (`runtime/summary.js`), for the tests that compare the two; and a
 * region with given lists, for those that need a summary of a shape of their own.
 */

import { MARK_STACK, MARK_X87, anyMarked, emptyCode, hashPlan, keptRecords, recorded }
    from '../region.js';
import { FORMABLE, HELPERS, NAMED, OWN, READ, TABLES, eachPiece, hashOfWords, listOf, one, pagesBy,
    partAt, spansOf, tableAt } from '../runtime/region-words.js';
import { summaryOf, trackedAt, usesX87 } from '../runtime/summary.js';
import { SUMMARY_PARTS, crtOf, eachCall, emptyAt, outside, throughStack }
    from '../runtime/summary-words.js';

/** @typedef {import('../region.js').Region} Region */
/** @typedef {import('../runtime/summary.js').RegionSummary} RegionSummary */

const sorted = (/** @type {Iterable<number>} */ numbers)=>[...numbers].sort((a, b)=>a - b);

/** What a region's blocks say. @param {Region} region @param {number} top */
export function listsOfBlocks(region, top){
    const { blocks } = region;
    const x87 = blocks.some(block=>anyMarked(block, MARK_X87));
    const tracked = x87 ? trackedAt(region, top) : null;
    const plan = hashPlan(region);
    /** @type {[number, number][]} */
    const calls = [];
    /** @type {Map<string, number>} */
    const crt = new Map();
    blocks.forEach((block, at)=>{
        if (block.exit.kind === 'call')
        {
            calls.push([block.exit.targets[0], tracked?.ends[at]?.top ?? top]);
        }
        for (const { crt: name } of keptRecords(block))
        {
            if (name !== undefined)
            {
                crt.set(name, (crt.get(name) ?? 0) + 1);
            }
        }
    });
    const whole = new Map(recorded(region).blocks.map(block=>[block.start, block]));
    return { x87, stack: blocks.some(block=>anyMarked(block, MARK_STACK)), outside: false,
        plan: { ...plan, named: plan.named.map(target=>target >>> 0) }, calls,
        code: [...plan.spans, ...plan.helpers.map(([address, length])=>
            /** @type {[number, number]} */ ([address, address + length]))],
        empties: blocks.map(({ start })=>emptyCode(at=>whole.get(at), start)),
        crt: [...crt], pages: sorted(region.pages), reads: sorted(region.reads ?? region.pages),
        formable: [...region.formable ?? region.pages] };
}

/** The hash the words name, of the bytes `read` gives. @param {RegionSummary} summary
 * @param {(address: number) => number} read */
export const hashOfSummary = (summary, read)=>hashOfWords(read, summary, 0, SUMMARY_PARTS);

/** What the hash is taken over, as lists. @param {RegionSummary} summary
 * @returns {import('../region.js').HashPlan} */
function planOf(summary){
    /** @template T @param {number} part @param {number} width
     * @param {(words: Uint32Array, at: number) => T} make */
    const list = (part, width, make)=>listOf(summary,
        partAt(summary, 0, SUMMARY_PARTS, part), summary[part], width, make);
    return { spans: spansOf(summary, 0, SUMMARY_PARTS), named: list(NAMED, 1, one),
        tables: list(TABLES, 3, tableAt),
        helpers: list(HELPERS, 2, (words, at)=>/** @type {[number, number]} */ (
            [words[at], words[at + 1]])) };
}

/** What the words say. @param {RegionSummary} summary @param {number} top */
export function listsOfWords(summary, top){
    const plan = planOf(summary);
    /** @type {[number, number][]} */
    const calls = [];
    eachCall(summary, top, (...call)=>calls.push(call));
    /** @type {[number, number][]} */
    const code = [];
    eachPiece(summary, 0, SUMMARY_PARTS, (...piece)=>code.push(piece));
    const pages = (/** @type {number} */ bit)=>pagesBy(summary, 0, SUMMARY_PARTS, bit);
    return { x87: usesX87(/** @type {any} */ ({ summary })), stack: throughStack(summary),
        outside: outside(summary), plan, calls, code,
        empties: plan.spans.map(([start])=>emptyAt(summary, start)), crt: crtOf(summary),
        pages: sorted(pages(OWN)), reads: sorted(pages(READ)), formable: pages(FORMABLE) };
}

/**
 * The summary of a region of the given lists, no instruction of it real.
 *
 * @param {{ pages: Set<number>, reads?: Set<number>, formable?: Set<number>,
 *     plan: import('../region.js').HashPlan }} lists  `helpers` by address, each once
 */
export function summaryOfLists({ pages, reads, formable, plan }){
    const nothing = { op: 'nop', opcode: '90', operands: [], prefixes: {} };
    const blocks = plan.spans.map(([start, end], i)=>({ start, end, instructions: i > 0 ? []
        : plan.helpers.map(([address, length])=>({ ...nothing, helper: { address, length } })),
    exit: { kind: 'cut', targets: i > 0 ? [] : plan.named, predicted: i === 0 } }));
    return summaryOf(/** @type {any} */ ({ blocks, pages, reads, formable, bytes: 0, sources: [],
        tables: plan.tables.map(([address, length])=>({ address, entrySize: 1,
            entries: { length } })) }), 0);
}
