/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A bottle smaller than its first process is refused at once: with no other
 * process holding any of the machine's memory nothing can give room back, so
 * the wait for one (`machineWaitMs`, ten minutes) was for nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

test('a bottle too small for its first process is refused at once', { timeout: 60_000 },
    async()=>{
        const began = Date.now();
        await assert.rejects(createApp({
            executable: buildExe({
                imports: { 'KERNEL32.dll': ['ExitProcess'] },
                code: ({ iat })=>[0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess'))],
            }),
            imagePath: 'C:\\App\\quiet.exe',
            memorySize: 64 << 20,
        }), { code: 'MACHINE_MEMORY' });
        assert.ok(Date.now() - began < 30_000, `refused after ${Date.now() - began} ms`);
    });
