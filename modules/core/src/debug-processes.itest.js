/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The page's look at one process by its id answers for that process: the
 * first is the program the page started even while a child it started runs,
 * though the facade speaks for the child started last.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];
/** @param {string} text */
const ascii = text=>[...text].map(character=>character.charCodeAt(0)).concat(0);

/** CreateProcess, then WaitForSingleObject(INFINITE) on the child. */
const parent = ()=>buildExe({
    imports: { 'KERNEL32.dll': ['CreateProcessA', 'WaitForSingleObject'] },
    data: {
        command: ascii('C:\\App\\child.exe'),
        startup: [...u32(68), ...new Array(64).fill(0)],
        info: new Array(16).fill(0),
    },
    codeSize: 0x80,
    code: ({ iat, at })=>[
        0x68, ...u32(at('info')), 0x68, ...u32(at('startup')),
        0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0,
        0x68, ...u32(at('command')), 0x6a, 0,
        0xff, 0x15, ...u32(iat('CreateProcessA')),
        0x6a, 0xff, 0xff, 0x35, ...u32(at('info')),
        0xff, 0x15, ...u32(iat('WaitForSingleObject')),
        0xeb, 0xfe,
    ],
});

/** A child that sleeps for ever. */
const child = ()=>buildExe({
    imports: { 'KERNEL32.dll': ['Sleep'] },
    code: ({ iat })=>[0x6a, 0xff, 0xff, 0x15, ...u32(iat('Sleep')), 0xeb, 0xf7],
});

test('the first process by its id is the program, not the child the facade speaks for',
    { timeout: 120_000 }, async t=>{
        const app = /** @type {any} */ (await createApp({
            executable: parent(),
            imagePath: 'C:\\App\\parent.exe',
            storage: { load: async()=>({ files: [
                { path: 'C:\\App\\child.exe', bytes: child() }] }) },
        }));
        t.after(()=>app.dispose());
        const running = app.run({ timeoutMs: 60_000 }).catch(()=>null);
        const until = Date.now() + 60_000;
        while (app.debug.processes().length < 2 && Date.now() < until)
        {
            await new Promise(resolve=>setTimeout(resolve, 20));
        }
        const [first, second] = app.debug.processes();
        assert.ok(second, 'the child stands');
        /** @param {number} id */
        const calls = async id=>JSON.stringify((await app.debug.diagnosticsOf(id))
            .find((/** @type {any} */ table)=>table.name === 'bridge').metrics.byFunction);
        assert.match(await calls(first.id), /CreateProcessA/, 'the program made the call');
        assert.doesNotMatch(await calls(second.id), /CreateProcessA/, 'the child did not');
        const { processes, missing } = await app.debug.figures('sharedTime.heldMs,byFunction');
        assert.deepEqual(processes.map((/** @type {any} */ one)=>[one.id,
            /CreateProcessA/.test(JSON.stringify(one.figures['bridge.byFunction']))]),
        [[first.id, true], [second.id, false]], 'figures by name of each process, its own');
        assert.deepEqual(missing, ['sharedTime.heldMs'], 'a table in text is read whole');
        // Every name tools/live/DIAGNOSING.md says to ask for is there to be asked.
        const page = readFileSync(new URL('../../../tools/live/DIAGNOSING.md', import.meta.url),
            'utf8').split('### The figures by name')[1].split('\n## ')[0];
        const told = [...page.matchAll(/^\| (`.+?) \|/gm)].flatMap(row=>
            [...row[1].matchAll(/`(\w+)`/g)].map(name=>name[1]));
        assert.ok(told.length >= 6, told.join());
        assert.deepEqual((await app.debug.figures(told)).missing, [], 'each documented name');
        const use = await app.debug.memoryUse([0.2]);
        assert.ok(use.spaces.length >= 1 && use.spaces.every((/** @type {any} */ one)=>
            one.why ?? one.held > 0), 'what each process uses of its memory, or why not');
        // Neither program ends by itself, and a stop only ends the slice: the run was waited
        // out to its limit, a minute.
        await app.dispose();
        await running;
    });

test('the counters of a process in a worker of its own are read where they lie, unasked',
    { timeout: 120_000 }, async t=>{
        const app = /** @type {any} */ (await createApp({ executable: parent(),
            imagePath: 'C:\\App\\parent.exe', concurrency: 4, storage: { load: async()=>(
                { files: [{ path: 'C:\\App\\child.exe', bytes: child() }] }) } }));
        t.after(()=>app.dispose());
        const running = app.run({ timeoutMs: 60_000 }).catch(()=>null);
        const until = Date.now() + 60_000;
        /** @type {any} */
        let counters = null;
        while (!(counters?.kernel?.turns > 0) && Date.now() < until)
        {
            await new Promise(resolve=>setTimeout(resolve, 20));
            const [, second] = app.debug.processes();
            counters = second ? await app.debug.countersOf(second.id) : null;
        }
        assert.ok(counters?.kernel?.turns > 0, JSON.stringify(counters)?.slice(0, 400));
        assert.equal(await app.debug.countersOf(-1), null);
        app.stop?.();
        await running;
    });
