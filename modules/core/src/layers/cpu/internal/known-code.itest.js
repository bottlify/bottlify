/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program run with the list of what its last run translated (cork's `known-code.js`) against the
 * same one without: what it computes is the same, and the code it comes to is translated before it
 * is interpreted. And what is no list of its own, a list of other bytes at its addresses, one cut
 * short or one of noise, is passed over.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { le } from '../../../../../cork/src/testing/frame-programs.js';
import { random } from '../../../../../cork/src/testing/seeded-pieces.js';
import { testAccount, testPageFile } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const FRAME = 0x10000, CODE = 0x20000, FUNCTIONS = 0x30000, DATA = 0x50000;
const STACK = [0x80000, 0x90000];
const MANY = 120, SPACING = 0x80;

/** Functions of a few blocks each, called one after another, four thousand times each.
 * @param {number} seed */
function programOf(seed){
    const next = random(seed);
    const pick = (/** @type {number} */ most)=>Math.floor(next() * most);
    const functions = new Uint8Array(MANY * SPACING).fill(0xcc);
    for (let k = 0; k < MANY; k++)
    {
        // imul eax, eax, n; test al, m; jz L; add eax, p; L: xor [DATA + 4k], eax; ret
        const body = [0x69, 0xc0, ...le(pick(2 ** 31) | 1), 0xa8, 1 << pick(8), 0x74, 5,
            0x05, ...le(pick(2 ** 31)), 0x31, 0x04, 0x25, ...le(DATA + 4 * k), 0xc3];
        functions.set(body, k * SPACING);
    }
    /** @type {number[]} */
    const code = [];
    for (let k = 0; k < MANY; k++)
    {
        // mov ecx, 4000; L: call f; dec ecx; jnz L
        code.push(0xb9, ...le(4000));
        code.push(0xe8, ...le(FUNCTIONS + k * SPACING - (CODE + code.length) - 5));
        code.push(0xff, 0xc9, 0x75, 0xf7);
    }
    code.push(0xf4);
    return { code: Uint8Array.from(code), functions };
}

/** Whether a translator has not answered yet. @param {Record<string, number>} figures */
const asked = ({ batchesOut, publishing })=>batchesOut + publishing > 0;

/** @param {32 | 64} bits @param {number} seed @param {Uint8Array[]} list  its pieces */
async function run(bits, seed, list){
    const memory = await createMemory({ memory: { hot: 2 ** 25, window: 2 ** 27 } });
    const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory, bits,
        memorySize: 2 ** 25, space: bits === 64 ? 2 ** 33 : 2 ** 32, trapPort: 0x1234,
        entryVector: 0x7000, initialStack: STACK[1] - 0x100, stack: /** @type {any} */ (STACK),
        closedBelow: FRAME, pageFile: testPageFile(), cork: { sliceMs: Infinity,
            hashSlots: 1 << 16, worker: true, translators: 1 } });
    for (const [from, to] of [[CODE, CODE + FRAME], [FUNCTIONS, FUNCTIONS + FRAME],
        [DATA, DATA + FRAME], STACK])
    {
        assert.ok(h.back(from, to));
    }
    const { code, functions } = programOf(seed);
    h.writePhysical(CODE, code);
    h.writePhysical(FUNCTIONS, functions);
    for (const [name, value] of Object.entries({ eax: 1, esp: STACK[1] - 0x100, eip: CODE }))
    {
        h.writeReg32(/** @type {'eax'} */ (name), value);
    }
    const known = /** @type {any} */ (h.cork()).knownCode;
    // The translator's alone: the host's count every frame.
    const figuresOf = ()=>/** @type {any} */ (h.cork()).figures();
    for (let n = 0; n < list.length && known.begin(list[n]); n++);
    const turn = ()=>new Promise(go=>{
        setTimeout(go, 1);
    });
    // A film, a menu: the program does nothing yet, and a translator is free.
    // However slow the machine is to load one.
    while (figuresOf().translatorsReady === 0)
    {
        h.formPending();
        await turn();
    }
    for (let quiet = 0, came = -1; quiet < 60; quiet++)
    {
        h.formPending();
        await turn();
        quiet = known.figures().came === came && !asked(figuresOf()) ? quiet : 0;
        ({ came } = known.figures());
    }
    for (let slices = 0; slices < 5000 && !h.halted(); slices++)
    {
        h.runSlice(4000);
        // The program goes on once the translator answered: by a slow machine's time its functions
        // were over before, and there was no list to keep.
        for (let waits = true; waits; waits = asked(figuresOf()))
        {
            h.formPending();
            await turn();
        }
    }
    assert.ok(h.halted() && h.fault() === null, 'ended');
    const { interpreted, rounds } = h.corkDiagnostics();
    const left = { eax: h.readReg32('eax') >>> 0, data: [...h.readPhysical(DATA, 4 * MANY)] };
    /** @type {Uint8Array[]} */
    const kept = [];
    // A full bottle takes none at first: what was not taken is sent again once more came.
    known.kept(()=>false);
    known.kept((/** @type {Uint8Array} */ body, /** @type {number} */ n)=>{
        assert.ok(n === kept.length && body.length <= 65536, `piece ${n}, ${body.length} bytes`);
        return kept.push(body.slice()) > 0;
    });
    known.kept(()=>assert.fail('all of it was taken'));
    const figures = known.figures();
    await h.cork().flush();
    h.release();
    memory.close();
    return { left, kept, figures, interpreted, rounds };
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`what the last run translated is translated before it is asked for, ${bits} bits`,
        async()=>{
            const first = await run(bits, 1, []);
            assert.ok(first.kept.length > 0 && first.figures.met > 20,
                JSON.stringify(first.figures));
            const second = await run(bits, 1, first.kept);
            assert.deepEqual(second.left, first.left);
            assert.equal(second.figures.listed, first.figures.met);
            assert.ok(second.figures.asked > 20 && second.figures.alike > 20
                && second.figures.otherBytes * 20 < second.figures.alike,
            JSON.stringify(second.figures));
            // What calls them is interpreted until a translator answers, a slice or a few.
            assert.ok(second.interpreted * 10 < first.interpreted,
                `${second.interpreted} interpreted for ${first.interpreted}`);
            // The same program's again, and another's at the same addresses.
            const other = await run(bits, 2, []), misled = await run(bits, 2, first.kept);
            assert.deepEqual(misled.left, other.left);
            assert.ok(misled.figures.asked < second.figures.asked / 4,
                JSON.stringify(misled.figures));
        });
}

