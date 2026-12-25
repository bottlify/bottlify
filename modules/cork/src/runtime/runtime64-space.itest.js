/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of a space past 4 GiB (`spaceLayout`): long-mode code translated over
 * an 8 GiB space, every access through its frame table, runs the hardware corpus
 * as the long-mode interpreter does over the same space -- with the data the
 * cases read and write, and the registers pointing into it, past 4 GiB, where
 * every access takes its frame by its whole address; and with the
 * code there too, in the code block from 4 GiB (`codeBase`), as a 64-bit image
 * without relocations is at 0x140000000: return addresses, indirect targets,
 * switches and RIP-relative operands the block's.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    CALLS, CORPUS, FAR_SWITCH, HOISTED_SWITCHES, MASKED_SWITCHES, SWITCHES, compare,
    flagsLeftUndefined, load, machine, nested, pool, program, run,
} from '../testing/long-machine.js';

// 8 and 64 GiB: a space's code differs by its bits alone. In a memory64 (Cellar's 8-byte
// entries) everything of the machine lies past 4 GiB of the memory too.
for (const memory64 of [false, true])
{
    for (const [space, high] of /** @type {const} */ ([[2 ** 33, 0], [2 ** 33, 2 ** 32],
        [2 ** 36, 2 ** 36 - 2 ** 32]]))
    {
        test(`a ${space / 2 ** 30} GiB space${memory64 ? ' in a memory64' : ''}, the data`
            + ` ${high / 2 ** 30} GiB past its place: translated as interpreted`, ()=>{
            const { failures, exits, stats } = compare(CORPUS.cases,
                { budget: 7, space, high, memory64 });
            assert.deepEqual(failures.slice(0, 20), [], `${failures.length} differences`);
            assert.ok(exits > CORPUS.cases.length * 0.9, `${exits} cases ran to their exit`);
            assert.ok(stats.translated > stats.interpreted * 4, JSON.stringify(stats));
        });
    }
}

test('the interpreter over a memory64 answers every case as over a memory32', ()=>{
    const placed = { space: 2 ** 33, high: 2 ** 32, codeHigh: 2 ** 32 };
    const narrow = machine(placed);
    const wide = machine({ ...placed, memory64: true });
    const differing = CORPUS.cases.filter((/** @type {any} */ one)=>{
        load(narrow, one);
        load(wide, one);
        return JSON.stringify(run(narrow, false)) !== JSON.stringify(run(wide, false));
    }).map((/** @type {any} */ one)=>one.text);
    assert.deepEqual(differing.slice(0, 20), [], `${differing.length} differences`);
});

test('code past 4 GiB in a memory64, the tier in wasm taking what no region holds: the corpus'
    + ' translated as interpreted', ()=>{
    const { failures, exits, stats } = compare(CORPUS.cases, { budget: 7, space: 2 ** 33,
        high: 2 ** 32, codeHigh: 2 ** 32, memory64: true, tiered: true });
    assert.deepEqual(failures.slice(0, 20), [], `${failures.length} differences`);
    assert.ok(exits > CORPUS.cases.length * 0.9, `${exits} cases ran to their exit`);
    assert.ok(stats.tiered > 0, JSON.stringify(stats));
});

for (const placed of [{ high: 0 }, { high: 2 ** 32 }, { high: 2 ** 32, codeHigh: 2 ** 32 },
    { high: 2 ** 32, codeHigh: 2 ** 32, memory64: true }])
{
    test('outside precise, as a program runs - reads untested, the stack loose - the corpus\'s'
        + ' cases that run to their end run over the space as interpreted'
        + ` (${JSON.stringify(placed)})`, ()=>{
        // As long mode's own gate has it (runtime64.itest.js): a read left untested reads
        // RAM where the interpreter faults, so the cases it faults on are another answer by
        // design, and the flags a case leaves undefined the emitter's to leave as it will.
        const interpreter = machine({ space: 2 ** 33, ...placed });
        const clean = CORPUS.cases.flatMap((/** @type {any} */ one)=>{
            load(interpreter, one);
            const undefinedFlags = flagsLeftUndefined(interpreter.state, interpreter.byte);
            load(interpreter, one);
            return undefinedFlags !== null && run(interpreter, false).fault === 'exit'
                ? [{ ...one, undefinedFlags }] : [];
        });
        assert.ok(clean.length > CORPUS.cases.length * 0.8, `${clean.length} cases`);
        const { failures, exits, stats } = compare(clean, { budget: 7, space: 2 ** 33,
            config: { precise: false }, ...placed });
        assert.deepEqual(failures.slice(0, 20), [],
            `${JSON.stringify(placed)}: ${failures.length} differences`);
        assert.equal(exits, clean.length);
        assert.ok(stats.translated > stats.interpreted * 4, JSON.stringify(stats));
    });
}

