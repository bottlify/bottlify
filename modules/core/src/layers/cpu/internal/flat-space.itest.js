/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A 32-bit process's memory in one run (`flatSpace`) against the same through the frame
 * table: seeded programs run on both and interpreted, and all a program can tell compared -
 * how it ended, where it faulted and at what address, its registers, every byte about the
 * areas it writes. Each ends in one access of a kind of its own: inside its memory, over the
 * null pointer's range, past the run's end, and into a frame given back - a store there, and
 * a read where reads test their pages.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { AREAS, CODE, POINTERS, REGISTERS, SPAN, STACK, STACK_RUN, generate, le, random }
    from '../../../../../cork/src/testing/frame-programs.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const RAM = 64 << 20;
const FRAME = 0x10000;
/** A frame backed and given back before the program runs. */
const GONE = 0x500000;

/** The last access: what it does, and whether an untested read finds nothing amiss.
 * @type {{ name: string, at: number, store?: boolean, unseen?: boolean }[]} */
const LAST = [
    { name: 'a read inside', at: AREAS[0] },
    { name: 'a read at null', at: 0x10 },
    { name: 'a read over the range\'s end', at: 0xfffe },
    { name: 'a store at null', at: 0x20, store: true },
    { name: 'a read past the run', at: 0x90000000 },
    { name: 'a store past the run', at: 0xfffffff0, store: true },
    { name: 'a store into a frame given back', at: GONE + 0x123, store: true },
    { name: 'a read of a frame given back', at: GONE + 0x456, unseen: true },
];

/**
 * @param {{ code: number[], table: number[] }} program @param {typeof LAST[number]} last
 * @param {object} cork @param {number} [hot]  the bottle's bytes, which the run lies past
 * @param {{ esp: number, before?: number[] }} [stack]  where the host puts esp, and what the
 *     program does with it first
 */
async function run({ code, table }, last, cork, hot = RAM, { esp, before = [] } = { esp: STACK }){
    const memory = await createMemory({ memory: { hot, window: 2 ** 31 } });
    const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory, memorySize: RAM,
        space: 2 ** 31, trapPort: 0x1234, entryVector: 0x7000, initialStack: STACK,
        closedBelow: FRAME,
        cork: { sliceMs: Infinity, hashSlots: 1 << 16, hotThreshold: 1, ...cork } });
    for (const [from, to] of [[FRAME, 0x160000], [CODE & ~0xffff, CODE + FRAME],
        [STACK - STACK_RUN, STACK + STACK_RUN], [GONE, GONE + FRAME],
        ...FAR_STACKS.map(at=>[at - STACK_RUN, at + STACK_RUN])])
    {
        assert.ok(h.back(from, to));
    }
    // What the frame holds as it goes, which an access that misses the fault would find.
    h.writePhysical(GONE, new Uint8Array(FRAME).fill(0xcc));
    h.unback(GONE, GONE + FRAME);
    // mov eax, [last] or mov [last], eax; hlt
    const tail = [last.store ? 0xa3 : 0xa1, ...le(last.at), 0xf4];
    h.writePhysical(CODE, Uint8Array.from(code));
    h.writePhysical(CODE + 0x900, Uint8Array.from(tail));
    // before; jmp CODE
    h.writePhysical(CODE + 0x910, Uint8Array.from([...before, 0xe9,
        ...le(-(0x910 + before.length + 5))]));
    h.writePhysical(POINTERS, Uint8Array.from(table));
    for (const area of AREAS)
    {
        h.writePhysical(area - SPAN, Uint8Array.from({ length: 3 * SPAN },
            (_, i)=>(area + i) * 7 & 0xff));
    }
    /** @type {{ eip: number, address: number, errorCode: number } | null} */
    let fault = null;
    h.onFault((/** @type {any} */ { eip, address, errorCode })=>{
        fault = { eip, address, errorCode };
        return true;
    });
    // How the run is read is known from the first slice on: one, over the last hlt.
    h.writeReg32('esp', esp);
    h.writeReg32('eip', CODE + 0x905);
    h.runSlice(1);
    for (const at of [before.length > 0 ? CODE + 0x910 : CODE, CODE + 0x900])
    {
        if (cork !== INTERPRETED)
        {
            // Translated before it runs: its last access faults once and for all. A region the
            // program left to be formed again may be ahead of it.
            for (let turns = 0; turns < 4 && h.cork().entryOf(at, 0) < 0; turns++)
            {
                h.cork().noteHot(at, 0);
                await h.cork().translatePending();
            }
            assert.ok(h.cork().entryOf(at, 0) >= 0, `0x${at.toString(16)} is translated`);
        }
        h.writeReg32('eip', at);
        // A fault halts the machine too, and the last access is not made then.
        for (let slices = 0; slices < 4000; slices++)
        {
            h.runSlice(2_000);
            if (h.halted())
            {
                break;
            }
        }
        if (fault !== null)
        {
            break;
        }
    }
    const left = { fault, registers: REGISTERS.map(name=>h.readReg32(name) >>> 0),
        memory: AREAS.map(area=>Array.from({ length: 3 * SPAN / 4 },
            (_, i)=>h.readU32(area - SPAN + 4 * i))) };
    const { framesMapped, readSwitches, stackLeft } = h.corkDiagnostics();
    return { left, framesMapped, readSwitches, stackLeft };
}

