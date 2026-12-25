/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * `stop()` ends the run wherever its program is: `run()` rejects once, with the reason `stopped`,
 * no failure is told, and every process is gone while the engine still answers what is asked of
 * it, until it is disposed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { programOf } from '../../../tools/fixtures/file-programs.mjs';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { waitingParent } from '../../../tools/fixtures/spawn-program.mjs';

/** jmp $: never a call into the host, nor an end. */
const spinning = ()=>buildExe({ imports: { 'KERNEL32.dll': ['ExitProcess'] },
    code: ()=>[0xeb, 0xfe] });
/** Asleep for ever: nothing of it runs that could see a flag. */
const sleeping = ()=>buildExe({ imports: { 'KERNEL32.dll': ['Sleep'] },
    code: ({ iat })=>{
        const at = iat('Sleep');
        return [0x6a, 0xff, 0xff, 0x15, at & 255, at >> 8 & 255, at >> 16 & 255, at >>> 24,
            0xeb, 0xf6];
    } });

/** Whether the program has run instructions, by the tables of the process the run began with. */
const running = (/** @type {any} */ app)=>(app.diagnostics().find(
    (/** @type {any} */ table)=>table.name === 'cpu')?.metrics?.instructions ?? 0) > 0;

/**
 * A program run and stopped once `ready` says it is there.
 *
 * @param {Record<string, any>} options
 * @param {{ ready?: (app: any) => boolean, before?: (app: any) => void }} [how]
 */
async function stopped(options, { ready = running, before = ()=>{} } = {}){
    const app = /** @type {any} */ (await createApp(/** @type {any} */ (options)));
    /** @type {any[]} */
    const errors = [];
    try
    {
        app.on('error', (/** @type {any} */ e)=>void errors.push(e.reason));
        const ran = app.run({ timeoutMs: 60_000, maxTurns: Number.MAX_SAFE_INTEGER })
            .then((/** @type {number} */ code)=>({ code }), (/** @type {any} */ error)=>({ error }));
        const until = performance.now() + 30_000;
        while (!ready(app) && performance.now() < until)
        {
            await new Promise(done=>setTimeout(done, 20));
        }
        assert.ok(ready(app), 'the program stands');
        before(app);
        app.stop();
        app.stop();
        const { code, error } = await ran;
        assert.equal(code, undefined);
        // A run that went on to its limit instead says `runaway`.
        assert.equal(error.reason, 'stopped', String(error?.stack));
        assert.deepEqual(errors, [], 'a stop is no failure of the program');
        assert.ok(app.diagnostics().length > 0, 'still there to be read');
    }
    finally
    {
        await app.dispose();
    }
}

for (const concurrency of [1, 2])
{
    for (const cores of [1, 2])
    {
        const where = `concurrency ${concurrency}, ${cores} executor${cores > 1 ? 's' : ''}`;
        test(`a program that only spins is stopped: ${where}`, { timeout: 120_000 },
            ()=>stopped({ executable: spinning(), concurrency, cpu: { cores } }));
    }
    test(`one still being built: concurrency ${concurrency}`, { timeout: 120_000 },
        ()=>stopped({ executable: spinning(), concurrency }, { ready: ()=>true }));
    test(`one asleep for ever, and one paused: concurrency ${concurrency}`, { timeout: 120_000 },
        async()=>{
            await stopped({ executable: sleeping(), concurrency });
            await stopped({ executable: spinning(), concurrency },
                { before: app=>app.pause() });
        });
    test(`a parent and the child it waits on: concurrency ${concurrency}`, { timeout: 120_000 },
        ()=>stopped({ executable: waitingParent(), concurrency,
            storage: { load: async()=>({ files: [{ path: 'C:\\a.exe', bytes: spinning() }] }) } },
        { ready: app=>app.debug.processes().length > 1 }));
}

