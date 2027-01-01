/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Three short ways of the emitter at their edges, beside the interpreter. A hoisted loop with a
 * turn or two left, which runs with each access tested (`shortRun`): a closed page met at every
 * one of its turns, a page's end inside each, at both widths. A budget charged once for a loop's
 * blocks run in a row (`planCounts`): the executor still gives way within a turn of the loop, when
 * the budget is spent and when another asks, whatever block it came in by, and the clock is told
 * every instruction before it. A shift by `cl` whose flags a block further on reads, or only one
 * of the two that follow.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMachine } from '../machine.js';
import { CORPUS, compare } from '../testing/long-machine.js';
import { createTestMachine } from '../testing/machine.js';
import { PageFlag } from '../runtime/pages.js';
import { Exit } from './module.js';

const CODE = 0x401000;
const DATA = 0x500000;
/** A closed page, open ones either side of it. */
const SHUT = 0x510000;
const PAGE = 0x1000;
const STACK = 0xf00000;
const REGISTERS = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi', 'eip'];
const MOST_TURNS = 5;
/** A loop of no more instructions is written two turns a wasm turn (`PAIRED_MAX`), and looks at
 * the budget and at who asks every other one. */
const PAIRED = 32;

/** @param {number} value */
const le = value=>[value & 0xff, value >> 8 & 0xff, value >> 16 & 0xff, value >>> 24];

/** @param {number} seed */
function random(seed){
    let state = seed >>> 0;
    /** @param {number} n */
    return n=>{
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        return (state >>> 8) % n;
    };
}

/** @param {number[]} code @param {Record<string, unknown>} config */
async function runProgram(code, config){
    const m = await createMachine({ ramSize: 16 << 20, config: { hotThreshold: 1, ...config } });
    try
    {
        m.load(CODE, code);
        m.runtime.pages.markRange(SHUT, PAGE, PageFlag.INACCESSIBLE);
        m.setReg('esp', STACK);
        m.setReg('eip', CODE);
        const stop = await m.run({ maxInstructions: 1_000_000 });
        return { reason: stop.reason, vector: stop.vector, retired: stop.retired,
            registers: REGISTERS.map(name=>m.reg(name)), data: [...m.read(DATA, 0x100)],
            below: [...m.read(SHUT - 0x80, 0x80)], above: [...m.read(SHUT + PAGE, 0x80)],
            flags: stop.reason === 'halt' ? m.reg('eflags') & 0x8d5 : 0,
            translated: stop.translated };
    }
    finally
    {
        m.dispose();
    }
}

test('a closed page met at any of a short loop\'s turns faults there, at 32 bits', async()=>{
    let faults = 0;
    let translated = 0;
    for (const stride of [1, 3, -3, 4])
    {
        for (let turns = 1; turns <= MOST_TURNS; turns++)
        {
            // The page's end before the first turn, inside each and past the last.
            for (let at = 0; at <= turns; at++)
            {
                for (const into of stride === 4 ? [0, 2] : [0])
                {
                    const edge = stride > 0 ? SHUT : SHUT + PAGE - 1;
                    const start = edge - at * stride + into;
                    const store = stride === 4 ? [0x89, 0x07] : [0x88, 0x07]; // mov [edi], eax / al
                    // mov ebp, 8; 1: mov edi, far; mov ecx, 2: the loop made by its turns there;
                    // the last time round, mov edi, start; mov ecx, turns.
                    const loop = [...store, 0x83, 0xc7, stride & 0xff, 0x49]; // add edi, n; dec ecx
                    loop.push(0x75, -(loop.length + 2) & 0xff); // jnz
                    const code = [0xb8, ...le(0x5a6b7c8d), 0xbd, ...le(8)];
                    const outer = code.length;
                    code.push(0xbf, ...le(DATA + 0x80), 0xb9, ...le(2), // mov edi; mov ecx
                        0x83, 0xfd, 1, 0x75, 10, // cmp ebp, 1; jne over
                        0xbf, ...le(start), 0xb9, ...le(turns), ...loop);
                    code.push(0x4d, 0x0f, 0x85, ...le(outer - (code.length + 7)), 0xf4);
                    const model = await runProgram(code, { translate: false });
                    const ran = await runProgram(code, {});
                    assert.deepEqual({ ...ran, translated: 0 }, model,
                        `stride ${stride}, ${turns} turns, the edge at ${at}, ${into} in`);
                    faults += model.reason === 'fault' ? 1 : 0;
                    translated += ran.translated > 0 ? 1 : 0;
                }
            }
        }
    }
    assert.ok(faults > 50, `${faults} met the page`);
    assert.ok(translated > 50, `${translated} ran translated`);
});

