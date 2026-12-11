/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The loader lock is held across a library's load and its unload, as Windows'
 * loader holds it: a thread starting meanwhile is told of its libraries
 * (DLL_THREAD_ATTACH) inside the lock, so it is never told of one being
 * unloaded under it, nor of one whose DLL_PROCESS_ATTACH has not returned.
 *
 * Unload: a worker's start stops in gate.dll's DLL_THREAD_ATTACH, inside the
 * walk of its libraries, and the main thread frees probe.dll, which comes
 * after gate.dll in that walk. FreeLibrary waits for the walk; gate.dll lets it
 * go once the free is done or after a while, and probe.dll is told of the
 * worker while it is still mapped. Without the lock the free went through, and
 * the worker called the entry point of a library no longer there.
 *
 * Load: slow.dll's DLL_PROCESS_ATTACH starts a worker and gives it time before
 * it returns; the worker's DLL_THREAD_ATTACH to slow.dll comes after it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { assemble, buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
];
/** @param {string} text */
const cString = text=>[...text].map(c=>c.charCodeAt(0)).concat(0);

const WORKER_AT = 0x100;
const CODE_SIZE = 0x120;
const DLL_PROCESS_ATTACH = 1;
const DLL_THREAD_ATTACH = 2;
/** How long gate.dll holds the worker's walk when nothing lets it go, in milliseconds. */
const HOLD_MS = 300;

/**
 * DllMain(hinst, reason, reserved) answering TRUE, `body` run for `reason` only.
 *
 * @param {number} reason @param {import('../../../tools/fixtures/make-pe.mjs').AsmPart[]} body
 */
const dllMain = (reason, body)=>assemble([
    0x83, 0x7c, 0x24, 0x08, reason, //                   cmp dword [esp+8], reason
    { jump: 'jnz', to: 'done' },
    ...body,
    { label: 'done' },
    0xb8, ...u32(1), //                                  mov eax, TRUE
    0xc2, 0x0c, 0x00, //                                 ret 12
]);

/**
 * The unload case. Exit code: how many times probe.dll was told of the worker.
 *
 * @returns {{ executable: Uint8Array, files: { path: string, bytes: Uint8Array }[] }}
 */
function unloadCase(){
    /** @type {Record<string, number>} */
    const where = {};
    const executable = buildExe({
        imports: { 'KERNEL32.dll': ['LoadLibraryA', 'FreeLibrary', 'CreateEventA',
            'CreateThread', 'SetEvent', 'WaitForSingleObject', 'ExitProcess'] },
        data: {
            gate: cString('gate.dll'), probe: cString('probe.dll'), inGate: u32(0),
            freed: u32(0), handle: u32(0), thread: u32(0), id: u32(0), told: u32(0),
        },
        codeSize: CODE_SIZE,
        code: ({ iat, at, code })=>{
            for (const name of ['inGate', 'freed', 'told'])
            {
                where[name] = at(name);
            }
            /** @param {string} name */
            const call = name=>[0xff, 0x15, ...u32(iat(name))];
            /** @param {string} name */
            const event = name=>[
                0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x01, 0x6a, 0x00, //   manual, not set, unnamed
                ...call('CreateEventA'), 0xa3, ...u32(at(name)),
            ];
            const main = [
                ...event('inGate'), ...event('freed'),
                0x68, ...u32(at('gate')), ...call('LoadLibraryA'),
                0x68, ...u32(at('probe')), ...call('LoadLibraryA'),
                0xa3, ...u32(at('handle')),
                0x68, ...u32(at('id')), 0x6a, 0x00, 0x6a, 0x00, 0x68, ...u32(code(WORKER_AT)),
                0x6a, 0x00, 0x6a, 0x00, ...call('CreateThread'),
                0xa3, ...u32(at('thread')),
                // The worker is inside its walk, in gate.dll: probe.dll is freed now.
                0x6a, 0xff, 0xff, 0x35, ...u32(at('inGate')), ...call('WaitForSingleObject'),
                0xff, 0x35, ...u32(at('handle')), ...call('FreeLibrary'),
                0xff, 0x35, ...u32(at('freed')), ...call('SetEvent'),
                0x6a, 0xff, 0xff, 0x35, ...u32(at('thread')), ...call('WaitForSingleObject'),
                0xff, 0x35, ...u32(at('told')), ...call('ExitProcess'),
            ];
            // The worker's start routine: return 0.
            const worker = [0x31, 0xc0, 0xc2, 0x04, 0x00];
            return [...main, ...new Array(WORKER_AT - main.length).fill(0xcc), ...worker];
        },
    });
    const gate = buildExe({
        dll: true,
        imageBase: 0x10000000,
        imports: { 'KERNEL32.dll': ['SetEvent', 'WaitForSingleObject'] },
        code: ({ iat })=>dllMain(DLL_THREAD_ATTACH, [
            0xff, 0x35, ...u32(where.inGate), 0xff, 0x15, ...u32(iat('SetEvent')),
            0x68, ...u32(HOLD_MS), 0xff, 0x35, ...u32(where.freed),
            0xff, 0x15, ...u32(iat('WaitForSingleObject')),
        ]),
    });
    const probe = buildExe({
        dll: true,
        imageBase: 0x11000000,
        imports: { 'KERNEL32.dll': ['GetCurrentThreadId'] },
        code: ()=>dllMain(DLL_THREAD_ATTACH, [
            0xff, 0x05, ...u32(where.told), //               inc dword [told]
        ]),
    });
    return { executable, files: [{ path: 'C:\\App\\gate.dll', bytes: gate },
        { path: 'C:\\App\\probe.dll', bytes: probe }] };
}