/** The placement of a 64-bit image at 0x140000000: code and data in the block from 4 GiB. */
const PAST = { space: 2 ** 33, high: 2 ** 32, codeHigh: 2 ** 32 };

test('code past 4 GiB: the corpus translated as interpreted', ()=>{
    const { failures, exits, stats } = compare(CORPUS.cases, { budget: 7, ...PAST });
    assert.deepEqual(failures.slice(0, 20), [], `${failures.length} differences`);
    assert.ok(exits > CORPUS.cases.length * 0.9, `${exits} cases ran to their exit`);
    assert.ok(stats.translated > stats.interpreted * 4, JSON.stringify(stats));
});

test('code past 4 GiB: calls, returns and switches as interpreted', ()=>{
    /** @param {any} one @param {number} i @param {string} name @param {string} code */
    const variant = (one, i, name, code)=>{
        const regs = [...one.regs];
        regs[10] = i % 2 === 0 ? '0' : '1';
        return { ...one, text: `${name} ${i}`, code, regs };
    };
    const cases = [...Object.entries(CALLS), ['switches', SWITCHES],
        ['hoisted', HOISTED_SWITCHES], ['masked', MASKED_SWITCHES], ['far', FAR_SWITCH]]
        .flatMap(([name, code])=>CORPUS.cases.slice(0, 4)
            .map((/** @type {any} */ one, /** @type {number} */ i)=>variant(one, i, name, code)));
    for (const budget of [7, 100000])
    {
        const { failures, stats } = compare(cases, { budget, ...PAST });
        assert.deepEqual(failures.slice(0, 20), [], `budget ${budget}`);
        assert.ok(stats.translated > stats.interpreted, JSON.stringify(stats));
    }
});

for (const [where, placed] of /** @type {[string, object][]} */ ([['past 4 GiB', PAST],
    ['below 4 GiB', { ...PAST, codeHigh: 0 }]]))
{
    for (const [text, bytes] of [['ret', 'c3'], ['ret 0', 'c20000']])
    {
        test(`code ${where}: a region that is one \`${text}\`, an empty method's or where a call`
            + ' the host made waits and goes on, is entered', ()=>{
            // lea rax, [rip + n]; push rax; movaps xmm0, xmm0; ret, to the end. The move is left
            // to the interpreter, so that the `ret` is where translated code goes on.
            const cases = Array.from({ length: 6 }, ()=>({ ...CORPUS.cases[0], text,
                code: `488d050${4 + bytes.length / 2}000000500f28c0${bytes}` }));
            const { failures, exits, stats } = compare(cases, { budget: 100, ...placed,
                config: { leaveOut: ['sse'] } });
            assert.deepEqual(failures, []);
            assert.equal(exits, cases.length);
            // Each move, and one start as it is first met.
            assert.equal(stats.interpreted, cases.length + 1, JSON.stringify(stats));
        });
    }
}

test('code past 4 GiB: seeded programs and loops as interpreted', ()=>{
    const instructions = pool();
    const straight = Array.from({ length: 200 },
        (_, i)=>program(instructions, 0x7eed + i, 20 + i % 60));
    const loops = Array.from({ length: 150 }, (_, i)=>nested(instructions, 0x2005 + i));
    // Over whole frames, and over frames with a page closed as the host keeps them: a miss
    // of such a frame leaves the region with a vector of its own, never a far exit's RIP.
    for (const framesClosed of [false, true])
    {
        for (const [cases, budget] of /** @type {const} */ ([[straight, 7], [loops, 1000]]))
        {
            const { failures, stats } = compare(cases, { budget, framesClosed, ...PAST });
            assert.deepEqual(failures.slice(0, 20), [],
                `frames closed ${framesClosed}: ${failures.length} differences`);
            assert.ok(stats.translated > stats.interpreted, JSON.stringify(stats));
        }
    }
});

