/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What machine code JavaScriptCore has for our modules as they warm: none until they are called,
 * its first compiler's (BBQ), the second's (OMG) beside it, and what is left once the one heap
 * of the shell was collected. The engine's room for it is one for a whole process, and a module
 * takes more of it the longer it runs.
 *
 *     node tools/translator/jsc-warm.mjs FOLDER [--jsc PATH] [--modules N] [--idle N] [--json]
 *
 * FOLDER holds modules of translated regions as `.wasm` files. Every region is called on a memory
 * of zeros, which it leaves at once or traps on: what is compiled is a whole function all the same.
 * `--idle`: so many more threads with a heap each that do nothing, as a program's workers do not
 * once it plays: code a better compile replaced is let go of once every heap has collected.
 */

import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { isMain, number, option } from '../lib/common.mjs';
import { regionsOf } from '../run/webkit.mjs';

const MB = 2 ** 20;
/** How often every region is called by each step, and the seconds its compiles are given. */
const STEPS = /** @type {const} */ ([[1, 2], [20, 3], [200, 6], [2000, 10], [4000, 15], [4000, 15]]);
/** What the product's page gives the engine. */
const SWITCHES = ['--useSharedArrayBuffer=1', '--useWasmIPIntSIMD=1'];

/** The shell's script: it says where it is, and goes on once its memory was read. */
const SCRIPT = `const files = JSON.parse(readFile(arguments[0]));
const steps = JSON.parse(arguments[1]);
for (let k = 0; k < +arguments[2]; k++) { $.agent.start('$.agent.sleep(1e7)'); }
const memory = new WebAssembly.Memory({ initial: 2048, maximum: 65536, shared: true });
const table = new WebAssembly.Table({ element: 'anyfunc', initial: 65536 });
const held = [], regions = [];
const at = what=>{ print('AT ' + what); readline(); };
at('begun');
for (const file of files) {
    const module = new WebAssembly.Module(readFile(file, 'binary'));
    const given = {};
    for (const { module: space, name, kind } of WebAssembly.Module.imports(module)) {
        (given[space] ??= {})[name] = kind === 'function' ? () => 0 : kind === 'table' ? table
            : kind === 'memory' ? memory
                : new WebAssembly.Global({ value: 'i32', mutable: false }, 0);
    }
    const { exports } = new WebAssembly.Instance(module, given);
    held.push(exports);
    for (const [name, one] of Object.entries(exports)) {
        if (/^(r\\d+|region)$/.test(name)) { regions.push(one); }
    }
}
print('REGIONS ' + regions.length);
at('made, none called');
const call = times=>{ for (const one of regions) { for (let k = 0; k < times; k++) {
    try { one(1000, 0, 0, 0, 0, 0); } catch {} } } };
let all = 0;
for (const [times, seconds] of steps) {
    call(times);
    all += times;
    sleepSeconds(seconds);
    at('called ' + all + ' times');
}
fullGC();
sleepSeconds(1);
at('the heap collected');
call(1);
fullGC();
sleepSeconds(1);
at('called and collected again');`;

/**
 * @param {string[]} files  modules @param {string} [jsc] @param {number} [idle]  heaps
 * @returns {Promise<{ regions: number, wasm: number, steps: { at: string, code: number }[] }>}
 *     bytes: the modules', and the machine code resident at each step
 */
export async function warmed(files, jsc = 'jsc', idle = 0){
    const dir = mkdtempSync(join(tmpdir(), 'jsc-warm-'));
    try
    {
        writeFileSync(join(dir, 'warm.js'), SCRIPT);
        writeFileSync(join(dir, 'files.json'), JSON.stringify(files));
        const shell = spawn(jsc, [...SWITCHES, join(dir, 'warm.js'), '--', join(dir, 'files.json'),
            JSON.stringify(STEPS), String(idle)], { stdio: ['pipe', 'pipe', 'inherit'] });
        /** @type {{ at: string, code: number }[]} */
        const steps = [];
        let regions = 0;
        for await (const line of createInterface({ input: shell.stdout }))
        {
            if (line.startsWith('AT '))
            {
                steps.push({ at: line.slice(3),
                    code: regionsOf(readFileSync(`/proc/${shell.pid}/smaps`, 'utf8')).code });
                // A thread that sleeps would keep the shell from its end.
                steps.length === STEPS.length + 4 ? shell.kill() : shell.stdin.write('\n');
            }
            regions = line.startsWith('REGIONS ') ? Number(line.slice(8)) : regions;
        }
        if (regions === 0 || steps.length !== STEPS.length + 4)
        {
            throw new Error(`not measured: the shell ended after ${steps.length} steps, `
                + `${regions} regions`);
        }
        const [begun, ...rest] = steps;
        return { regions, wasm: files.reduce((sum, file)=>sum + readFileSync(file).length, 0),
            steps: rest.map(({ at, code })=>({ at, code: code - begun.code })) };
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const folder = argv[0] ?? '';
    const jsc = /** @type {string} */ (option(argv, '--jsc', 'jsc'));
    if (folder === '' || folder.startsWith('--'))
    {
        console.error('usage: node tools/translator/jsc-warm.mjs FOLDER [--jsc PATH] [--modules N]');
        process.exit(2);
    }
    execFileSync(jsc, ['-e', '0']);
    const files = readdirSync(folder).filter(name=>name.endsWith('.wasm')).sort()
        .slice(0, number(argv, '--modules', Infinity)).map(name=>resolve(folder, name));
    const { regions, wasm, steps } = await warmed(files, jsc, number(argv, '--idle', 0));
    if (argv.includes('--json'))
    {
        console.log(JSON.stringify({ modules: files.length, regions, wasm, steps }));
    }
    else
    {
        console.log(`${files.length} modules, ${regions} regions, ${
            (wasm / MB).toFixed(1)} MB of wasm`);
        for (const { at, code } of steps)
        {
            console.log(`${at.padEnd(28)}${(code / MB).toFixed(1).padStart(7)}`
                + ` MB of machine code, ${(code / wasm).toFixed(2)} a byte of wasm`);
        }
    }
}
