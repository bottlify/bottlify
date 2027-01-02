/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What translated code costs to run, in machine instructions an iteration: a
 * micro benchmark image (`modules/cork/bench/micro`) runs on the cork host
 * under QEMU, WARM iterations, each waiting for the translations it asked
 * for, then ITERS between two marks the plugin counts at
 * (`tools/lib/qemu-count.mjs`). Time on this machine varies by a fifth
 * between runs of one tree; this count repeats to the instruction, so a
 * change to the code cork emits is judged here before a timed run.
 *
 * The host runs as the stand's page runs it (`tools/bench/stand.js`): on
 * the guest's own clock (`clock: 'virtual'`), translating on its thread, so
 * what it translates, and when, is the same every run - a run whose
 * translation came back from a worker by the machine's time counted a
 * workload that keeps translating (`load`) a fifth apart run to run. Such a
 * workload still varies by a few per cent between runs (three of one tree:
 * 136.9, 139.3 and 143.6 M instructions of its code, 5.9 to 24.9 M of the
 * rest): when V8 has a function's optimised code ready is the machine's,
 * and its code is new all the time. Two runs started together agree, so a
 * difference of a few per cent on it is read over several runs, not one;
 * the other workloads repeat to the instruction.
 * Several roots are arms, each workload's count beside the first's. The
 * count is the whole process's (the translated code, the runtime's lookups
 * and the host between them), V8's optimising compiles apart. Beside each
 * count, in square brackets, what one of the guest's own instructions cost in
 * it - a processor running the image itself takes one - and after the arms
 * the workloads by that cost, the dearest first: where translated code is
 * furthest from the program's own.
 *
 *     node tools/translator/run-count.mjs --qemu DIR [--root DIR[@ARM]]... [--bits 32|64|both]
 *         [--warm N] [--iters N] [--jobs N] [--space 8|16|32|64] [--causes [--hottest N]]
 *         [workload...]
 *         [--arm64 NODE [--sysroot DIR] [--lib DIR] [--node-flags 'FLAG...']]
 *
 * Workloads are the micro images' names (`str`, `tree`, `calls512-order`, ...), all of
 * them by default; 32-bit runs the x87 builds, 64-bit the x64 twins. DIR as emit-count's.
 *
 * `--space GIB` runs the arms past the first's 64-bit workloads in a space of that many GiB
 * (cork's `spaceLayout`, Cellar's frames over a run's memory), the first's in the 4 GiB
 * layout: what a space costs, a base tree against one with it.
 * A root's `@ARM` sets its own run instead, `space=GIB,hot=GIB`: the space (0 for none, a
 * 64-bit one's 8 to 64 GiB; a 32-bit one's 2 GiB, `space=2`) and the run's memory under it
 * (`hot`, 2 GiB unless said; past 4 GiB a memory64, its frame entries 8 bytes). The same tree
 * twice is two arms (`--root DIR@space=16 --root DIR@space=16,hot=8`).
 * `--causes` takes the translated code that ran apart (`machine-causes.mjs`), the dearest
 * regions a column each, and `--hottest N` prints the N runs of machine code executed most:
 * what was executed, where a listing weighed by guest blocks gives a block all the cold code
 * the engine laid behind it.
 * `--arm64 NODE` counts an arm64 host instead: NODE, an arm64 build of node, runs under
 * DIR's `qemu-aarch64` (built with plugins as the other), its loader and libc from
 * `--sysroot` (`/usr/aarch64-linux-gnu`), further libraries from `--lib`. The module cork
 * emits is the arm64 host's, and the count V8's arm64 code. `--node-flags
 * --no-wasm-bounds-checks` is V8 as it is on macOS arm64.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { between, guestCode, keepModules, mark, runCounted, takeTarget, work }
    from '../lib/qemu-count.mjs';
import { causesIn, stateOf, tellCauses } from '../lib/machine-causes.mjs';

const IMAGE_BASE = 0x401000;
const ENTRY_VECTOR = 0x7000;

