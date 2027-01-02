/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of a long mode's loops tested once for many turns where a count of 32 bits goes beside
 * an address or into it (`rangesOf` of cork's emit/memory.js, `plan_loop` of plan.rs). What a write
 * of a doubleword cuts is asked about where a stream goes by it, and not below nothing where the
 * loop ends there. Seeded loops, the count beginning about nothing, about 2^32 and elsewhere, each
 * address mapped on both sides of 4 GiB: translated by either emitter they leave the registers and
 * the memory the interpreter leaves, after as many instructions.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount, testPageFile } from '../testing.fixture.js';
import { createCorkHost, loadHostEngine } from './cork-host.js';

const CODE = 0x10000, STACK = 0x80000, FRAME = 0x10000;
/** What the loops read and write: about here, and 4 GiB past it. */
const MIDDLE = 0x400000, AROUND = 2 * FRAME, FAR = 2 ** 32;
const RETIRED = 60_000;
const NAMES = /** @type {const} */ (['rax', 'rcx', 'rdx', 'rbx', 'rsi', 'rdi', 'rbp']);

/** @param {number} seed @returns {(n: number) => number} */
function random(seed){
    let state = seed >>> 0;
    return n=>{
        state = Math.imul(state, 1103515245) + 12345 >>> 0;
        return (state >>> 8) % n;
    };
}

/** A loop: what its turn does, how its count in esi moves, and what it ends by. @param {number} seed */
function loopOf(seed){
    const pick = random(seed);
    const one = (/** @type {number[][]} */ ...of)=>of[pick(of.length)];
    const count = one([0xff, 0xce], [0x83, 0xee, 1], [0x83, 0xee, 1], [0x83, 0xee, 3], [0xff, 0xc6],
        [0x83, 0xc6, 2], [0x8d, 0x76, 0xff]); // dec, sub 1, sub 3, inc, add 2, lea esi, [rsi-1]
    const accesses = [
        [0x03, 0x04, 0x33], //                         add eax, [rbx+rsi]
        [0x88, 0x04, 0x33], //                         mov [rbx+rsi], al
        [0x01, 0x44, 0x33, 0x08], //                   add [rbx+rsi+8], eax
        [0x8d, 0x56, 0xfe, 0x32, 0x04, 0x13], //       lea edx, [rsi-2]; xor al, [rbx+rdx]
        [0x89, 0xf2, 0x88, 0x04, 0x13], //             mov edx, esi; mov [rbx+rdx], al
        [0x66, 0x89, 0x01, 0x48, 0x83, 0xe9, 2], //    mov [rcx], ax; sub rcx, 2
        [0x03, 0x07, 0x48, 0x83, 0xc7, 4], //          add eax, [rdi]; add rdi, 4
    ];
    const turn = Array.from({ length: 1 + pick(3) }, ()=>one(...accesses)).flat();
    const tail = one([], [0x83, 0xfe, 0], [0x83, 0xfe, 5], [0x85, 0xf6]); // cmp esi, 0 or 5; test
    const back = one([0x75], [0x75], [0x75], [0x7f], [0x77]); // jne, jg, ja
    const before = pick(2) === 0;
    const body = [...before ? turn : [], ...count, ...before ? [] : turn];
    // Flags of the count, where nothing after it writes others; else a compare.
    const ends = before || tail.length > 0 ? tail : [0x85, 0xf6];
    const loop = [...body, ...ends];
    // dec ebp-counted passes: the count anew from r8d, rcx and rdi from r9 and r10.
    const pass = [0x44, 0x89, 0xc6, 0x4c, 0x89, 0xc9, 0x4c, 0x89, 0xd7];
    const code = [...pass, ...loop, back[0], -(loop.length + 2) & 255];
    code.push(0xff, 0xc5, 0xeb, -(code.length + 4) & 255); // inc ebp; jmp to the pass
    const start = [pick(4), 1 + pick(3000), -1 - pick(40) >>> 0, pick(70_000)][pick(4)];
    return { code, start, far: pick(2) * FAR };
}

