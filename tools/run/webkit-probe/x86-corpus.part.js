/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A part of the hardware corpora run through cork, in a browser's worker or in node: the
 * interpreter in wasm, translated code as exact as the processor, and translated code as a game
 * runs it. Each region that runs a case whole is then called until the engine has compiled it at
 * its best, and every call has to leave what the first one did.
 */

import { judgeAll, codeOf } from '../../../modules/cork/src/testing/x86-corpus.js';
import { translatedTier, wasmTier } from '../../../modules/cork/src/testing/corpus-tiers.js';

/** The ways a case is run: judged by the processor, or by what node made of it. */
export const WAYS = /** @type {const} */ (['interpreter', 'exact', 'game']);
/** Cases heated together, each in a memory of its own: the engine compiles the ones while the
 * others run. */
const BATCH = 8;
/** How long a batch is left for its code to be compiled, and the calls after it. */
const COMPILED_MS = 25;
const AFTER = 300;

/** @typedef {import('../../../modules/cork/src/testing/x86-corpus.js').X86Case} X86Case */
/** @typedef {import('../../../modules/cork/src/testing/x86-corpus.js').Outcome} Outcome */
/** @typedef {{ name: string, expected: string, actual: string }[]} Differences */
/**
 * @typedef {{ cases: number, judged: number, heated: number,
 *     diverged: { index: number, nan: boolean, text: string, differs: string }[],
 *     changed: { index: number, nan: boolean, text: string, differs: string }[] }} Told
 *     diverged: from the processor; changed: as the code got hot; nan: only which of the NaNs
 *     it was given, or their bits, is another
 */

const isNaN32 = (/** @type {number} */ bits)=>(bits & 0x7fffffff) >>> 0 > 0x7f800000;
const isNaN64 = (/** @type {bigint} */ bits)=>(bits & 0x7fffffffffffffffn)
    > 0x7ff0000000000000n;

/** Whether two outcomes differ in the bits of NaNs alone. @param {Outcome} a @param {Outcome} b */
function nanAlone(a, b){
    const plain = (/** @type {Outcome} */ of)=>JSON.stringify([of.fault, of.halted, [...of.regs],
        of.eflags, of.x87.control, of.x87.status, of.x87.top, of.x87.empty, of.mxcsr]);
    if (plain(a) !== plain(b) || a.data.some((byte, k)=>byte !== b.data[k]))
    {
        return false;
    }
    const lane = (/** @type {Uint32Array} */ words, /** @type {number} */ k)=>
        BigInt(words[k | 1]) << 32n | BigInt(words[k & ~1]);
    return a.x87.bits.every((bits, k)=>bits === b.x87.bits[k]
            || isNaN64(bits) && isNaN64(b.x87.bits[k]))
        && a.xmm.every((word, k)=>word === b.xmm[k] || isNaN32(word) && isNaN32(b.xmm[k])
            || isNaN64(lane(a.xmm, k)) && isNaN64(lane(b.xmm, k)));
}

const hex = (/** @type {number | bigint} */ value, digits = 8)=>
    value.toString(16).padStart(digits, '0');

/** A case whole: its text, its bytes and what it starts from. @param {X86Case} one */
function textOf(one){
    const { regs, eflags, x87, mxcsr, xmm } = one.start;
    const lines = [`${one.name} [${codeOf(one)}]`,
        `  eax..edi ${[...regs].map(r=>hex(r)).join(' ')} eflags ${hex(eflags, 3)}`];
    if (one.kind === 'x87' || one.kind === 'mmx')
    {
        lines.push(`  x87 control ${hex(x87.control, 4)} status ${hex(x87.status, 4)}`
            + ` top ${x87.top} held ${x87.st.map((image, k)=>
                (x87.empty >>> k & 1 ? '' : `${k}:${hex(image, 20)}`)).filter(Boolean).join(' ')}`);
    }
    if (one.kind === 'sse')
    {
        lines.push(`  mxcsr ${hex(mxcsr, 4)} xmm0..7, the high word first: ${
            [0, 1, 2, 3, 4, 5, 6, 7].map(r=>[3, 2, 1, 0].map(k=>hex(xmm[r * 4 + k])).join('_'))
                .join(' ')}`);
    }
    return lines.join('\n');
}

const said = (/** @type {Differences} */ all)=>all.map(({ name, expected, actual })=>
    `${name}: ${expected}, got ${actual}`).join('; ');

/** The expected outcome as a run's. @param {X86Case} one @param {Outcome} got @returns {Outcome} */
const asOutcome = (one, got)=>({ ...got, xmm: one.expected.xmm });

/**
 * @param {X86Case[]} cases @param {typeof WAYS[number]} way
 * @param {{ calls: number, known?: readonly any[], progress: (done: number) => void }} how
 *     calls: of each region before the pause, 0 to heat none
 * @returns {Promise<Told>}
 */
export async function runPart(cases, way, { calls, known, progress }){
    const tier = way === 'interpreter' ? null : translatedTier({ precise: way === 'exact',
        memories: BATCH });
    const run = tier ?? wasmTier().run;
    /** @type {Told} */
    const told = { cases: cases.length, judged: 0, heated: 0, diverged: [], changed: [] };
    for (let from = 0; from < cases.length; from += BATCH)
    {
        const batch = cases.slice(from, from + BATCH);
        /** @type {Map<X86Case, any>} */
        const ran = new Map();
        const result = judgeAll(batch, tier ? 'translated' : 'wasm', one=>{
            const made = run(one);
            ran.set(one, made);
            return made;
        }, known);
        told.judged += result.judged;
        for (const { one, divergences } of result.diverged)
        {
            const { outcome } = ran.get(one);
            told.diverged.push({ index: one.index, text: textOf(one), differs: said(divergences),
                nan: divergences.every(({ name })=>name.startsWith('xmm'))
                    && nanAlone(asOutcome(one, outcome), outcome) });
        }
        const hot = calls > 0 ? [...ran].filter(([, { again }])=>again) : [];
        told.heated += hot.length;
        /** @type {Set<X86Case>} */
        const seen = new Set();
        const call = (/** @type {number} */ times)=>{
            for (const [one, { again, outcome }] of hot)
            {
                const changed = seen.has(one) ? null : again(times);
                if (changed)
                {
                    seen.add(one);
                    const now = judgeAll([one], tier ? 'translated' : 'wasm',
                        ()=>({ outcome: changed.outcome }), []);
                    told.changed.push({ index: one.index, text: textOf(one),
                        nan: nanAlone(outcome, changed.outcome),
                        differs: now.diverged.length > 0
                            ? said(now.diverged[0].divergences)
                            : 'only what the processor leaves undefined, or cork by design' });
                }
            }
        };
        call(calls);
        await new Promise(done=>setTimeout(done, hot.length > 0 ? COMPILED_MS : 0));
        call(AFTER);
        progress(Math.min(from + BATCH, cases.length));
    }
    return told;
}

/** The parts' answers as one. @param {Told[]} parts @returns {Told} */
export function joined(parts){
    const sum = (/** @type {'cases' | 'judged' | 'heated'} */ of)=>
        parts.reduce((all, part)=>all + part[of], 0);
    const all = (/** @type {'diverged' | 'changed'} */ of)=>parts.flatMap(part=>part[of])
        .sort((a, b)=>a.index - b.index);
    return { cases: sum('cases'), judged: sum('judged'), heated: sum('heated'),
        diverged: all('diverged'), changed: all('changed') };
}