/** @param {string[]} argv */
const optionsOf = argv=>{
    const options = { roots: /** @type {string[]} */ ([]), bits: 'both', warm: 100, iters: 20,
        jobs: Math.max(1, availableParallelism() - 1), qemu: process.env.QEMU_PLUGIN_DIR ?? '',
        inner: false, causes: false, hottest: 0, names: /** @type {string[]} */ ([]), space: 0, hot: 2,
        target: /** @type {import('../lib/qemu-count.mjs').Target} */ ({}) };
    for (let i = 0; i < argv.length; i++)
    {
        const name = argv[i];
        if (name === '--inner')
        {
            options.inner = true;
        }
        else if (name === '--causes')
        {
            options.causes = true;
        }
        else if (name === '--root')
        {
            options.roots.push(argv[++i]);
        }
        else if (name === '--hot')
        {
            options.hot = Number(argv[++i]);
        }
        else if (name === '--qemu' || name === '--bits')
        {
            options[/** @type {'qemu' | 'bits'} */ (name.slice(2))] = argv[++i];
        }
        else if (name === '--warm' || name === '--iters' || name === '--jobs'
            || name === '--space' || name === '--hottest')
        {
            options[/** @type {'warm' | 'iters' | 'jobs' | 'space' | 'hottest'} */ (name.slice(2))]
                = Number(argv[++i]);
        }
        else if (takeTarget(options.target, argv, i) > 0)
        {
            i++;
        }
        else if (name.startsWith('--'))
        {
            throw new Error(`run-count: unknown argument ${name}`);
        }
        else
        {
            options.names.push(name);
        }
    }
    if (options.roots.length === 0)
    {
        options.roots.push(fileURLToPath(new URL('../../', import.meta.url)));
    }
    return options;
};

/**
 * A root and its arm's run (`@space=GIB,hot=GIB`), the tool's `--space` for an arm past the
 * first that says none.
 *
 * @param {string} spec @param {boolean} first @param {number} space
 * @returns {{ root: string, space: number, hot: number }}
 */
const armOf = (spec, first, space)=>{
    const [root, said] = spec.split('@');
    const fields = Object.fromEntries((said ?? '').split(',').filter(Boolean)
        .map(field=>field.split('=')).map(([key, value])=>[key, Number(value)]));
    return { root, space: fields.space ?? (first ? 0 : space), hot: fields.hot ?? 2 };
};

/**
 * One workload's iterations, inside QEMU.
 *
 * @param {string} root @param {string} name @param {number} bits @param {number} warm
 * @param {number} iters @param {number} space  GiB of a space, 0 for none
 * @param {number} hot  GiB of the run's memory
 * @param {boolean} causes  the code that ran is to be named
 */
