/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { halvesIn } from './check-stack-pointer.mjs';

test('a stack pointer read by its half is found, but in the cpu layer and in tests', t=>{
    const src = mkdtempSync(join(tmpdir(), 'stack-pointer-'));
    t.after(()=>rmSync(src, { recursive: true }));
    const write = (/** @type {string} */ path, /** @type {string} */ text)=>{
        mkdirSync(join(src, path, '..'), { recursive: true });
        writeFileSync(join(src, path), text);
    };
    write('layers/kernel/a.js', 'const at = cpu.stackPointer();\ncpu.readReg32(\'esp\');\n');
    write('layers/kernel/b.js', 'cpu.writeReg32("esp", 1);\nconst low = context.reg32[4];\n');
    write('layers/kernel/c.js', 'cpu.readReg32(\'eax\'); context.reg32[5];\n');
    write('layers/kernel/a.test.js', 'cpu.readReg32(\'esp\');\n');
    write('layers/cpu/module.js', 'context.reg32[4] = 1;\n');
    const { files, found } = halvesIn(src);
    assert.equal(files, 3);
    assert.deepEqual(found.map(line=>line.split(': ')[0].replaceAll('\\', '/')),
        ['layers/kernel/a.js:2', 'layers/kernel/b.js:1', 'layers/kernel/b.js:2']);
});
