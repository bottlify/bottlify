/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Windows of accesses on the last bytes of a page whose next one is closed or holds code,
 * as a stack's last page, a heap's and data beside code lie. The translated test loads both
 * pages' flags at once: a window that ends before the next page asks its helper nothing
 * (`Mechanism.WINDOW_HIT`), and one that reaches it still faults there, or drops the code
 * it writes. Seeded programs, translated against interpreted, at both widths, with one
 * memory and in a space, the next page's flag up from the start or raised as the loop runs.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { createCorkHost } from './cork-host.js';
import { createRunAccount } from '../../cache/account.js';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../testing.fixture.js';

const MEMORY = 16 << 20;
const ENTRY_VECTOR = 0x7000;
const CODE = 0x11000;
/** Eight addresses a program's loop takes its window at in turn. */
const TABLE = 0x20000;
const PORT = 0x1234;
const PAGE = 0x1000;
/** By the frame table a region leaves some 64 times before it asks for closed pages. */
const TURNS = 1800;
/** The page after the windows' own: inside a frame, at one's start, past the stack's top. */
const NEXT = { heap: 0x45000, frame: 0x50000, stack: 0x300000 };
/** The next page's function, `mov eax, imm32; ret`: an opcode no program writes over. */
const ROUTINE = 3;

/** @param {number} value */
const le = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24];

/** A seeded generator (xorshift32). @param {number} seed */
function random(seed){
    let x = seed >>> 0 || 1;
    return (/** @type {number} */ below)=>{
        x ^= x << 13;
        x ^= x >>> 17;
        x ^= x << 5;
        x >>>= 0;
        return x % below;
    };
}

/**
 * @typedef {{ at: number, size: 1 | 2 | 4, store: boolean }} Access  at: past esi
 * @typedef {{ next: number, windows: number[], accesses: Access[],
 *     kind: 'closed' | 'code', from: number, own?: boolean, beside?: boolean }} Program
 *     windows: where esi stands in turn, past the next page's start; from: the turns left
 *     when the next page is closed, or its function first called; own: the windows' own page
 *     is closed then instead; beside: the page after both is closed from the first
 */

/** The loop's code, the same bytes at 32 and 64 bits. @param {Program} program */
function codeOf({ next, accesses, kind, from }){
    // mov ecx, turns; xor ebx, ebx; mov eax, 0x11
    const code = [0xb9, ...le(TURNS), 0x31, 0xdb, 0xb8, ...le(0x11)];
    const top = code.length;
    code.push(0x89, 0xca, 0x83, 0xe2, 0x07);                // mov edx, ecx; and edx, 7
    code.push(0x8b, 0x34, 0x95, ...le(TABLE));              // mov esi, [edx*4 + TABLE]
    for (const { at, size, store } of accesses)
    {
        code.push(...size === 2 ? [0x66] : [], (store ? 0x88 : 0x8a) + (size === 1 ? 0 : 1),
            store ? 0x46 : 0x56, at);                       // mov [esi + at], eax; mov edx, [..]
        code.push(...store ? [] : [0x01, 0xd3]);            // add ebx, edx
    }
    code.push(0x81, 0xf9, ...le(from));                     // cmp ecx, from
    if (kind === 'code')
    {
        code.push(0x77, 0x07);                              // ja +7
        code.push(0xe8, ...le(next + ROUTINE - (CODE + code.length + 5)));
        code.push(0x01, 0xc3);                              // call routine; add ebx, eax
    }
    else
    {
        code.push(0x75, 0x08, 0x52, 0xba, ...le(PORT), 0xef, 0x5a); // jne +8; out edx, eax
    }
    code.push(0x05, ...le(0x01030507), 0xff, 0xc9);         // add eax, imm; dec ecx
    code.push(0x0f, 0x85, ...le(top - (code.length + 6)), 0xf4); // jne top; hlt
    return code;
}

/**
 * @param {Program} program @param {32 | 64} bits @param {boolean} spaced
 * @param {Record<string, unknown>} cork
 */