for (const placed of [{ high: 2 ** 32 }, { high: 2 ** 32, codeHigh: 2 ** 32 }])
{
    test('the interpreter tier in wasm runs translated code\'s misses in place over the space,'
        + ` as interpreted (${JSON.stringify(placed)})`, ()=>{
        // As long mode's own gate has it (runtime64.itest.js): every start hot at once and
        // formed where it is first met, so a miss is a target the runtime has not formed
        // yet, which the tier takes from inside the region - its bytes the space's frames.
        const cases = [...CORPUS.cases,
            ...Object.values(CALLS).flatMap(code=>CORPUS.cases.slice(0, 2)
                .map((/** @type {any} */ one)=>({ ...one, text: 'calls', code })))];
        for (const budget of [7, 100000])
        {
            const { failures, stats } = compare(cases, { budget, tiered: true, space: 2 ** 33,
                ...placed });
            assert.deepEqual(failures.slice(0, 20), [],
                `${JSON.stringify(placed)}, budget ${budget}`);
            assert.ok(stats.tiered > cases.length / 2, JSON.stringify(stats));
        }
    });
}

test('a store through a pointer past 4 GiB, then the stack below it: each access takes its own'
    + ' address\'s high half', ()=>{
    // The stack in the code's area, below 4 GiB; rdi in the data's, 4 GiB past its place.
    const regs = [...CORPUS.cases[0].regs];
    regs[4] = (CORPUS.codeAt + CORPUS.codeSize - 0x200).toString(16);
    regs[7] = (CORPUS.dataAt + 0x400).toString(16);
    // lea r8, [rip+exit]; mov [rsp], r8; mov [rsp+0x20], rdi; mov rdx, [rsp+0x20];
    // mov [rdx], eax; then ret - or push rax; mov [rdx], eax; pop rcx; ret.
    // Or a read through it: mov ecx, [rdx]; mov [rsp+8], ecx; ret.
    const cases = [
        '4c8d05110000004c89042448897c2420488b5424208902c3',
        '4c8d05150000004c89042448897c2420488b542420890250890259c3',
        '4c8d05150000004c89042448897c2420488b5424208b0a894c2408c3',
    ].map((code, i)=>({ ...CORPUS.cases[0], text: `high store, stack ${i}`, code, regs }));
    for (const config of [{}, { precise: false, looseStacks: true }])
    {
        for (const budget of [7, 100000])
        {
            const { failures, exits } = compare(cases, { budget, config, space: 2 ** 33,
                high: 2 ** 32 });
            assert.deepEqual(failures, [], `${JSON.stringify(config)}, budget ${budget}`);
            assert.equal(exits, cases.length);
        }
    }
});

test('a store through a pointer past 4 GiB, then a byte copy loop below 4 GiB run whole: the copy'
    + ' takes the frames of its own addresses', ()=>{
    /** `mov r64, imm64`. @param {number} register @param {number} value */
    const move = (register, value)=>{
        const bytes = Buffer.alloc(10);
        bytes[0] = 0x48 | (register >= 8 ? 1 : 0);
        bytes[1] = 0xb8 + (register & 7);
        bytes.writeBigUInt64LE(BigInt(value), 2);
        return bytes.toString('hex');
    };
    // mov [r9], eax, r9 in the data's area 4 GiB past its place; then gcc's memcpy loop
    // (movzx ecx, byte [rsi+rdx]; mov [rax+rdx], cl; mov rcx, rdx; add rdx, 1;
    // cmp rcx, rdi; jne) of 64 bytes from the code itself to the code area's end.
    const code = move(9, CORPUS.dataAt + 2 ** 32 + 0x400) + '418901' + move(6, CORPUS.codeAt)
        + move(0, CORPUS.codeAt + CORPUS.codeSize - 0x300) + move(2, 0) + move(7, 63)
        + '0fb60c16880c104889d14883c2014839f975ed';
    const cases = [{ ...CORPUS.cases[0], text: 'high store, low copy', code }];
    for (const config of [{}, { precise: false, looseStacks: true }])
    {
        for (const budget of [7, 100000])
        {
            const { failures, exits } = compare(cases, { budget, config, space: 2 ** 33,
                high: 2 ** 32 });
            assert.deepEqual(failures, [], `${JSON.stringify(config)}, budget ${budget}`);
            assert.equal(exits, cases.length);
        }
    }
});

test('string instructions and a pop into memory, their data past 4 GiB, as interpreted',
    ()=>{
    // movsq; movsb; stosd; lodsw; cmpsb; scasb - then mov ecx, 5; rep movsb; and
    // push rax; pop [rdi]: two pointers a step, each past 4 GiB.
        const cases = ['48a5a4ab66ada6ae', 'b905000000f3a4', '508f07']
            .map((code, i)=>({ ...CORPUS.cases[0], text: `strings past 4 GiB ${i}`, code }));
        for (const config of [{ precise: false }, {}])
        {
            for (const budget of [7, 100000])
            {
                const { failures, exits } = compare(cases, { budget, config, space: 2 ** 33,
                    high: 2 ** 32 });
                assert.deepEqual(failures, [], `${JSON.stringify(config)}, budget ${budget}`);
                assert.equal(exits, cases.length);
            }
        }
    });

