/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The package's `createApp` on a thread with no worker and no display: the
 * engine behind the port protocol, answering the same controller a page holds.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from '../index.js';
import { endsWithoutLoss } from '../loss.fixture.js';
import { buildExe } from '../../../../tools/fixtures/make-pe.mjs';
import { programOf } from '../../../../tools/fixtures/file-programs.mjs';

/** Works and sleeps by turns until it is stopped. */
const BUSY = ()=>buildExe({
    imports: { 'KERNEL32.dll': ['Sleep'] },
    code: ({ iat })=>[
        0xb9, 0x00, 0x00, 0x02, 0x00, // mov ecx, 0x20000
        0x49, 0x75, 0xfd, // dec ecx; jnz
        0x6a, 0x01, 0xff, 0x15, // Sleep(1)
        ...[0, 8, 16, 24].map(at=>(iat('Sleep') >>> at) & 0xff),
        0xeb, 0xee, // jmp back to mov
    ],
});

const FIXTURE = new URL('../../test/fixtures/hello.exe', import.meta.url);

test('a local start borrows the executable unless its owner requests transfer',
    { timeout: 60_000 }, async t=>{
        const Channel = globalThis.MessageChannel;
        let opened = 0;
        globalThis.MessageChannel = class extends Channel {
            constructor(){
                super();
                opened++;
            }
        };
        t.after(()=>{
            globalThis.MessageChannel = Channel;
        });
        const bytes = await readFile(FIXTURE);
        for (const move of [false, true])
        {
            const executable = new Uint8Array(bytes);
            const app = await createApp({ host: 'thread', executable,
                transfer: move ? [executable.buffer] : [] });
            try
            {
                assert.equal(opened, move ? 1 : 0);
                assert.equal(executable.byteLength, move ? 0 : bytes.length);
                assert.equal(await app.run(), 0);
            }
            finally
            {
                await app.dispose();
            }
        }
    });

test('hello.exe runs through the package entry, headless, on this thread',
    { timeout: 30_000 }, async t=>{
        const exe = await readFile(FIXTURE);
        const app = await createApp({
            host: 'thread',
            executable: new Uint8Array(exe),
        });
        endsWithoutLoss(t, app);
        assert.equal(app.host, 'thread');
        assert.equal(app.canvas, null);

        // `libraries` is one of `buildApp`'s construction-time events: emitted
        // before `createApp`'s own promise settles, so a handler registered
        // the documented way -- after `await createApp(...)` -- always
        // subscribes after the fact. Through the real engine and the real
        // host protocol (no fake in the middle), not just the wire's fake
        // transport in `remote.test.js`.
        const librariesSeen = await new Promise(resolve=>{
            app.on('libraries', (/** @type {any} */ payload)=>resolve(payload));
        });
        assert.ok(Array.isArray(librariesSeen.loaded),
            'the construction-time emission reached a handler registered after createApp resolved');

        /** @type {string[]} */
        const output = [];
        app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
            output.push(text));
        const code = await app.run({ maxTurns: 200000, timeoutMs: 30_000 });
        assert.equal(code, 0);
        assert.equal(output.join(''), 'Hello from Bottlify\r\n');

        const layers = await app.diagnostics();
        const cpu = layers.find((/** @type {any} */ layer)=>layer.name === 'cpu');
        assert.ok(cpu.metrics.instructions > 0, 'the reads that cross the port answer as promises');
        assert.ok((await app.log.recent(10)).length >= 0, 'the keeper answers with a promise');
    });

test('hello.exe runs the same with concurrency, its engine fed through the inbound ring',
    { timeout: 30_000 }, async t=>{
        const exe = await readFile(FIXTURE);
        const app = await createApp({
            host: 'thread',
            executable: new Uint8Array(exe),
            concurrency: 2,
        });
        endsWithoutLoss(t, app);
        /** @type {string[]} */
        const output = [];
        app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
            output.push(text));
        const code = await app.run({ maxTurns: 200000, timeoutMs: 30_000 });
        assert.equal(code, 0);
        assert.equal(output.join(''), 'Hello from Bottlify\r\n');
        const layers = await app.diagnostics();
        const metrics = layers.find((/** @type {any} */ layer)=>layer.name === 'app').metrics;
        assert.equal(metrics.concurrency, 2);
        assert.deepEqual(Object.keys(metrics.pacing),
            ['drained', 'yields', 'slept', 'sleptMs', 'woken', 'heard'],
            'the ring pacing counted the run');
    });