test('a closed page met at any of a short loop\'s turns faults there, at 64 bits', ()=>{
    const end = CORPUS.dataAt + CORPUS.dataSize;
    /** By the loop: mov [rdi], eax; add rdi, n; then what ends it, and a jne back. */
    const endings = {
        count: '83e901', // sub ecx, 1
        pointer: '4839f7', // cmp rdi, rsi
    };
    const cases = [];
    for (const [how, ending] of Object.entries(endings))
    {
        for (const stride of [4, 12, -4])
        {
            for (let turns = 1; turns <= MOST_TURNS; turns++)
            {
                for (let at = 0; at <= turns; at++)
                {
                    for (const edge of stride > 0 ? [end, CORPUS.dataAt + PAGE]
                        : [CORPUS.dataAt - 4, CORPUS.dataAt + PAGE - 4])
                    {
                        for (const into of [0, 2])
                        {
                            const start = edge - at * stride + into;
                            const step = (stride & 0xff).toString(16).padStart(2, '0');
                            const body = `89074883c7${step}${ending}`;
                            const back = (-(body.length / 2 + 2) & 0xff).toString(16);
                            const one = CORPUS.cases[0];
                            const regs = [...one.regs];
                            regs[1] = turns.toString(16);
                            regs[6] = (start + turns * stride).toString(16);
                            regs[7] = start.toString(16);
                            cases.push({ ...one, regs, code: `${body}75${back}`,
                                text: `${how} ${stride}, ${turns} turns from ${regs[7]}` });
                        }
                    }
                }
            }
        }
    }
    for (const options of [{}, { space: 2 ** 33 }, { space: 2 ** 33,
        inRun: /** @type {const} */ ('whole'), config: { precise: false } }])
    {
        const { failures, exits, stats } = compare(cases, { budget: 1000, ...options });
        assert.deepEqual(failures.slice(0, 5), [], JSON.stringify(options));
        assert.ok(exits > 100 && exits < cases.length - 100, `${exits} of ${cases.length} ended`);
        assert.ok(stats.translated > cases.length, `${stats.translated} ran translated`);
    }
});

/**
 * A loop of blocks that part and join, `diamonds` of them, so of a few blocks or of more than a
 * wasm loop holds; `turn`, the most it may run past its budget: a turn has all its blocks at most.
 *
 * @param {(n: number) => number} pick @param {number} diamonds @param {number} turns
 */
function parting(pick, diamonds, turns){
    const plain = ()=>Array.from({ length: 1 + pick(4) }, ()=>
        [[0x01, 0xd0], [0x31, 0xc2], [0x40], [0x8d, 0x52, pick(99)]][pick(4)]);
    /** @type {number[]} */
    const code = [0xb9, ...le(turns)]; // mov ecx, turns
    const head = code.length;
    const starts = [CODE, CODE + head];
    let count = 2;
    for (let k = 0; k < diamonds; k++)
    {
        const first = plain(), then = plain(), other = plain();
        code.push(...first.flat(), 0xa8, 1 << pick(8), 0x74, then.flat().length + 2); // test al; jz
        starts.push(CODE + code.length);
        code.push(...then.flat(), 0xeb, other.flat().length); // jmp past the other
        starts.push(CODE + code.length);
        code.push(...other.flat());
        starts.push(CODE + code.length);
        count += first.length + then.length + other.length + 3;
    }
    code.push(0x49, 0x0f, 0x85, ...le(head - (code.length + 7)), 0xf4); // dec ecx; jnz head; hlt
    // Past the head's `mov`, which no turn has again.
    return { code, starts, turn: count <= PAIRED ? 2 * count : count + 1 };
}

