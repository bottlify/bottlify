#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The shipped build in a real WebKit, Safari's engine, on Linux and without a Mac: WebKitGTK's
 * MiniBrowser under Xvfb, page, workers, JavaScriptCore and wasm as Safari has them. It says how
 * large the page's process is as the program runs, what it is made of at the end, and with
 * `--gc` every collection of every thread's heap, which the engine writes itself, so the
 * instrument makes no garbage of its own.
 *
 * WebKitGTK has no WebGPU, so the card is a stand-in that draws nothing and keeps only the buffers
 * a program maps (`lib/fake-gpu.mjs`); it writes no file in place either, so its files are the
 * tool's (`lib/webkit-disk.mjs`), as real and far slower: memory is measured here, speed is not.
 * What macOS does with pages (compressing them, paying for a length) and the GPU's process are
 * not in it. `--simd-interpreted` sets the one default of Safari's this build has otherwise
 * (`AS_SAFARI`): off, as the interpreter it turns on ends the page at an `extmul`
 * (`webkit-probe/simd-extmul.html`), which is no fault of the program's.
 * `--browser chrome` measures the same page in Chrome by the same reading, the arm beside it.
 *
 *     apt-get install -y --no-install-recommends webkit2gtk-driver libwebkitgtk-6.0-4 xvfb
 *     node tools/run/webkit.mjs <program.exe | bundle-id> [--dist DIR] [--seconds 180] [--every 5]
 *         [--args '...'] [--memory MB] [--executors 1] [--cork JSON] [--gc] [--json]
 *         [--browser webkit|chrome] [--stands S] [--simd-interpreted] [--regions FILE]
 *         [--memory-use S] [--resident MB]
 *
 * `--regions FILE`: the live regions of the process's own executor written there, as
 * `two-writers.mjs` reads a report: each one's guest code, wasm, module and when it last ran.
 *
 * `--memory-use S`: after S seconds every page the program holds is marked, and told 10, 30 and 60
 * seconds later: how much was read or written since (`app.debug.memoryUse`). `--resident MB`:
 * how much of `--memory` lies in memory at once (`residentMemory`), all of it by itself.
 *
 * `--stands S`: after S seconds with no frame each worker's wait in the kernel and its stack are
 * told, by gdb: a hang says where by itself, and a long load too. 0, never.
 */

import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, mkdirSync, openSync, readFileSync, readSync,
    readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { REPO_ROOT, bundleDir, isMain, number, option } from '../lib/common.mjs';
import { fakeGpuModule } from '../lib/fake-gpu.mjs';
import { workersOf } from '../lib/webkit-threads.mjs';
import { describeMachine, watchMachine } from '../lib/machine-speed.mjs';
import { diskScript, openDisk } from '../lib/webkit-disk.mjs';
import { describeOpening, openingOf } from '../lib/run-opening.mjs';
import { describeCodeRoom, describeMade, describeMemoryUse, describeModuleFlow,
    describeRegionPace } from '../lib/run-report.mjs';
import { BEFORE_WORKERS, serveStatic } from '../lib/server.mjs';
import { ensureEntry } from './play.mjs';
import { placementOf } from '../../modules/installer/src/prefix.js';

export const BROWSERS = { webkit: '/usr/lib/x86_64-linux-gnu/webkitgtk-6.0/MiniBrowser',
    chrome: '/opt/pw-browsers/chromium' };
/** @typedef {keyof typeof BROWSERS} Browser */
/**
 * WebKitGTK 2.52 compiles a function with a v128 local at its first call; Safari since 26.2
 * interprets it (WebKit 300666), so what is held for cold code is not one and the same.
 */
export const AS_SAFARI = { JSC_useWasmIPIntSIMD: '1' };
/** What Safari has on and this build off: the origin's own file system. */
const FEATURES = ['StorageAPI', 'FileSystem', 'AccessHandle'];
const MB = 1048576;
/** Lines of stands told of a run: each look stops the page's process for a second. */
const STOOD_MOST = 40;
const PAGE = 4096;

