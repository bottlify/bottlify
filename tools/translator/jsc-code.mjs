/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What machine code JavaScriptCore's baseline compiler (BBQ) makes of each wasm instruction of a
 * run's translated modules: that engine has a bound on machine code, and this compiler optimises
 * nothing, so what V8 drops stays there. The engine says it itself, as each function is compiled in
 * its shell. A run's modules in the form Safari is given, and what the shell comes with:
 *
 *     node tools/run/game.mjs ... --store local --export-translations SEED --cork-config
 *         '{"engine":"JavaScriptCore","flatSpace":false,"regionRows":true,"emitRust":true}'
 *     apt-get install -y --no-install-recommends libjavascriptcoregtk-bin
 *     node tools/translator/jsc-code.mjs REPORT.json SEED [--jsc PATH] [--top 30] [--weights FILE]
 *
 * `--weights` writes what an instruction weighs on average, by its opcode, for `emit-bytes.mjs
 * --weights`: it says which part of the emitter the machine code comes from.
 */

import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { isMain } from '../lib/common.mjs';
import { modulesIn } from './live-wasm.mjs';
import { rowsOf } from './two-writers.mjs';

const MB = 2 ** 20;
/** How many modules one shell compiles: its machine code is not let go of. */
const TOGETHER = 40;
/** Every function compiled at its first call, and by nothing after. */
const SWITCHES = ['--useConcurrentJIT=0', '--thresholdForBBQOptimizeAfterWarmUp=0',
    '--thresholdForBBQOptimizeSoon=0', '--useOMGJIT=0', '--dumpBBQDisassembly=1'];
/** What it says no instruction for. */
export const ZEROED = '(a local zeroed at entry)', ENTRY = '(the rest of the entry)',
    LATE = '(late paths)';

/** The engine's names of the instructions our code is made of, by their opcodes. */
const OPCODES = {
    Loop: 0x03, If: 0x04, Else: 0x05, End: 0x0b, Br: 0x0c, BrIf: 0x0d, BrTable: 0x0e, Return: 0x0f,
    Call: 0x10, CallIndirect: 0x11, TailCall: 0x12, TailCallIndirect: 0x13, Select: 0x1b,
    GetLocal: 0x20, SetLocal: 0x21, TeeLocal: 0x22, GetGlobal: 0x23, SetGlobal: 0x24,
    I32Load: 0x28, I64Load: 0x29, F32Load: 0x2a, F64Load: 0x2b, I32Load8S: 0x2c, I32Load8U: 0x2d,
    I32Load16S: 0x2e, I32Load16U: 0x2f, I32Store: 0x36, I64Store: 0x37, F32Store: 0x38,
    F64Store: 0x39, I32Store8: 0x3a, I32Store16: 0x3b, I32Eqz: 0x45, I32Eq: 0x46, I32Ne: 0x47,
    I32LtS: 0x48, I32LtU: 0x49, I32GtS: 0x4a, I32GtU: 0x4b, I32LeS: 0x4c, I32LeU: 0x4d,
    I32GeS: 0x4e, I32GeU: 0x4f, I32Add: 0x6a, I32Sub: 0x6b, I32Mul: 0x6c, I32And: 0x71,
    I32Or: 0x72, I32Xor: 0x73, I32Shl: 0x74, I32ShrS: 0x75, I32ShrU: 0x76, I32Rotl: 0x77,
    I32Rotr: 0x78, F64Add: 0xa0, F64Sub: 0xa1, F64Mul: 0xa2, F64Div: 0xa3,
};

/** A shell's script: the modules of a folder, each function of a region called once. What it runs
 * on is a memory of zeros, which it leaves at once or traps on: it is compiled by then. */
const SCRIPT = `const [dir, from, to] = [arguments[0], +arguments[1], +arguments[2]];
const memory = new WebAssembly.Memory({ initial: 1024, maximum: 65536, shared: true });
const table = new WebAssembly.Table({ element: 'anyfunc', initial: 65536 });
for (let i = from; i < to; i++) {
    const module = new WebAssembly.Module(readFile(dir + '/' + i + '.wasm', 'binary'));
    const given = {};
    for (const { module: space, name, kind } of WebAssembly.Module.imports(module)) {
        (given[space] ??= {})[name] = kind === 'function' ? () => 0 : kind === 'table' ? table
            : kind === 'memory' ? memory
                : new WebAssembly.Global({ value: 'i32', mutable: false }, 0);
    }
    const { exports } = new WebAssembly.Instance(module, given);
    for (const [name, one] of Object.entries(exports)) {
        if (/^r\\d+$/.test(name)) { try { one(0, 0, 0, 0, 0, 0); } catch {} }
    }
}
print('COMPILED ' + (to - from));`;

/** Of what was read, by instruction: its machine code and how often it stands.
 * @returns {{ functions: number, wasm: number, code: number,
 *     by: Map<string, { bytes: number, count: number }> }} */
export const nothingYet = ()=>({ functions: 0, wasm: 0, code: 0, by: new Map() });

/**
 * A reader of the engine's words, a line at a time, into `sum`.
 * @param {ReturnType<typeof nothingYet>} sum
 */
