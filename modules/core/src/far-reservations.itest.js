/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Reservations past the RAM, through `createApp`: a 64-bit program reserves
 * sixteen times 512 MiB less a page past 4 GiB of its space, a 32-bit one three
 * past its 256 MiB RAM in its 2 GiB space, as a Unity player does, commits a
 * megabyte of each, writes and reads it, copies from one into the next, touches
 * what it did not commit and queries it (`test/fixtures/src/far.c` says each
 * check). The 64-bit 4 GiB layout holds seven of them; a space holds every one -
 * translated, interpreted, and on three executors - while its RAM holds only
 * what was committed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { allowMemory64, ifRoom } from '../../cork/src/testing/memory64.js';
import { createMemory } from '@bottlify/cellar';
import { createApp } from './app.js';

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
        commandLine: `"C:\\${name}.exe"`, memorySize: name === 'far64' ? 2 * GiB : 256 * MiB,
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

test('a 64-bit process\'s 4 GiB layout holds fewer than sixteen of 512 MiB',
    { timeout: 300000 }, async()=>{
        const { code, lines } = await run({ memorySize: 4 * GiB, cpu: { space: false } });
        assert.ok(failed(lines).includes('FAIL every reservation made'), lines.join('\n'));
        assert.notEqual(code, 0);
    });

for (const [name, options] of /** @type {[string, Record<string, unknown>][]} */ ([
    ['translated', {}],
    ['interpreted', { cork: { config: { translate: false } } }],
    ['on three executors', { cpu: { cores: 3 } }],
]))
{
    test(`a 64-bit process in its space reserves 8 GiB past 4 GiB and uses what it commits there,`
        + ` ${name}`, { timeout: 300000 }, async()=>{
        const { code, lines, guest } = await run(options);
        assert.deepEqual(failed(lines), [], lines.join('\n'));
        assert.ok(lines.includes('reserved 16'), lines.join('\n'));
        assert.equal(code, 0);
        assert.ok(guest.held <= 2 * GiB, `${guest.held} bytes held`);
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
    ['translated', {}],
    ['interpreted', { cork: { config: { translate: false } } }],
    ['on three executors', { cpu: { cores: 3 } }],
]))
{
    test(`a 32-bit process in a space past its 256 MiB RAM reserves three times 512 MiB past it`
        + ` and uses what it commits there, its frames apart, ${name}`, { timeout: 300000 },
    async()=>{
        const { code, lines, guest } = await run(options, 'far32');
        assert.deepEqual(failed(lines), [], lines.join('\n'));
        assert.ok(lines.includes('reserved 3'), lines.join('\n'));
        assert.equal(code, 0);
        assert.ok(guest.held <= 256 * MiB, `${guest.held} bytes held`);
    });
}

/**
 * A run's memory past 4 GiB, a memory64, its first 4 GiB of pages taken: the frames a process
 * is given lie past 4 GiB of it, where only an 8-byte entry reaches. Half a GiB past them: a
 * host that commits a memory's pages (Windows) commits all of it.
 */
async function highRun(){
    const memory = await createMemory({ memory: { hot: 4.5 * GiB } });
    const taken = memory.pages.takeRun(2 ** 16);
    if (taken === null)
    {
        // The memory would not grow to them: the host has no room (`ifRoom`).
        throw new RangeError('could not allocate the low 4 GiB of the run memory');
    }
    assert.ok(taken.page < 2 ** 16, 'the low 4 GiB taken');
    return memory;
}

// A run's memory past 4 GiB is a memory64, its frame entries 8 bytes: every process of the run
// lives in it, a 32-bit one as a 64-bit one, its frames anywhere in its 8 GiB.
for (const name of /** @type {const} */ (['far64', 'far32']))
{
    for (const [how, options] of /** @type {[string, Record<string, unknown>][]} */ ([
        ['translated', {}],
        ['interpreted', { cork: { config: { translate: false } } }],
        ['on three executors', { cpu: { cores: 3 } }],
    ]))
    {
        test(`a ${name === 'far64' ? 64 : 32}-bit process in a memory64, its frames past 4 GiB of`
            + ` it, reserves past its RAM and uses what it commits there, ${how}`,
        { timeout: 300000 }, ifRoom(async()=>{
            const { code, lines } = await run({ memorySize: 8 * GiB, run: await highRun(),
                ...options }, name);
            assert.deepEqual(failed(lines), [], lines.join('\n'));
            assert.ok(lines.includes(name === 'far64' ? 'reserved 16' : 'reserved 3'),
                lines.join('\n'));
            assert.equal(code, 0);
        }));
    }
}