test('what is no list is none', async()=>{
    const first = await run(32, 1, []);
    const [body] = first.kept;
    const next = random(7);
    const noise = Uint8Array.from({ length: 4000 }, ()=>Math.floor(next() * 256));
    const half = body.subarray(0, body.length / 2 | 0);
    for (const list of [new Uint8Array(0), body.subarray(0, 3), half, noise,
        Uint8Array.from([...body.subarray(0, 8), ...noise])])
    {
        const { left } = await run(32, 1, [list]);
        assert.deepEqual(left, first.left);
    }
});

test('a list longer than a piece is kept in several, each good without the others', async()=>{
    const first = await run(32, 1, []);
    const [format] = new Uint32Array(first.kept[0].buffer);
    // Regions this program never comes to, of one block and one span.
    const piece = (/** @type {number} */ from, /** @type {number} */ rows,
        /** @type {number} */ followed)=>new Uint8Array(Uint32Array.from([format, rows, followed,
        ...Array.from({ length: rows }, (_, k)=>[from + 16 * k, 1 << 8 | 1 << 20, 0,
            from + 16 * k, from + 16 * k, from + 16 * k + 4]).flat()]).buffer);
    const long = [piece(0x100000, 2000, 1), piece(0x200000, 2000, 1), piece(0x300000, 2000, 0)];
    const second = await run(32, 1, [...long.slice(0, 2), ...long.slice(1)]);
    assert.deepEqual(second.left, first.left);
    assert.equal(second.figures.listed, 6000, 'a row met twice is one');
    assert.ok(second.kept.length >= 3, `${second.kept.length} pieces`);
    const rows = second.kept.map(body=>new Uint32Array(body.buffer));
    assert.equal(rows.reduce((all, words)=>all + words[1], 0), 6000 + second.figures.met);
    assert.deepEqual(rows.map(words=>words[2]), rows.map((_, n)=>(n < rows.length - 1 ? 1 : 0)));
    // The third alone is a list as well.
    const third = await run(32, 1, second.kept.slice(-1));
    assert.equal(third.figures.listed, rows.at(-1)?.[1]);
    assert.deepEqual(third.left, first.left);
});