const inner = async(root, name, bits, warm, iters, space, hot, causes)=>{
    const listCode = causes ? keepModules() : ()=>{};
    const { createCorkHost } = await import(`${root}/modules/core/src/layers/cpu/internal/cork-host.js`);
    const engine = await import(`${root}/modules/cork/src/index.js`);
    // A tree with a translation workspace translates in one (`emit/workspace.js`).
    if (existsSync(`${root}/modules/cork/src/testing/workspace.fixture.js`))
    {
        await (await import(`${root}/modules/cork/src/testing/workspace.fixture.js`)).placeTestWorkspace();
    }
    const image = readFileSync(bits === 64
        ? `${root}/modules/cork/bench/micro/images64/${name}-x64.bin`
        : `${root}/modules/cork/bench/micro/images/${name}-x87.bin`);
    // As the stand's page runs it (`tools/bench/stand.js`): the guest's own clock, the
    // translation on this thread, the wasm interpreter from the first instruction.
    // The run's memory its account lies in, and a space's frames are pages of; the
    // tree's run account, which a tree from before it has none of.
    // The root's own Cellar: its host opens the memory as the Cellar it was built on.
    const { createMemory } = await import(
        `${root}/node_modules/@bottlify/cellar/src/index.js`);
    // With a window, as the product's, a space lies in one run and its code is flat over it.
    const run = await createMemory({ memory: { hot: hot * 2 ** 30,
        ...space > 0 && hot <= 2 ? { window: 2 ** 31 } : {} } });
    const account = `${root}/modules/core/src/layers/cache/account.js`;
    const budget = existsSync(account)
        ? { memoryBudget: (await import(account)).createRunAccount(run) } : {};
    const host = createCorkHost({ ...budget, engine, memorySize: 16 << 20, trapPort: 0xb077,
        entryVector: ENTRY_VECTOR, initialStack: 0x800000, stack: [0x700000, 0x810000],
        cork: { clock: 'virtual', worker: false },
        ...bits === 64 ? { bits } : {},
        ...space > 0 ? { space: space * 2 ** 30, run } : {} });
    if (space > 0)
    {
        // A space's frames are given as a kernel gives them: the RAM the workload has.
        host.back(0, 16 << 20);
    }
    host.writePhysical(IMAGE_BASE, new Uint8Array(image));
    const vector = new Uint8Array(4);
    new DataView(vector.buffer).setUint32(0, IMAGE_BASE, true);
    host.writePhysical(ENTRY_VECTOR, vector);
    const iteration = ()=>{
        host.runSlice(100_000);
        while (!host.halted())
        {
            host.cork().translatePending().catch(()=>{});
            host.runSlice(100_000);
        }
    };
    for (let i = 0; i < warm; i++)
    {
        iteration();
        await host.cork().translatePending();
    }
    const before = host.instructionCount();
    mark();
    for (let i = 0; i < iters; i++)
    {
        iteration();
    }
    mark();
    listCode();
    const { mmuAt, pageFlagsAt } = await import(`${root}/modules/cork/src/runtime/layout.js`);
    const layout = host.stateLayout();
    console.log(JSON.stringify({ eax: host.readReg?.(0) ?? null,
        guest: host.instructionCount() - before, state: stateOf(layout, pageFlagsAt(layout),
            mmuAt(layout)) }));
};

/**
 * The workloads: the images of the width, by name.
 *
 * @param {string} root @param {number} bits
 */
const workloadsOf = (root, bits)=>readdirSync(`${root}/modules/cork/bench/micro/${bits === 64
    ? 'images64' : 'images'}`).filter(file=>file.endsWith(bits === 64 ? '-x64.bin' : '-x87.bin'))
    .map(file=>file.replace(/-x(87|64)\.bin$/, '')).sort();

/**
 * @typedef {{ guest: number, code: number, state: ReturnType<typeof stateOf>,
 *     ran: Awaited<ReturnType<typeof runCounted>>['ran'] }} Apart
 */

/** How many regions have a column of their own. */
const COLUMNS = 4;

/**
 * What one arm's machine instructions were for, and its dearest runs of them.
 *
 * @param {Apart} apart @param {number} hottest
 */
const tellApart = ({ guest, code, state, ran }, hottest)=>{
    /** @type {Map<number, number>} */
    const spent = new Map();
    ran.forEach(({ entry, runs, code: lines })=>
        spent.set(entry, (spent.get(entry) ?? 0) + runs * lines.length));
    const images = [...spent].sort((a, b)=>b[1] - a[1]).slice(0, COLUMNS).map(([entry])=>({
        name: `0x${entry.toString(16)}`, from: entry, to: entry + 1 }));
    console.log(`      translated code alone: ${(code / guest).toFixed(4)} a guest instruction`);
    tellCauses(causesIn(ran, guest, images, { ...state, state: new Set(state.state) }), 0);
    for (const { entry, runs, code: lines, optimised } of ran.toSorted((a, b)=>
        b.runs * b.code.length - a.runs * a.code.length).slice(0, hottest))
    {
        console.log(`      region 0x${entry.toString(16)}${optimised ? '' : ' (baseline)'}: ran ${
            runs}, ${(runs * lines.length / code * 100).toFixed(1)}% of the code\n${
            lines.map(line=>`          ${line}`).join('\n')}`);
    }
};

