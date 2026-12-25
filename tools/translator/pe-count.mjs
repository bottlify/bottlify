/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What one of a program's own instructions costs once its code has settled,
 * in machine instructions: a PE benchmark workload (`modules/cork/bench`), or
 * any program (`--exe`), runs as a whole app under QEMU, and the count is taken
 * in windows of one run - from when the guest has retired so many million
 * instructions to when it has retired so many - over the guest instructions
 * in each. A processor running the program itself takes one.
 *
 * `run-count.mjs` counts the micro images on the bare cork host, fed every
 * iteration; this is the program as the product runs it - the loader, the
 * Win32 layer, the app's own loop feeding the translator - so what the
 * runtime does by itself over a long run (callees sampled and formed in,
 * regions gathered) is in the count. The machine's time is taken out of the
 * run (`tools/lib/closed-clock.mjs`) and both marks are in one process, so a
 * tree counts the same every time: `--root` given twice shows it. A window
 * taken early holds V8's baseline code and regions still being formed again;
 * a settled one starts past them (entities and spread: 1200 million on). One
 * window can judge a change wrongly: a rule for loops took SQLite to 0.94 of its
 * instructions in one and to 1.25 in the next. Beside each count, how often translated
 * code left for the host in a million instructions, a spent budget apart: an access that
 * leaves each time it runs is a program several times slower, and shows here at once.
 *
 *     node tools/translator/pe-count.mjs --qemu DIR [--root DIR]... [--variant x87|sse|x64]
 *         [--windows FROM-TO[,FROM-TO...]] [--cork JSON] [--app JSON] [--jobs N] [--json]
 *         [--helpers] [--caches KB] [--causes [--image NAME=FROM-TO]...]
 *         workload... | --exe FILE [--args TEXT] [--file FILE] | --stretch FILE
 *         [--arm64 NODE [--sysroot DIR] [--lib DIR] [--node-flags 'FLAG...']]
 *
 * Workloads are the benchmark's (`vm`, `entities`, `math`, `path`, `lz`, `containers`,
 * `spread`, `api`); DIR as emit-count's. `--windows` are millions of guest instructions, in
 * order, 1200-1300 by default. `--exe` runs one program of either width with the arguments
 * `--args`, the file `--file` beside it; it must still be running at the last window's end.
 * `--windows whole` counts a program that ends, from its start to its end, and nothing is asked
 * of it on the way (a window's end is found by reading the whole report, which is counted too):
 * a workload is named with its iterations then (`'vm 28'`), and its exit code is told. Its first
 * 300 million instructions, or so, are a window of their own: the way to good code.
 * `translator-bench.mjs` puts such runs of two trees in one table.
 * `--stretch FILE` counts a stretch of a run recorded elsewhere (`tools/run/game.mjs
 * --stretch`), a game's in its level: the program's own code alone, over the tree's bare host,
 * from an empty translator, with nothing of the engine around it. Its start is told apart as a
 * whole program's is. A crossing met elsewhere than it was recorded ends the count in an error.
 * `--cork` is merged into cork's settings, `--app`
 * into createApp's options (`{"cpu":{"far":true}}`: far reservations).
 * `--helpers` tells cork's own wasm by the name of each function under its row, the dearest
 * first: the interpreter's by theirs, a module's by its place in the module (`emitted.test.js`
 * and `region.js` have their order), V8's jumps between functions as `jump table`.
 * `--caches KB` models a processor's caches under the run, the second level of so many KB (1024 a
 * Cascade Lake core's, 2048 a Sapphire Rapids'), and tells by kind of code what missed them in a
 * thousand of the guest's instructions, how large the functions are any of which ran, how much of
 * them did, and in how little of it 90 % of the fetches fall. Misses, not time; and some eight
 * times as long a run.
 * `--causes` takes the machine code that ran apart and tells what its instructions are for
 * (`machine-causes.mjs`): the state block's registers in and out, addresses, looks before an
 * access, the machine's stack, and the work itself. `--image exe=400000-18a0000` tells the
 * regions with their entries there apart from the rest. For a stretch, on an x86-64 host.
 * `--arm64` and what follows it count an arm64 host, as run-count's.
 */

