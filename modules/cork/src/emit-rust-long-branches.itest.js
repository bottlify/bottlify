/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Long mode's branches, calls and returns by the Rust: seeded programs of them over every layout,
 * option set and host, each region taken by it and the batch's answer the JavaScript's, byte for
 * byte.
 */

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { batchesOf, compareEmitters } from '../../../tools/lib/two-emitters.mjs';
import { MODE_64 } from './decode/decoder.js';
import { formRegion } from './region.js';
import { emitBatch } from './runtime/emit-built.js';
import { wordsOf } from './testing/branching-program.js';
import { emitBatch as byRust, left, taken } from './testing/emit-rust.other.js';
import { placeTestWorkspace } from './testing/workspace.fixture.js';

const BASE = 0x401000;

before(placeTestWorkspace);

/**
 * Blocks of `nop`s that branch among themselves by any condition, jump inside and out, or halt.
 * @param {number} seed
 */
function branches(seed){
    const next = wordsOf(seed);
    const count = 1 + next() % 12;
    /** @type {number[]} */
    const code = [];
    /** @type {number[]} */
    const starts = [];
    /** @type {[number, number][]} */
    const jumps = [];
    for (let i = 0; i < count; i++)
    {
        starts.push(code.length);
        code.push(...new Array(next() % 6).fill(0x90));
        const how = next() % 10;
        if (how === 9)
        {
            code.push(0xf4);
            continue;
        }
        code.push(...how < 7 ? [0x0f, 0x80 + next() % 16] : [0xe9], 0, 0, 0, 0);
        jumps.push([code.length, next() % (count + 1)]);
    }
    code.push(0x90, 0xf4);
    const bytes = Uint8Array.from(code);
    for (const [end, to] of jumps)
    {
        // One past the last block is out of the region.
        new DataView(bytes.buffer).setInt32(end - 4, (starts[to] ?? 0x8000) - end, true);
    }
    return { name: `branches${seed}`, code: bytes, at: BASE, entry: BASE };
}

/** Between calls: `add rax, rcx`, `rdtsc`, `test eax, eax`, `out dx, eax` to the host's port or
 * another, `faddp`. */
const PLAIN = [[0x48, 0x01, 0xc8], [0x0f, 0x31], [0x85, 0xc0], [0xef], [0xde, 0xc1]];

/**
 * Functions that call one another, by address, through a register or memory, and return with and
 * without a count; each indirect call is told up to twelve callees, or none, and a function in
 * eight is another region's already.
 * @param {number} seed
 */
function callsOf(seed){
    const next = wordsOf(seed);
    const count = 2 + next() % 14;
    /** @type {number[]} */
    const code = [];
    /** @type {number[]} */
    const starts = [];
    /** @type {[number, number][]} */
    const calls = [];
    /** @type {number[]} */
    const indirect = [];
    for (let i = 0; i < count; i++)
    {
        starts.push(BASE + code.length);
        for (let more = 1 + next() % 4; more > 0; more--)
        {
            const how = next() % (PLAIN.length + 3);
            if (how < PLAIN.length)
            {
                code.push(...PLAIN[how]);
            }
            else if (how === PLAIN.length)
            {
                code.push(0xe8, 0, 0, 0, 0);
                calls.push([code.length, next() % count]);
            }
            else
            {
                indirect.push(BASE + code.length);
                // call rdx, or [rbx + 8]
                code.push(...how === PLAIN.length + 1 ? [0xff, 0xd2] : [0xff, 0x53, 8]);
            }
        }
        // ret, ret 8, jmp rax
        code.push(...[[0xc3], [0xc3], [0xc2, 8, 0], [0xff, 0xe0]][next() % 4]);
    }
    const bytes = Uint8Array.from(code);
    for (const [end, to] of calls)
    {
        new DataView(bytes.buffer).setInt32(end - 4, starts[to] - BASE - end, true);
    }
    const callTargets = new Map(indirect.filter(()=>next() % 4 > 0).map(at=>
        /** @type {const} */ ([at, Array.from({ length: 1 + next() % 12 },
            ()=>starts[next() % count])])));
    return { name: `calls${seed}`, code: bytes, at: BASE, entry: BASE,
        formed: { callTargets, stops: starts.slice(1).filter(()=>next() % 8 === 0) } };
}

/** The reasons the Rust left regions for since `had`. @param {[string, number][]} had */
function leftSince(had){
    const earlier = new Map(had);
    return [...left()].filter(([why, times])=>times > (earlier.get(why) ?? 0)).map(([why])=>why);
}

for (const [what, program] of /** @type {const} */ ([['only branch', branches],
    ['call and return', callsOf]]))
{
    test(`seeded programs that ${what}, over the layouts: every one taken, the same`, t=>{
        const programs = Array.from({ length: 400 }, (_, seed)=>program(seed + 1));
        compared(t, programs);
    });
}

test('an indirect call is formed with the callees it is told of', ()=>{
    const told = Array.from({ length: 400 }, (_, seed)=>callsOf(seed + 1)).filter(
        ({ code, formed })=>formRegion(address=>code[address - BASE] ?? 0xf4, BASE,
            { mode: MODE_64, ...formed }).blocks.some(({ exit })=>exit.predicted
                && exit.targets.length > 8));
    assert.ok(told.length > 5, `${told.length} with more callees than one chain compares`);
});

test('a switch whose table is read over its index: the same', t=>{
    // mov eax, ecx; cmp eax, 3; ja end; lea rdx, [rip + table]; movsxd rax, [rdx + rax * 4]
    // add rax, rdx; jmp rax; four of: inc rcx, hlt; end: hlt; table
    const code = Uint8Array.from([0x89, 0xc8, 0x83, 0xf8, 3, 0x77, 32,
        0x48, 0x8d, 0x15, 26, 0, 0, 0,
        0x48, 0x63, 0x04, 0x82, 0x48, 0x01, 0xd0, 0xff, 0xe0,
        ...[0, 1, 2, 3].flatMap(()=>[0x48, 0xff, 0xc1, 0xf4]), 0xf4,
        ...[0, 1, 2, 3].flatMap(k=>[23 + 4 * k - 40 & 0xff, 0xff, 0xff, 0xff])]);
    const { blocks } = formRegion(address=>code[address - BASE] ?? 0xf4, BASE, { mode: MODE_64 });
    assert.ok(blocks.some(({ exit })=>exit.table?.before !== undefined), 'no index is kept');
    // As many as the layouts, the hosts and the kinds of a job take to meet.
    compared(t, Array.from({ length: 90 }, ()=>({ name: 'switch', code, at: BASE, entry: BASE })));
});

/** @param {import('node:test').TestContext} t @param {ReturnType<typeof branches>[]} programs */
function compared(t, programs){
    const had = [...left()];
    const { regions, taken: own, differ, differences } = compareEmitters(emitBatch, byRust,
        batchesOf(64, { programs }), { took: taken });
    t.diagnostic(`${own} of ${regions} regions`);
    assert.equal(differ, 0, differences.join('\n'));
    assert.deepEqual(leftSince(had), []);
    assert.equal(own, regions);
}
