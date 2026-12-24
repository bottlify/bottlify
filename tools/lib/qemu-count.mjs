/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the counting stands share (`tools/translator/emit-count.mjs`,
 * `run-count.mjs`, `pe-count.mjs`): node run under a qemu built with plugins - qemu-x86_64, or
 * qemu-aarch64 with an arm64 node (`Target`) - and the
 * plugin `qemu-count.c`, which counts machine instructions, by where the code
 * lies, up to every `fdatasync` the program makes - a mark. Code V8 made at run
 * time is told by the names V8 lists it under (`--perf-basic-prof`, `kindOfName`):
 * the guest's translated code apart from our own JavaScript, which one figure of
 * "V8's code" held together and was read as the first. A tree's count repeats to a
 * few parts in a million where time on this machine varies by a tenth.
 *
 * node runs on one thread and predictably, so its compiles and collections
 * fall in the same place every run; its young generation is held at 64 MiB and
 * its old one past what a run reaches, since the predictable collection
 * schedule makes the old generation's marking fall wherever a pass's garbage
 * crosses a fixed step. V8's optimising compiles are counted apart
 * (`compile`): each lands in the pass that crossed its threshold, and a stand
 * judges an arm by the rest (`work`).
 */

import { closeSync, existsSync, fdatasyncSync, mkdtempSync, openSync, readFileSync, readSync,
    readdirSync, renameSync, rmSync, writeSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** node's flags under the count. */
const COUNT_NODE_FLAGS = Object.freeze(['--single-threaded', '--predictable',
    '--no-flush-bytecode', '--min-semi-space-size=64', '--max-semi-space-size=64',
    '--initial-old-space-size=4096',
    // Optimised code in place of the first compiler's where its budget is spent, not when the
    // machine's clock let the job run: one tree's counts parted by half a per cent.
    '--wasm-sync-tier-up']);

/** The kinds the plugin tells by a symbol, in the order it prints them. */
const SYMBOLS = /** @type {const} */ (['builtins', 'compile', 'gc', 'other']);
/**
 * Every kind of code a count tells apart: the guest's translated code by the compiler V8 made
 * it with (`baseline`, Liftoff's; `optimised`, TurboFan's), `helpers` (cork's other wasm, its
 * interpreter and a module's own functions, and V8's jumps from one function to another), `js`
 * (JavaScript V8 compiled: the engine's and the translator's), and the plugin's own.
 */
export const KINDS = /** @type {const} */ (['optimised', 'baseline', 'helpers', 'js',
    ...SYMBOLS]);

/** @typedef {Record<typeof KINDS[number], number>} Kinds */

/**
 * The kind of a piece of code V8 made, by the name V8 lists it under; null for none known.
 * A region's function is named by its entry (`r00401e80`).
 *
 * @param {string} name @returns {keyof Kinds | null}
 */
export function kindOfName(name){
    const tier = /-(liftoff|turbofan)$/.exec(name)?.[1];
    if (tier !== undefined)
    {
        return !REGION.test(name) ? 'helpers'
            : tier === 'liftoff' ? 'baseline' : 'optimised';
    }
    return /^(Builtin|BytecodeHandler):/.test(name) ? 'builtins'
        : /^(JS|LazyCompile|Function|Script|Eval|RegExp|Stub|wasm-to-js|js-to-wasm)\b/.test(name)
            ? 'js' : null;
}

/** A helper's name as told, less what V8 puts round it: its place in the module, its compiler.
 * @param {string} name */
const helperName = name=>name.replace(/^\w+:/, '').replace(/-\d+-(liftoff|turbofan)$/, '');

/** A region's function, by its entry. */
const REGION = /^\w+:r([0-9a-f]{8,16})(?:-copies)?-\d+-/;

/** Code V8 lists nowhere.
 * @type {Readonly<{ kind: keyof Kinds, name: string, entry?: number }>} */
const NOWHERE = Object.freeze({ kind: 'other', name: '' });

/** How far past the last wasm function listed one that is not may lie. */
const WASM_PAST = 1 << 24;

/** How much of a file `linesOf` reads at once. */
const READ_BYTES = 1 << 20;

/**
 * A file's lines, read as they are asked for: a long run's blocks do not fit in one string.
 *
 * @param {string} path
 * @returns {Generator<string>}
 */
export function* linesOf(path){
    const file = openSync(path, 'r');
    try
    {
        const bytes = Buffer.alloc(READ_BYTES);
        let rest = '';
        for (let length = 0; (length = readSync(file, bytes, 0, bytes.length, null)) > 0;)
        {
            const lines = (rest + bytes.toString('latin1', 0, length)).split('\n');
            rest = lines.pop() ?? '';
            yield* lines;
        }
        if (rest !== '')
        {
            yield rest;
        }
    }
    finally
    {
        closeSync(file);
    }
}

/**
 * V8's list of what it put where, and what of it lies at an address.
 *
 * @param {Iterable<string>} list  V8's (`perf-PID.map`): an address, a size, a name
 */
function codeListed(list){
    /** @type {{ at: number, end: number, kind: keyof Kinds, name: string, entry?: number }[]} */
    const code = [];
    for (const line of list)
    {
        const [, at, size, name] = /^(\w+) (\w+) (.*)$/.exec(line) ?? [];
        const kind = name === undefined ? null : kindOfName(name);
        if (kind !== null)
        {
            code.push({ at: parseInt(at, 16), end: parseInt(at, 16) + parseInt(size, 16), kind,
                name: kind === 'helpers' ? helperName(name) : '',
                entry: REGION.test(name) && kind !== 'helpers'
                    ? parseInt(/** @type {any} */ (REGION.exec(name))[1], 16) : undefined });
        }
    }
    code.sort((a, b)=>a.at - b.at);
    /** @param {number} at @returns {{ kind: keyof Kinds, name: string, entry?: number }} */
    const listedAt = at=>{
        let lo = 0;
        for (let hi = code.length; lo < hi;)
        {
            const mid = (lo + hi) >>> 1;
            [lo, hi] = code[mid].at <= at ? [mid + 1, hi] : [lo, mid];
        }
        // Code let go leaves its line, and what was put there since begins a little apart.
        for (let k = lo - 1; k >= Math.max(0, lo - 8); k--)
        {
            if (at < code[k].end)
            {
                return code[k];
            }
        }
        return NOWHERE;
    };
    return { code, listedAt };
}

/**
 * The plugin's counts by address, told by V8's list of what it put where, mark by mark.
 *
 * @param {Iterable<string>} counted  the plugin's file's lines: a mark, a block's address, its
 *     instructions since the mark before and how many it has; `end` and the mark after each
 *     mark's blocks
 * @param {Iterable<string>} list   V8's (`perf-PID.map`): an address, a size, a name
 * @param {number} marks
 * @param {Map<string, number[]>} [helpers]  filled with the `helpers` by the name of each, their
 *     instructions up to each mark; a module's own functions have none but their place in it,
 *     the same in every module made alike
 * @returns {(Kinds & { unlisted: number })[]}  what lies in nothing listed is `other`, a library
 *     without symbols; `unlisted` what of it lies among the wasm code, which V8 never listed
 */
export function namedCounts(counted, list, marks, helpers = new Map()){
    const { code, listedAt } = codeListed(list);
    const wasm = code.filter(({ kind })=>kind === 'baseline' || kind === 'helpers');
    const sums = Array.from({ length: marks }, ()=>/** @type {Kinds & { unlisted: number }} */ (
        Object.fromEntries([...KINDS, 'unlisted'].map(kind=>[kind, 0]))));
    /** @type {Map<number, { kind: keyof Kinds, name: string }>} */
    const known = new Map();
    let ended = 0;
    for (const line of counted)
    {
        const [mark, at, count, size] = line.split(' ');
        if (mark === 'end' && Number(at) === ended)
        {
            ended++;
            continue;
        }
        if (size === undefined || Number(mark) !== ended)
        {
            throw new Error(`not measured: the plugin wrote '${line}' for a block of mark ${
                ended}`);
        }
        const place = parseInt(at, 16);
        const listed = known.get(place) ?? listedAt(place);
        known.set(place, listed);
        const { kind: listedAs } = listed;
        const lost = listedAs === 'other' && wasm.length > 0 && place >= wasm[0].at
            && place < /** @type {{ end: number }} */ (wasm.at(-1)).end + WASM_PAST;
        // A jump alone is a slot of a module's jump table, which V8 lists nowhere.
        const slot = lost && size === '1';
        sums[Number(mark)][slot ? 'helpers' : listedAs] += Number(count);
        if (slot || listedAs === 'helpers')
        {
            const name = slot ? 'jump table' : listed.name;
            const counts = helpers.get(name) ?? new Array(marks).fill(0);
            helpers.set(name, counts);
            for (let k = Number(mark); k < marks; k++)
            {
                counts[k] += Number(count);
            }
        }
        sums[Number(mark)].unlisted += lost && !slot ? Number(count) : 0;
    }
    if (ended !== marks)
    {
        throw new Error(`not measured: the plugin wrote the blocks of ${ended} marks of ${marks}`);
    }
    for (let mark = 1; mark < marks; mark++)
    {
        for (const kind of /** @type {const} */ ([...KINDS, 'unlisted']))
        {
            sums[mark][kind] += sums[mark - 1][kind];
        }
    }
    return sums;
}

/**
 * The guest's translated code as it ran, block by block: how often between each two marks, of
 * which region and compiler, and the machine code itself, taken apart by objdump.
 *
 * @param {Iterable<string>} counted  as `namedCounts`', each line with its code in hex
 * @param {Iterable<string>} list  V8's @param {string} dir  where the bytes are laid for objdump
 * @returns {{ mark: number, entry: number, optimised: boolean, runs: number, code: string[] }[]}
 */
export function codeAsRan(counted, list, dir){
    const { listedAt } = codeListed(list);
    /** @type {ReturnType<typeof codeAsRan>} */
    const ran = [];
    /** Each block's bytes once, by where they begin among all. @type {Map<string, number>} */
    const places = new Map();
    /** @type {{ from: number, of: number[] }[]} */
    const laid = [];
    let length = 0;
    const file = join(dir, 'code');
    const out = openSync(file, 'w');
    for (const line of counted)
    {
        const [mark, at, count, size, text] = line.split(' ');
        const { entry, kind } = text === undefined ? NOWHERE : listedAt(parseInt(at, 16));
        if (entry === undefined)
        {
            continue;
        }
        let place = places.get(text);
        if (place === undefined)
        {
            place = laid.length;
            places.set(text, place);
            laid.push({ from: length, of: [] });
            length += writeSync(out, Buffer.from(text, 'hex'));
        }
        laid[place].of.push(ran.length);
        ran.push({ mark: Number(mark), entry, optimised: kind === 'optimised',
            runs: Number(count) / Number(size), code: [] });
    }
    closeSync(out);
    const printed = join(dir, 'code.txt');
    execFileSync('objdump', ['-D', '-b', 'binary', '-m', 'i386:x86-64', '-M', 'intel',
        '--no-show-raw-insn', file], { stdio: ['ignore', openSync(printed, 'w'), 'inherit'] });
    let next = -1;
    /** @type {string[]} */
    let code = [];
    for (const line of linesOf(printed))
    {
        const [, at, text] = /^\s*([0-9a-f]+):\t(.*)$/.exec(line) ?? [];
        if (text === undefined)
        {
            continue;
        }
        if (parseInt(at, 16) === laid[next + 1]?.from)
        {
            code = [];
            laid[++next].of.forEach(one=>{
                ran[one].code = code;
            });
        }
        code.push(text.replace(/\s+/g, ' ').trim());
    }
    if (next !== laid.length - 1)
    {
        throw new Error('not measured: objdump took the blocks\' code apart otherwise');
    }
    return ran;
}

/**
 * A mark in the count, from inside the counted program: the plugin prints its
 * totals at every fdatasync, which nothing else in node calls (on a pipe it
 * fails, and is made all the same).
 */
export const mark = ()=>{
    try
    {
        fdatasyncSync(1);
    }
    catch {
        // EINVAL on a pipe: the call was made, which is all a mark is.
    }
};

/**
 * Keeps every wasm module the counted program makes from now on, and answers what has V8 list
 * their code: with `--wasm-sync-tier-up` it lists what its second compiler made nowhere, but a
 * module made again of the same bytes is the live one, listed whole. (A profiler that starts is
 * told all code too, and ends the program under QEMU.) They are held to the end: what one let
 * go by a relink had run would be listed nowhere. To be called past a mark that closes a part,
 * so that no part holds the listing.
 */
export function keepModules(){
    /** @type {{ bytes: Uint8Array, made: WebAssembly.Module }[]} */
    const kept = [];
    const { Module, compile } = WebAssembly;
    /** @param {BufferSource} source @param {WebAssembly.Module} made */
    const keep = (source, made)=>{
        const bytes = ArrayBuffer.isView(source)
            ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
            : new Uint8Array(source);
        kept.push({ bytes: bytes.slice(), made });
        return made;
    };
    WebAssembly.Module = new Proxy(Module, { construct: (of, [bytes, ...more])=>
        keep(bytes, Reflect.construct(of, [bytes, ...more])) });
    WebAssembly.compile = async(bytes, ...more)=>keep(bytes, await compile(bytes, ...more));
    return ()=>{
        for (const { bytes } of kept)
        {
            Reflect.construct(Module, [bytes]);
        }
    };
}

/** What a stand judges a whole run by: every kind but V8's own compiles. @param {Kinds} kinds */
export const work = kinds=>KINDS.reduce((sum, kind)=>sum + (kind === 'compile' ? 0 : kinds[kind]),
    0);

/**
 * What a stand judges the translated code by: the guest's own, in both tiers. Refused where the
 * run has wasm code V8 never listed (`keepModules`), which would be missing from the figure, and
 * where none of it is there at all: two such would read as level.
 * @param {Kinds & { unlisted?: number }} kinds
 */
export function guestCode({ optimised, baseline, unlisted = 0 }){
    if (unlisted > (optimised + baseline) * UNLISTED)
    {
        throw new Error(`not measured: ${unlisted} instructions of wasm code V8 listed nowhere,`
            + ` beside ${optimised + baseline} of the guest's`);
    }
    if (optimised + baseline === 0)
    {
        throw new Error('not measured: no translated code of the guest\'s ran, or none was named');
    }
    return optimised + baseline;
}

/** The share of the guest's code that may be missing from V8's list. */
const UNLISTED = 0.001;

/** What a block of the plugin's cache model missed, in the order it writes them. */
export const MISSES = /** @type {const} */ (['code1', 'code2', 'codePage', 'target', 'data1',
    'data2', 'dataPage']);

/** A line of the caches modelled. */
const LINE = 64;

/** What of the lines' fetches is the code that is hot. */
const HOT_SHARE = 0.9;

/**
 * One stretch between two marks of the plugin's cache model, by kind of code.
 *
 * @typedef {Record<typeof MISSES[number] | 'whole' | 'touched' | 'hot', number>} Missed
 *     whole: bytes of the functions V8 lists that any of ran; touched: of the lines that ran;
 *     hot: of the fewest that hold `HOT_SHARE` of the lines fetched
 */

/**
 * @param {{ sums: number[], lines: Map<number, number>,
 *     functions: Set<{ at: number, end: number }> }} of  the misses in the order of `MISSES`, how
 *     often each line was fetched, and what V8 lists there
 * @returns {Missed}
 */
function missedBy({ sums, lines, functions }){
    const fetches = [...lines.values()].sort((a, b)=>b - a);
    let left = HOT_SHARE * fetches.reduce((sum, count)=>sum + count, 0);
    const hot = fetches.findIndex(count=>(left -= count) <= 0) + 1;
    const whole = [...functions].reduce((sum, { at, end })=>sum + end - at, 0);
    return /** @type {Missed} */ ({ whole, touched: fetches.length * LINE, hot: hot * LINE,
        ...Object.fromEntries(MISSES.map((name, k)=>[name, sums[k]])) });
}

/**
 * @param {Iterable<string>} modelled  the plugin's `COUNT_CACHES` lines
 * @param {Iterable<string>} list  V8's, as `namedCounts`'
 * @param {number} marks
 * @returns {Record<keyof Kinds, Missed>[]}  what ran before each mark, since the one before it
 */
export function namedMisses(modelled, list, marks){
    const { listedAt } = codeListed(list);
    /** @type {Record<keyof Kinds, Missed>[]} */
    const told = [];
    const fresh = ()=>/** @type {Record<keyof Kinds, { sums: number[],
     *     lines: Map<number, number>, functions: Set<any> }>} */ (Object.fromEntries(KINDS.map(
            kind=>[kind, { sums: new Array(MISSES.length).fill(0), lines: new Map(),
                functions: new Set() }])));
    let kinds = fresh();
    for (const line of modelled)
    {
        const [of, at, bytes, runs, symbol, ...missed] = line.split(' ');
        if (of === 'end' && Number(at) === told.length)
        {
            told.push(/** @type {Record<keyof Kinds, Missed>} */ (Object.fromEntries(
                KINDS.map(kind=>[kind, missedBy(kinds[kind])]))));
            kinds = fresh();
            continue;
        }
        if (missed.length !== MISSES.length || Number(of) !== told.length)
        {
            throw new Error(`not measured: the plugin wrote '${line}' for a block of mark ${
                told.length}`);
        }
        const place = parseInt(at, 16);
        const listed = symbol === '-' ? listedAt(place) : NOWHERE;
        const { sums, lines, functions } = kinds[symbol === '-' ? listed.kind
            : /** @type {keyof Kinds} */ (symbol)];
        listed !== NOWHERE && functions.add(listed);
        missed.forEach((count, k)=>{
            sums[k] += Number(count);
        });
        for (let k = Math.floor(place / LINE); k * LINE < place + Number(bytes); k++)
        {
            lines.set(k, (lines.get(k) ?? 0) + Number(runs));
        }
    }
    if (told.length !== marks)
    {
        throw new Error(`not measured: the model wrote ${told.length} marks of ${marks}`);
    }
    return told;
}

/**
 * The machine a count is taken on: this node's own (x86-64) unless an arm64 node is named -
 * then that node runs under `qemu-aarch64`, and the count is of the code V8 makes for arm64.
 *
 * @typedef {object} Target
 * @property {string} [arm64]    an arm64 node's path
 * @property {string} [sysroot]  where the arm64 loader and libc are (`/usr/aarch64-linux-gnu`)
 * @property {string} [lib]      a directory of further arm64 libraries the node needs
 * @property {string[]} [flags]  further flags of the counted node (`--no-wasm-bounds-checks`:
 *     V8 as it is on macOS arm64, where a store past the memory is left to the fault)
 */

/** fdatasync's number on each counted machine. */
const MARK_SYSCALL = Object.freeze({ x86_64: 75, aarch64: 83 });

/**
 * The stands' own arguments that name the counted machine, taken from `argv` at `i`:
 * `--arm64 NODE`, `--sysroot DIR`, `--lib DIR`, `--node-flags 'A B'`. Answers how many
 * arguments it took, 0 for one that is not its own.
 *
 * @param {Target} target @param {string[]} argv @param {number} i
 */
export function takeTarget(target, argv, i){
    const name = argv[i];
    if (name === '--arm64' || name === '--sysroot' || name === '--lib')
    {
        target[/** @type {'arm64' | 'sysroot' | 'lib'} */ (name.slice(2))] = argv[i + 1];
        return 2;
    }
    if (name === '--node-flags')
    {
        target.flags = argv[i + 1].split(/\s+/).filter(Boolean);
        return 2;
    }
    return 0;
}

/**
 * The plugin, built beside the qemu binary the first time and named by its source, so that one
 * built of another version, however new, is never taken for it; refused, said, when the directory
 * holds no qemu to count with.
 *
 * @param {string} dir  holds the qemu (`qemu-x86_64`, or `qemu-aarch64` for an arm64 count)
 *     and `qemu-plugin.h`
 * @param {'x86_64' | 'aarch64'} [machine]
 */
function countPlugin(dir, machine = 'x86_64'){
    const source = fileURLToPath(new URL('qemu-count.c', import.meta.url));
    const version = createHash('sha256').update(readFileSync(source)).digest('hex').slice(0, 12);
    const built = `${dir}/qemu-count-${machine}-${version}.so`;
    if (!existsSync(`${dir}/qemu-${machine}`) || !existsSync(`${dir}/qemu-plugin.h`))
    {
        throw new Error(`not measured: --qemu ${dir || '(none)'} holds no qemu-${machine} and `
            + 'qemu-plugin.h (a qemu built with --enable-plugins)');
    }
    if (!existsSync(built))
    {
        const glib = execFileSync('pkg-config', ['--cflags', 'glib-2.0'], { encoding: 'utf8' })
            .trim().split(/\s+/);
        // Whole at once: runs that start together each find it missing.
        const part = `${built}.${process.pid}`;
        execFileSync('gcc', ['-shared', '-fPIC', '-O2', `-DMARK_SYSCALL=${MARK_SYSCALL[machine]}`,
            ...glib, `-I${dir}`, source, '-o', part]);
        renameSync(part, built);
    }
    return built;
}

/**
 * A node script run under the count: its standard output, and the plugin's
 * totals at each of its marks.
 *
 * @param {string} dir  the qemu's (`countPlugin`)
 * @param {string[]} args  the script and its arguments
 * @param {Record<string, string>} [env]
 * @param {Target} [target]  the counted machine, this node's own unless given
 * @param {{ named?: boolean, second?: number,
        text?: boolean }} [how]  named: code V8 made is told by its
 *     names, else all of it counts as `other`: a run of hundreds of marks would write every
 *     block at each; second: the caches are modelled too, the second level of so many KB; text:
 *     the translated code that ran is answered too, on x86-64
 * @returns {Promise<{ marks: (Kinds & { unlisted: number })[], out: string,
 *     helpers: Map<string, number[]>, missed: ReturnType<typeof namedMisses>,
 *     ran: ReturnType<typeof codeAsRan> }>}  helpers: `namedCounts`'; missed: `namedMisses`',
 *     empty where no caches were modelled; ran: `codeAsRan`'s, empty unless asked
 */
export function runCounted(dir, args, env = {}, target = {},
    { named = false, second = 0, text = false } = {})
{
    const machine = target.arm64 === undefined ? 'x86_64' : 'aarch64';
    const plugin = countPlugin(dir, machine);
    if (text && machine !== 'x86_64')
    {
        throw new Error('not measured: the causes are told of x86-64 code alone');
    }
    if (target.arm64 !== undefined && !existsSync(target.arm64))
    {
        throw new Error(`not measured: --arm64 ${target.arm64} is no file`);
    }
    const emulated = target.arm64 === undefined ? []
        : ['-L', target.sysroot ?? '/usr/aarch64-linux-gnu',
            ...target.lib === undefined ? [] : ['-E', `LD_LIBRARY_PATH=${target.lib}`]];
    const dirOfRun = mkdtempSync(join(tmpdir(), 'qemu-count-'));
    const blocks = join(dirOfRun, 'blocks');
    const caches = join(dirOfRun, 'caches');
    /** @type {Promise<{ told: number[][], out: string }>} */
    const counted = new Promise((resolve, reject)=>{
        const run = spawn(`${dir}/qemu-${machine}`, [...emulated, '-plugin', plugin,
            target.arm64 ?? process.execPath, ...COUNT_NODE_FLAGS, ...named
                ? ['--perf-basic-prof', `--perf-basic-prof-path=${dirOfRun}`] : [],
            ...target.flags ?? [], ...args],
        { stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, ...env, ...named ? { COUNT_BLOCKS: blocks } : {},
                ...text ? { COUNT_TEXT: '1' } : {},
                ...second > 0 ? { COUNT_CACHES: caches, COUNT_SECOND_KB: String(second) } : {} } });
        let out = '';
        let err = '';
        run.stdout.on('data', chunk=>{
            out += chunk;
        });
        run.stderr.on('data', chunk=>{
            err += chunk;
        });
        run.on('error', reject);
        run.on('close', status=>{
            if (status !== 0)
            {
                reject(new Error(`the counted run of ${args.join(' ')} ended ${status}: `
                    + `${err.slice(-2000)}`));
                return;
            }
            const told = [...err.matchAll(new RegExp('^Mark : \\d+ builtins (\\d+) compile (\\d+)'
                + ' gc (\\d+) other (\\d+) unnamed (\\d+)$', 'gm'))].map(([, ...counts])=>
                counts.map(Number));
            resolve({ told, out });
        });
    });
    const counting = counted.then(({ told, out })=>{
        /** @type {Map<string, number[]>} */
        const helpers = new Map();
        const list = readdirSync(dirOfRun).find(name=>/^perf-\d+\.map$/.test(name));
        if (named && list === undefined)
        {
            throw new Error('not measured: V8 listed no code (--perf-basic-prof)');
        }
        const marks = list === undefined
            ? told.map(counts=>/** @type {Kinds & { unlisted: number }} */ (Object.fromEntries(
                [...KINDS, 'unlisted'].map(kind=>[kind, kind === 'other' ? counts[4] : 0]))))
            : namedCounts(linesOf(blocks), linesOf(join(dirOfRun, list)), told.length, helpers);
        told.forEach((counts, at)=>SYMBOLS.forEach((kind, k)=>{
            marks[at][kind] += counts[k];
        }));
        const missed = second > 0 && list !== undefined
            ? namedMisses(linesOf(caches), linesOf(join(dirOfRun, list)), told.length) : [];
        const ran = text && list !== undefined
            ? codeAsRan(linesOf(blocks), linesOf(join(dirOfRun, list)), dirOfRun) : [];
        return { marks, out, helpers, missed, ran };
    });
    return counting.finally(()=>rmSync(dirOfRun, { recursive: true, force: true }));
}

/**
 * What ran between two marks.
 *
 * @param {(Kinds & { unlisted: number })[]} marks @param {number} from @param {number} to
 * @returns {Kinds & { unlisted: number }}
 */
export const between = (marks, from, to)=>/** @type {Kinds & { unlisted: number }} */ (
    Object.fromEntries(/** @type {const} */ ([...KINDS, 'unlisted']).map(
        kind=>[kind, marks[to][kind] - marks[from][kind]])));