test('a loop that charges its blocks at once gives way within a turn, spent or asked', ()=>{
    for (const processors of [1, 2])
    {
        for (let seed = 1; seed <= 12; seed++)
        {
            const pick = random(seed * 6007);
            const { code, starts, turn } = parting(pick, seed % 2 ? 2 + pick(4) : 14, 300);
            const m = createTestMachine({ processors, precise: false });
            m.write(CODE, code);
            m.setReg('esp', 0x80000);
            const word = new DataView(m.memory.buffer);
            const stop = /** @type {number} */ (m.layout.interrupt);
            /** Every register but the stack's. @param {number} by */
            const set = by=>['eax', 'ecx', 'edx'].forEach((name, i)=>
                m.setReg(name, name === 'ecx' ? 300 : Math.imul(by + i, 0x9e3779b1)));
            set(seed);
            const unit = m.translate(CODE, { copies: true });
            const all = unit.run(CODE);
            assert.equal(all.kind, Exit.HALT);
            const whole = { retired: m.counter(), left: ['eax', 'ecx', 'edx'].map(m.reg) };
            // In pieces: each ends no sooner than its budget and no later than a turn past it.
            for (const budget of [1, 7, 50, 333])
            {
                set(seed);
                let at = CODE;
                let before = m.counter();
                const began = before;
                for (let pieces = 0; ; pieces++)
                {
                    assert.ok(pieces < 1e5, 'it goes on');
                    const { kind } = unit.run(at, budget);
                    const ran = m.counter() - before >>> 0;
                    before = m.counter();
                    if (kind === Exit.HALT)
                    {
                        break;
                    }
                    assert.equal(kind, Exit.BUDGET);
                    assert.ok(ran >= budget && ran <= budget + turn,
                        `seed ${seed}: ${ran} instructions of ${budget}, a turn ${turn}`);
                    at = m.eip();
                }
                assert.equal(m.counter() - began >>> 0, whole.retired, `in pieces of ${budget}`);
                assert.deepEqual(['eax', 'ecx', 'edx'].map(m.reg), whole.left);
            }
            if (processors === 1)
            {
                assert.equal(stop, undefined);
                continue;
            }
            // Asked by another: from whatever block it is entered, it leaves within a turn.
            for (const start of starts)
            {
                set(seed);
                word.setInt32(stop, 0x7fffffff, true);
                const before = m.counter();
                const { kind } = unit.run(start);
                const ran = m.counter() - before >>> 0;
                word.setInt32(stop, 0, true);
                assert.equal(kind, Exit.BUDGET, `seed ${seed}, from ${start.toString(16)}`);
                assert.ok(ran <= turn, `seed ${seed}: ${ran} instructions, a turn ${turn}`);
            }
        }
    }
});

test('the clock is told what ran to the instruction, in the middle of a charged path too', ()=>{
    for (let seed = 1; seed <= 20; seed++)
    {
        const pick = random(seed * 8761);
        /** Every instruction of a turn runs, its blocks one after another: what each is. */
        const turn = [];
        for (let k = 0; k < 24; k++)
        {
            turn.push(...[[[0x0f, 0x31]], [[0xeb, 0]], [[0x85, 0xdb], [0x74, 0]], [[0x43]],
                [[0x01, 0xfb], [0x89, 0xfe]]][pick(5)]); // rdtsc; jmp; test, jz; inc; add, mov
        }
        turn.push([0x0f, 0x31], [0x49]); // rdtsc; dec ecx
        const length = turn.flat().length;
        const looped = seed % 2 === 0;
        const code = [...turn.flat(), ...looped ? [0x0f, 0x85, ...le(-(length + 6))] : [], 0xf4];
        const budget = 100_000;
        /** @type {number[]} */
        const told = [];
        const m = createTestMachine({ precise: false, rdtsc: left=>{
            told.push(budget - left);
            return told.length;
        } });
        m.write(CODE, code);
        m.setReg('esp', 0x80000);
        const unit = m.translate(CODE, {});
        const turns = looped ? 3 : 1;
        for (const { start } of unit.region.blocks)
        {
            told.length = 0;
            m.setReg('ecx', turns);
            // A block's copy may leave for its loop's head: on from there, by what is left.
            const began = m.counter();
            let kind = -1;
            for (let at = start; kind !== Exit.HALT; at = m.eip())
            {
                ({ kind } = unit.run(at, budget - (m.counter() - began >>> 0)));
                assert.ok(kind === Exit.HALT || kind === Exit.UNTRANSLATED);
            }
            const expected = [];
            let count = 0;
            let skipped = CODE;
            for (let k = 0; k < turns; k++)
            {
                for (const one of turn)
                {
                    const reached = k > 0 || skipped >= start;
                    skipped += one.length;
                    count += reached ? 1 : 0;
                    reached && one[0] === 0x0f && expected.push(count);
                }
                count += looped ? 1 : 0;
            }
            start < CODE + length && assert.deepEqual(told, expected,
                `seed ${seed}, from ${(start - CODE).toString(16)}`);
        }
    }
});