/** Past what a bottle of `RAM` bytes reaches: low in the window and at its end. */
const FAR_STACKS = [0x20000000, 2 ** 31 - STACK_RUN];

const INTERPRETED = Object.freeze({ translate: false, flatSpace: false });

for (const [name, cork, tested] of /** @type {[string, object, boolean][]} */ ([
    ['its reads compared with the run\'s ends', { flatSpace: true }, false],
    ['its reads tested', { flatSpace: true, checkReads: true }, true]]))
{
    test(`a program cannot tell one run from the frame table, ${name}`, async()=>{
        const pick = random(7);
        for (let seed = 1; seed <= 100; seed++)
        {
            const program = generate(seed);
            const last = LAST[(seed + pick(2)) % LAST.length];
            if (last.unseen && !tested)
            {
                continue;
            }
            const told = `seed ${seed}, ${last.name}`;
            const interpreted = await run(program, last, INTERPRETED);
            const framed = await run(program, last, { flatSpace: false });
            // Every other one in a memory of 4 GiB: the run's places past 2 GiB, a negative
            // number to whatever takes one for signed, and the length none at 32 bits.
            const flat = await run(program, last, cork, seed % 2 === 0 ? 2 ** 31 : RAM);
            assert.equal(flat.framesMapped, false, `${told}: flat to the end`);
            assert.equal(framed.framesMapped, true, `${told}: through the table`);
            if (!last.unseen)
            {
                assert.deepEqual(framed.left, interpreted.left, `${told}: the table`);
            }
            assert.deepEqual(flat.left, interpreted.left, `${told}: the run`);
            // Reads are tested from then on only where a page inside the run was closed.
            assert.equal(flat.readSwitches, !tested && last.at >= GONE && last.at < GONE + FRAME
                ? 1 : 0, `${told}: reads tested from now on`);
        }
    });
}

test('a program on a stack the run\'s memory does not reach ends as interpreted', async()=>{
    const pick = random(11);
    let tested = 0;
    for (let seed = 1; seed <= 120; seed++)
    {
        const program = generate(seed);
        const at = FAR_STACKS[seed % FAR_STACKS.length];
        // Put there by the host as a fiber's is, or by the program: mov esp, imm32, or
        // mov ebp, imm32; leave,
        const ways = [{ esp: at }, { esp: STACK, before: [0xbc, ...le(at)] },
            { esp: STACK, before: [0xbd, ...le(at - 4), 0xc9] },
            // and as a number for a while: mov ebp, esp; mov esp, 7; mov ecx, 90;
            // L: add eax, esp; dec ecx; jnz L; mov esp, ebp
            { esp: at, before: [0x89, 0xe5, 0xbc, ...le(7), 0xb9, ...le(90), 0x01, 0xe0, 0x49,
                0x75, 0xfb, 0x89, 0xec] },
            { esp: STACK, before: [0x89, 0xe5, 0xbc, ...le(-7), 0xb9, ...le(90), 0x01, 0xe0, 0x49,
                0x75, 0xfb, 0x89, 0xec] }];
        const stack = ways[seed % ways.length];
        const last = LAST[pick(LAST.length - 1)];
        const told = `seed ${seed}, ${last.name}, ${JSON.stringify(stack)}`;
        const interpreted = await run(program, last, INTERPRETED, RAM, stack);
        for (const hot of [RAM, 2 ** 31])
        {
            const flat = await run(program, last, { flatSpace: true }, hot, stack);
            assert.deepEqual(flat.left, interpreted.left, `${told}: in ${hot}`);
            assert.equal(flat.framesMapped, false, told);
            tested += flat.stackLeft;
        }
    }
    assert.ok(tested > 60, `${tested} programs had their stacks tested`);
});
