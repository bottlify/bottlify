/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { codeOf, moduleOf, modulesIn } from './heap-code.mjs';

/** Three functions: one the optimising compiler has, one that ran once, one that never ran. */
const PROGRAM = `// src/first.js
export function often(n){ let sum = 0; for (let i = 0; i < n; i++) { sum += i ^ n; } return sum; }
// src/second.js
export function once(){ return 'ran ' + often(3); }
export function never(){ return 'never ran ' + often(4); }
`;
const RUN = `import * as program from './program.mjs';
import { writeHeapSnapshot } from 'node:v8';
%PrepareFunctionForOptimization(program.often);
for (let i = 0; i < 100; i++) program.often(10);
%OptimizeFunctionOnNextCall(program.often);
program.often(10);
program.once();
globalThis.kept = program;
writeHeapSnapshot(process.argv[2], { exposeNumericValues: true });
`;

test('code is given to the function it is of, by the compiler that made it, and to its module', t=>{
    const folder = mkdtempSync(join(tmpdir(), 'heap-code-'));
    t.after(()=>rmSync(folder, { recursive: true }));
    writeFileSync(join(folder, 'program.mjs'), PROGRAM);
    writeFileSync(join(folder, 'run.mjs'), RUN);
    const file = join(folder, 'a.heapsnapshot');
    execFileSync(process.execPath, ['--allow-natives-syntax', join(folder, 'run.mjs'), file]);
    const { functions } = codeOf(JSON.parse(readFileSync(file, 'utf8')));
    const of = (/** @type {string} */ name)=>{
        const [found, ...more] = functions.filter(one=>one.name === name
            && one.script.endsWith('program.mjs'));
        assert.ok(found && more.length === 0, name);
        return found.bytes;
    };
    assert.ok(of('often')['machine code, optimised'] > 0);
    assert.ok(of('once').BytecodeArray > 0);
    assert.equal(of('once')['machine code, optimised'], undefined);
    assert.equal(of('never').BytecodeArray, undefined);
});

test('a place in a chunk is of the module whose mark stands before it', ()=>{
    const modules = modulesIn(PROGRAM);
    const at = (/** @type {string} */ text)=>moduleOf(modules, PROGRAM.indexOf(text));
    assert.equal(at('often('), 'src/first.js');
    assert.equal(at('once('), 'src/second.js');
    assert.equal(at('// src/first'), 'src/first.js');
    assert.equal(moduleOf(modules, -1), '(before any module)');
});
