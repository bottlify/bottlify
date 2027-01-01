/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A 64-bit program whose image may not be moved from past 4 GiB, with code below it too - its
 * libraries, what it makes as it runs - on one to four executors: seeded programs of functions on
 * either side that call one another over one stack below, some of them written over as they run by
 * whichever executor the thread is on, leave what the interpreter leaves. The thread goes from
 * executor to executor at every slice; and the code of both sides is translated on each.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { random } from '../../../../../cork/src/testing/seeded-pieces.js';
import { createCorkHost, loadHostEngine } from './cork-host.js';
import { createRemoteExecutor } from './executor.js';
import { testAccount, testAccountCalls, testPageFile } from '../testing.fixture.js';

const ENGINE_URL = new URL('../../../../../cork/src/index.js', import.meta.url).href;
const FRAME = 0x10000, BLOCK = 2 ** 32;
/** The image's code past 4 GiB, and below it a library's and what the program writes over. */
const IMAGE = BLOCK + 0x40000000, LIBRARY = 0x200000, MADE = 0x220000;
const DATA = 0x300000, STACK = [0x80000, 0x90000];
const FUNCTIONS = 12, SPACING = 0x100, TURNS = 600, SEEDS = 32;
const REGISTERS = ['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi'];

/** @param {number} value */
const le = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];
/** mov r11, at; call r11 @param {number} at */
const callTo = at=>[0x49, 0xbb, ...le(at % BLOCK), ...le(Math.floor(at / BLOCK)), 0x41, 0xff, 0xd3];

/** What is written where, and where it begins. @param {number} seed */
function programOf(seed){
    const next = random(seed);
    const pick = (/** @type {number} */ most)=>Math.floor(next() * most);
    /** The functions below are the program's own writing, a third of them. @param {number} k */
    const placeOf = k=>(k % 2 === 0 ? IMAGE + SPACING * (k + 1)
        : k % 3 === 0 ? MADE + SPACING * k : LIBRARY + SPACING * k);
    const parts = Array.from({ length: FUNCTIONS }, (_, k)=>{
        // add eax, n first: the dword a store elsewhere changes.
        const code = [0x05, ...le(pick(2 ** 31))];
        const piece = [
            // xor ecx, eax; rol ecx, n; add [DATA + 4 k], ecx
            ()=>code.push(0x31, 0xc1, 0xc1, 0xc1, 1 + pick(30), 0x01, 0x0c, 0x25,
                ...le(DATA + 4 * pick(64))),
            // push rax; imul eax, ecx, n; pop rdx; xor eax, edx
            ()=>code.push(0x50, 0x69, 0xc1, ...le(pick(2 ** 31) | 1), 0x5a, 0x31, 0xd0),
            // mov esi, 7; L: add eax, esi; dec esi; jnz L
            ()=>code.push(0xbe, ...le(7), 0x01, 0xf0, 0xff, 0xce, 0x75, 0xfa),
            // A function after this one, on either side.
            ()=>k + 1 < FUNCTIONS && code.push(...callTo(placeOf(k + 1 + pick(FUNCTIONS - k - 1)))),
            // Every 8th turn the constant of a function of either side written over:
            // mov r10, at; test ebp, 7; jnz past; mov [r10], eax
            ()=>{
                const at = placeOf(pick(FUNCTIONS)) + 1;
                code.push(0x49, 0xba, ...le(at % BLOCK), ...le(Math.floor(at / BLOCK)),
                    0xf7, 0xc5, ...le(7), 0x75, 3, 0x41, 0x89, 0x02);
            },
            // The same by a repeated string, each turn:
            // mov rdi, at; mov ecx, 3; rep stosb
            ()=>{
                const at = placeOf(pick(FUNCTIONS)) + 1;
                code.push(0x48, 0xbf, ...le(at % BLOCK), ...le(Math.floor(at / BLOCK)),
                    0xb9, ...le(3), 0xf3, 0xaa);
            },
        ];
        for (let n = 3 + pick(4); n > 0; n--)
        {
            piece[pick(piece.length)]();
        }
        code.push(0xc3);
        return { at: placeOf(k), code };
    });
    const main = [0xbd, ...le(TURNS)]; //                              mov ebp, TURNS
    const from = main.length;
    for (let k = 0; k < 4; k++)
    {
        main.push(...callTo(placeOf(pick(FUNCTIONS / 2))));
    }
    // Every 16th turn: test ebp, 15; jnz past; mov [a function of MADE + 1], eax
    const made = [3, 9][pick(2)];
    main.push(0xf7, 0xc5, ...le(15), 0x75, 7, 0x89, 0x04, 0x25, ...le(MADE + SPACING * made + 1));
    main.push(0xff, 0xcd, 0x0f, 0x85); //                              dec ebp; jnz from
    main.push(...le(from - main.length - 4), 0xf4);
    return { parts: [...parts, { at: IMAGE, code: main }], begins: IMAGE, seed };
}

/** @param {ReturnType<typeof programOf>} program @param {number} executors
 * @param {boolean} translate */
