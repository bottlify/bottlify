/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run's report tells every process of it, a launcher and its game: those standing and those
 * over, on the engine's thread and in workers, each with what its own translators counted.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { threadsProgram } from '../../../tools/fixtures/threads-program.mjs';

const WORKER = new URL('../../cork/src/runtime/translator.worker.js', import.meta.url).href;
/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];
/** @param {string} text */
const ascii = text=>[...text].map(character=>character.charCodeAt(0)).concat(0);
/** mov ecx, `rounds`; L: inc eax; dec ecx; jnz L @param {number} rounds */
const loop = rounds=>[0xb9, ...u32(rounds), 0x40, 0x49, 0x75, 0xfc];

/** Its being there tells a launcher that waits for it to end its game. */
const ENOUGH = 'C:\\App\\enough';

/** Works, starts a child, waits for it `ms`, ends it with 9 if it still runs, and exits.
 * @param {number} ms @param {boolean} [told]  waits so again until `ENOUGH` is there */
const launcher = (ms, told = false)=>buildExe({
    imports: { 'KERNEL32.dll': ['CreateProcessA', 'WaitForSingleObject', 'TerminateProcess',
        'GetFileAttributesA', 'ExitProcess'] },
    data: { enough: ascii(ENOUGH), command: ascii('C:\\App\\game.exe'),
        startup: [...u32(68), ...new Array(64).fill(0)],
        info: new Array(16).fill(0) },
    codeSize: 0x100,
    code: ({ iat, at })=>[...loop(300_000),
        0x68, ...u32(at('info')), 0x68, ...u32(at('startup')),
        0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0,
        0x68, ...u32(at('command')), 0x6a, 0, 0xff, 0x15, ...u32(iat('CreateProcessA')),
        0x68, ...u32(ms), 0xff, 0x35, ...u32(at('info')),
        0xff, 0x15, ...u32(iat('WaitForSingleObject')),
        // GetFileAttributesA(ENOUGH); inc eax; jz back to the wait's first push
        ...told ? [0x68, ...u32(at('enough')), 0xff, 0x15, ...u32(iat('GetFileAttributesA')),
            0x40, 0x74, -31 & 0xff] : [],
        0x6a, 9, 0xff, 0x35, ...u32(at('info')), 0xff, 0x15, ...u32(iat('TerminateProcess')),
        0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess'))],
});

/** Works and exits with 7, or works for ever. @param {boolean} ends */
const game = ends=>buildExe({ imports: { 'KERNEL32.dll': ['ExitProcess'] }, codeSize: 0x40,
    code: ({ iat })=>[...loop(400_000_000),
        ...ends ? [0x6a, 7, 0xff, 0x15, ...u32(iat('ExitProcess'))] : [0xeb, 0xfe]] });

/** @param {Uint8Array} executable @param {Uint8Array} child @param {any} how */
const run = async(executable, child, how)=>/** @type {any} */ (await createApp({ executable,
    imagePath: 'C:\\App\\launcher.exe', cork: { config: { workerUrl: WORKER } },
    storage: { load: async()=>({ files: [{ path: 'C:\\App\\game.exe', bytes: child }] }) },
    ...how }));

/** Each count of the list's rows and what came before them is in the sum. @param {any} told */
function addsUp(told){
    const all = told.processes.reduce((/** @type {number} */ sum, /** @type {any} */ one)=>
        sum + (one.instructions ?? 0), told.sumEarlier.instructions);
    assert.equal(told.sum.instructions, all);
    const regions = told.processes.reduce((/** @type {number} */ sum, /** @type {any} */ one)=>
        sum + [one, ...one.executors ?? []].reduce((held, each)=>
            held + (each.cork?.regions ?? 0), 0), 0);
    assert.equal(told.sum.regions, regions);
}

for (const [where, how] of /** @type {const} */ ([['in a worker', { concurrency: 4 }],
    ['on the engine\'s thread', { concurrency: 1 }]]))
{
    test(`a launcher's game that is over is in the report with its own counts, ${where}`,
        { timeout: 120_000 }, async t=>{
            const app = await run(launcher(0xffffffff), game(true), how);
            t.after(()=>app.dispose());
            assert.equal(await app.run({ timeoutMs: 60_000 }), 0);
            const { processes: told } = await app.report();
            assert.deepEqual(told.processes.map((/** @type {any} */ one)=>
                [one.image, one.state, one.code]),
            [['C:\\App\\launcher.exe', 'ended', undefined], ['C:\\App\\game.exe', 'ended', 7]]);
            const [first, second] = told.processes;
            assert.ok(first.instructions >= 900_000, `${first.instructions}`);
            assert.ok(second.instructions >= 1_200_000_000, `${second.instructions}`);
            assert.ok(second.sum.modules > 0 && second.cork.retired > 0, 'its own translator\'s');
            assert.notEqual(first.id, second.id);
            addsUp(told);
        });

    test(`and one that still plays, ${where}`, { timeout: 120_000 }, async t=>{
        const app = await run(launcher(0xffffffff), game(false), how);
        const running = app.run({ timeoutMs: 60_000 }).catch(()=>null);
        t.after(async()=>{
            await app.dispose();
            await running;
        });
        /** @type {any} */
        let told;
        for (let turn = 0; turn < 500; turn++)
        {
            told = await app.debug.accounts();
            if (told.processes[1]?.cork?.regions > 0)
            {
                break;
            }
            await new Promise(resolve=>setTimeout(resolve, 50));
        }
        assert.deepEqual(told.processes.map((/** @type {any} */ one)=>[one.image, one.state]),
            [['C:\\App\\launcher.exe', 'standing'], ['C:\\App\\game.exe', 'standing']]);
        assert.ok(told.processes[1].cork.regions > 0);
        addsUp(told);
    });
}

test('a game ended from outside has what each of its executors did', { timeout: 120_000 },
    async t=>{
        const app = await run(launcher(50, true),
            threadsProgram({ rounds: 0x7fffffff, threads: 3, turns: 16 * 4096 }),
            { concurrency: 4, cpu: { cores: 3 } });
        t.after(()=>app.dispose());
        const ended = app.run({ timeoutMs: 100_000 });
        // An executor opens after three seconds of threads that wait for one (`executor-need.js`),
        // and on a loaded machine whenever it can: the game is ended once one has worked.
        let worked = false;
        for (const until = performance.now() + 80_000; !worked && performance.now() < until;)
        {
            await new Promise(resolve=>setTimeout(resolve, 50));
            const [, second] = (await app.debug.accounts()).processes;
            worked = second?.executors?.some((/** @type {any} */ one)=>one.cork?.allRetired > 0);
        }
        assert.ok(worked, 'no executor of the game worked in 80 s');
        app.files.write(ENOUGH, new Uint8Array(1));
        await ended;
        const { processes: [, second] } = await app.debug.accounts();
        assert.deepEqual([second.state, second.code], ['ended', 9]);
        assert.ok(second.executors.length > 0, 'its threads ran beside each other');
        for (const one of second.executors)
        {
            assert.ok(one.why !== undefined || one.cork.allRetired > 0, JSON.stringify(one));
        }
        assert.ok(second.executors.some((/** @type {any} */ one)=>one.cork?.allRetired > 0),
            JSON.stringify(second.executors.map((/** @type {any} */ one)=>one.why)));
        assert.ok(second.sum.allRetired > second.cork.allRetired, 'the sum has them');
    });

test('and one that plays has them too, each executor asked as it runs', { timeout: 120_000 },
    async t=>{
        const app = await run(launcher(0xffffffff),
            threadsProgram({ rounds: 0x7fffffff, threads: 3, turns: 16 * 4096 }),
            { concurrency: 4, cpu: { cores: 3 } });
        const running = app.run({ timeoutMs: 90_000 }).catch(()=>null);
        t.after(async()=>{
            await app.dispose();
            await running;
        });
        /** @type {any} */
        let told;
        for (let turn = 0; turn < 300 && !(told?.executors?.[0]?.cork?.allRetired > 0); turn++)
        {
            await new Promise(resolve=>setTimeout(resolve, 50));
            [, told] = (await app.report()).processes.processes;
        }
        assert.equal(told.state, 'standing');
        assert.ok(told.sum.allRetired > told.cork.allRetired, JSON.stringify(told.executors));
    });

test('a program that did not start is told as not measured, not left out', { timeout: 120_000 },
    async t=>{
        const app = await run(launcher(1000), new Uint8Array(64), { concurrency: 4 });
        t.after(()=>app.dispose());
        await app.run({ timeoutMs: 60_000 });
        const { processes } = await app.debug.accounts();
        assert.equal(processes.length, 2, JSON.stringify(processes.map((/** @type {any} */ one)=>
            one.image)));
        assert.match(processes[1].why, /^not measured: ./);
    });
