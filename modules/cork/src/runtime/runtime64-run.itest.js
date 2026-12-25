/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Long mode as a 64-bit game runs it: a space past 4 GiB whose memory lies in one run, the
 * regions flat over it with no frame table read - the corpus and seeded stack programs, while a
 * page of the run may be away (reads and stacks tested) and once none is.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CORPUS, compare, flagsLeftUndefined, load, machine, pool, run, stacked }
    from '../testing/long-machine.js';

const SPACE = 2 ** 33;

/** Of `cases` those that run to their end, each with the flags it leaves undefined: outside
 * `precise` a read left untested and such a flag are another answer by design.
 * @param {any[]} cases */
function clean(cases){
    const interpreter = machine();
    return cases.flatMap(one=>{
        load(interpreter, one);
        const undefinedFlags = flagsLeftUndefined(interpreter.state, interpreter.byte);
        load(interpreter, one);
        return undefinedFlags !== null && run(interpreter, false).fault === 'exit'
            ? [{ ...one, undefinedFlags }] : [];
    });
}

test('flat over a run that may have holes, the corpus runs as interpreted, faults too', ()=>{
    const { failures, exits, stats } = compare(CORPUS.cases, { space: SPACE, inRun: 'holed' });
    assert.deepEqual(failures.slice(0, 20), [], `${failures.length} differences`);
    assert.ok(exits > CORPUS.cases.length * 0.9 && exits < CORPUS.cases.length, `${exits} ended`);
    assert.ok(stats.translated > stats.interpreted * 4, JSON.stringify(stats));
});

test('flat over a whole run, reads untested and the stack loose, the corpus\'s cases that run to'
    + ' their end run as interpreted', ()=>{
    const cases = clean(CORPUS.cases);
    assert.ok(cases.length > CORPUS.cases.length * 0.8, `${cases.length} cases`);
    const { failures, exits, stats } = compare(cases, { space: SPACE, inRun: 'whole',
        config: { precise: false } });
    assert.deepEqual(failures.slice(0, 20), [], `${failures.length} differences`);
    assert.equal(exits, cases.length);
    assert.ok(stats.translated > stats.interpreted * 4, JSON.stringify(stats));
});

test('flat over a whole run, seeded stack traffic runs loose as interpreted', ()=>{
    const instructions = pool();
    const cases = clean(Array.from({ length: 600 }, (_, i)=>stacked(instructions, 0x57ac + i,
        10 + i % 50)));
    assert.ok(cases.length > 450, `${cases.length} programs`);
    for (const budget of [7, 100000])
    {
        const { failures, exits, stats } = compare(cases, { budget, space: SPACE,
            inRun: 'whole', config: { precise: false } });
        assert.deepEqual(failures.slice(0, 20), [], `${failures.length} differences`);
        assert.equal(exits, cases.length);
        assert.ok(stats.translated > stats.interpreted * 4, JSON.stringify(stats));
    }
});

test('flat over a whole run, an access past either end of it faults as interpreted', ()=>{
    const end = CORPUS.codeAt + 0x100000;
    // mov rax, [rbx]; mov eax, [rbx]; movzx eax, byte [rbx]; movdqu xmm0, [rbx];
    // add rax, [rbx]; push [rbx]; mov [rbx], rax; add [rbx], rax; mov byte [rbx], al
    const cases = ['488b03', '8b03', '0fb603', 'f30f6f03', '480303', 'ff33', '488903', '480103',
        '8803'].flatMap(code=>[0x10, 0xffff, end, end + 0x7000, 2 ** 31, 2 ** 32 - 4, 2 ** 32,
        2 ** 32 + CORPUS.dataAt, 2 ** 33 - 1, 2 ** 33 + CORPUS.dataAt].map(rbx=>{
        const regs = [...CORPUS.cases[0].regs];
        regs[3] = rbx.toString(16);
        return { ...CORPUS.cases[0], text: `${code} at ${rbx.toString(16)}`, code, regs };
    }));
    const { failures, exits } = compare(cases, { space: SPACE, inRun: 'whole',
        config: { precise: false } });
    assert.deepEqual(failures.slice(0, 20), [], `${failures.length} differences`);
    assert.equal(exits, 0, 'each faults');
});
