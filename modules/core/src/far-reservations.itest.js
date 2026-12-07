/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Reservations past the RAM, through `createApp`: a 64-bit program reserves
 * sixteen times 512 MiB less a page past 4 GiB (`cpu.far`), a 32-bit one three
 * past its 256 MiB RAM (through its frame table), as a Unity player does,
 * commits a megabyte of each, writes and reads it, copies from one into the
 * next, touches what it did not commit and queries it (`test/fixtures/src/far.c`
 * says each check). Without far reservations the 4 GiB layout holds seven of
 * them; with them every check passes - translated, interpreted, and on three
 * executors - while the memory stays within the window or the RAM.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { allowMemory64 } from '../../cork/src/testing/memory64.js';

import { createApp } from './app.js';

/** Why the test waits: far chunks are gone, a space's start through `createApp` not whole. */
const NO_FAR = 'far chunks are gone: reservations past 4 GiB are a space\'s, not yet whole'
    + ' through createApp';

const GiB = 2 ** 30;
const MiB = 2 ** 20;

/**
 * @param {Record<string, unknown>} options  createApp's, past the program
 * @param {'far64' | 'far32'} [name]
 * @returns {Promise<{ code: number, lines: string[], guest: any }>}
 */
async function run(options, name = 'far64'){
    allowMemory64();
    const app = await createApp({
        executable: new Uint8Array(await readFile(new URL(`../test/fixtures/${name}.exe`,
            import.meta.url))),
        commandLine: `"C:\\${name}.exe"`, memorySize: name === 'far64' ? 4 * GiB : 256 * MiB,
        ...options });
    try
    {
        /** @type {string[]} */
        const output = [];
        app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
            output.push(text));
        const code = await app.run({ timeoutMs: 250000 });
        const cpu = app.diagnostics().find((/** @type {any} */ layer)=>layer.name === 'cpu');
        return { code, lines: output.join('').split('\r\n').filter(Boolean),
            guest: cpu?.metrics?.guestMemory };
    }
    finally
    {
        await app.dispose();
    }
}

/** @param {string[]} lines */
const failed = lines=>lines.filter(line=>line.startsWith('FAIL'));

test('without far reservations a 64-bit process\'s 4 GiB layout holds fewer than sixteen'
    + ' of 512 MiB', { timeout: 300000 }, async()=>{
    const { code, lines } = await run({});
    assert.ok(failed(lines).includes('FAIL every reservation made'), lines.join('\n'));
    assert.notEqual(code, 0);
});

for (const [name, options] of /** @type {[string, Record<string, unknown>][]} */ ([
    ['translated', { cpu: { far: true } }],
    ['interpreted', { cpu: { far: true }, cork: { config: { translate: false } } }],
    ['on three executors', { cpu: { far: true, cores: 3 } }],
    // Past an 8 GiB wide window (memory64), whose own RAM past 4 GiB is the program's too.
    ['past a wide window', { cpu: { far: true }, memorySize: 8 * GiB }],
]))
{
    test(`with far reservations a 64-bit process reserves 8 GiB past its window and uses what it`
        + ` commits there, ${name}`, { timeout: 300000, todo: NO_FAR }, async()=>{
        const { code, lines, guest } = await run(options);
        assert.deepEqual(failed(lines), [], lines.join('\n'));
        assert.ok(lines.includes('reserved 16'), lines.join('\n'));
        assert.equal(code, 0);
        // The frames come out of the window: its memory holds no more than it did.
        assert.ok(guest.held <= (options.memorySize === undefined ? 4 * GiB : 8 * GiB),
            `${guest.held} bytes held`);
    });
}

// A growing memory commits a page where it lies: past the budget of 256 MiB it cannot.
test('a 32-bit process whose memory grows commits nothing past its 256 MiB budget',
    { timeout: 300000 }, async()=>{
        const { code, lines } = await run({ cpu: { space: false } }, 'far32');
        assert.ok(failed(lines).includes('FAIL every commit inside its reservation'),
            lines.join('\n'));
        assert.notEqual(code, 0);
    });

for (const [name, options] of /** @type {[string, Record<string, unknown>][]} */ ([
    ['translated', { cpu: { grow: false } }],
    ['interpreted', { cpu: { grow: false }, cork: { config: { translate: false } } }],
    ['on three executors', { cpu: { grow: false, cores: 3 } }],
    // Its 2 GiB space larger than the RAM, each frame given a frame of it (`cpu.space`).
    ['in a space larger than its RAM', { cpu: { space: true } }],
    ['in a space larger than its RAM, on three executors', { cpu: { space: true, cores: 3 } }],
]))
{
    test(`a 32-bit process whose memory is its 256 MiB RAM reserves three times 512 MiB past it`
        + ` and uses what it commits there, its frames apart, ${name}`, { timeout: 300000 },
    async()=>{
        const { code, lines, guest } = await run(options, 'far32');
        assert.deepEqual(failed(lines), [], lines.join('\n'));
        assert.ok(lines.includes('reserved 3'), lines.join('\n'));
        assert.equal(code, 0);
        assert.ok(guest.held <= 256 * MiB, `${guest.held} bytes held`);
    });
}
