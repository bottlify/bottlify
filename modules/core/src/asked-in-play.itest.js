/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a page may ask of a process while its program plays costs the program's thread no more
 * the longer it has run: no table `diagnostics` answers walks what grows with a run - the
 * translated regions, the handles, the textures, the heap. A launcher asked two of them every
 * five seconds and held a game for a twentieth of a second each time.
 *
 * Held by work and not by time: V8 counts how often every block of our code ran while a table
 * was asked for, over a program with N of everything and one with 4N. The names are the
 * process's own, so a layer added is held to it without a line here. What the engine's own
 * methods walk in one call - a copy, a sort without a function of ours - is not seen.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from 'node:inspector/promises';
import { setFlagsFromString } from 'node:v8';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { call, importsWith, setupCode, setupData, u32 } from '../../../tools/fixtures/gl-program.mjs';

const [FEW, MANY] = [300, 1200];
/** The room of one of the program's functions, and where the first lies. */
const [ROOM, FUNCTIONS] = [32, 0x400];
const GL_TEXTURE_2D = 0x0de1;
const GL_RGBA = 0x1908;
const GL_UNSIGNED_BYTE = 0x1401;
/** What is still a table's own size and not a walk: libraries made meanwhile, a longer number. */
const SLACK = FEW;

/**
 * A program that makes `count` events, pens, heap blocks and textures, runs as many functions
 * until each is translated, and then sleeps for good.
 *
 * @param {number} count
 */
const grown = count=>buildExe({
    imports: importsWith({
        'KERNEL32.dll': ['CreateEventA', 'GetProcessHeap', 'HeapAlloc', 'Sleep'],
        'GDI32.dll': ['CreatePen'],
        'OPENGL32.dll': ['glGenTextures', 'glBindTexture', 'glTexImage2D'],
    }),
    codeSize: FUNCTIONS + count * ROOM + 64,
    data: { ...setupData(), texture: u32(0), texels: new Array(64).fill(0x7f) },
    code: ({ iat, at, code })=>{
        /** @type {number[]} */
        const bytes = [];
        const put = (/** @type {(number | number[])[]} */ ...more)=>{
            bytes.push(...more.flat());
        };
        /** Back to `to` while the last `dec edi` left it over zero. @param {number} to */
        const again = to=>{
            put(0x4f); // dec edi
            put(0x0f, 0x85, u32(to - (bytes.length + 6))); // jnz to
        };
        put(setupCode(iat, at), 0xbf, u32(count)); // mov edi, count
        const making = bytes.length;
        put(call(iat, 'CreateEventA', [0, 0, 0, 0]), call(iat, 'CreatePen', [0, 1, 0xff]),
            call(iat, 'GetProcessHeap', []));
        put(0x68, u32(200), 0x6a, 0x00, 0x50, 0xff, 0x15, u32(iat('HeapAlloc')));
        put(call(iat, 'glGenTextures', [1, at('texture')]));
        put(0xff, 0x35, u32(at('texture')), 0x68, u32(GL_TEXTURE_2D),
            0xff, 0x15, u32(iat('glBindTexture')));
        put(call(iat, 'glTexImage2D', [GL_TEXTURE_2D, 0, GL_RGBA, 4, 4, 0, GL_RGBA,
            GL_UNSIGNED_BYTE, at('texels')]));
        again(making);
        put(0xbf, u32(60)); // mov edi, 60: passes over the functions
        const pass = bytes.length;
        put(0xbe, u32(code(FUNCTIONS))); // mov esi, the first
        const each = bytes.length;
        // call esi; add esi, ROOM; cmp esi, past the last; jb each
        put(0xff, 0xd6, 0x83, 0xc6, ROOM, 0x81, 0xfe, u32(code(FUNCTIONS + count * ROOM)));
        put(0x72, each - (bytes.length + 2) & 0xff);
        again(pass);
        const rest = bytes.length;
        put(call(iat, 'Sleep', [1000]));
        put(0xeb, rest - (bytes.length + 2) & 0xff);
        for (let k = 0; k < count; k++)
        {
            put(new Array(FUNCTIONS + k * ROOM - bytes.length).fill(0x90));
            put(0xb9, u32(1000 + k % 7), 0x31, 0xc0); // mov ecx, about 1000; xor eax, eax
            const round = bytes.length;
            // add eax, its own; rol eax, 3 to 7; xor eax, ecx; dec ecx; jnz round; ret
            put(0x05, u32(Math.imul(k, 0x9e3779b1) >>> 0), 0xc1, 0xc0, 3 + k % 5, 0x31, 0xc8, 0x49);
            put(0x75, round - (bytes.length + 2) & 0xff, 0xc3);
        }
        return bytes;
    },
});