test('the clock is told what ran in a loop hoisted for its stores, two turns written as one', ()=>{
    /** @type {number[]} */
    const told = [];
    const m = createTestMachine({ precise: false, rdtsc: left=>{
        told.push(1_000_000 - left);
        return 0;
    } });
    // L: mov [edi], ebx; rdtsc; add edi, 4; dec ecx; jnz L; hlt
    m.write(CODE, [0x89, 0x1f, 0x0f, 0x31, 0x83, 0xc7, 4, 0x49, 0x75, 0xf6, 0xf4]);
    const unit = m.translate(CODE, {});
    for (const turns of [1, 2, 3, 40])
    {
        told.length = 0;
        m.setReg('ecx', turns);
        m.setReg('edi', 0x20000);
        assert.equal(unit.run(CODE).kind, Exit.HALT);
        assert.deepEqual(told, Array.from({ length: turns }, (_, k)=>5 * k + 2));
    }
});

test('a shift by cl whose flags another block reads keeps them', async()=>{
    let translated = 0;
    for (let seed = 1; seed <= 80; seed++)
    {
        const pick = random(seed * 9311);
        // mov ebp, 48; mov eax, a; mov edx, b; mov ecx, c; xor esi, esi
        const code = [0xbd, ...le(48), 0xb8, ...le(pick(1 << 30) * 3), 0xba, ...le(pick(1 << 30)),
            0xb9, ...le(pick(1 << 30)), 0x31, 0xf6];
        const outer = code.length;
        const shift = [pick(3) ? 0xd3 : 0xd2, [0xe0, 0xe8, 0xf8][pick(3)] | [0, 2][pick(2)]];
        const before = [[0x01, 0xd0], [0x29, 0xd0], [0x85, 0xc0], [0x39, 0xd0]][pick(4)];
        const reads = [0x72, 0x73, 0x74, 0x75, 0x78, 0x7a, 0x70, 0x7c, 0x77][pick(9)];
        code.push(...before, ...shift); // the flags a count of zero keeps; the shift
        const way = pick(3);
        if (way === 0)
        {
            code.push(0xeb, 0); // jmp: read in the next block
        }
        else
        {
            // The last turn, which a jecxz tells with no flag, writes the flags before they are
            // read; or reads them by another way in.
            // mov ebx, ecx; lea ecx, [ebp-1]
            code.push(0x89, 0xcb, 0x8d, 0x0c, 0x2d, ...le(0xffffffff));
            code.push(0xe3, 4, 0x89, 0xd9, 0xeb, way === 1 ? 4 : 2); // jecxz A; mov ecx, ebx; jmp B
            code.push(0x89, 0xd9, 0x85, 0xd2); // A: mov ecx, ebx; test edx, edx; B:
        }
        code.push(reads, 1, 0x46); // jcc over; inc esi
        code.push(0x8d, 0x34, 0x76); // lea esi, [esi+esi*2]
        code.push(0x0f, 0x92, 0xc3); // setc bl
        code.push(0x01, 0xc6, 0x81, 0xc1, ...le(0x01000193)); // add esi, eax; add ecx, n
        code.push(0x69, 0xc0, ...le(0x343fd), 0x69, 0xd2, ...le(0x269ec3), 0x42); // imul; imul; inc
        code.push(0x4d, 0x0f, 0x85, ...le(outer - (code.length + 7)), 0xf4); // dec ebp; jnz; hlt
        const model = await runProgram(code, { translate: false });
        assert.equal(model.reason, 'halt', `seed ${seed}`);
        const ran = await runProgram(code, {});
        assert.deepEqual({ ...ran, translated: 0 }, model, `seed ${seed}`);
        translated += ran.translated > model.retired / 2 ? 1 : 0;
    }
    assert.ok(translated > 60, `${translated} ran mostly translated`);
});
