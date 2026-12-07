/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How much memory a 64-bit process is given, through `createApp`
 * (`test/fixtures/src/big64.c` commits 64 MiB at a time until it is refused and
 * says how many it had): its RAM nearly whole in its space, around an image linked
 * past 4 GiB too; outside a space (`cpu.space` false) a `memorySize` of 4 GiB gives
 * its 4 GiB layout nearly whole, every block below 4 GiB. Under a machine's memory
 * (`machineMemory`, the run's account) a commit past it is refused, a null and
 * not a fault, the run never holding more than the machine has - in the 4 GiB
 * layout and in a space alike.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { allowMemory64 } from '../../cork/src/testing/memory64.js';
import { createApp } from './app.js';
import { fixedPastFourGiB } from './fixed-base.fixture.js';

/** Why the test waits: a RAM past 4 GiB is a memory64 run's, read through 8-byte entries. */
const NO_WIDE_RAM = 'a 64-bit RAM past 4 GiB waits for 8-byte frame entries in cork';

const MiB = 2 ** 20;
const GiB = 2 ** 30;
/** What big64.c commits at a time. */
const STEP = 64 * MiB;

/**
 * @param {Record<string, unknown>} options  createApp's, past the program
 * @param {boolean} [wide]  the image at its own base past 4 GiB
 * @returns {Promise<{ code: number, pages: number, heap: number, high: number, lines: string[],
 *     machine: any, guest: any }>}
 */
async function run(options, wide = false){
    allowMemory64();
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
            machine: cpu?.metrics?.machineMemory, guest: cpu?.metrics?.guestMemory };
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

test('a 64-bit process not in a space with a memorySize of 4 GiB is given its 4 GiB layout',
    { timeout: 300000 }, async()=>{
        const { code, pages, high, lines, guest } = await run({ memorySize: 4 * GiB,
            cpu: { space: false } });
        right(lines);
        assert.equal(code, 0);
        assert.equal(high, 0, 'every block below 4 GiB');
        assert.equal(guest.ceiling, 4 * GiB);
        // All but the images, the stacks, the engine's range and the top the
        // system keeps: past 3 GiB of the 4.
        assert.ok(pages * STEP >= 3 * GiB && pages * STEP < 4 * GiB, `${pages} blocks`);
    });

test('a relocatable 64-bit process given more than 4 GiB is given its RAM past 4 GiB too',
    { timeout: 300000, todo: NO_WIDE_RAM }, async()=>{
        const { code, pages, high, lines, guest } = await run({ memorySize: 8 * GiB });
        right(lines, true);
        assert.equal(code, 0);
        assert.equal(guest.ceiling, 8 * GiB - 4096, 'the window');
        assert.equal(guest.held, 8 * GiB - 65536);
        // Below 4 GiB first, then the window's RAM past it: nearly the whole window.
        assert.ok(high > 0 && pages - high >= 3.5 * GiB / STEP, `${pages} blocks, ${high} high`);
        assert.ok(pages * STEP >= 7.5 * GiB, `${pages} blocks`);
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
    for (const guestCharge of /** @type {const} */ (['given', 'length']))
    {
        test(`a commit past the machine's memory is refused, not a fault, ${wide
            ? 'in a space, its image past 4 GiB' : 'in the 4 GiB layout'} (guests counted by`
            + ` ${guestCharge})`, { timeout: 300000 }, async()=>{
            const { code, pages, heap, lines, machine, guest } = await run({
                memorySize: (wide ? 2 : 4) * GiB, machineMemory: MACHINE,
                cpu: { guestCharge, ...wide ? {} : { space: false } } },
            wide);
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
            assert.ok(!wide || guest.given <= MACHINE, JSON.stringify(guest));
        });
    }
}