import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CAUSES, causesOf } from '../lib/machine-causes.mjs';
import { KINDS, MISSES, between, guestCode, keepModules, mark, runCounted, takeTarget, work } from '../lib/qemu-count.mjs';

/** The options that take a text. */
const TEXTS = ['--qemu', '--variant', '--cork', '--app', '--windows', '--exe', '--args', '--file',
    '--stretch'];

/** Of the helpers by name (`--helpers`), how many. */
const HELPERS_TOLD = 16;
/** The window that is a program from its start to its end. */
const WHOLE = 'whole';
/** Trips to the event loop in a program's start, counted apart: 2 million instructions each. */
const START_TRIPS = 150;
/** The same of a stretch, which makes no trips. */
const START = START_TRIPS * 2e6;

/** @param {string[]} argv */
const optionsOf = argv=>{
    const options = { roots: /** @type {string[]} */ ([]), variant: 'x87',
        windows: '1200-1300', exe: '', args: '', file: '', stretch: '',
        cork: '{}', app: '{}', jobs: Math.max(1, availableParallelism() - 1),
        qemu: process.env.QEMU_PLUGIN_DIR ?? '', inner: false, json: false, helpers: false,
        caches: 0, causes: false,
        images: /** @type {{ name: string, from: number, to: number }[]} */ ([]),
        names: /** @type {string[]} */ ([]),
        target: /** @type {import('../lib/qemu-count.mjs').Target} */ ({}) };
    for (let i = 0; i < argv.length; i++)
    {
        const name = argv[i];
        if (name === '--inner' || name === '--json' || name === '--helpers'
            || name === '--causes')
        {
            options[/** @type {'inner' | 'json' | 'helpers' | 'causes'} */ (name.slice(2))] = true;
        }
        else if (name === '--root')
        {
            options.roots.push(argv[++i]);
        }
        else if (TEXTS.includes(name))
        {
            options[/** @type {'qemu' | 'variant' | 'cork' | 'app' | 'windows' | 'exe' | 'args'
                | 'file'} */ (name.slice(2))] = argv[++i];
        }
        else if (name === '--image')
        {
            const [, image, from, to] = /^(.+)=([0-9a-f]+)-([0-9a-f]+)$/.exec(argv[++i]) ?? [];
            if (to === undefined)
            {
                throw new Error(`pe-count: --image takes NAME=FROM-TO in hex, not ${argv[i]}`);
            }
            options.images.push({ name: image, from: parseInt(from, 16), to: parseInt(to, 16) });
        }
        else if (name === '--jobs')
        {
            options.jobs = Number(argv[++i]);
        }
        else if (name === '--caches')
        {
            options.caches = Number(argv[++i]);
            if (!(options.caches >= 64 && Number.isInteger(Math.log2(options.caches))))
            {
                throw new Error('pe-count: --caches takes the second level\'s KB, a power of two');
            }
        }
        else if (takeTarget(options.target, argv, i) > 0)
        {
            i++;
        }
        else if (name.startsWith('--'))
        {
            throw new Error(`pe-count: unknown argument ${name}`);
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
    if (options.exe !== '' && !options.inner)
    {
        options.exe = resolve(options.exe);
        options.names = [basename(options.exe, '.exe')];
    }
    if (options.causes && options.stretch === '')
    {
        throw new Error('pe-count: --causes tells of a --stretch');
    }
    if (options.stretch !== '' && !options.inner)
    {
        [options.stretch, options.windows] = [resolve(options.stretch), WHOLE];
        options.names = [basename(options.stretch, '.stretch')];
    }
    return options;
};

/**
 * The windows' bounds in guest instructions, a start and an end each, all going up.
 *
 * @param {string} text  `300-400,650-750`, in millions
 */
const boundsOf = text=>{
    if (text === WHOLE)
    {
        return [0, Infinity];
    }
    const bounds = text.split(/[-,]/).map(one=>Number(one) * 1e6);
    // A window may start where the one before it ends.
    if (bounds.length % 2 !== 0 || bounds.some((one, i)=>!(i % 2 === 0
        ? one >= (bounds[i - 1] ?? 0) : one > bounds[i - 1])))
    {
        throw new Error(`pe-count: --windows ${text} are no windows in order`);
    }
    return bounds;
};

/**
 * What a translator has to show, the exits by then summed but for a spent budget.
 *
 * @param {any} cork  its diagnostics
 */
const toldBy = ({ exits, regions, moduleBytes, prediction })=>{
    if (exits === undefined)
    {
        throw new Error('pe-count: cork counts no exits');
    }
    return { left: Object.entries(exits).reduce((sum, [kind, n])=>sum
        + (kind === 'budget' ? 0 : n), 0), regions, wasm: moduleBytes,
    reforms: prediction?.reforms ?? null, callees: prediction?.callees ?? null };
};

/** The word past the state block that says how far a run reaches (cork's `WRAP_WORD`). */
const WRAP_WORD = 4092;

/** Cork's settings for a count: the guest's clock, all of it on one thread. */
const COUNTED = { clock: 'virtual', worker: false, wasmInterpreterAfter: 0 };

/**
 * Where a process's state block has what `causesOf` asks, by offsets from its start.
 *
 * @param {Record<string, any>} layout  @param {number} pageFlags @param {number} frames
 */
const stateOf = (layout, pageFlags, frames)=>{
    const { regs, xmm, flagRecord, bits = 32 } = layout;
    const fields = Object.values(layout).flatMap(at=>(typeof at === 'number' && at >= regs
        && at < regs + WRAP_WORD ? [at - regs] : []));
    const slots = (/** @type {number} */ from, /** @type {number} */ count, /** @type {number} */
        step)=>Array.from({ length: count }, (_, k)=>from - regs + k * step);
    return { flags: pageFlags - regs, frames: frames - regs, end: WRAP_WORD, state: [...fields,
        ...slots(regs, bits / 4, bits / 8), ...slots(xmm, bits / 4, 16),
        ...slots(flagRecord, 8, 4)] };
};

/**
 * A recorded stretch played over the tree's bare host, inside QEMU.
 *
 * @param {string} root @param {ReturnType<typeof optionsOf>} options
 */
const innerStretch = async(root, { stretch, cork })=>{
    const listCode = keepModules();
    await import('../lib/closed-clock.mjs');
    await import('../lib/chromium-v8.mjs');
    const { stretchHost } = await import('../lib/stretch-host.mjs');
    const { host, play } = await stretchHost(root, stretch, { ...COUNTED, ...JSON.parse(cork) });
    const at = [0];
    const left = [0];
    mark();
    const { instructions } = play({ proof: false, crossed: done=>{
        if (at.length === 1 && done >= START)
        {
            // The report is read between two marks: no part of either half.
            mark();
            listCode();
            at.push(done, done);
            const gone = toldBy(host.corkDiagnostics()).left;
            left.push(gone, gone);
            mark();
        }
    } });
    mark();
    listCode();
    const { left: gone, ...rest } = toldBy(host.corkDiagnostics());
    const { mmuAt, pageFlagsAt } = await import(`${root}/modules/cork/src/runtime/layout.js`);
    const layout = host.stateLayout();
    console.log(JSON.stringify({ at: [...at, instructions], left: [...left, gone], ...rest,
        exit: 0, state: stateOf(layout, pageFlagsAt(layout), mmuAt(layout)) }));
    process.exit(0);
};

/**
 * One workload's run, inside QEMU: it ends at its last window's end.
 *
 * @param {string} root @param {string} workload @param {ReturnType<typeof optionsOf>} options
 */
const inner = async(root, workload, { variant, windows, cork, app, exe, args, file })=>{
    const listCode = keepModules();
    await import('../lib/closed-clock.mjs');
    await import('../lib/chromium-v8.mjs');
    const { createApp } = await import(`${root}/modules/core/src/app.js`);
    const beside = file === '' ? {} : { storage: ()=>[{ path: basename(file),
        bytes: new Uint8Array(readFileSync(file)) }] };
    // More iterations than any window reaches: the run is cut at the last mark.
    const program = exe === ''
        ? { executable: readFileSync(`${root}/modules/cork/bench/bin/bench-${variant}.exe`),
            commandLine: `bench.exe ${workload}${windows === WHOLE ? '' : ' 100000000'}` }
        : { executable: readFileSync(exe), commandLine: `${basename(exe)} ${args}`, ...beside };
    /** Trips to the event loop so far, and what is done at the next. */
    let trips = 0;
    /** @type {(trip: number) => void} */
    let atTrip = ()=>{};
    const turn = async()=>{
        await new Promise(rested=>setImmediate(rested));
        atTrip(++trips);
    };
    const running = await createApp({ ...JSON.parse(app), ...program, exitNotice: false,
        ...windows === WHOLE ? { onRunMemory: ()=>({ turn }) } : {},
        cork: { config: { ...COUNTED, ...JSON.parse(cork) } } });
    const cpu = ()=>running.debug.tables().find((/** @type {{ name: string }} */ layer)=>
        layer.name === 'cpu').metrics;
    const told = ()=>toldBy(cpu().cork ?? {});
    const limits = { timeoutMs: 36_000_000, maxTurns: Number.MAX_SAFE_INTEGER };
    if (windows === WHOLE)
    {
        /** The guest's instructions and the exits where its start is over. */
        const start = { at: 0, left: 0 };
        atTrip = trip=>{
            if (trip === START_TRIPS)
            {
                // The report is read between two marks: no part of either half.
                mark();
                listCode();
                [start.at, start.left] = [Number(cpu().instructions), told().left];
                mark();
            }
        };
        mark();
        const ended = await running.run(limits);
        mark();
        listCode();
        const { left, ...rest } = told();
        const all = Number(cpu().instructions);
        console.log(JSON.stringify({ at: trips < START_TRIPS ? [0, all]
            : [0, start.at, start.at, all], left: trips < START_TRIPS ? [0, left]
            : [0, start.left, start.left, left], ...rest, exit: ended >>> 0 }));
        process.exit(0);
    }
    const bounds = boundsOf(windows);
    /** @type {number[]} */
    const at = [];
    /** Times the code left for the host by then, a spent budget apart. @type {number[]} */
    const left = [];
    // The program's own count is read off its whole report, whose walks of the translator's
    // tables a window counts too: inside one it is read as few times as finds its end.
    let ticks = 0;
    let due = 0;
    let before = 0;
    let read = 0;
    let most = 1;
    const watch = setInterval(()=>{
        if (++ticks < due)
        {
            return;
        }
        const retired = Number(cpu().instructions);
        if (retired < bounds[at.length])
        {
            most = Math.max(most, (retired - before) / (ticks - read));
            [before, read] = [retired, ticks];
            due = at.length % 2 === 0 ? 0
                : ticks + Math.max(1, Math.floor((bounds[at.length] - retired) / most / 2));
            return;
        }
        [before, read, due] = [retired, ticks, 0];
        mark();
        if (at.length % 2 === 1)
        {
            listCode();
        }
        at.push(retired);
        const { left: gone, ...rest } = told();
        left.push(gone);
        if (at.length === bounds.length)
        {
            clearInterval(watch);
            console.log(JSON.stringify({ at, left, ...rest }));
            process.exit(0);
        }
    }, 5);
    const code = await running.run(limits);
    throw new Error(`pe-count: ${workload} ended (${code >>> 0}) at ${Number(cpu().instructions)}`
        + ` instructions, before ${bounds[at.length]}`);
};

/**
 * What missed the modelled caches in a thousand of the guest's instructions, by kind of code;
 * the code's own size in KB.
 *
 * @param {ReturnType<typeof import('../lib/qemu-count.mjs').namedMisses>[number]} missed
 * @param {number} guest
 */
const missesIn = (missed, guest)=>/** @type {Record<string, Record<string, number>>} */ (
    Object.fromEntries(Object.entries(missed).map(([kind, counts])=>[kind, Object.fromEntries(
        Object.entries(counts).map(([what, count])=>[what, MISSES.some(miss=>miss === what)
            ? count / guest * 1000 : count / 1024]))])));

/**
 * The table of one window's misses, a kind of code a line.
 *
 * @param {ReturnType<typeof missesIn>} missed @param {number} window
 */
const tellMisses = (missed, window)=>{
    const columns = [...MISSES, 'whole', 'touched', 'hot'];
    const heads = [...MISSES, 'KB whole', 'KB ran', 'KB hot'];
    console.log(`      missed in a thousand, window ${window + 1}: `
        + heads.map(head=>head.padStart(9)).join(''));
    for (const [kind, counts] of Object.entries(missed))
    {
        counts.touched > 0 && console.log(`          ${kind.padEnd(29)}${columns.map((column, k)=>
            counts[column].toFixed(k < MISSES.length ? 3 : 0).padStart(9)).join('')}`);
    }
};

/**
 * The machine instructions of the translated code that ran, by what they are for, of each image.
 *
 * @param {ReturnType<typeof import('../lib/qemu-count.mjs').codeAsRan>} ran  one window's
 * @param {number} guest  the guest's instructions in it
 * @param {ReturnType<typeof optionsOf>['images']} images
 * @param {Parameters<typeof causesOf>[1]} where
 */
const causesIn = (ran, guest, images, where)=>{
    /** @type {Record<string, { baseline: number, optimised: number, by: Record<string, number> }>} */
    const told = Object.fromEntries([...images.map(({ name })=>name), 'the rest'].map(name=>
        [name, { baseline: 0, optimised: 0, by: Object.fromEntries(CAUSES.map(one=>[one, 0])) }]));
    for (const { entry, optimised, runs, code } of ran)
    {
        const image = told[images.find(({ from, to })=>entry >= from && entry < to)?.name
            ?? 'the rest'];
        image[optimised ? 'optimised' : 'baseline'] += runs * code.length / guest;
        optimised && causesOf(code, where).forEach(cause=>{
            image.by[cause] += runs / guest;
        });
    }
    return told;
};

/**
 * One window's causes as a table, an image a column.
 *
 * @param {ReturnType<typeof causesIn>} causes @param {number} window
 */
const tellCauses = (causes, window)=>{
    const images = Object.entries(causes).filter(([, { baseline, optimised }])=>
        baseline + optimised > 0);
    const row = (/** @type {string} */ name, /** @type {string[]} */ cells)=>
        console.log(`      ${name.padEnd(36)}${cells.map(cell=>cell.padStart(12)).join('')}`);
    row(`what for, window ${window + 1}`, images.map(([name])=>name));
    row('a guest instruction: baseline', images.map(([, { baseline }])=>baseline.toFixed(4)));
    row('                     optimised', images.map(([, { optimised }])=>optimised.toFixed(4)));
    for (const cause of CAUSES)
    {
        row(`  ${cause}, %`, images.map(([, { optimised, by }])=>
            (optimised > 0 ? (by[cause] / optimised * 100).toFixed(1) : '-')));
    }
};

const options = optionsOf(process.argv.slice(2));
if (options.inner)
{
    const [root, workload] = options.names;
    await (options.stretch === '' ? inner(root, workload, options)
        : innerStretch(root, options));
}
else
{
    if (options.names.length === 0)
    {
        throw new Error('pe-count: no workload named');
    }
    const windows = boundsOf(options.windows).length / 2;
    const jobs = options.names.flatMap(name=>options.roots.map(root=>({ root, name })));
    /** @type {Map<string, { each: { code: number, all: number, compile: number,
     *     left: number, missed?: ReturnType<typeof missesIn>,
     *     causes?: ReturnType<typeof causesIn> }[], told: any,
     *     helpers: { helper: string, each: number[] }[] }>} */
    const rows = new Map();
    let next = 0;
    const one = async()=>{
        while (next < jobs.length)
        {
            const { root, name } = jobs[next++];
            const { marks, out, helpers, missed, ran } = await runCounted(options.qemu,
                [fileURLToPath(import.meta.url),
                    '--inner', ...TEXTS.filter(text=>text !== '--qemu').flatMap(text=>[text,
                    /** @type {any} */ (options)[text.slice(2)]]),
                    root, name], {}, options.target, { named: true, second: options.caches,
                    text: options.causes });
            const told = JSON.parse(/** @type {string} */ (out.trim().split('\n').pop()));
            if (marks.length !== told.at.length || options.windows !== WHOLE
                && marks.length !== 2 * windows)
            {
                throw new Error(`pe-count: ${name} on ${root} gave ${marks.length} marks of ${
                    told.at.length}`);
            }
            const where = options.causes ? { ...told.state, state: new Set(told.state.state) }
                : null;
            const each = Array.from({ length: marks.length / 2 }, (_, w)=>{
                const guest = told.at[2 * w + 1] - told.at[2 * w];
                const counted = between(marks, 2 * w, 2 * w + 1);
                return { code: guestCode(counted) / guest, all: work(counted) / guest,
                    ...Object.fromEntries(KINDS.map(kind=>[kind, counted[kind] / guest])),
                    compile: counted.compile / guest,
                    left: (told.left[2 * w + 1] - told.left[2 * w]) / guest * 1e6,
                    ...where === null ? {} : { causes: causesIn(ran.filter(block=>
                        block.mark === 2 * w + 1), guest, options.images, where) },
                    ...options.caches > 0
                        ? { missed: missesIn(missed[2 * w + 1], guest) } : {} };
            });
            const byHelper = [...helpers].map(([helper, counts])=>({ helper,
                each: each.map((_, w)=>(counts[2 * w + 1] - counts[2 * w])
                    / (told.at[2 * w + 1] - told.at[2 * w])) }))
                .sort((a, b)=>Math.max(...b.each) - Math.max(...a.each)).slice(0, HELPERS_TOLD);
            rows.set(`${root}|${name}`, { each, told, helpers: byHelper });
        }
    };
    await Promise.all(Array.from({ length: Math.min(options.jobs, jobs.length) }, one));
    if (options.json)
    {
        console.log(JSON.stringify(Object.fromEntries(rows)));
        process.exit(0);
    }
    console.log(`machine instructions a guest instruction in ${options.windows} million of the `
        + 'guest\'s (in the guest\'s own translated code, then the whole process but V8\'s'
        + ' optimising compiles), exits to the host a million of them, arms: '
        + options.roots.join(', '));
    for (const name of options.names)
    {
        const label = options.exe === '' && options.stretch === ''
            ? `${name}-${options.variant}` : name;
        const rowOf = (/** @type {string} */ root)=>
            /** @type {NonNullable<ReturnType<typeof rows.get>>} */ (rows.get(`${root}|${name}`));
        for (const [i, root] of options.roots.entries())
        {
            const { each, told, helpers } = rowOf(root);
            const cells = each.map(({ code, all, left }, w)=>`${code.toFixed(4)} ${all.toFixed(4)}${
                i === 0 ? '' : ` (${(all / rowOf(options.roots[0]).each[w].all).toFixed(4)})`} ${
                left.toFixed(1)} exits`);
            console.log(`  ${label.padEnd(16)} arm ${i + 1}  ${cells.join('  ')}  [${told.regions} `
                + `regions, ${told.reforms} formed again, ${told.callees} callees]`);
            each.forEach(({ missed }, w)=>missed && tellMisses(missed, w));
            each.forEach(({ causes }, w)=>causes && tellCauses(causes, w));
            for (const { helper, each: by } of options.helpers ? helpers : [])
            {
                console.log(`      ${helper.padEnd(28)} ${by.map(count=>count.toFixed(4))
                    .join('  ')}`);
            }
        }
    }
}
