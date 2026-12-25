/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A key pressed while a program is still being made, and one pressed as it ends: the first is
 * the program's once it stands, the second nobody's, and neither is a loss.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launched } from '../../../tools/fixtures/launched-program.mjs';
import { createApp } from './app.js';
import { endsWithoutLoss } from './loss.fixture.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[0, 8, 16, 24].map(at=>(value >>> at) & 0xff);

/** ExitProcess(GetAsyncKeyState('B') >> 15 & 1), asked once, as it starts. */
const heldAtStart = ()=>buildExe({
    imports: { 'USER32.dll': ['GetAsyncKeyState'], 'KERNEL32.dll': ['ExitProcess'] },
    code: ({ iat })=>[
        0x6a, 0x42, 0xff, 0x15, ...u32(iat('GetAsyncKeyState')),
        0xc1, 0xe8, 0x0f, 0x83, 0xe0, 0x01, //  shr eax, 15; and eax, 1
        0x50, 0xff, 0x15, ...u32(iat('ExitProcess')),
    ],
});

/** A window shown, a while asleep behind it, and ExitProcess(0). */
const windowed = ()=>buildExe({
    imports: { 'USER32.dll': ['CreateWindowExA'], 'KERNEL32.dll': ['ExitProcess', 'Sleep'] },
    data: { name: [...Buffer.from('STATIC'), 0] }, codeSize: 0x80,
    code: ({ iat, at })=>[
        ...[0, 0, 0, 0, 64, 64, 0, 0, 0x90000000, at('name'), at('name'), 0].flatMap(
            value=>[0x68, ...u32(value)]),
        0xff, 0x15, ...u32(iat('CreateWindowExA')),
        0x68, ...u32(300), 0xff, 0x15, ...u32(iat('Sleep')),
        0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess')),
    ],
});

test('a key pressed while a program in a worker of its own is being made is down as it starts',
    { timeout: 120_000 }, async t=>{
        const app = /** @type {any} */ (await createApp(
            launched({ executable: heldAtStart() })));
        endsWithoutLoss(t, app);
        // Once, by the first send taken with it listed: its link is made, the program is not.
        const pressing = setInterval(()=>{
            if (app.debug.processes().length > 1
                && app.input.send({ kind: 'key', code: 'KeyB', down: true }) === true)
            {
                clearInterval(pressing);
            }
        }, 1);
        t.after(()=>clearInterval(pressing));
        assert.equal(await app.run({ timeoutMs: 60_000 }), 1, 'B is down');
    });

test('a key pressed as a program ends is nobody\'s, and no loss', { timeout: 120_000 }, async t=>{
    const app = /** @type {any} */ (await createApp(launched({ executable: windowed() })));
    endsWithoutLoss(t, app);
    let sent = 0;
    const pressing = setInterval(()=>{
        sent += app.input.send({ kind: 'key', code: 'KeyA', down: ++sent % 2 === 0 }) ? 1 : 0;
    }, 0);
    t.after(()=>clearInterval(pressing));
    await app.run({ timeoutMs: 60_000 });
    assert.ok(sent > 0, 'keys were pressed throughout');
});