// A function V8 had optimised before it was asked to count goes uncounted.
for (const tier of ['--no-opt', '--no-maglev'])
{
    setFlagsFromString(tier);
}
const session = new Session();
session.connect();

/** How many times the blocks of our code ran in `ask`. @param {() => unknown} ask */
async function workOf(ask){
    await session.post('Profiler.enable');
    await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    try
    {
        // What the first look makes once is no part of the next.
        ask();
        await session.post('Profiler.takePreciseCoverage');
        ask();
        const { result } = await session.post('Profiler.takePreciseCoverage');
        return result.filter(({ url })=>url.startsWith('file:')).flatMap(({ functions })=>functions)
            .flatMap(({ ranges })=>ranges).reduce((sum, { count })=>sum + count, 0);
    }
    finally
    {
        await session.post('Profiler.stopPreciseCoverage');
        await session.post('Profiler.disable');
    }
}

/**
 * The work of every table a process answers, its counts and whole, once it has `count` of all.
 * @param {number} count
 */
async function askedOver(count){
    const app = await createApp({ executable: grown(count), graphics: /** @type {any} */ (
        { raster: false }) });
    const ended = app.run({ timeoutMs: 100_000 }).catch(()=>{});
    try
    {
        const cork = ()=>app.debug.tables('cpu')[0].metrics.cork;
        for (const until = performance.now() + 60_000; cork().regions < count; await sleep(200))
        {
            assert.ok(performance.now() < until, `${cork().regions} regions of ${count}`);
        }
        const [kernel] = app.debug.tables('kernel');
        assert.ok(kernel.metrics.handles.open >= count, 'the handles are open');
        const [graphics] = app.debug.tables('graphics');
        assert.ok(graphics.metrics.seam.openglHeld.levels >= count, 'the textures are held');
        /** @type {Record<string, number>} */
        const counts = {};
        /** @type {Record<string, number>} */
        const whole = {};
        for (const { name } of app.diagnostics())
        {
            counts[name] = await workOf(()=>app.diagnostics(name));
        }
        counts['every table'] = await workOf(()=>app.diagnostics());
        // And what the app answers beside its tables. `runCache` is left out: its figures are
        // Cellar's, which adds up its records for them (docs/core/api.md says so).
        for (const name of /** @type {const} */ (['storeModules', 'translationPool', 'trace']))
        {
            counts[name] = await workOf(()=>app[name]());
        }
        for (const name of ['cpu', 'kernel', 'graphics'])
        {
            whole[name] = await workOf(()=>app.debug.tables(name));
        }
        return { counts, whole };
    }
    finally
    {
        await app.dispose();
        await ended;
    }
}

test('nothing a page asks for in play costs more the more the program holds', { timeout: 240_000 },
    async()=>{
        const few = await askedOver(FEW);
        const many = await askedOver(MANY);
        assert.ok(Object.keys(many.counts).length > 12, 'every layer and the run\'s own');
        const grew = Object.entries(many.counts)
            .filter(([name, work])=>work > (few.counts[name] ?? 0) + SLACK)
            .map(([name, work])=>`${name}: ${few.counts[name]} steps, then ${work}`);
        assert.deepEqual(grew, [], 'a walk belongs in the table\'s `whole` (system/contract.js)');
        // The measure sees a walk where there is one.
        for (const [name, work] of Object.entries(many.whole))
        {
            assert.ok(work > few.whole[name] + MANY - FEW, `${name}, whole: ${
                few.whole[name]} steps, then ${work}`);
        }
    });
