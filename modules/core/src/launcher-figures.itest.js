/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a launcher shows while a program runs - its instructions, its memory by
 * zone, the collector's nudges, the images loaded, the bundle read - is read
 * from the run's memory as the layers write it, while the program runs on
 * executors in workers, and nothing is asked of the engine's thread or of an
 * executor for it: an executor's report crosses its link, and a running
 * game's report outgrew it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp } from './app.js';
import { createLogReader } from './layers/log/reader.js';
import { NOT_MEASURED } from './memory-zones.js';
import { assemble, buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
];

const WORKER_AT = 0x100;
/** Each thread's loop: seconds of guest code, so the figures are read while it runs. */
const SPINS = 1_500_000_000;

/** Two threads spinning at once, waited for; the program exits with 0. */
function buildProgram(){
    return buildExe({
        imports: { 'KERNEL32.dll': ['CreateThread', 'WaitForSingleObject', 'ExitProcess'] },
        codeSize: 0x200,
        data: { first: u32(0), second: u32(0) },
        code: ({ iat, at, code })=>{
            /** @param {string} name */
            const call = name=>[0xff, 0x15, ...u32(iat(name))];
            /** CreateThread(NULL, 0, worker, NULL, 0, NULL) into `slot` @param {string} slot */
            const start = slot=>[0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, 0x68, ...u32(code(WORKER_AT)),
                0x6a, 0x00, 0x6a, 0x00, ...call('CreateThread'), 0xa3, ...u32(at(slot))];
            /** WaitForSingleObject([slot], INFINITE) @param {string} slot */
            const wait = slot=>[0x6a, 0xff, 0xff, 0x35, ...u32(at(slot)),
                ...call('WaitForSingleObject')];
            const main = [...start('first'), ...start('second'), ...wait('first'),
                ...wait('second'), 0x6a, 0x00, ...call('ExitProcess')];
            const worker = assemble([
                0xb9, ...u32(SPINS), //                    mov ecx, SPINS
                { label: 'spin' },
                0x49, { jump: 'jnz', to: 'spin' }, //      dec ecx
                0x31, 0xc0, 0xc2, 0x04, 0x00, //           xor eax, eax; ret 4
            ]);
            return [...main, ...new Array(WORKER_AT - main.length).fill(0xcc), ...worker];
        },
    });
}

/**
 * The figures a launcher reads while a program runs, as it reads them: the
 * log's reader over the run's memory, which its keeper is built on.
 *
 * @param {ReturnType<typeof createLogReader>} reader
 */
const launcherFigures = reader=>({
    cpu: reader.counters('cpu'),
    zones: reader.zones(),
    loader: reader.counters('loader'),
    app: reader.counters('app'),
});

test('a launcher reads its figures from the run\'s memory while a program runs on executors,'
    + ' asking nothing of an executor', { timeout: 240_000 }, async t=>{
    const app = await createApp({ executable: buildProgram(),
        cpu: { cores: 3, gcNudge: { everyMs: 5, bytes: 4096 } } });
    t.after(()=>app.dispose());
    const reader = createLogReader({ memory: app.log.memory() });

    const run = { ended: false };
    const ran = app.run({ timeoutMs: 200_000 }).finally(()=>{
        run.ended = true;
    });
    /** @type {ReturnType<typeof launcherFigures>[]} */
    const read = [launcherFigures(reader)];
    while (!run.ended)
    {
        await sleep(25);
        read.push(launcherFigures(reader));
    }
    assert.equal(await ran, 0);

    assert.ok(read.length >= 3, `read while it ran (${read.length} times)`);
    for (const figures of read)
    {
        assert.equal(figures.cpu.executorReports, 0, 'nothing asked of an executor');
    }
    const last = read[read.length - 1];
    // No frame is ever presented: the instructions move as the guest retires them.
    const retired = read.map(figures=>figures.cpu.instructions);
    assert.ok(retired[retired.length - 1] > retired[0], `the instructions moved (${retired})`);
    assert.ok(last.cpu.gcNudging === 1 && last.cpu.gcNudges > 0,
        `the collector's nudges, as made (${last.cpu.gcNudges})`);
    const guest = last.zones.guest.bytes;
    assert.ok(typeof guest === 'number' && guest > 0,
        `the guest's memory, as its account holds it (${guest})`);
    assert.equal(typeof last.zones.translation.bytes, 'number');
    assert.ok(read.some(figures=>figures.zones.heaps.pools['cpu.executors'] === NOT_MEASURED),
        'what the other executors hold is not measured here, never counted as nothing');
    assert.ok(last.loader.images >= 1, `the images loaded (${last.loader.images})`);
    assert.deepEqual(last.app, { 'bundle.distinct': 0, 'bundle.rangeBytes': 0 },
        'no bundle, none read');
});