async function run({ parts, begins, seed }, executors, translate){
    const memory = await createMemory({ memory: { hot: 192 << 20, limit: 384 << 20 }, threads: 6 });
    /** @type {any} */
    const config = { bits: 64, space: 2 ** 34, codeBase: BLOCK, memorySize: 64 << 20,
        trapPort: 0xb077, entryVector: 0x7000, initialStack: STACK[1] - 0x100, stack: STACK,
        closedBelow: FRAME, executors, memoryBudget: testAccount(), cork: { sliceMs: Infinity,
            hotThreshold: 2, worker: false, translate, bundleId: 'test' } };
    await loadHostEngine({ ...config, engine, run: memory });
    const host = createCorkHost({ ...config, engine, run: memory, pageFile: testPageFile() });
    for (const [from, to] of [[IMAGE, IMAGE + FRAME], [LIBRARY, MADE + FRAME], [DATA, DATA + FRAME],
        STACK])
    {
        assert.ok(host.back(from, to));
    }
    /** @type {any[]} */
    const remotes = [];
    try
    {
        for (let index = 1; index < executors; index++)
        {
            remotes.push(await createRemoteExecutor({ host, index, engineUrl: ENGINE_URL,
                run: memory, config, account: testAccountCalls, storeFailed: assert.fail }));
        }
        parts.forEach(({ at, code })=>host.writePhysical(at, Uint8Array.from(code)));
        host.writeReg32('eax', seed);
        host.writeReg32('esp', STACK[1] - 0x100);
        let context = host.captureContext();
        context.eip = begins;
        const next = random(seed + 77);
        let ended = false;
        for (let slice = 0; slice < 40_000 && !ended; slice++)
        {
            const on = slice % executors, asked = 50 + Math.floor(next() * 3000);
            if (on === 0)
            {
                host.restoreContext(context);
                host.runSlice(asked);
                ended = host.halted();
                context = host.captureContext();
            }
            else
            {
                const remote = remotes[on - 1];
                remote.onBlock(()=>host.restoreContext(context));
                ended = remote.runSlice(asked).halted;
                remote.onBlock(()=>{
                    context = host.captureContext();
                });
            }
            await host.cork().translatePending();
        }
        assert.ok(ended && host.fault() === null, `seed ${seed}: ${JSON.stringify(host.fault())}`);
        host.restoreContext(context);
        const left = [...REGISTERS.map(name=>host.readRegBig?.(name) ?? host.readReg32(
            /** @type {'eax'} */ (`e${name.slice(1)}`)) >>> 0),
        ...host.readPhysical(DATA, 256), ...parts.flatMap(({ at, code })=>
            [...host.readPhysical(at, code.length)])];
        const figures = [host.corkFigures(), ...await Promise.all(remotes.map(one=>
            one.diagnostics(false)))];
        return { left, figures };
    }
    finally
    {
        await Promise.all(remotes.map(one=>one.close()));
        memory.close();
    }
}

for (const executors of [1, 2, 3, 4])
{
    test(`code on both sides of 4 GiB leaves what the interpreter leaves on ${executors} executors`,
        { timeout: 300_000 }, async()=>{
            /** What translated code of either side ran, by executor.
             * @type {{ past: number, below: number }[]} */
            const ran = [];
            for (let seed = 1; seed <= (executors === 1 ? SEEDS : SEEDS / 2); seed++)
            {
                const program = programOf(seed);
                const { left } = await run(program, 1, false);
                const { left: translated, figures } = await run(program, executors, true);
                assert.deepEqual(translated, left, `seed ${seed}`);
                figures.forEach((of, index)=>{
                    const sum = ran[index] ??= { past: 0, below: 0 };
                    sum.past += of.retired;
                    sum.below += of.belowBlock?.retired ?? 0;
                });
            }
            assert.ok(ran.length === executors && ran.every(({ past, below })=>
                past > 10_000 && below > 10_000), JSON.stringify(ran));
        });
}

test('code in neither block is interpreted, and said to be', async()=>{
    const memory = await createMemory({ memory: { hot: 64 << 20, limit: 128 << 20 } });
    /** @type {string[]} */
    const told = [];
    const host = createCorkHost({ bits: 64, space: 2 ** 34, codeBase: BLOCK, engine, run: memory,
        memorySize: 64 << 20, trapPort: 0xb077, entryVector: 0x7000, memoryBudget: testAccount(),
        initialStack: STACK[1] - 0x100, closedBelow: FRAME, pageFile: testPageFile(),
        onDeparture: detail=>void told.push(detail), cork: { sliceMs: Infinity, worker: false } });
    const at = 3 * BLOCK + 0x10000;
    assert.ok(host.back(at, at + FRAME));
    // L: inc eax; jmp L
    host.writePhysical(at, Uint8Array.of(0xff, 0xc0, 0xeb, 0xfc));
    const context = host.captureContext();
    context.eip = at;
    host.restoreContext(context);
    let ran = host.runSlice(300_000);
    assert.deepEqual(told, []);
    for (let slice = 0; slice < 5; slice++)
    {
        ran += host.runSlice(300_000);
    }
    assert.equal(told.length, 1, `${told}`);
    assert.match(told[0], /0x30001000[0-4] lies in no block/);
    assert.equal(host.corkFigures().untranslatable.ran, ran);
    memory.close();
});
