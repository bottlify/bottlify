/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildExe } from '../../../../../tools/fixtures/make-pe.mjs';
import { createApp } from '../../../src/app.js';
import { placeHooks } from '../../../src/host/serve.js';
import { createCallLog } from './harness.js';

/** @param {number} n */
const u32 = n=>[n & 255, n >>> 8 & 255, n >>> 16 & 255, n >>> 24];

for (const cores of [undefined, 3])
{
    test(`an image watch logs the call and its answer on ${cores ?? 'default'} cores`, async t=>{
        const executable = buildExe({
            imports: { 'KERNEL32.dll': ['GetTickCount', 'ExitProcess'] },
            data: { x: u32(40), y: u32(2), name: [65, 0] },
            codeSize: 64,
            code: ({ iat, at })=>[
                // Fill a one-line log before either watch can speak.
                0xff, 0x15, ...u32(iat('GetTickCount')),
                0x68, ...u32(at('name')),
                0xe8, ...u32(7),
                0x50, 0xff, 0x15, ...u32(iat('ExitProcess')),
                // Both loads must survive the move to the trampoline.
                0x8b, 0x0d, ...u32(at('x')),
                0xa1, ...u32(at('y')),
                0x03, 0xc1, 0xc2, 4, 0,
                0xb8, ...u32(0), 0xc3,
            ],
        });
        /** @type {string[]} */
        const lines = [];
        const log = createCallLog(lines, {});
        const capped = createCallLog([], { logLines: 1 });
        const filtered = createCallLog([], { logMatch: '^sum ->' });
        const logs = [log, capped, filtered];
        const app = await createApp({ executable, imagePath: 'C:\\sample.exe', cpu: { cores },
            onCall: (/** @type {any} */ call)=>logs.forEach(sink=>sink.onCall(call)) });
        t.after(()=>app.dispose());
        app.on('guest-return', (/** @type {any} */ back)=>logs.forEach(sink=>sink.onReturn(back)));
        const spec = { module: 'sample.exe', offset: 0x1017, label: 'sum',
            argBytes: 4, lengths: [6, 5], strings: [0] };
        placeHooks(app, [spec, { ...spec, offset: 0x1027, label: 'idle', lengths: [5] }],
            (_, result)=>{
                assert.ok(result.address);
                logs.forEach(sink=>sink.placed(result.label));
            });
        assert.equal(await app.run(), 42);
        assert.match(lines.find(line=>line.includes('sum(')) ?? '', /sum\(0x[0-9a-f]+\) = forwarded/);
        assert.ok(lines.includes('sum -> 42 A'));
        const seen = { label: 'sum', calls: 1, answers: 1, filtered: 0, omitted: 0 };
        assert.deepEqual(log.hooks.get('sum'), seen);
        assert.deepEqual(capped.hooks.get('sum'), { ...seen, omitted: 2 });
        assert.deepEqual(filtered.hooks.get('sum'), { ...seen, filtered: 1 });
        assert.deepEqual(log.hooks.get('idle'), { ...seen, label: 'idle', calls: 0, answers: 0 });
    });
}