const options = optionsOf(process.argv.slice(2));
if (options.inner)
{
    const [name, bits] = options.names;
    await inner(options.roots[0], name, Number(bits), options.warm, options.iters,
        options.space, options.hot, options.causes);
}
else
{
    const widths = options.bits === 'both' ? [32, 64] : [Number(options.bits)];
    /** The first arm's tree, whose images name the workloads. */
    const firstRoot = armOf(options.roots[0], true, 0).root;
    const jobs = widths.flatMap(bits=>(options.names.length > 0 ? options.names
        : workloadsOf(firstRoot, bits)).flatMap(name=>options.roots.map(root=>(
        { root, name, bits }))));
    /** @type {Map<string, number>} */
    const counts = new Map();
    /** @type {Map<string, number>} the guest's own instructions an iteration */
    const guests = new Map();
    /** With --causes, the translated code each ran. @type {Map<string, Apart>} */
    const apart = new Map();
    let next = 0;
    const one = async()=>{
        while (next < jobs.length)
        {
            const { root: spec, name, bits } = jobs[next++];
            const arm = armOf(spec, spec === options.roots[0], options.space);
            const { marks, out, ran } = await runCounted(options.qemu, [
                fileURLToPath(import.meta.url),
                '--inner', '--root', arm.root, '--warm', String(options.warm), '--iters',
                String(options.iters), '--space', String(arm.space), '--hot', String(arm.hot),
                ...options.causes ? ['--causes'] : [], name, String(bits)], {},
            options.target, { named: options.causes, text: options.causes });
            if (marks.length !== 2)
            {
                throw new Error(`run-count: ${name}-${bits} on ${spec} gave ${marks.length} marks`);
            }
            counts.set(`${spec}|${name}|${bits}`, work(between(marks, 0, 1)) / options.iters);
            const told = JSON.parse(/** @type {string} */ (out.trim().split('\n').pop()));
            guests.set(`${spec}|${name}|${bits}`, told.guest / options.iters);
            options.causes && apart.set(`${spec}|${name}|${bits}`, { guest: told.guest,
                state: told.state, code: guestCode(between(marks, 0, 1)),
                ran: ran.filter(block=>block.mark === 1) });
        }
    };
    await Promise.all(Array.from({ length: Math.min(options.jobs, jobs.length) }, one));
    console.log(`instructions an iteration (${options.warm} warm, ${options.iters} counted${
        options.space > 0 ? `, 64-bit past the first arm in a ${options.space} GiB space` : ''}), `
        + `in square brackets a guest instruction's cost in them, arms: ${
            options.roots.join(', ')}`);
    /** @type {{ name: string, cost: number }[]} the last arm's workloads by a guest instruction's cost */
    const costs = [];
    /** @type {number[][]} by arm past the first, its ratios */
    const ratios = options.roots.slice(1).map(()=>[]);
    for (const bits of widths)
    {
        for (const name of options.names.length > 0 ? options.names
            : workloadsOf(firstRoot, bits))
        {
            const base = /** @type {number} */ (counts.get(`${options.roots[0]}|${name}|${bits}`));
            const cells = options.roots.map((root, i)=>{
                const count = /** @type {number} */ (counts.get(`${root}|${name}|${bits}`));
                const cost = count / /** @type {number} */ (guests.get(`${root}|${name}|${bits}`));
                if (i > 0)
                {
                    ratios[i - 1].push(count / base);
                }
                if (i === options.roots.length - 1)
                {
                    costs.push({ name: `${name}-${bits}`, cost });
                }
                return `${Math.round(count)} [${cost.toFixed(3)}]${i === 0 ? ''
                    : ` (${(count / base).toFixed(4)})`}`;
            });
            console.log(`  ${`${name}-${bits}`.padEnd(24)} ${cells.join('  ')}`);
            options.roots.forEach(root=>{
                const found = apart.get(`${root}|${name}|${bits}`);
                found !== undefined && tellApart(found, options.hottest);
            });
        }
    }
    ratios.forEach((list, i)=>{
        const geomean = Math.exp(list.reduce((sum, r)=>sum + Math.log(r), 0) / list.length);
        console.log(`${options.roots[i + 1]}: geomean ${geomean.toFixed(4)} of the first`);
    });
    console.log(`dearest first${options.roots.length > 1 ? ' (the last arm)' : ''}: `
        + costs.sort((a, b)=>b.cost - a.cost).map(({ name, cost })=>`${name} ${cost.toFixed(2)}`)
            .join(', '));
}