test('with concurrency a translation batch is heard by the doorbell its worker rings',
    { timeout: 60000 }, async t=>{
        // A loop hot enough to be translated, then ExitProcess(0).
        const executable = buildExe({
            imports: { 'KERNEL32.dll': ['ExitProcess'] },
            code: ({ iat })=>[
                0xb9, 0x00, 0x00, 0x00, 0x04, // mov ecx, 0x4000000
                0x40, // inc eax
                0x49, // dec ecx
                0x75, 0xfc, // jnz back to inc eax
                0x6a, 0x00, 0xff, 0x15,
                ...[0, 8, 16, 24].map(at=>(iat('ExitProcess') >>> at) & 0xff),
            ],
        });
        const app = await createApp({
            host: 'thread',
            executable,
            concurrency: 2,
            cork: { config: { worker: true } },
        });
        endsWithoutLoss(t, app);
        assert.equal(await app.run({ timeoutMs: 50000 }), 0);
        const layers = await app.diagnostics();
        const metrics = layers.find((/** @type {any} */ layer)=>layer.name === 'app').metrics;
        const cpu = layers.find((/** @type {any} */ layer)=>layer.name === 'cpu').metrics;
        assert.ok(cpu.cork.regions > 0, 'the loop was translated');
        // Counted per yield the doorbell brought forward, not per message: two
        // posted between two looks are one yield.
        assert.ok(metrics.pacing.heard >= 1, `the worker's answers were heard: ${
            JSON.stringify(metrics.pacing)}`);
    });

test('with concurrency a program parked in a message box is sent the page\'s keys and answers',
    { timeout: 90000 }, async t=>{
        // MessageBoxA(0, text, text, MB_YESNO), then ExitProcess(its answer).
        const u32 = (/** @type {number} */ value)=>[0, 8, 16, 24].map(at=>(value >>> at) & 0xff);
        const executable = buildExe({
            imports: { 'USER32.dll': ['MessageBoxA'], 'KERNEL32.dll': ['ExitProcess'] },
            data: { text: [...Buffer.from('Run in safe mode?'), 0] },
            code: ({ iat, at })=>[
                0x6a, 0x04, 0x68, ...u32(at('text')), 0x68, ...u32(at('text')), 0x6a, 0x00,
                0xff, 0x15, ...u32(iat('MessageBoxA')),
                0x50, 0xff, 0x15, ...u32(iat('ExitProcess')),
            ],
        });
        const app = await createApp({ host: 'thread', executable, concurrency: 2,
            cpu: { cores: 2 } });
        endsWithoutLoss(t, app);
        // The page presses Enter while the box stands, through its link, as a person would.
        const pressing = setInterval(()=>{
            app.input.send({ kind: 'key', code: 'Enter', down: true });
            app.input.send({ kind: 'key', code: 'Enter', down: false });
        }, 100);
        t.after(()=>clearInterval(pressing));
        assert.equal(await app.run({ timeoutMs: 60000 }), 6,
            'the box answered its default, Yes (IDYES)');
    });

test('after dispose() every call answers for what the page still has, or says disposed',
    { timeout: 60_000 }, async()=>{
        const app = /** @type {any} */ (await createApp({ host: 'thread',
            executable: programOf(32, [{ call: 'CreateFileA', into: 'file',
                with: [{ text: 'C:\\saved.bin' }, 0x40000000, 0, 0, 2, 0, 0] },
            { call: 'WriteFile', with: [{ of: 'file' }, { to: 'done' }, 4, { to: 'done' }, 0] },
            { call: 'CloseHandle', with: [{ of: 'file' }] }]) }));
        assert.equal(await app.run({ timeoutMs: 30_000 }), 0);
        assert.equal((await app.files.read('C:\\saved.bin'))?.length, 4);
        await app.dispose();
        /** What a call answers of the page's own, with nothing asked of the engine. */
        const answers = new Set(['on', 'dispose', 'traffic', 'frames', 'attachLog', 'detachLog',
            'log.areas', 'log.memory', 'input.detach', 'input.send', 'input.poll', 'input.route',
            'input.showKeyboard', 'input.hideKeyboard', 'input.keyboardShown', 'session.export',
            'registry', 'systemLibraries', 'session.links', 'session.directories']);
        /** @type {Record<string, any[]>} */
        const given = { on: ['exit', ()=>{}], attachLog: [()=>{}], detachLog: [()=>{}],
            'files.read': ['C:\\saved.bin'], 'files.list': ['C:\\'],
            'log.setLevel': ['call.cpu', 'info'], 'log.setDefaultLevel': ['info'],
            'input.send': [{ kind: 'key', code: 'KeyA', down: true }] };
        const calls = Object.entries(app).flatMap(([name, value])=>typeof value === 'function'
            ? [[name, value]] : value && typeof value === 'object' && name !== 'canvas'
                ? Object.entries(value).filter(([, inner])=>typeof inner === 'function')
                    .map(([inner, call])=>[`${name}.${inner}`, call]) : []);
        assert.ok(calls.length > 40, `${calls.length} calls looked at`);
        for (const [name, call] of calls)
        {
            if (name === 'input.attach')
            {
                // Takes a canvas, and there is none here.
                continue;
            }
            /** @type {any} */
            let refused = null;
            try
            {
                await call(...given[name] ?? []);
            }
            catch (e){
                refused = e;
            }
            assert.equal(refused?.reason, answers.has(name) ? undefined : 'disposed',
                `${name}: ${refused?.message ?? 'answered'}`);
        }
    });