test('a stack across a 4 GiB line of the space: each push and pop at its whole address',
    ()=>{
        // The data area from a page below 4 GiB to a page past it, the stack pointer
        // eight bytes past the line: the second push lands below it, where rsp's own
        // high half with the low half less eight is 4 GiB further on.
        const high = 2 ** 32 - CORPUS.dataAt - 0x1000;
        const regs = [...CORPUS.cases[0].regs];
        regs[4] = (CORPUS.dataAt + 0x1008).toString(16);
        // push rax; push rbx; pop rcx; pop rdx - then with a read below the line between,
        // mov eax, [rsp-0xc], one across it, mov eax, [rsp-0xa], and a push of the
        // quadword at rsp, push [rsp]; pop r10.
        const cases = ['5053595a', '50538b4424f4595a', '50538b4424f6595a', '5053ff3424415a595a']
            .map((code, i)=>({ ...CORPUS.cases[0], text: `stack across the line ${i}`, code,
                regs }));
        for (const config of [{ precise: false }, { precise: false, looseStacks: false }, {}])
        {
            for (const budget of [7, 100000])
            {
                const { failures, exits } = compare(cases, { budget, config, space: 2 ** 33,
                    high });
                assert.deepEqual(failures, [], `${JSON.stringify(config)}, budget ${budget}`);
                assert.equal(exits, cases.length);
            }
        }
    });

/**
 * Code in the image's block calling code it wrote below 4 GiB, which calls back:
 * `call rdx`, `ret`, `jmp [rsp+8]` and `call r9` across the line, then a byte of the low
 * routine rewritten after it ran translated, on a page of its own (GNU as):
 *
 *         copy routine..routine_end to [rbx+0x1000]; lea rdx, [rbx+0x1000]
 *     1:  call rdx; add [rbx], rax; inc esi; cmp esi, 40; jb 1b
 *         mov byte [rbx+0x1001], 9; call rdx; add [rbx+8], rax
 *         lea rax, [rip+fresh]; mov [rbx+0x40], rax; jmp [rbx+0x40]   (no entry yet: the tier's,
 *  fresh: call rdx; add [rbx+32], rax          from translated code, stops below 4 GiB)
 *         lea r9, [rip+back]; lea rdx, [rbx+0x1008]; xor esi, esi
 *     2:  call rdx; add [rbx+16], rax; inc esi; cmp esi, 30; jb 2b
 *         push routine3; push after; jmp [rsp+8]
 *  after: add rsp, 8; add [rbx+24], rax; jmp done
 *   back: mov eax, 100; add eax, esi; ret
 * routine: mov eax, 3; add eax, esi; ret     routine2: call r9; add eax, 5; ret
 * routine3: mov eax, 77; ret
 */
const CROSS = '31f6488dbb001000004c8d058b000000b915000000418a00880749ffc048ffc7ffc975f1488d93001000'
    + '00ffd2480103ffc683fe2872f4c6830110000009ffd248014308488d050700000048894340ff6340ffd2'
    + '480143204c8d0d34000000488d930810000031f6ffd248014310ffc683fe1e72f3488d930f1000005248'
    + '8d050500000050ff6424084883c40848014318eb1db86400000001f0c3b80300000001f0c341ffd183c0'
    + '05c3b84d000000c3';

test('code past 4 GiB and code below it, each block translated by its own runtime: calls,'
    + ' returns and jumps across, and a rewrite of the low code, as interpreted', ()=>{
    const cases = CORPUS.cases.slice(0, 6).map((/** @type {any} */ one, /** @type {number} */ i)=>
        ({ ...one, text: `across ${i}`, code: CROSS }));
    // The tier run cold too (`tierHot`): from a miss of translated code in one block it
    // runs on into the other, and stops at an entry there, which is the other's runtime's.
    for (const [tiered, tierHot] of /** @type {const} */ ([[false, 1], [true, 1], [true, 255]]))
    {
        for (const budget of [7, 100000])
        {
            const { failures, exits, stats } = compare(cases, { budget, tiered, tierHot,
                space: 2 ** 33, codeHigh: 2 ** 32, lowBlock: true });
            assert.deepEqual(failures.slice(0, 20), [],
                `tiered ${tiered} (${tierHot}), budget ${budget}`);
            assert.equal(exits, cases.length);
            // The routines below 4 GiB ran translated, not stepped one by one.
            assert.ok(stats.translated > stats.interpreted * 4, JSON.stringify(stats));
        }
    }
});