async function run(program, bits, spaced, cork){
    const { next, windows, kind, from, own = false, beside = false } = program;
    // The run a space's frames are pages of.
    const memory = spaced ? await createMemory({ memory: { hot: 2 ** 28 } }) : null;
    const h = createCorkHost({ engine, memorySize: MEMORY, trapPort: PORT,
        memoryBudget: memory ? createRunAccount(memory) : testAccount(),
        entryVector: ENTRY_VECTOR, initialStack: 0x700000, stack: [0x600000, 0x710000],
        ...bits === 64 ? { bits } : {},
        ...memory ? { space: bits === 64 ? 2 ** 33 : 2 ** 31, run: memory } : {},
        cork: { sliceMs: Infinity, hotThreshold: 2, worker: false, clock: 'virtual', ...cork } });
    if (spaced)
    {
        h.back(0, MEMORY);
    }
    const shut = ()=>h.pageAccess(own ? next - PAGE : next, PAGE, false);
    h.writePhysical(CODE, Uint8Array.from(codeOf(program)));
    h.writePhysical(TABLE, Uint8Array.from(windows.flatMap(at=>le(next + at))));
    h.writePhysical(next - PAGE, Uint8Array.from({ length: 2 * PAGE }, (_, i)=>i * 37 & 0xff));
    h.writePhysical(next + ROUTINE, Uint8Array.from([0xb8, ...le(5), 0xc3]));
    h.writePhysical(ENTRY_VECTOR, Uint8Array.from(le(CODE)));
    h.onTrap(shut);
    if (kind === 'closed' && from === TURNS)
    {
        shut();
    }
    if (beside)
    {
        h.pageAccess(next + PAGE, PAGE, false);
    }
    for (let slices = 0; slices < 400 && !h.halted() && !h.fault(); slices++)
    {
        h.runSlice(200);
        await h.cork().translatePending();
    }
    const fault = h.fault();
    h.pageAccess(next - PAGE, 2 * PAGE, true);
    const seen = {
        halted: h.halted(), fault: fault && { vector: fault.vector, address: fault.address },
        registers: ['eax', 'ebx', 'ecx', 'esi'].map(name=>h.readReg32(name) >>> 0),
        pages: Buffer.from(h.readPhysical(next - PAGE, 2 * PAGE)).toString('hex'),
    };
    const { translatedShare, mechanisms } = h.cork().diagnostics();
    if (spaced)
    {
        h.unback(0, MEMORY);
    }
    h.release();
    memory?.close();
    return { seen, share: translatedShare, hits: mechanisms?.WINDOW_HIT };
}

const PLACES = /** @type {[32 | 64, boolean][]} */ ([[32, false], [32, true], [64, false],
    [64, true]]);
/** Two stores and a load over sixteen bytes. @type {Access[]} */
const WINDOW = [{ at: 0, size: 4, store: true }, { at: 12, size: 4, store: true },
    { at: 4, size: 4, store: false }];

for (const [bits, spaced] of PLACES)
{
    const where = `${bits} bits, ${spaced ? 'in a space' : 'one memory'}`;
    test(`a window that ends before a closed page or one with code asks the helper nothing (${
        where})`, async()=>{
        for (const [name, next] of Object.entries(NEXT))
        {
            for (const kind of /** @type {const} */ (['closed', 'code']))
            {
                /** @param {number} last  where the window ends, past the next page's start */
                const windows = last=>Array.from({ length: 8 }, (_, i)=>last - 16 - (i & 3) * 16);
                const clear = await run({ next, kind, accesses: WINDOW, from: TURNS,
                    windows: windows(0) }, bits, spaced, { blockProfile: true });
                assert.ok(clear.seen.halted, `${name}, ${kind}`);
                assert.ok(clear.share > 0.9, `${name}, ${kind}: ${clear.share} translated`);
                assert.equal(clear.hits, 0, `${name}, ${kind}`);
                if (next % 0x10000 !== 0)
                {
                    // The count is alive: a window two bytes into the page is looked at. At a
                    // frame's start a space's seam sends it out before its pages are.
                    const reached = await run({ next, kind, accesses: WINDOW, from: TURNS / 2,
                        windows: windows(2), beside: kind === 'closed' }, bits, spaced,
                    { blockProfile: true });
                    assert.ok(reached.hits > 0, `${name}, ${kind}, reaching it`);
                }
            }
        }
    });

    test(`windows about a page's end are what the interpreter makes of them (${where})`,
        async()=>{
            const next = random(0x9a6e + bits + (spaced ? 1 : 0));
            const met = { faults: 0, ends: 0, crossed: 0 };
            for (let seed = 0; seed < 60; seed++)
            {
                const kind = seed % 2 === 0 ? 'closed' : 'code';
                const accesses = Array.from({ length: 2 + next(3) }, (_, i)=>({ at: next(20),
                    size: /** @type {1 | 2 | 4} */ (1 << next(3)), store: i === 0 || next(3) > 0 }));
                const end = Math.max(...accesses.map(one=>one.at + one.size));
                // Ending on the page's last byte, short of it, or past it by up to 7.
                const place = ()=>(next(3) === 0 ? -end : next(3) === 0 ? 7 - next(7) - end
                    : -end - next(64));
                /** Whether a store there spares the function's opcode and its `ret`. */
                const spares = (/** @type {number} */ at)=>accesses.every(one=>!one.store
                    || at + one.at + one.size <= ROUTINE || at + one.at > ROUTINE);
                const windows = Array.from({ length: 8 }, ()=>{
                    let at = place();
                    while (!spares(at))
                    {
                        at = place();
                    }
                    return at;
                });
                /** @type {Program} */
                const program = { next: Object.values(NEXT)[seed % 3], kind, accesses, windows,
                    from: next(3) === 0 ? TURNS : 1 + next(TURNS - 1),
                    own: kind === 'closed' && next(4) === 0 };
                const interpreted = await run(program, bits, spaced, { translate: false });
                const translated = await run(program, bits, spaced, {});
                assert.deepEqual(translated.seen, interpreted.seen,
                    `seed ${seed}: ${JSON.stringify(program)}`);
                met.faults += interpreted.seen.fault ? 1 : 0;
                met.ends += interpreted.seen.halted ? 1 : 0;
                met.crossed += kind === 'code' && windows.some(at=>at + end > ROUTINE + 1) ? 1 : 0;
            }
            assert.ok(met.faults > 5 && met.ends > 20 && met.crossed > 5, JSON.stringify(met));
        });
}
