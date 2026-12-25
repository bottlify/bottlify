/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Programs that run translated from their first block (`translateFirst`): the processor's own
 * corpus and seeded programs, each against what the processor left or the JavaScript interpreter
 * does, and how much of a short program the translator ran, by which a test of a few
 * instructions judges it at all.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { CORPUS_LAYOUT, judgeAll, loadX86Corpus, outcomeOf, placeCase }
    from '../../../../../cork/src/testing/x86-corpus.js';
import { branchingProgram, wordsOf } from '../../../../../cork/src/testing/branching-program.js';
import { CODE, DATA, functionProgram } from '../../../../../cork/src/testing/function-programs.js';
import { DATA as SEQUENCE_DATA, DATA_BYTES, REGISTERS, bodyOf, programBytes, random }
    from '../../../../../cork/src/testing/sequences.js';
import { PageFlag } from '../../../../../cork/src/runtime/pages.js';
import { createCorkHost } from './cork-host.js';
import { testAccount } from '../testing.fixture.js';

const NAMES = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi', 'eip', 'eflags'];

/** @param {Record<string, unknown>} cork @param {Record<string, any>} [more] */
const hostOf = (cork, more = {})=>createCorkHost({ memoryBudget: testAccount(), engine,
    memorySize: 4 << 20, trapPort: 0xb077, entryVector: 0x7000, initialStack: 0x300000, ...more,
    cork: { sliceMs: Infinity, clock: 'virtual', hashSlots: 1 << 12, ...cork } });
const FIRST = { translateFirst: true };
/** pushfd; pop esi; hlt: at a bare hlt, which no program of Windows may run, translated code
 * keeps no flags for a reader. */
const END = [0x9c, 0x5e, 0xf4];
/** The JavaScript interpreter alone. */
const MODEL = { translate: false, wasmInterpreter: false };

/**
 * Where the interpreters are wrong and translated code right: `fnstenv` tags an infinity valid
 * there, and special here and on a processor. Out of the list as they are mended.
 */
const INTERPRETERS_WRONG = ['sequence 105'];

/** Runs what lies at an address to its halt. @param {any} h @param {number} at @param {number} most */
function runAt(h, at, most = 1_000_000){
    h.writeReg32('eip', at);
    h.wake();
    let ran = 0;
    while (!h.halted() && ran < most)
    {
        ran += h.runSlice(most - ran);
    }
    return ran;
}
/** @param {any} h @param {number} from @param {number} bytes */
const left = (h, from, bytes)=>({ registers: NAMES.map(name=>h.readReg32(name) >>> 0),
    x87: h.x87State(), xmm: Array.from({ length: 8 }, (_, k)=>[...h.readXmm(k)]),
    memory: Buffer.from(h.readPhysical(from, bytes)).toString('hex') });

/** Code that runs once: arithmetic, a way not taken, a call and a short loop. */
const SHORT = [0xb8, 1, 0, 0, 0, 0x85, 0xc0, 0x74, 0x03, 0x40, 0x40, 0x40, 0xe8, 0x0b, 0, 0, 0,
    0xb9, 3, 0, 0, 0, 0x49, 0x75, 0xfd, 0x31, 0xd2, 0xf4, 0xbb, 5, 0, 0, 0, 0x01, 0xd8, 0xc3];

test('a program that runs once is the translator\'s, and without the setting the interpreter\'s',
    ()=>{
        const shares = [{}, FIRST].map(cork=>{
            const h = hostOf(cork);
            h.writePhysical(0x11000, Uint8Array.from(SHORT));
            runAt(h, 0x11000);
            assert.equal(h.readReg32('eax'), 9);
            const { translatedShare, interpretedFirst } = h.corkDiagnostics();
            return { translatedShare, interpretedFirst };
        });
        assert.deepEqual(shares, [{ translatedShare: 0, interpretedFirst: undefined },
            { translatedShare: 1, interpretedFirst: {} }]);
    });

test('what the translator refuses is interpreted an instruction at a time and told by why', ()=>{
    // fld1; fstp st(0), left to the interpreter; inc eax between them and after.
    const code = [0x40, 0xd9, 0xe8, 0x40, 0xdd, 0xd8, 0x40, 0xf4];
    const h = hostOf({ ...FIRST, leaveOut: ['x87'] });
    h.writePhysical(0x11000, Uint8Array.from(code));
    runAt(h, 0x11000);
    assert.equal(h.readReg32('eax'), 3);
    const { retired, allRetired, interpretedFirst } = h.corkDiagnostics();
    assert.equal(allRetired - retired, 2, 'the two and no more');
    assert.deepEqual(Object.values(interpretedFirst), [2], JSON.stringify(interpretedFirst));
});

test('an instruction the translator has no code for is not made again at each visit', ()=>{
    // mov ecx, 5000; L: fxsave [0x20000]; dec ecx; jnz L; hlt
    const h = hostOf(FIRST);
    h.writePhysical(0x11000, Uint8Array.from([0xb9, 0x88, 0x13, 0, 0, 0x0f, 0xae, 0x05, 0, 0, 2, 0,
        0x49, 0x75, 0xf6, 0xf4]));
    runAt(h, 0x11000);
    const { modules, interpretedFirst } = h.corkDiagnostics();
    assert.deepEqual([h.readReg32('ecx'), Object.values(interpretedFirst)], [0, [5000]]);
    assert.ok(modules < 12, `${modules} modules`);
});

