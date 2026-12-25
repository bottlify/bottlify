/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Shared memory between two guest processes, as a client and its helper
 * process pass state: the parent makes a named page-file section and writes
 * a word into its view; the child opens the section by name, reads the word
 * through a view of its own and writes the next one; the parent, once the
 * child has ended, reads what the child wrote.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import { JOURNAL, programOf, wordsOf } from '../../../../../../tools/fixtures/file-programs.mjs';
import { buildExe } from '../../../../../../tools/fixtures/make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
];
/** @param {string} text */
const cString = text=>[...text].map(c=>c.charCodeAt(0)).concat(0);
/** @param {number} size */
const zeros = size=>new Array(size).fill(0);

const CHILD = 'C:\\App\\child.exe';
const NAME = 'Local\\bottlify_shared';

/** The child: the section by name, its first word plus one written after it. */
const child = (offset = 0, length = 0)=>buildExe({
    imports: { 'KERNEL32.dll': ['OpenFileMappingA', 'MapViewOfFile', 'ExitProcess'] },
    data: { name: cString(NAME) },
    codeSize: 0x40,
    code: ({ iat, at })=>[
        0x68, ...u32(at('name')),
        0x6a, 0x00, //                                  push FALSE
        0x68, ...u32(0xf001f), //                       push FILE_MAP_ALL_ACCESS
        0xff, 0x15, ...u32(iat('OpenFileMappingA')),
        0x68, ...u32(length), 0x68, ...u32(offset), 0x6a, 0x00,
        0x68, ...u32(0xf001f),
        0x50, //                                        push the mapping
        0xff, 0x15, ...u32(iat('MapViewOfFile')),
        0x8b, 0x08, //                                  mov ecx, [eax]
        0x41, //                                        inc ecx
        0x89, 0x48, 0x04, //                            mov [eax + 4], ecx
        0x51, //                                        push ecx
        0xff, 0x15, ...u32(iat('ExitProcess')),
    ],
});

/** The parent: the section, a word in it, the child, then the child's word. */
const parent = (size = 4096, offset = 0)=>buildExe({
    imports: {
        'KERNEL32.dll': ['CreateFileMappingA', 'MapViewOfFile', 'CreateProcessA',
            'WaitForSingleObject', 'ExitProcess'],
    },
    data: {
        name: cString(NAME),
        line: cString(CHILD),
        si: [...u32(68), ...zeros(64)],
        pi: zeros(16),
    },
    codeSize: 0x80,
    code: ({ iat, at })=>[
        // CreateFileMappingA(INVALID_HANDLE_VALUE, NULL, PAGE_READWRITE, 0, size, name)
        0x68, ...u32(at('name')),
        0x68, ...u32(size),
        0x6a, 0x00, 0x6a, 0x04, 0x6a, 0x00, 0x6a, 0xff,
        0xff, 0x15, ...u32(iat('CreateFileMappingA')),
        0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00,
        0x68, ...u32(0xf001f),
        0x50,
        0xff, 0x15, ...u32(iat('MapViewOfFile')),
        0x05, ...u32(offset),
        0x89, 0xc6, //                                  mov esi, eax
        0xc7, 0x06, ...u32(0x1234), //                  mov dword [esi], 0x1234
        // CreateProcessA(NULL, line, NULL, NULL, FALSE, 0, NULL, NULL, &si, &pi)
        0x68, ...u32(at('pi')),
        0x68, ...u32(at('si')),
        0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00,
        0x68, ...u32(at('line')),
        0x6a, 0x00,
        0xff, 0x15, ...u32(iat('CreateProcessA')),
        0x6a, 0xff,
        0xff, 0x35, ...u32(at('pi')),
        0xff, 0x15, ...u32(iat('WaitForSingleObject')),
        0xff, 0x76, 0x04, //                            push dword [esi + 4]
        0xff, 0x15, ...u32(iat('ExitProcess')),
    ],
});

test('a word one process writes into a shared section the other reads, and back',
    { timeout: 120000 }, async t=>{
        const app = await createApp({
            executable: parent(),
            imagePath: 'C:\\App\\parent.exe',
            files: [{ path: CHILD, bytes: child() }],
        });
        t.after(()=>app.dispose());
        /** @type {number[]} */
        const children = [];
        app.on('process-resumed', (/** @type {any} */ event)=>children.push(event.code));
        const code = await app.run({ timeoutMs: 60000 });
        assert.deepEqual(children, [0x1235], 'the child read the parent\'s word');
        assert.equal(code, 0x1235, 'and the parent the child\'s');
    });

test('whole-frame mappings survive child exit and release their last binding',
    { timeout: 120000 }, async t=>{
        const app = await createApp({
            executable: parent(2 * 65536),
            imagePath: 'C:\\App\\parent.exe',
            files: [{ path: CHILD, bytes: child() }],
        });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 60000 }), 0x1235);
        const win32 = app.debug.tables().find((/** @type {any} */ layer)=>layer.name === 'win32');
        const shared = win32?.metrics?.mappings?.shared;
        assert.equal(shared?.direct, 0);
        assert.equal(shared?.retiring, 0);
        assert.equal(shared?.pending, 0);
        assert.equal(shared?.reservedBytes, 0);
        assert.equal(shared?.storedBytes, 0);
        assert.equal(shared?.sections, 0);
        const cpu = app.debug.tables().find((/** @type {any} */ layer)=>layer.name === 'cpu');
        if (cpu?.metrics?.frames?.shared !== undefined)
        {
            assert.equal(shared.joins, 2);
            assert.equal(shared.compared, 0);
        }
        else
        {
            assert.equal(shared.joins, 0);
        }
        t.diagnostic(JSON.stringify(shared));
    });