/**
 * The load case. Exit code: 1 when slow.dll's DLL_PROCESS_ATTACH had returned
 * by the time the worker was told of it, 2 when it had not, 0 when it never was.
 *
 * @returns {{ executable: Uint8Array, files: { path: string, bytes: Uint8Array }[] }}
 */
function loadCase(){
    /** @type {Record<string, number>} */
    const where = {};
    const executable = buildExe({
        imports: { 'KERNEL32.dll': ['LoadLibraryA', 'WaitForSingleObject', 'ExitProcess'] },
        data: { slow: cString('slow.dll'), attached: u32(0), thread: u32(0), seen: u32(0) },
        codeSize: CODE_SIZE,
        code: ({ iat, at, code })=>{
            for (const name of ['attached', 'thread', 'seen'])
            {
                where[name] = at(name);
            }
            where.worker = code(WORKER_AT);
            /** @param {string} name */
            const call = name=>[0xff, 0x15, ...u32(iat(name))];
            const main = [
                0x68, ...u32(at('slow')), ...call('LoadLibraryA'),
                0x6a, 0xff, 0xff, 0x35, ...u32(at('thread')), ...call('WaitForSingleObject'),
                0xff, 0x35, ...u32(at('seen')), ...call('ExitProcess'),
            ];
            const worker = [0x31, 0xc0, 0xc2, 0x04, 0x00];
            return [...main, ...new Array(WORKER_AT - main.length).fill(0xcc), ...worker];
        },
    });
    const slow = buildExe({
        dll: true,
        imageBase: 0x10000000,
        imports: { 'KERNEL32.dll': ['CreateThread', 'Sleep'] },
        codeSize: 0x80,
        code: ({ iat })=>assemble([
            0x8b, 0x44, 0x24, 0x08, //                       mov eax, [esp+8]  reason
            0x83, 0xf8, DLL_PROCESS_ATTACH, { jump: 'jnz', to: 'thread' },
            // CreateThread(NULL, 0, worker, NULL, 0, NULL), then time for it to start.
            0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, 0x68, ...u32(where.worker), 0x6a, 0x00, 0x6a, 0x00,
            0xff, 0x15, ...u32(iat('CreateThread')),
            0xa3, ...u32(where.thread),
            0x68, ...u32(HOLD_MS), 0xff, 0x15, ...u32(iat('Sleep')),
            0xc7, 0x05, ...u32(where.attached), ...u32(1), // mov dword [attached], 1
            { jump: 'jmp', to: 'done' },
            { label: 'thread' },
            0x83, 0xf8, DLL_THREAD_ATTACH, { jump: 'jnz', to: 'done' },
            // seen = attached ? 1 : 2
            0xb8, ...u32(2),
            0x83, 0x3d, ...u32(where.attached), 0x00, { jump: 'jz', to: 'note' },
            0xb8, ...u32(1),
            { label: 'note' },
            0xa3, ...u32(where.seen),
            { label: 'done' },
            0xb8, ...u32(1),
            0xc2, 0x0c, 0x00,
        ]),
    });
    return { executable, files: [{ path: 'C:\\App\\slow.dll', bytes: slow }] };
}

/**
 * @param {{ executable: Uint8Array, files: { path: string, bytes: Uint8Array }[] }} made
 * @param {number} cores
 */
async function run({ executable, files }, cores){
    const app = await createApp({ executable, imagePath: 'C:\\App\\Lock.exe', files,
        cpu: { cores } });
    try
    {
        return await app.run({ timeoutMs: 60_000 });
    }
    finally
    {
        await app.dispose();
    }
}

for (const cores of [1, 2])
{
    test(`FreeLibrary waits for a starting thread's walk of its libraries, ${cores} executor(s)`,
        { timeout: 120_000 }, async()=>{
            assert.equal(await run(unloadCase(), cores), 1,
                'probe.dll told of the worker once, while it was mapped');
        });

    test(`a thread started by DllMain is told of its library once DLL_PROCESS_ATTACH has`
        + ` returned, ${cores} executor(s)`, { timeout: 120_000 }, async()=>{
        assert.equal(await run(loadCase(), cores), 1);
    });
}