/**
 * Runs in the page: the program, and a line to the tool a second while it runs. It asks the
 * engine for nothing: the frames come from the clock each is written into.
 *
 * @param {{ entry: string, imagePath: string, prefix: string | null, args: string,
 *     memory: number | null, executors: number, cork: Record<string, unknown>,
 *     seconds: number, useAt?: number, resident?: number }} how  `prefix`: a bundle's folder,
 *     null for a bare program;
 *     `seconds`: when it is asked, once, what wasm it holds, after the last reading
 */
async function start(how){
    const { entry, imagePath, prefix, args, memory, executors, cork, seconds, useAt,
        resident } = how;
    const say = (/** @type {Record<string, unknown>} */ what)=>fetch('/said', { method: 'POST',
        body: `${JSON.stringify(what)}\n` });
    try
    {
        const executable = new Uint8Array(await (await fetch(`/program/${entry}`)).arrayBuffer());
        const { createApp } = await import(/** @type {any} */ ('/dist/core.js'));
        // The file is the engine's from here: a copy left on the page would be counted as its.
        const app = await createApp({ executable, transfer: [executable.buffer],
            canvas: document.getElementById('c'), imagePath,
            commandLine: `"${imagePath}" ${args}`, exitNotice: false, storage: 'memory',
            cpu: { cores: executors }, cork: { config: cork },
            ...prefix === null ? {}
                : { bundle: { url: '/program/bundle.btl', id: 'program', prefix } },
            ...memory ? { memorySize: memory * 2 ** 20 } : {},
            ...resident ? { residentMemory: resident * 2 ** 20 } : {},
            // The stand-in card draws on no canvas, so there is no picture of one to send.
            device: { graphicsWorker: 'pixels', shownBy: 'canvas' } });
        app.on('loss', (/** @type {any} */ loss)=>say({ loss: `${loss.api}: ${loss.detail}` }));
        app.run({ timeoutMs: 3_600_000 }).then((/** @type {number} */ code)=>
            say({ ended: `exit ${code}` }), (/** @type {any} */ error)=>
            say({ ended: `failed: ${error?.message ?? error}` }));
        const { openFrameClock } = await import(/** @type {any} */ ('/src/host/frame-clock.js'));
        const range = await app.frameClock();
        const from = performance.now();
        const { createLogReader } = await import(/** @type {any} */ ('/dist/core.js'));
        /** The log's reader, and the block it is over: a replacement brings another. @type {any} */
        let figures = null;
        /** @type {unknown} */
        let block = null;
        setInterval(()=>{
            const frames = range ? openFrameClock(range).read(0, []) : 0;
            say({ frames });
            const now = app.log.memory();
            if (now && now !== block)
            {
                block = now;
                figures = createLogReader({ memory: now });
            }
            say({ second: { at: performance.now() - from, frames,
                files: figures?.counters('filesystem').opened } });
        }, 1000);
        // The first look has the slices timed that the last one tells of (`regionPace`); an
        // executor answers between slices, so what is read is the answer to the look before.
        [12_000, 1000].forEach(before=>setTimeout(()=>app.debug.tables(),
            Math.max(0, seconds * 1000 - before)));
        useAt && setTimeout(()=>Promise.resolve().then(()=>app.debug.memoryUse())
            .then((/** @type {unknown} */ memoryUse)=>say({ memoryUse }), (/** @type {any} */ e)=>
                say({ loss: `what the program uses of its memory: ${e?.message ?? e}` })),
        useAt * 1000);
        setTimeout(async()=>{
            const { metrics } = (await app.debug.tables()).find((/** @type {any} */ one)=>
                one.name === 'cpu');
            const all = [metrics.cork, ...(metrics.executors ?? [])
                .map((/** @type {any} */ one)=>one.cork ?? one)];
            const sum = (/** @type {string} */ name)=>all.reduce((total, one)=>
                total + (one?.[name] ?? 0), 0);
            const lives = metrics.cork.moduleLives;
            say({ wasm: { modules: sum('heldModules'), held: sum('heldBytes'),
                regions: sum('regions'), alive: lives.bytes - lives.bytesCollected,
                code: all.map(one=>({ moduleFlow: one?.moduleFlow,
                    codeRoom: one?.codeRoom, moduleLives: one?.moduleLives,
                    heldBytes: one?.heldBytes, regionsGone: one?.regionsGone, madeLog: one?.madeLog,
                    regionPace: one?.regionPace })),
                rows: cork.regionRows ? (await app.debug.tables('cpu', true))
                    .find((/** @type {any} */ one)=>one.name === 'cpu')
                    .metrics.cork.regionRows : null,
                entered: metrics.cork.entered } });
        }, seconds * 1000);
        await say({ started: navigator.userAgent });
    }
    catch (e){
        await say({ ended: `failed: ${/** @type {any} */ (e)?.stack ?? e}` });
    }
}

