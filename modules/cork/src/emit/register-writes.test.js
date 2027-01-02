/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The access planner's knowledge of the registers (`registersChanged` in memory.js) judged by the
 * processor's own answers: a register that a case of the corpus came out of with another value is
 * one the planner says is written. One it missed would have a memory test, or a count, stand for
 * an address or a length that is no longer there.
 */

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { decode } from '../decode/decoder.js';
import { CORPUS } from '../testing/x64-corpus.js';
import { loadX86Corpus } from '../testing/x86-corpus.js';
import { placeTestWorkspace } from '../testing/workspace.fixture.js';
import { leavesAlone, registersChanged } from './register-values.js';

/** What leaves the straight line, whose instructions after it may not have run. */
const FLOW = /^(j|call|ret|loop|int|hlt|iret|into|sys)/;

before(placeTestWorkspace);

/** A case's instructions, or null where they are not all run once in a row.
 * @param {Uint8Array} code @param {32 | 64} bits */
function straight(code, bits){
    const list = [];
    for (let at = 0; at < code.length;)
    {
        const one = decode(address=>code[address] ?? 0xf4, at, { bits });
        if (!('op' in one) || FLOW.test(one.op))
        {
            return null;
        }
        list.push(one);
        at += one.length;
    }
    return list;
}

/** @param {Iterable<{ code: Uint8Array, from: bigint[], to: bigint[] }>} cases
 * @param {32 | 64} bits */
function judge(cases, bits){
    /** @type {Map<string, number>} */
    const missed = new Map();
    const ops = new Set();
    for (const { code, from, to } of cases)
    {
        const list = straight(code, bits);
        if (list === null)
        {
            continue;
        }
        list.forEach(({ op })=>ops.add(op));
        const known = registersChanged(list, bits === 64 ? 8 : 4);
        from.forEach((value, r)=>{
            const alone = r !== 4 && list.every(one=>leavesAlone(one, r));
            if (value !== to[r] && ((known >> r & 1) === 0 || alone))
            {
                const name = `${list.map(({ op })=>op).join('; ')}: register ${r}`;
                missed.set(name, (missed.get(name) ?? 0) + 1);
            }
        });
    }
    assert.deepEqual([...missed], []);
    return ops.size;
}

test('32-bit code: no register the processor wrote is unknown to the planner', ()=>{
    const cases = loadX86Corpus().filter(({ fault })=>fault === null).map(one=>({
        code: one.code.subarray(0, -1), from: Array.from(one.start.regs, BigInt),
        to: Array.from(one.expected.regs, BigInt) }));
    assert.ok(judge(cases, 32) > 400);
});

test('64-bit code: the same', ()=>{
    const cases = CORPUS.cases.filter((/** @type {any} */ { out })=>!out.signal)
        .map((/** @type {any} */ one)=>({ code: Uint8Array.from(Buffer.from(one.code, 'hex')),
            from: one.regs.map((/** @type {string} */ hex)=>BigInt(`0x${hex}`)),
            to: one.out.regs.map((/** @type {string} */ hex)=>BigInt(`0x${hex}`)) }));
    assert.ok(judge(cases, 64) > 300);
});