test('a run that ended is not stopped, and the next one is not stopped for it', async()=>{
    const app = /** @type {any} */ (await createApp({ executable: buildExe({
        imports: { 'KERNEL32.dll': ['ExitProcess'] },
        code: ({ iat })=>{
            const at = iat('ExitProcess');
            return [0x6a, 7, 0xff, 0x15, at & 255, at >> 8 & 255, at >> 16 & 255, at >>> 24];
        } }) }));
    try
    {
        app.stop();
        assert.equal(await app.run(), 7, 'a stop with no run under way is nothing');
        app.stop();
    }
    finally
    {
        await app.dispose();
    }
});

/** @typedef {import('../../../tools/fixtures/file-programs.mjs').Step} Step */

/** A program that writes a word to `path` again and again, longer than any test waits.
 * @param {string} path */
const writes = path=>programOf(32, [
    { call: 'CreateFileA', into: 'f', with: [{ text: path }, 0x40000000, 3, 0, 2, 0, 0] },
    ...Array.from({ length: 60 }, ()=>/** @type {Step[]} */ ([
        { call: 'WriteFile', with: [{ of: 'f' }, { to: 'done' }, 4, { to: 'done' }, 0] },
        { call: 'Sleep', with: [100] }])).flat()]);

for (const [how, options] of /** @type {[string, Record<string, any>][]} */ ([
    ['one executor', {}], ['two executors', { cpu: { cores: 2, eager: true } }],
    ['a worker of its own', { concurrency: 2 }]]))
{
    test(`a program and its child write no more once stopped, and what they wrote is saved: ${how}`,
        { timeout: 60000 }, async()=>{
            /** @type {Map<string, number>} */
            const saved = new Map();
            const child = 'C:\\App\\child.exe';
            const parent = programOf(32, [
                { call: 'CreateProcessA', with: [{ text: child }, 0, 0, 0, 0, 0, 0, 0,
                    { to: 'v:start' }, { to: 'v:made' }] },
                { call: 'CreateFileA', into: 'f',
                    with: [{ text: 'C:\\parent.dat' }, 0x40000000, 3, 0, 2, 0, 0] },
                { call: 'WriteFile', with: [{ of: 'f' }, { to: 'done' }, 4, { to: 'done' }, 0] },
                { call: 'WaitForSingleObject', with: [{ of: 'made' }, -1] }]);
            const app = await createApp({ ...options, executable: parent,
                files: [{ path: child, bytes: writes('C:\\child.dat') }],
                storage: { load: async()=>null, save: (/** @type {any} */ session)=>{
                    for (const file of session.files)
                    {
                        saved.set(file.path.toLowerCase(), file.bytes.length);
                    }
                } } });
            // Listed, not read: the child has it open.
            const size = async()=>(await app.files.list('C:\\')).find(
                (/** @type {any} */ entry)=>entry.name === 'child.dat')?.size ?? 0;
            const ran = app.run().catch((/** @type {any} */ error)=>error.reason);
            while (await size() < 40)
            {
                await new Promise(resolve=>setTimeout(resolve, 20));
            }
            app.stop();
            assert.equal(await ran, 'stopped');
            const left = await size();
            assert.ok(left < 240, 'before its own end');
            await new Promise(resolve=>setTimeout(resolve, 300));
            assert.equal(await size(), left, 'nothing runs once the run is over');
            await app.dispose();
            assert.deepEqual([saved.get('c:\\parent.dat'), saved.get('c:\\child.dat')], [4, left]);
        });
}

test('a run stopped goes on where it is run again', async()=>{
    const app = await createApp({ executable: programOf(32, [{ call: 'Sleep', with: [1500] }]) });
    const first = app.run().catch((/** @type {any} */ error)=>error.reason);
    await new Promise(resolve=>setTimeout(resolve, 300));
    app.stop();
    assert.equal(await first, 'stopped');
    assert.equal(await app.run({ timeoutMs: 20000 }), 0, 'to its own end');
    await app.dispose();
});