test('a small bottle synchronizes a partial child view without a frame binding',
    { timeout: 120000 }, async t=>{
        const app = await createApp({
            executable: parent(2 * 65536),
            imagePath: 'C:\\App\\parent.exe',
            files: [{ path: CHILD, bytes: child(0, 65532) }],
            memorySize: 128 << 20,
        });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 60000 }), 0x1235);
        const win32 = app.debug.tables().find((/** @type {any} */ layer)=>layer.name === 'win32');
        const shared = win32?.metrics?.mappings?.shared;
        assert.equal(shared?.joins, 0);
        assert.equal(shared?.retiring, 0);
        assert.equal(shared?.pending, 0);
        assert.equal(shared?.reservedBytes, 0);
        assert.equal(shared?.storedBytes, 0);
        assert.ok(shared.compared > 2 * 65536);
        assert.equal(shared.sections, 0);
    });

test('offset views share their complete common frame and compare only the tail', async t=>{
    const frame = 65536;
    const app = await createApp({
        executable: parent(2 * frame + 4096, frame),
        imagePath: 'C:\\App\\parent.exe',
        files: [{ path: CHILD, bytes: child(frame, frame + 4096) }],
    });
    t.after(()=>app.dispose());
    assert.equal(await app.run({ timeoutMs: 60000 }), 0x1235);
    const win32 = app.debug.tables().find((/** @type {any} */ layer)=>layer.name === 'win32');
    const shared = win32?.metrics?.mappings?.shared;
    assert.equal(shared.joins, 1);
    assert.ok(shared.compared > 0 && shared.compared < frame);
    assert.equal(shared.reservedBytes, 0);
    assert.equal(shared.direct, 0);
});

test('two views of one section agree in a process in a worker of its own', async t=>{
    const app = await createApp({ concurrency: 2, executable: programOf(32, [
        { call: 'CreateFileMappingA', with: [-1, 0, 4, 0, 0x20000, 0], into: 's' },
        { call: 'MapViewOfFile', with: [{ of: 's' }, 2, 0, 0, 0], into: 'v' },
        { call: 'MapViewOfFile', with: [{ of: 's' }, 2, 0, 0, 0], into: 'w' },
        { poke: 'v', at: 0x10010, value: 77 }, { call: 'Sleep', with: [1] },
        { peek: 'w', at: 0x10010 }]) });
    t.after(()=>app.dispose());
    assert.equal(await app.run({ timeoutMs: 20000 }), 0);
    assert.deepEqual(wordsOf(await app.files.read(JOURNAL)), [77]);
});

for (const flatSpace of [false, true])
{
    test('a loop reads through one view of a section what it writes through another at each turn'
        + `${flatSpace ? ', flat' : ''}`, { timeout: 60000 }, async t=>{
        const turns = 100_000;
        const app = await createApp({ cork: { config: { flatSpace } }, executable: buildExe({
            imports: { 'KERNEL32.dll': ['CreateFileMappingA', 'MapViewOfFile', 'ExitProcess'] },
            codeSize: 0x80,
            code: ({ iat })=>{
                // MapViewOfFile(ebx, FILE_MAP_WRITE, 0, 0, 0)
                const map = [0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 2, 0x53,
                    0xff, 0x15, ...u32(iat('MapViewOfFile'))];
                return [
                    // CreateFileMappingA(INVALID_HANDLE_VALUE, 0, PAGE_READWRITE, 0, 0x20000, 0)
                    0x6a, 0, 0x68, ...u32(0x20000), 0x6a, 0, 0x6a, 4, 0x6a, 0, 0x6a, 0xff,
                    0xff, 0x15, ...u32(iat('CreateFileMappingA')),
                    0x89, 0xc3, //                          mov ebx, eax
                    ...map, 0x89, 0xc6, //                  mov esi, eax
                    ...map, 0x89, 0xc7, //                  mov edi, eax
                    0x31, 0xc0, //                          xor eax, eax
                    0xb9, ...u32(turns), //                 mov ecx, turns
                    // L: mov [esi + 0x10010], ecx; add eax, [edi + 0x10010]
                    0x89, 0x8e, ...u32(0x10010), 0x03, 0x87, ...u32(0x10010),
                    // mov [edi + 0x20], ecx; add eax, [esi + 0x20]; dec ecx; jnz L
                    0x89, 0x4f, 0x20, 0x03, 0x46, 0x20, 0x49, 0x75, 0xeb,
                    0x50, 0xff, 0x15, ...u32(iat('ExitProcess')),
                ];
            },
        }) });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 50000 }) >>> 0, turns * (turns + 1) % 2 ** 32);
        const { cork } = /** @type {any} */ (app.debug.tables()).find(
            (/** @type {any} */ layer)=>layer.name === 'cpu').metrics;
        assert.equal(cork.framesMapped, !flatSpace, 'the form it runs in');
    });
}