test('a view that follows a run reads the program\'s figures where they lie, however many'
    + ' processes run at once', { timeout: 120000 }, async t=>{
    for (const concurrency of /** @type {const} */ ([1, 2]))
    {
        const app = await createApp({ host: 'thread', executable: BUSY(), concurrency });
        endsWithoutLoss(t, app);
        const running = app.run({ timeoutMs: 60000 }).catch(()=>null);
        /** @type {any} */
        let live = null;
        while (!(live?.instructions > 0))
        {
            await new Promise(resolve=>setTimeout(resolve, 20));
            live = await app.log.live();
        }
        const before = app.traffic().request;
        const [later, zones, cpu, modules] = await Promise.all([app.log.live(), app.log.zones(),
            app.log.counters('cpu'), app.log.guestByModule(), app.log.frames(8)]);
        assert.ok(later.instructions >= live.instructions && cpu.instructions > 0);
        assert.ok(later.regions.length > 0 && later.phases.length > 0, 'its regions and phases');
        assert.ok(zones.guest.bytes > 0 && zones.translation.bytes > 0,
            `concurrency ${concurrency}: ${JSON.stringify(zones)}`);
        assert.ok(Object.keys(zones.heaps.pools).length > 0);
        assert.ok(Object.keys(modules).length > 0);
        assert.equal(app.traffic().request, before, 'nothing was asked of the engine');
        await app.dispose();
        await running;
    }
});

test('after dispose() every call answers for what the page still has, or says disposed',
    { timeout: 60_000 }, async()=>{
        const app = /** @type {any} */ (await createApp({ host: 'thread',
            executable: programOf(32, [{ call: 'CreateFileA', into: 'file',
                with: [{ text: 'C:\\saved.bin' }, 0x40000000, 0, 0, 2, 0, 0] },
            { call: 'WriteFile', with: [{ of: 'file' }, { to: 'done' }, 4, { to: 'done' }, 0] },
            { call: 'CloseHandle', with: [{ of: 'file' }] }]) }));
        assert.equal(await app.run({ timeoutMs: 30_000 }), 0);
        assert.equal((await app.files.read('C:\\saved.bin'))?.length, 4);
        await app.dispose();
        /** What a call answers of the page's own, with nothing asked of the engine. */
        const answers = new Set(['on', 'dispose', 'traffic', 'frames', 'attachLog', 'detachLog',
            'log.areas', 'log.memory', 'input.detach', 'input.send', 'input.poll', 'input.route',
            'input.showKeyboard', 'input.hideKeyboard', 'input.keyboardShown', 'session.export',
            'registry', 'systemLibraries', 'session.links', 'session.directories']);
        /** @type {Record<string, any[]>} */
        const given = { on: ['exit', ()=>{}], attachLog: [()=>{}], detachLog: [()=>{}],
            'files.read': ['C:\\saved.bin'], 'files.list': ['C:\\'],
            'log.setLevel': ['call.cpu', 'info'], 'log.setDefaultLevel': ['info'],
            'input.send': [{ kind: 'key', code: 'KeyA', down: true }] };
        const calls = Object.entries(app).flatMap(([name, value])=>typeof value === 'function'
            ? [[name, value]] : value && typeof value === 'object' && name !== 'canvas'
                ? Object.entries(value).filter(([, inner])=>typeof inner === 'function')
                    .map(([inner, call])=>[`${name}.${inner}`, call]) : []);
        assert.ok(calls.length > 40, `${calls.length} calls looked at`);
        for (const [name, call] of calls)
        {
            if (name === 'input.attach')
            {
                // Takes a canvas, and there is none here.
                continue;
            }
            /** @type {any} */
            let refused = null;
            try
            {
                await call(...given[name] ?? []);
            }
            catch (e){
                refused = e;
            }
            assert.equal(refused?.reason, answers.has(name) ? undefined : 'disposed',
                `${name}: ${refused?.message ?? 'answered'}`);
        }
    });
