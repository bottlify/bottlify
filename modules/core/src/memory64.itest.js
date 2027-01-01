/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How much memory a 64-bit process is given, through `createApp`
 * (`test/fixtures/src/big64.c` commits 64 MiB at a time until it is refused and
 * says how many it had): its RAM nearly whole in its space, around an image linked
 * past 4 GiB too. Under a machine's memory (`machineMemory`, the run's account) a
 * commit past it is refused, a null and not a fault, the run never holding more than
 * the machine has.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';
import { fixedPastFourGiB } from './fixed-base.fixture.js';

const MiB = 2 ** 20;
const GiB = 2 ** 30;
/** What big64.c commits at a time. */
const STEP = 64 * MiB;

/**
 * @param {Record<string, unknown>} options  createApp's, past the program
 * @param {boolean} [wide]  the image at its own base past 4 GiB
 * @returns {Promise<{ code: number, pages: number, heap: number, high: number, lines: string[],
 *     machine: any, guest: any, emitters: any }>}
 */
async function run(options, wide = false){
    const bytes = new Uint8Array(await readFile(
        new URL('../test/fixtures/big64.exe', import.meta.url)));
    const app = await createApp({ executable: wide ? fixedPastFourGiB(bytes) : bytes,
        commandLine: '"C:\\big64.exe"', ...options });
    try
    {
        /** @type {string[]} */
        const output = [];
        app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
            output.push(text));
        const code = await app.run({ timeoutMs: 250000 });
        const lines = output.join('').split('\r\n').filter(Boolean);
        /** @param {string} what */
        const count = what=>Number(lines.find(line=>line.startsWith(`${what} `))
            ?.slice(what.length + 1) ?? NaN);
        const cpu = app.diagnostics().find((/** @type {any} */ layer)=>layer.name === 'cpu');
        return { code, pages: count('pages'), heap: count('heap'), high: count('high'), lines,
            machine: cpu?.metrics?.machineMemory, guest: cpu?.metrics?.guestMemory,
            emitters: cpu?.metrics?.cork?.emitters };
    }
    finally
    {
        await app.dispose();
    }
}

/** @param {string[]} lines @param {boolean} [high]  a block lay past 4 GiB */
const right = (lines, high = false)=>assert.deepEqual(
    lines.filter(line=>/^(ok|FAIL)/.test(line)),
    [...high ? ['ok   a line written from past 4 GiB'] : [], 'ok   every byte read back'],
    lines.join('\n'));

test('a 64-bit process with a memorySize of 4 GiB is given its RAM in its space',
    { timeout: 300000 }, async()=>{
        const { code, pages, lines, guest } = await run({ memorySize: 4 * GiB });
        right(lines, true);
        assert.equal(code, 0);
        assert.equal(guest.ceiling, 4 * GiB);
        // All but the images, the stacks and the process's tables.
        assert.ok(pages * STEP >= 3.5 * GiB, `${pages} blocks`);
    });

test('a 64-bit process whose image lies past 4 GiB is given its RAM nearly whole in its space',
    { timeout: 300000 }, async()=>{
        const { code, pages, lines, guest } = await run({ memorySize: 2 * GiB }, true);
        right(lines);
        assert.equal(code, 0);
        assert.equal(guest.ceiling, 2 * GiB);
        // All but the images, the stacks and the process's tables.
        assert.ok(pages * STEP >= 1.75 * GiB, `${pages} blocks`);
    });

test('a 64-bit process whose image lies past 4 GiB is given a RAM of 4 GiB in its space',
    { timeout: 300000 }, async()=>{
        const { code, pages, lines, guest } = await run({ memorySize: 4 * GiB }, true);
        right(lines, true);
        assert.equal(code, 0);
        assert.equal(guest.ceiling, 4 * GiB);
        assert.ok(pages * STEP >= 3.5 * GiB, `${pages} blocks`);
    });

/** A machine with room for less than the program asks: 1.5 GiB. */
const MACHINE = 1536 * MiB;
for (const wide of [false, true])
{
    test(`a commit past the machine's memory is refused, not a fault, in a space${wide
        ? ', its image past 4 GiB' : ''}`, { timeout: 300000 }, async()=>{
        const { code, pages, heap, lines, machine, guest } = await run({
            memorySize: (wide ? 2 : 4) * GiB, machineMemory: MACHINE }, wide);
        right(lines);
        assert.equal(code, 0);
        assert.ok(machine && machine.limit === MACHINE, JSON.stringify(machine));
        assert.ok(machine.usedPeak <= machine.limit, JSON.stringify(machine));
        assert.ok(machine.refused > 0, 'the machine refused an ask');
        assert.ok((pages + heap) * STEP < MACHINE, `${pages} + ${heap} blocks`);
        // The program had most of the machine: nothing refused it early.
        assert.ok(pages * STEP >= MACHINE / 2, `${pages} blocks`);
        // What the program took is charged, its frames no more than the machine has
        // (`given`: what the run's memory holds is the run's, its cache's and rings too).
        assert.ok(machine.kinds.guest.bytes >= pages * STEP, JSON.stringify(machine));
        assert.ok(guest.given <= MACHINE, JSON.stringify(guest));
    });
}

// Last: a run's memory past 4 GiB is reserved whole, and a host that commits it (Windows)
// may hold it past the test's end, before it is collected.
for (const [wide, rust] of [[false, false], [true, false], [false, true], [true, true]])
{
    test(`a 64-bit process given more than 4 GiB is given its RAM past 4 GiB too, in a memory64${
        wide ? ', its image past 4 GiB' : ''}${rust ? ', translated by the Rust alone' : ''}`,
    { timeout: 300000 }, async()=>{
        const { code, pages, high, lines, guest, emitters } = await run({ memorySize: 8 * GiB,
            // Six thousand instructions are over before a start is hot in a second slice.
            ...rust ? { cork: { config: { worker: true, emitRust: 'alone', hotThreshold: 2 } } }
                : {} }, wide);
        right(lines, true);
        assert.equal(code, 0);
        assert.equal(guest.ceiling, 8 * GiB);
        // Below 4 GiB first, then past it: nearly the whole RAM.
        assert.ok(high > 0 && pages - high >= 3.5 * GiB / STEP, `${pages} blocks, ${high} high`);
        assert.ok(pages * STEP >= 7.5 * GiB, `${pages} blocks`);
        if (rust)
        {
            assert.ok(emitters.taken.regions > 0, 'the Rust emitted for it');
            assert.deepEqual([emitters.left.regions, emitters.why], [0, {}]);
        }
    });
}