/**
 * A process's resident memory by what its mappings are, in bytes: files, machine code (none a
 * file's), and the rest by the size of each mapping, as WebKit's allocator names none: past
 * 256 MB lies the program's memory, once it has grown so far.
 *
 * @param {string} smaps  /proc/PID/smaps
 */
export function regionsOf(smaps){
    const at = { files: 0, code: 0, over256: 0, to256: 0, to16: 0, to1: 0, count: 0 };
    let kind = /** @type {keyof typeof at} */ ('files');
    for (const line of smaps.split('\n'))
    {
        const map = /^([0-9a-f]+)-([0-9a-f]+) (\S+) \S+ \S+ (\d+)\s*(.*)$/.exec(line);
        if (map)
        {
            const size = parseInt(map[2], 16) - parseInt(map[1], 16);
            kind = map[4] !== '0' ? 'files' : map[3][2] === 'x' ? 'code'
                : size > 256 * MB ? 'over256' : size > 16 * MB ? 'to256'
                    : size > MB ? 'to16' : 'to1';
        }
        else if (line.startsWith('Rss:'))
        {
            const bytes = Number(line.split(/\s+/)[1]) * 1024;
            at[kind] += bytes;
            at.count += bytes > 0 ? 1 : 0;
        }
    }
    return at;
}

/**
 * What of the held wasm runs: by when each region was last entered (cork's `entered`).
 *
 * @param {{ windowMs: number, windows: number, dead: number, bytes: Record<string, number> }} told
 */
export function enteredLine({ windowMs, windows, dead, bytes }){
    const { 0: now, older, never, ...between } = bytes;
    const rest = Object.values(between);
    const seconds = windowMs / 1000;
    const mb = (/** @type {number} */ size)=>(size / MB).toFixed(1);
    return `of it, MB: entered in the last ${seconds} s ${mb(now)}, before that in the last ${
        seconds * (rest.length + 1)} ${mb(rest.reduce((sum, size)=>sum + size, 0))}, longer ago ${
        mb(older)}, never ${mb(never)}, functions with no region any more ${mb(dead)}; ${
        windows} such times have passed`;
}

/**
 * The collections of each heap, from the engine's own log (JSC_logGC=1), the busiest first. A
 * worker has a heap of its own; the log names none, only its address. `made`: the cells made
 * since the collection before, at the most, so what garbage stood; `alive`: the cells a full
 * collection found last. What was made since the last collection is in neither: it is seen only
 * when one comes. What the engine counts beside cells (a buffer at its whole length, once
 * for every length the program's memory has had) is in neither. `at`: the second of each. WebKit
 * lets go of wasm a better compile replaced once every heap of the process has collected since.
 *
 * @param {string[]} log  its lines, each with the second it came at before it
 */
export function collectionsOf(log){
    /** @type {Map<string, { count: number, full: number, alive: number, made: number,
     *     pauses: number, longest: number, isFull: boolean, seen: number, at: number[] }>} */
    const heaps = new Map();
    let made = 0;
    for (const line of log)
    {
        // Said just ahead of the collection it asks for, with no heap named.
        made = Number(/ normal bytes: (\d+)/.exec(line)?.[1] ?? made);
        const at = /\[GC<(0x\w+)>: (?:START \w \d+kb => (\w+))?/.exec(line);
        if (!at)
        {
            continue;
        }
        let heap = heaps.get(at[1]);
        if (at[2] !== undefined)
        {
            heap ??= { count: 0, full: 0, alive: 0, made: 0, pauses: 0, longest: 0,
                isFull: false, seen: 0, at: [] };
            heaps.set(at[1], heap);
            heap.count++;
            heap.at.push(Number.parseFloat(line));
            heap.isFull = at[2] === 'FullCollection';
            heap.full += heap.isFull ? 1 : 0;
            heap.made = Math.max(heap.made, made);
            heap.seen = 0;
            made = 0;
        }
        if (heap === undefined)
        {
            continue;
        }
        for (const [, kb] of line.matchAll(/ v=(\d+)kb/g))
        {
            heap.seen = Math.max(heap.seen, Number(kb) * 1024);
        }
        for (const [, ms] of line.matchAll(/ p=([\d.]+)ms/g))
        {
            heap.pauses += Number(ms);
            heap.longest = Math.max(heap.longest, Number(ms));
        }
        if (heap.isFull && / END\]/.test(line))
        {
            heap.alive = heap.seen;
        }
    }
    return [...heaps].map(([heap, { count, full, alive, made: most, pauses, longest, at }])=>
        ({ heap, count, full, alive, made: most, pauses, longest, at }))
        .sort((a, b)=>b.alive - a.alive);
}