/** The loop's end on a host. @param {any} host @param {ReturnType<typeof loopOf>} loop */
async function run(host, loop){
    host.writePhysical(CODE, Uint8Array.from(loop.code));
    const noise = Uint8Array.from({ length: 2 * AROUND }, (_, k)=>Math.imul(k, 2654435761) >>> 24);
    [0, FAR].forEach(at=>host.writePhysical(MIDDLE - AROUND + at, noise));
    NAMES.forEach(name=>host.writeReg64(name, 0n));
    host.writeReg64('rbx', BigInt(MIDDLE + loop.far) - (loop.far > 0 && loop.start > 2 ** 31
        ? BigInt(FAR) : 0n));
    host.writeReg64('r8', BigInt(loop.start));
    host.writeReg64('r9', BigInt(MIDDLE + 0x8000));
    host.writeReg64('r10', BigInt(MIDDLE - 0x8000));
    host.writeReg64('rsp', BigInt(STACK));
    host.writeReg32('eip', CODE);
    let left = RETIRED;
    while (left > 0 && host.fault() === null)
    {
        const ran = host.runSlice(left > 200 ? left - 200 : left, left <= 200);
        left -= ran;
        await host.cork().translatePending();
        if (ran === 0)
        {
            break;
        }
    }
    const bytes = [0, FAR].map(at=>host.readPhysical(MIDDLE - AROUND + at, 2 * AROUND));
    const sums = bytes.map(all=>all.reduce((/** @type {number} */ sum, /** @type {number} */ byte)=>
        Math.imul(sum, 31) + byte | 0, 7));
    return { left, eip: host.readReg32('eip') >>> 0, sums,
        registers: NAMES.map(name=>host.readReg64(name)) };
}

/** @param {object} cork */
async function hostOf(cork){
    const memory = await createMemory({ memory: { hot: 2 ** 26, window: 2 ** 34 } });
    const config = { memoryBudget: testAccount(), run: memory, bits: /** @type {const} */ (64),
        memorySize: 2 ** 26, space: 2 ** 34, trapPort: 0x1234, entryVector: 0x7000,
        initialStack: STACK, pageFile: testPageFile(), engine, cork: { clock: 'virtual',
            sliceMs: Infinity, hotThreshold: 2, ...cork } };
    await loadHostEngine(/** @type {any} */ (config));
    const host = createCorkHost(/** @type {any} */ (config));
    [[CODE, STACK + FRAME], [MIDDLE - AROUND, MIDDLE + AROUND],
        [FAR + MIDDLE - AROUND, FAR + MIDDLE + AROUND]].forEach(([from, to])=>
        assert.ok(host.back(from, to)));
    return { host, close: ()=>{
        host.dispose?.();
        memory.close();
    } };
}

for (const [name, cork] of /** @type {const} */ ([['JavaScript', { worker: false }],
    ['Rust', { emitRust: 'alone', worker: 'here' }]]))
{
    test(`loops counted in 32 bits leave what the interpreter leaves, emitted by the ${name}`,
        async()=>{
            let translated = 0, ended = 0;
            for (let seed = 1; seed <= 120; seed++)
            {
                const loop = loopOf(seed);
                const [ours, model] = [await hostOf(cork),
                    await hostOf({ worker: false, translate: false })];
                const [left, right] = [await run(ours.host, loop), await run(model.host, loop)];
                assert.deepEqual(left, right, `seed ${seed}: ${JSON.stringify(loop)}`);
                translated += ours.host.cork().diagnostics().regions > 0 ? 1 : 0;
                ended += left.left === 0 ? 1 : 0;
                [ours, model].forEach(one=>one.close());
            }
            assert.ok(translated > 100 && ended > 60, `${translated} translated, ${ended} whole`);
        });
}