test('the processor\'s corpus, translated before it runs, leaves what the processor left', ()=>{
    const cases = loadX86Corpus().filter((_, index)=>index % 12 === 0);
    const h = hostOf({ ...FIRST, precise: true });
    const layout = h.stateLayout();
    const result = judgeAll(cases, 'translated', one=>{
        h.clearFault();
        h.writePhysical(CORPUS_LAYOUT.CODE_AT, one.code);
        // One page of code for every case, written far oftener than a program writes its own.
        h.cork().pages.clear(CORPUS_LAYOUT.CODE_AT >>> 12, PageFlag.VOLATILE);
        placeCase(new DataView(h.wasmMemory().buffer), layout, one);
        runAt(h, CORPUS_LAYOUT.CODE_AT, 100_000);
        const fault = h.fault();
        return { outcome: outcomeOf(new DataView(h.wasmMemory().buffer), layout, {
            fault: fault === null ? null : { vector: fault.vector, eip: fault.eip },
            halted: fault === null && h.halted() }) };
    });
    const { translatedShare, interpretedFirst, retired, allRetired } = h.corkDiagnostics();
    console.log(`${result.summary}, translated ${translatedShare}`, interpretedFirst);
    assert.equal(Object.values(interpretedFirst).reduce((sum, count)=>sum + count, 0),
        allRetired - retired, 'every instruction interpreted is told why');
    assert.deepEqual(result.failures.slice(0, 20), []);
    assert.ok(translatedShare > 0.9, `${translatedShare} translated`);
});

test('seeded programs, translated before they run, do what the interpreter does', ()=>{
    /** @type {{ name: string, place: (h: any) => number, from: number, bytes: number }[]} */
    const programs = [];
    for (let seed = 1; seed <= 60; seed++)
    {
        const { code } = branchingProgram(0x20000, wordsOf(seed), 60);
        programs.push({ name: `branching ${seed}`, from: 0x2ff000, bytes: 0x1100, place: h=>{
            h.writePhysical(0x20000, code);
            h.writeReg32('ecx', 40);
            // The outermost return lands on the end.
            h.writePhysical(0x10000, Uint8Array.from(END));
            h.writePhysical(0x300000, Uint8Array.of(0, 0, 1, 0));
            return 0x20000;
        } });
    }
    for (let seed = 1; seed <= 12; seed++)
    {
        const { code, data } = functionProgram(seed, 32, 0x100000, END);
        programs.push({ name: `functions ${seed}`, from: 0x100000 + DATA, bytes: 0x1000, place(h){
            h.writePhysical(0x100000 + CODE, Uint8Array.from(code));
            h.writePhysical(0x100000 + DATA, Uint8Array.from(data));
            return 0x100000 + CODE;
        } });
    }
    const next = random(0xf125);
    for (let k = 0; k < 300; k++)
    {
        const body = [...bodyOf(next), ...bodyOf(next), ...bodyOf(next)];
        programs.push({ name: `sequence ${k}`, from: SEQUENCE_DATA, bytes: 0x100, place(h){
            h.writePhysical(SEQUENCE_DATA, DATA_BYTES);
            Object.entries(REGISTERS).forEach(([name, value])=>h.writeReg32(name, value));
            const at = 0x200000 + k % 200 * 0x1000;
            const code = programBytes(body);
            assert.equal(code.at(-1), 0xf4);
            h.writePhysical(at, Uint8Array.from([...code.slice(0, -1), ...END]));
            return at;
        } });
    }
    let all = 0;
    let translated = 0;
    let halted = 0;
    for (const { name, place, from, bytes } of programs)
    {
        /** @param {Record<string, unknown>} cork */
        const run = cork=>{
            const h = hostOf(cork);
            h.writeReg32('esp', 0x300000);
            const ran = runAt(h, place(h), 200_000);
            return { h, is: { ran, fault: h.fault(), halted: h.halted(),
                ...left(h, from, bytes) } };
        };
        const { is: wanted } = run(MODEL);
        if (!wanted.halted)
        {
            // It goes round for ever, and a budget ends a region at a back edge alone.
            continue;
        }
        const { h, is } = run({ ...FIRST, precise: true });
        if (INTERPRETERS_WRONG.includes(name))
        {
            assert.notDeepEqual(is, wanted, `${name} is right now: take it off the list`);
            continue;
        }
        assert.deepEqual(is, wanted, name);
        const { retired, allRetired } = h.corkDiagnostics();
        all += allRetired;
        translated += retired;
        halted += Number(is.halted && is.fault === null);
    }
    assert.ok(halted > 300, `${halted} ran to their end`);
    assert.ok(translated > 0.9 * all, `${translated} of ${all} translated`);
});

test('long mode, below 4 GiB and past it, is translated before it runs', async()=>{
    const code = [0xb8, 1, 0, 0, 0, 0x85, 0xc0, 0x74, 0x03, 0x48, 0xff, 0xc0, 0x48, 0xff, 0xc0,
        0xb9, 3, 0, 0, 0, 0xff, 0xc9, 0x75, 0xfc, 0x31, 0xd2, 0xf4];
    for (const at of [0x20000, 0x140001000])
    {
        const h = hostOf(FIRST, { bits: 64, memorySize: 64 << 20, space: 2 ** 33,
            run: await createMemory({ memory: { hot: 64 << 20 } }), codeBase: 2 ** 32 });
        assert.equal(h.back(Math.floor(at / 0x10000) * 0x10000,
            Math.floor(at / 0x10000) * 0x10000 + 0x10000), true);
        h.writePhysical(at, Uint8Array.from(code));
        h.writeReg64('rip', BigInt(at));
        h.wake();
        for (let k = 0; k < 100 && !h.halted(); k++)
        {
            h.runSlice(1000);
        }
        assert.deepEqual([h.halted(), h.readReg64('rax'), h.interpretedSteps?.() ?? 0],
            [true, 3n, 0], at.toString(16));
    }
});