export function readerInto(sum){
    let end = 0;
    let what = ENTRY;
    /** @type {{ at: number, what: string } | null} */
    let last = null;
    const one = (/** @type {string} */ name)=>{
        const found = sum.by.get(name) ?? { bytes: 0, count: 0 };
        sum.by.set(name, found);
        return found;
    };
    /** The instruction before ends here. @param {number} at */
    const until = at=>{
        if (last !== null)
        {
            one(last.what).bytes += at - last.at;
            sum.code += at - last.at;
            last = null;
        }
    };
    return (/** @type {string} */ line)=>{
        const begun = /^Generated BBQ .*wasmSize:\((\d+)/.exec(line);
        if (begun)
        {
            until(end);
            sum.functions++;
            sum.wasm += Number(begun[1]);
            what = ENTRY;
            return;
        }
        const span = /^\s+Code at \[0x\w+, 0x(\w+)\)/.exec(line);
        if (span)
        {
            end = parseInt(span[1], 16);
            return;
        }
        const wasm = /^\s+\[\s*0x\w+\]\s+(\w+)/.exec(line);
        if (wasm)
        {
            [, what] = wasm;
            one(what).count++;
            return;
        }
        if (/\(End Of Main Code\)/.test(line))
        {
            what = LATE;
            return;
        }
        const machine = /^\s+0x(\w+): (.*)$/.exec(line);
        if (machine)
        {
            const at = parseInt(machine[1], 16);
            until(at);
            last = { at, what: what === ENTRY && /^(mov\w* \$0x0, -|str\w* [wx]zr, )/.test(machine[2])
                ? ZEROED : what };
        }
    };
}

/** @param {ReturnType<typeof nothingYet>} sum @param {number} top @returns {string} */
export function tell({ functions, wasm, code, by }, top){
    const rows = [...by].sort(([, a], [, b])=>b.bytes - a.bytes).slice(0, top);
    return [`${functions} functions, ${(wasm / MB).toFixed(2)} MiB of wasm, ${(code / MB).toFixed(2)
    } of BBQ's machine code: ${(code / Math.max(1, wasm)).toFixed(2)} bytes a byte`,
    ...rows.map(([name, { bytes, count }])=>`  ${name.padEnd(28)}${(bytes / MB).toFixed(2)
        .padStart(8)}${(100 * bytes / code).toFixed(1).padStart(6)} %${count === 0 ? ''
        : `  ${String(count).padStart(9)} of ${(bytes / count).toFixed(1)} bytes`}`)].join('\n');
}

/** By opcode, the bytes of one instruction on average. @param {ReturnType<typeof nothingYet>} sum
 * @returns {Record<number, number>} */
export const weightsOf = ({ by })=>Object.fromEntries(Object.entries(OPCODES).flatMap(
    ([name, opcode])=>{
        const { bytes = 0, count = 0 } = by.get(name) ?? {};
        return count > 0 ? [[opcode, bytes / count]] : [];
    }));

/**
 * @param {Uint8Array[]} modules @param {string} jsc
 * @returns {Promise<ReturnType<typeof nothingYet>>}
 */
export async function compiled(modules, jsc){
    const dir = mkdtempSync(join(tmpdir(), 'jsc-code-'));
    const sum = nothingYet();
    try
    {
        writeFileSync(join(dir, 'compile.js'), SCRIPT);
        modules.forEach((wasm, i)=>writeFileSync(join(dir, `${i}.wasm`), wasm));
        for (let from = 0; from < modules.length; from += TOGETHER)
        {
            const to = Math.min(modules.length, from + TOGETHER);
            const shell = spawn(jsc, [...SWITCHES, join(dir, 'compile.js'), '--', dir,
                String(from), String(to)], { stdio: ['ignore', 'pipe', 'pipe'] });
            let done = false;
            /** @type {string[]} */
            const said = [];
            await Promise.all([shell.stdout, shell.stderr].map(async stream=>{
                const read = readerInto(sum);
                for await (const line of createInterface({ input: stream }))
                {
                    done ||= line === `COMPILED ${to - from}`;
                    /^(Exception|Error|ERROR)/.test(line) && said.push(line);
                    read(line);
                }
                read('Generated BBQ wasmSize:(0');
                sum.functions--;
            }));
            if (!done)
            {
                throw new Error(`not measured: the shell ended in modules ${from} to ${to}: ${
                    said.join('; ') || 'it said nothing'}`);
            }
        }
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
    if (sum.functions <= 0 || sum.code === 0)
    {
        throw new Error('not measured: the shell told no machine code (dumpBBQDisassembly)');
    }
    return sum;
}

if (isMain(import.meta.url))
{
    const { values, positionals: [report, seed] } = parseArgs({ allowPositionals: true, options: {
        jsc: { type: 'string', default: 'jsc' }, top: { type: 'string', default: '30' },
        weights: { type: 'string' } } });
    if (seed === undefined)
    {
        console.error('usage: node tools/translator/jsc-code.mjs REPORT.json SEED [--jsc PATH]'
            + ' [--top N] [--weights FILE]');
        process.exit(2);
    }
    execFileSync(values.jsc, ['-e', '0']);
    const moduleOf = modulesIn(new Uint8Array(readFileSync(seed)));
    const keys = new Set([...rowsOf(JSON.parse(readFileSync(report, 'utf8'))).values()].flat()
        .map(({ module, cutFrom })=>module ?? cutFrom).filter(key=>key !== null));
    const modules = [...keys].map(key=>moduleOf(/** @type {string} */ (key)))
        .filter(wasm=>wasm !== null);
    if (modules.length === 0)
    {
        throw new Error('not measured: none of the live modules is among the translations');
    }
    const sum = await compiled(modules, values.jsc);
    console.log(`${modules.length} modules of ${keys.size}; ${tell(sum, Number(values.top))}`);
    if (values.weights !== undefined)
    {
        writeFileSync(values.weights, JSON.stringify(weightsOf(sum)));
    }
    process.exit(0);
}