/**
 * The program's memory in a process that stands still: the unnamed mapping with the most pages
 * in. A page of zeros costs what any other does, so those are counted: WebKit's engine writes
 * them itself over all a memory grows by.
 *
 * @param {number} pid
 * @returns {{ resident: number, zero: number }}  in bytes
 */
export function bottleOf(pid){
    let [from, to, most] = [0, 0, 0];
    let at = [0, 0];
    for (const line of readFileSync(`/proc/${pid}/smaps`, 'utf8').split('\n'))
    {
        const map = /^([0-9a-f]+)-([0-9a-f]+) r\S+ \S+ \S+ 0\s*$/.exec(line);
        if (/^[0-9a-f]+-/.test(line))
        {
            at = map ? [parseInt(map[1], 16), parseInt(map[2], 16)] : [0, 0];
        }
        else if (line.startsWith('Rss:') && at[1] > 0
            && Number(line.split(/\s+/)[1]) * 1024 > most)
        {
            [from, to] = at;
            most = Number(line.split(/\s+/)[1]) * 1024;
        }
    }
    const [memory, pages] = ['mem', 'pagemap'].map(name=>openSync(`/proc/${pid}/${name}`, 'r'));
    const bytes = Buffer.alloc(MB);
    const nothing = Buffer.alloc(PAGE);
    const marks = Buffer.alloc(MB / PAGE * 8);
    let zero = 0;
    for (let place = from; place < to; place += MB)
    {
        readSync(pages, marks, 0, marks.length, place / PAGE * 8);
        // The top bit of a page's mark is whether it is in memory; none is, and it is not read.
        const isIn = (/** @type {number} */ page)=>marks[page * 8 + 7] >= 128;
        const here = Array.from({ length: Math.min(MB, to - place) / PAGE }, (_, page)=>page)
            .filter(isIn);
        if (here.length > 0)
        {
            readSync(memory, bytes, 0, Math.min(MB, to - place), place);
            zero += here.filter(page=>bytes.compare(nothing, 0, PAGE, page * PAGE,
                (page + 1) * PAGE) === 0).length * PAGE;
        }
    }
    [memory, pages].forEach(closeSync);
    return { resident: most, zero };
}

/** The page's process: of those with this run's home, as a spare one stands empty, the largest.
 * @param {string} home @param {Browser} which */
