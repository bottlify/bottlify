/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a thread has of its own in the C runtime, answered by the guest's code
 * (`inguest-words.js`): seeded programs of two threads' calls in turns, the i386 and the x86-64
 * against the JavaScript (`same`), and the JavaScript against a runtime that keeps a thread's
 * place in an object of the host's, as the handlers this code replaced did.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COMPILED } from './inguest-words.calls.js';
import * as sources from './inguest-words.js';
import { codeWith } from './guest-code.js';
import { areaOf } from './thread-words.js';
import { DATA, equivalence, random } from '../../../../scripts/guest-code/equivalence.mjs';

const { same } = equivalence(COMPILED, sources);
/** Each thread's block, and where the strings and the delimiters lie. */
const BLOCKS = [DATA + 0x1000, DATA + 0x2000];
const TEXTS = [DATA + 0x3000, DATA + 0x3400];
const SPLIT = DATA + 0x3800;
const AREA = 0x40;
const EDGES = [0, 1, 0x7fffffff, 0x80000000, 0xffffffff];
/** What the host's stand-in answers, an address no token is at. */
const HANDED = 0x5157;

/** One thread of the reference: its errno's cells are addresses, the rest is kept here. */
const thread = (/** @type {number} */ block)=>({ block, seed: 1,
    left: /** @type {Record<string, number>} */ ({ strtok: 0, wcstok: 0, _mbstok: 0 }) });

/**
 * strtok over units, as the host answered it.
 *
 * @param {Uint8Array} memory @param {ReturnType<typeof thread>} own @param {string} name
 * @param {number} text @param {number} split @param {1 | 2} unit
 */
const token = (memory, own, name, text, split, unit)=>{
    const view = new DataView(memory.buffer, memory.byteOffset);
    const at = (/** @type {number} */ address)=>(unit === 1 ? memory[address]
        : view.getUint16(address, true));
    const ends = new Set();
    for (let k = split; at(k) !== 0; k += unit)
    {
        ends.add(at(k));
    }
    let from = text || own.left[name];
    while (from !== 0 && ends.has(at(from)))
    {
        from += unit;
    }
    if (from === 0 || at(from) === 0)
    {
        own.left[name] = 0;
        return 0;
    }
    let end = from;
    while (at(end) !== 0 && !ends.has(at(end)))
    {
        end += unit;
    }
    own.left[name] = at(end) === 0 ? 0 : end + unit;
    memory.fill(0, end, end + unit);
    return from;
};

test('strtok, wcstok, _mbstok, rand and errno of two threads in turns', ()=>{
    const memory = new Uint8Array(0x40000);
    /** The areas as the code left them. */
    const areas = BLOCKS.map(()=>new Uint8Array(AREA));
    const next = random(611);
    let tokens = 0;
    let handed = 0;
    for (let program = 0; program < 120; program++)
    {
        const threads = BLOCKS.map(thread);
        areas.forEach(area=>area.fill(0));
        for (let step = 0; step < 24; step++)
        {
            const which = next() % 2;
            const own = threads[which];
            const pick = next() % 7;
            const call = (/** @type {string} */ name, /** @type {number[]} */ stack)=>
                same(name, { stack, teb: own.block, memory: [[own.block, areas[which]],
                    [TEXTS[which], memory.slice(TEXTS[which], TEXTS[which] + 0x400)],
                    [SPLIT, memory.slice(SPLIT, SPLIT + 0x40)]] }, { host: ()=>HANDED });
            const keep = (/** @type {{ data: Uint8Array }} */ after)=>{
                areas[which] = after.data.slice(own.block - DATA, own.block - DATA + AREA);
                // The harness lays the block's own address in it.
                areas[which].fill(0, 0x18, 0x1c);
                areas[which].fill(0, 0x30, 0x38);
                memory.set(after.data.subarray(TEXTS[which] - DATA, TEXTS[which] - DATA + 0x400),
                    TEXTS[which]);
            };
            if (pick === 0)
            {
                const seed = next() % 3 === 0 ? EDGES[next() % EDGES.length] : next();
                keep(call('srand', [seed]));
                own.seed = seed;
                continue;
            }
            if (pick === 1)
            {
                own.seed = (Math.imul(own.seed, 214013) + 2531011) >>> 0;
                const after = call('rand', []);
                keep(after);
                assert.equal(after.eax, own.seed >>> 16 & 0x7fff, 'the thread\'s own sequence');
                continue;
            }
            if (pick === 2)
            {
                assert.equal(call('_errno', []).eax >>> 0, own.block, 'errno is in the block');
                assert.equal(call('__doserrno', []).eax >>> 0, own.block + 4);
                continue;
            }
            const name = ['strtok', 'wcstok', '_mbstok'][next() % 3];
            const unit = name === 'wcstok' ? 2 : 1;
            const wide = name !== 'strtok' && next() % 4 === 0;
            const put = (/** @type {number} */ at, /** @type {number[]} */ units)=>{
                [...units, 0].forEach((value, k)=>{
                    memory[at + k * unit] = value & 0xff;
                    if (unit === 2)
                    {
                        memory[at + k * 2 + 1] = value >> 8;
                    }
                });
            };
            put(SPLIT, Array.from({ length: next() % 4 }, ()=>0x20 + next() % 3));
            const isNew = next() % 3 === 0;
            const at = TEXTS[which] + ['strtok', 'wcstok', '_mbstok'].indexOf(name) * 0x100;
            if (isNew)
            {
                put(at, Array.from({ length: next() % 30 }, ()=>(wide && next() % 9 === 0
                    ? unit === 1 ? 0x81 : 0x3042 : 0x20 + next() % 8)));
            }
            const before = memory.slice();
            const after = call(name, [isNew ? at : 0, SPLIT]);
            if (after.handedOver)
            {
                handed++;
                // The place is the host's to move; here it stays where the code left it.
                own.left[name] = new DataView(areas[which].buffer).getUint32(0x28, true);
                continue;
            }
            const expected = token(before, own, name, isNew ? at : 0, SPLIT, unit);
            keep(after);
            assert.equal(after.eax >>> 0, expected, `${name} in program ${program}`);
            assert.deepEqual(memory.slice(TEXTS[which], TEXTS[which] + 0x400),
                before.slice(TEXTS[which], TEXTS[which] + 0x400), 'and the text cut the same');
            tokens += expected === 0 ? 0 : 1;
        }
    }
    assert.ok(tokens > 300 && handed > 10, `${tokens} tokens, ${handed} handed over`);
});

test('each runtime\'s code reads its own part of the block, at either width', ()=>{
    for (const size of /** @type {const} */ ([4, 8]))
    {
        const places = new Set(['msvcrt.dll', 'MSVCR71.dll', 'CRTDLL.dll', 'MSVCR80.dll',
            'MSVCR90.dll', 'MSVCR120.dll', 'ucrtbase.dll'].map(library=>areaOf(library, size)));
        assert.equal(places.size, 7, 'a part each');
        for (const at of places)
        {
            const code = codeWith(COMPILED._errno, size, { THREAD_WORDS: at });
            const view = new DataView(code.buffer);
            assert.ok(Array.from({ length: code.length - 3 }, (_, k)=>view.getUint32(k, true))
                .includes(at), `the offset ${at} is in the code`);
        }
    }
});
