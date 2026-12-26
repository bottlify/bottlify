/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of a window over a seam of the frames that none of its accesses crosses: a row of
 * a picture read and written byte by byte, some of it at a frame's end and the rest in a frame
 * that lies elsewhere. A block tests the row once, so it was held on every turn: a video
 * decoder's inner loop left for the host 4300 times a second. The region is translated again
 * with each access a window of its own, runs, and leaves what the interpreter leaves.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMachine } from '../machine.js';
import { writeStackBounds } from '../runtime/layout.js';
import { scrambleFrames } from '../testing/frames.js';
import { CORPUS, compare } from '../testing/long-machine.js';

const CODE = 0x401000;
const STACK = 0xf00000;
const STACK_RUN = 0x10000;
/** The ends of two frames. */
const FROM = 0x610000;
const TO = 0x710000;
const TURNS = 5000;

/** @param {number} value */
const le = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

/**
 * `TURNS` times a row of eight bytes added up and written: add bl, [esi+k]; mov [edi+k], bl.
 * With `branch`, a block of its own on every other turn, so the loop is of several blocks.
 *
 * @param {number} from @param {number} to @param {boolean} branch @param {boolean} [long]
 */
function rows(from, to, branch, long = false){
    /** @param {number} op @param {number} at */
    const pointer = (op, at)=>[...long ? [0x48] : [], op, ...le(at % 2 ** 32),
        ...long ? le(Math.floor(at / 2 ** 32)) : []];
    // mov esi, from; mov edi, to; mov ecx, turns
    const code = [...pointer(0xbe, from), ...pointer(0xbf, to), 0xb9, ...le(TURNS)];
    const top = code.length;
    for (let k = 0; k < 8; k++)
    {
        code.push(0x02, 0x5e, k, 0x88, 0x5f, k);
        if (branch && k === 3)
        {
            // test cl, 1; jz +2; add edx, ecx
            code.push(0xf6, 0xc1, 0x01, 0x74, 0x02, 0x01, 0xca);
        }
    }
    // sub ecx, 1; jnz top; hlt
    code.push(0x83, 0xe9, 0x01, 0x0f, 0x85, ...le(top - (code.length + 9)), 0xf4);
    return code;
}

/** @param {number[]} code @param {boolean} translate */
async function run(code, translate){
    const m = await createMachine({ ramSize: 16 << 20, config: { hotThreshold: 2, translate } });
    try
    {
        scrambleFrames(m.memory, m.layout, 7, [[STACK - STACK_RUN, STACK + STACK_RUN]]);
        m.runtime.framesWritten?.();
        m.load(CODE, code);
        for (const at of [FROM, TO])
        {
            m.load(at - 16, Array.from({ length: 32 }, (_, i)=>i * 37 + 11 & 255));
        }
        m.setReg('esp', STACK);
        writeStackBounds(new DataView(m.memory.buffer), m.layout, STACK - STACK_RUN,
            STACK + STACK_RUN);
        m.setReg('eip', CODE);
        const { reason } = await m.run({ maxInstructions: 2_000_000 });
        const { untranslatedBy } = /** @type {any} */ (m.runtime.diagnostics());
        return { left: { reason, registers: ['eax', 'ebx', 'ecx', 'edx', 'esi', 'edi']
            .map(name=>m.reg(name)), from: [...m.read(FROM - 16, 32)],
        to: [...m.read(TO - 16, 32)] }, held: untranslatedBy.held };
    }
    finally
    {
        m.dispose();
    }
}

for (const branch of [false, true])
{
    for (const [name, from, to] of /** @type {[string, number, number][]} */ ([
        ['read', FROM - 3, TO + 0x100], ['written', FROM + 0x100, TO - 5],
        ['read and written', FROM - 1, TO - 7]]))
    {
        test(`a row ${name} over a seam runs translated${branch ? ', its loop of several blocks'
            : ''}`, async()=>{
            const code = rows(from, to, branch);
            const translated = await run(code, true);
            assert.deepEqual(translated.left, (await run(code, false)).left);
            assert.ok(translated.held < 300, `held ${translated.held} times in ${TURNS} turns`);
        });
    }

    test(`long mode's rows over a seam run translated${branch ? ', their loop of several blocks'
        : ''}`, ()=>{
        // The data area begins a page before its first frame's end.
        const high = 0xf000;
        const end = CORPUS.dataAt + 0x10000;
        for (const [from, to] of [[end - 3, end + 0x100], [end + 0x100, end - 5],
            [end - 0x101, end - 7]])
        {
            const one = { ...CORPUS.cases[0], text: `${from}, ${to}`,
                code: Buffer.from(rows(from, to, branch, true)).toString('hex') };
            const { failures, stats } = compare([one], { budget: 100_000, high,
                space: 2 ** 33, apart: 0x30000 });
            assert.deepEqual(failures, []);
            assert.ok(stats.translated > 9 * stats.interpreted, JSON.stringify(stats));
        }
    });
}