function pageProcess(home, which){
    const its = which === 'chrome' ? '--type=renderer' : 'WebKitWebProcess';
    let largest = { pid: 0, rss: 0 };
    for (const pid of readdirSync('/proc').filter(name=>/^\d+$/.test(name)))
    {
        try
        {
            const line = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
            // Chrome's has its folder in the line, its environment written over.
            if (!line.includes(its) || !(line.includes(home)
                || readFileSync(`/proc/${pid}/environ`, 'utf8').includes(`HOME=${home}\0`)))
            {
                continue;
            }
            const rss = Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`,
                'utf8'))?.[1] ?? 0) * 1024;
            largest = rss > largest.rss ? { pid: Number(pid), rss } : largest;
        }
        catch {
            // It ended between the list and the read.
        }
    }
    return largest;
}

/**
 * A page open in the browser, in a home of its own, until `close`. Switches of WebKit's engine in
 * the environment (`JSC_useDFGJIT=0`) reach it as they are, over those set here.
 *
 * @param {string} url
 * @param {string} home  an empty directory of this run's
 * @param {boolean} gc  WebKit's engine writes each collection into `log`
 * @param {Browser} [which] @param {Record<string, string>} [switches]  of WebKit's engine
 */
export async function openPage(url, home, gc, which = 'webkit', switches = {}){
    const runtime = join(home, 'runtime');
    mkdirSync(runtime, { mode: 0o700 });
    const display = `:${90 + process.pid % 900}`;
    const screen = spawn('Xvfb', [display, '-screen', '0', '1280x1024x24'], { stdio: 'ignore' });
    await sleep(1000);
    const browser = spawn(BROWSERS[which], which === 'chrome'
        ? ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run',
            `--user-data-dir=${join(home, 'chrome')}`, url]
        : [`--features=${FEATURES.map(name=>`+${name}`).join()}`, url], { env: { ...switches,
        ...process.env,
        DISPLAY: display, HOME: home, XDG_RUNTIME_DIR: runtime, XDG_DATA_HOME: home,
        XDG_CACHE_HOME: home, WEBKIT_DISABLE_COMPOSITING_MODE: '1',
        // Its sandbox needs a user namespace a container has not.
        WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS: '1', LIBGL_ALWAYS_SOFTWARE: '1',
        // Off unless asked for in this build, whatever the page's headers say.
        JSC_useSharedArrayBuffer: '1', ...gc ? { JSC_logGC: '1' } : {} },
    stdio: ['ignore', 'pipe', 'pipe'] });
    const from = performance.now();
    /** Its lines, each with the second it came at. @type {string[]} */
    const log = [];
    for (const stream of [browser.stdout, browser.stderr])
    {
        let rest = '';
        stream.setEncoding('utf8').on('data', (/** @type {string} */ text)=>{
            const lines = (rest + text).split('\n');
            rest = lines.pop() ?? '';
            const at = ((performance.now() - from) / 1000).toFixed(1);
            log.push(...lines.map(line=>`${at} ${line}`));
        });
    }
    return {
        log,
        /** The page's process as it is now; `pid` 0 where there is none. */
        read(){
            const { pid, rss } = pageProcess(home, which);
            return { pid, rss, s: Math.round((performance.now() - from) / 1000),
                regions: regionsOf(pid > 0 ? readFileSync(`/proc/${pid}/smaps`, 'utf8') : '') };
        },
        async close(){
            browser.kill();
            screen.kill();
            await sleep(500);
            for (let left = pageProcess(home, which); left.pid > 0; left = pageProcess(home, which))
            {
                process.kill(left.pid, 'SIGKILL');
                await sleep(200);
            }
        },
    };
}

/**
 * What a page said by POST, a JSON line each.
 *
 * @param {string} file
 * @returns {any[]}
 */
export function wordsOf(file){
    return statSync(file).size === 0 ? [] : gunzipSync(readFileSync(file)).toString()
        .split('\n').filter(Boolean).map(line=>JSON.parse(line));
}

/**
 * One run.
 * @param {{ dist: string, entry: string, imagePath: string, prefix: string | null,
 *     args: string, memory: number | null, executors: number, cork: Record<string, unknown>,
 *     seconds: number, every: number, gc: boolean, browser?: Browser, stands?: number,
 *     simdInterpreted?: boolean, useAt?: number, resident?: number,
 *     atEnd?: (pid: number) => any }} how  `useAt`: seconds after which what the program uses of
 *     its memory is looked at for a minute, none by itself; `stands`: seconds with no
 *     frame after which each worker's place is told, 0 never; `atEnd`: what else is read of the
 *     page's process, which stands still meanwhile, after the last reading
 */
export async function runInBrowser({ dist, seconds, every, gc, browser = 'webkit', atEnd,
    stands = 0, simdInterpreted = false, ...program })
{
    const home = mkdtempSync(join(tmpdir(), 'webkit-'));
    const said = join(home, 'said');
    writeFileSync(join(home, 'index.html'), `<!doctype html><canvas id="c"></canvas>
<script type="module">(${start})(${JSON.stringify({ ...program,
    entry: basename(program.entry), seconds: seconds + every })})</script>`);
    const disk = browser === 'webkit' ? await openDisk(join(home, 'disk')) : null;
    writeFileSync(join(home, 'before.js'), await fakeGpuModule()
        + (disk ? diskScript(disk.port) : ''));
    const server = await serveStatic({ sandboxDir: home, coi: true,
        srcDir: join(REPO_ROOT, 'modules/core/src'),
        extra: [{ prefix: '/program/', root: dirname(resolve(program.entry)) },
            { prefix: '/dist/', root: dist }],
        receive: [{ path: '/said', file: said, pieces: true }],
        script: (path, code)=>(path.startsWith('/dist/') && path.endsWith('worker.js')
            ? `${BEFORE_WORKERS}${code}` : code) });
    const page = await openPage(`http://127.0.0.1:${server.port}/sandbox/index.html`, home, gc,
        browser, simdInterpreted ? AS_SAFARI : {});
    const machine = watchMachine();
    try
    {
        /** @type {{ s: number, rss: number, frames: number }[]} */
        const rows = [];
        /** @type {string[]} */
        const stood = [];
        let shown = -1;
        let moved = 0;
        let now = page.read();
        // A browser not run lately is some seconds in starting.
        for (let left = 20; left > 0 && now.pid === 0; left--)
        {
            await sleep(500);
            now = page.read();
        }
        while (now.s < seconds)
        {
            await sleep(every * 1000);
            now = page.read();
            const words = wordsOf(said);
            const ended = words.find(one=>one.ended)?.ended;
            if (ended !== undefined || now.pid === 0)
            {
                throw new Error(`the program was not at work at ${now.s} s: ${ended
                    ?? `no page; ${page.log.slice(-3).join(' | ')}`}`);
            }
            const frames = words.findLast(one=>one.frames !== undefined)?.frames ?? 0;
            if (frames !== shown)
            {
                shown = frames;
                moved = now.s;
            }
            else if (stands > 0 && stood.length < STOOD_MOST && now.s - moved >= stands)
            {
                stood.push(`NO FRAME FOR ${now.s - moved} S, at ${now.s} s, ${frames} before:`,
                    ...browser === 'webkit' ? workersOf(now.pid).map(line=>`  ${line}`)
                        : ['  its threads are not looked at in this browser (game.mjs does)']);
                moved = now.s;
            }
            rows.push({ s: now.s, rss: now.rss, frames });
        }
        process.kill(now.pid, 'SIGSTOP');
        /** @type {{ bottle: ReturnType<typeof bottleOf>, atEnd: any }} */
        let still;
        try
        {
            still = { bottle: bottleOf(now.pid), atEnd: await atEnd?.(now.pid) };
        }
        finally
        {
            process.kill(now.pid, 'SIGCONT');
        }
        for (let left = 60 + 4 * every; left > 0 && !wordsOf(said).some(one=>one.wasm); left--)
        {
            await sleep(500);
        }
        const words = wordsOf(said);
        return { agent: words.find(one=>one.started)?.started ?? '', rows,
            wasm: words.find(one=>one.wasm)?.wasm ?? null,
            memoryUse: words.find(one=>one.memoryUse)?.memoryUse ?? null,
            losses: words.filter(one=>one.loss).map(one=>one.loss),
            seconds: words.filter(one=>one.second).map(one=>one.second),
            regions: now.regions, ...still, stood, disk: disk?.used ?? null, log: page.log,
            machine: await machine.end() };
    }
    finally
    {
        await page.close();
        await server.close();
        await disk?.close();
        rmSync(home, { recursive: true, force: true });
    }
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const fail = (/** @type {string} */ why)=>{
        console.error(`not measured: ${why}`);
        process.exit(1);
    };
    const named = argv[0] ?? '';
    if (named === '' || named.startsWith('--'))
    {
        fail('usage: node tools/run/webkit.mjs <program.exe | bundle-id> [--seconds 180]');
    }
    const browser = /** @type {Browser} */ (option(argv, '--browser', 'webkit'));
    if (!Object.hasOwn(BROWSERS, browser))
    {
        fail(`--browser ${browser}: ${Object.keys(BROWSERS).join(' or ')}`);
    }
    if (!existsSync(BROWSERS[browser]))
    {
        fail(browser === 'chrome' ? `no Chrome at ${BROWSERS.chrome}` :
            'no WebKitGTK here: apt-get install -y --no-install-recommends webkit2gtk-driver'
            + ' libwebkitgtk-6.0-4 xvfb');
    }
    const isBundle = !existsSync(named);
    const entry = isBundle ? join(bundleDir(named), 'entry') : named;
    if (isBundle)
    {
        await ensureEntry(bundleDir(named));
    }
    const memory = number(argv, '--memory', 512);
    const regions = option(argv, '--regions', undefined);
    const run = await runInBrowser({ browser, dist: resolve(/** @type {string} */ (option(argv, '--dist',
        join(REPO_ROOT, 'modules/core/dist')))), entry, ...isBundle
        ? placementOf(JSON.parse(readFileSync(join(bundleDir(named), 'manifest.json'), 'utf8')))
        : { imagePath: 'C:\\App\\program.exe', prefix: null },
    args: option(argv, '--args', '') ?? '', memory, executors: number(argv, '--executors', 1),
    cork: { ...JSON.parse(/** @type {string} */ (option(argv, '--cork', '{}'))),
        ...regions === undefined ? {} : { regionRows: true } },
    useAt: number(argv, '--memory-use', 0), resident: number(argv, '--resident', 0),
    seconds: number(argv, '--seconds', 180), every: number(argv, '--every', 5),
    stands: number(argv, '--stands', 0), simdInterpreted: argv.includes('--simd-interpreted'),
    gc: argv.includes('--gc') }).catch(e=>fail(e.message));
    if (regions !== undefined && run?.wasm?.rows)
    {
        writeFileSync(regions, JSON.stringify([{ index: 0,
            cork: { regionRows: run.wasm.rows } }]));
    }
    if (run?.wasm)
    {
        delete run.wasm.rows;
    }
    if (argv.includes('--json'))
    {
        console.log(JSON.stringify(run));
    }
    else if (run)
    {
        const mb = (/** @type {number} */ bytes)=>Math.round(bytes / MB);
        console.log(run.agent);
        console.log(describeMachine(run.machine));
        run.stood.forEach((/** @type {string} */ line)=>console.log(line));
        for (const { s, rss, frames } of run.rows)
        {
            console.log(`${String(s).padStart(5)} s ${String(mb(rss)).padStart(6)} MB, frame ${
                frames}`);
        }
        console.log(describeOpening(run.seconds, openingOf(run.seconds)));
        const { regions: r } = run;
        console.log(`at the end, MB: machine code ${mb(r.code)}, files ${mb(r.files)}; unnamed, by`
            + ` the size of the mapping: over 256 MB (the bottle) ${mb(r.over256)}, 16 to 256 ${
                mb(r.to256)}, 1 to 16 ${mb(r.to16)}, under 1 ${mb(r.to1)}`);
        console.log(`the program's memory: ${mb(run.bottle.resident)} MB in, ${
            mb(run.bottle.zero)} of it pages of zeros${run.disk ? `; its disk: ${
            mb(run.disk.wroteBytes)} MB written, ${mb(run.disk.readBytes)} read` : ''}`);
        console.log(run.wasm ? `wasm held: ${(run.wasm.held / MB).toFixed(1)} MB in ${
            run.wasm.modules} modules, ${run.wasm.regions} regions; with what is let go of and not`
            + ` yet collected ${(run.wasm.alive / MB).toFixed(1)}` : 'wasm held: not measured');
        if (run.wasm?.entered)
        {
            console.log(enteredLine(run.wasm.entered));
        }
        (run.wasm?.code ?? []).forEach((/** @type {any} */ one, /** @type {number} */ k)=>{
            console.log([`e${k}: ${describeModuleFlow(one)}`, describeCodeRoom(one),
                ...one.madeLog ? describeMade(one.madeLog) : [],
                ...describeRegionPace(one)]
                .join('\n  '));
        });
        for (const heap of argv.includes('--gc') ? collectionsOf(run.log) : [])
        {
            console.log(`heap ${heap.heap}: ${heap.count} collections, ${heap.full} full; ${
                (heap.alive / MB).toFixed(1)} MB of cells alive at the last full one, ${
                (heap.made / MB).toFixed(1)} made between two at the most; pauses ${
                Math.round(heap.pauses)} ms in all, ${Math.round(heap.longest)} the longest; at ${
                heap.at.map(Math.round).join(' ')} s`);
        }
        argv.includes('--memory-use') && console.log(describeMemoryUse(run.memoryUse));
        console.log(run.losses.length > 0 ? `losses: ${run.losses.join('; ')}` : 'no losses');
    }
}
