/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Points the engine at a real title inside a browser that has a GPU.
 *
 * This is the same measurement the command-line probe makes, moved to the one
 * place a device exists. Everything a title needs before it draws -- its files,
 * its threads, its registry -- can be answered without one; the moment it asks
 * for a Direct3D device, only a browser can answer, and so only a browser can
 * say what the title does next. That answer is what this scenario is for.
 *
 * It is not a test and cannot be one: it needs a bundle of a game nobody can
 * put in a repository. Without that bundle it says so and stops.
 *
 *     node tools/run/game.mjs <bundle-id> [--turns N] [--wait SECONDS] [--run-seconds N]
 *                                  [--dump-draws] [--skip-texture tN] [--no-video] [--no-hooks]
 *                                  [--keep-pipelines] [--no-pipelines]
 *                                  [--digest-texels] [--verify-block]
 *                                  [--keep-images N,M] [--watch-import LIB.dll[#ord+ord]]
 *                                  [--click x,y[,after]] [--key Code[,after]] [--coi]
 *                                  [--mode NAME] [--executors N] [--quantum N]
 *                                  [--cork-config JSON] [--cache-hot JSON]
 *                                  [--watch-writes ADDRESS:LENGTH]...
 *                                  [--win32-config JSON] [--cpu-config JSON]
 *                                  [--placement spread|concentrate]
 *                                  [--graphics-worker] [--rust-gl | --rust-gl-direct]
 *                                  [--rust-gl-page] [--rust-gl-yield-ms N] [--rust-gl-compact]
 *                                  [--fake-gpu] [--journal-calls]
 *                                  [--command-line STRING] [--args STRING] [--windows NAME]
 *                                  [--gpu sm1|sm2|sm3|sm4|sm5|host]
 *                                  [--file HOST=GUEST] [--save-files] [--session opfs]
 *                                  [--user-data-dir DIR] [--port N] [--store local] [--quota MB]
 *                                  [--prefetch]
 *                                  [--cpu-profile SECONDS] [--heap-profile [old] [--heap-only]]
 *                                  [--as-shipped]
 *                                  [--rust-d3d9-bytecode | --rust-d3d9 [--rust-d3d9-page]]
 *                                  [--profile-load]  (the window ends as the load does)
 *                                  [--copies] [--copies-from SECONDS] [--copies-same]
 *                                  [--heap-walk [SECONDS]]
 *                                  [--allocations] [--watch-left] [--fault-report JSON]
 *                                  [--memory-dump S[,S...]] [--memory-pressure] [--tab S]
 *                                  [--resident-memory MB]
 *                                  [--gpu-trace FROM,TO]
 *                                  [--export-translations FILE]
 *                                  [--watch SECONDS] [--press LABEL|LABEL... [--press-settle MS]]
 *                                  [--route] [--shots-every SECONDS] [--dump-at SECONDS]
 *                                  [--control PORT]
 *
 * `--watch S` is for a program that does not present, an installer above
 * all: every S seconds the desktop it paints with GDI is written as a PNG,
 * the events since the last look are printed, and every process standing
 * says what its threads wait on, which call is parked, which windows show and
 * where its processor last ran. `--press` walks its wizard: whenever the
 * screen changes and settles, the first of the labels an enabled button
 * carries is pressed.
 */

import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync,
    writeFileSync }
    from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { describeMachine, watchMachine } from '../lib/machine-speed.mjs';
import { describeDraws, drawsOf } from '../lib/draw-repeats.mjs';
import { readList, writeList } from '../lib/pipeline-list.mjs';
import { MARK as FAULT_REPORT } from '../lib/fault-report.mjs';
import { lookAtThreads, watchStands, withoutHolds } from '../lib/threads-stand.mjs';
import { CdpEndpoint, openPage } from '../lib/cdp.mjs';
import { pausedStack, reportTimeout } from '../lib/timeout-report.mjs';
import { serveStatic } from '../lib/server.mjs';
import { shippedScript } from '../lib/shipped-script.mjs';
import { commitHere } from '../lib/commit.mjs';
import { heapSites, siteLines } from '../lib/heap-sites.mjs';
import { toPng } from '../lib/png.mjs';
import { HEAP_INTERVAL, describeProfile, heapSnapshot, profileWorkers, summarise,
    workerSnapshots } from '../lib/profile.mjs';
import { describeDevice, watchDevice } from '../lib/device-lag.mjs';
import { copyLines, watchCopies } from '../lib/copy-probe.mjs';
import { settingsOf, settingsText } from '../lib/settings-option.mjs';
import { describeModules, watchModules } from '../lib/wasm-modules.mjs';
import { diffLines, dumpMemory, followWorkers, footprintNow, memoryLines }
    from '../lib/memory-dump.mjs';
import { takeTab } from '../lib/take-tab.mjs';
import { gpuTraceLines, takeGpuTrace } from '../lib/gpu-trace.mjs';
import { fetchNativeHeap, nameNativeHeap, nativeHeapLines, startNativeHeap } from '../lib/native-heap.mjs';
import { SYMBOLS_DIR } from '../lib/electron-sym/where.mjs';
import {
    describeNeed, describeWakes, describeAway, describeBatchRooms, describeBuffers,
    describeFrameAudit, describeFrames, describeRun, describeCauses, describeHeldTwice,
    describeLinks, describeCodeRoom, describeKnownCode, describeBrief, describeMetCode,
    describeRounds, describeUntranslatable, describeMade, describeTinyFloats, describeX87,
    describeModuleFlow, describeModuleLives, describePageFile, describeRegionPace,
    describeProcesses,
    describeRelinkTook, describeRelinkWave, describeRelinked, describeReturns, describeRunCache,
    describeGuestHeld, describeRunPlaces,
    describeStanding, describeBottle, describeEntryHash, describePaging,
    describeWatchedLeft,
    describeShare, describeStoreModules, describeCodeDrops, describeCodeMarks, describeEmitters,
    describeNoTranslator, describeStart, describeSpoiled, describeStoresOnCode, describeStretches,
    describeOnHomes, describeFootprint,
    describeMappings, describeMemoryRoad, describeSoundTaken, describeTabMemory,
    describeWriteWatch, describeTogether, describeOpenings, describeTakenOff, takenOff,
    describeAccounts, describeAwaitedAnswers, describeHanded, describeLongCalls, describePageWaits,
    describeReadSwitches,
    liveWriteWatch,
    parseWriteWatches,
} from '../lib/run-report.mjs';
import { describeMadeTwice } from '../lib/made-twice.mjs';
import { openBundle } from '../lib/btl.mjs';
import { placementOf } from '../../modules/installer/src/prefix.js';
import { windowsVersion } from '../../modules/core/src/layers/win32/kernel32/versions.js';
import { VIDEO_CARDS } from '../../modules/core/src/layers/win32/devices.js';
import { disassemble } from '../../modules/core/src/layers/win32/d3dx9/d3d9-machine.fixture.js';
import { disassembleShader } from '../../modules/core/src/layers/win32/d3dx9/shader-asm.js';
import { hotBytesOf, modeOf } from './play/modes.js';
import { threadWindow } from '../lib/thread-window.mjs';
import { rootsFromArgv } from '../lib/relay-option.mjs';
import { flatBytesOf } from '../../modules/core/src/app.js';
import { describeLoadWindow, describeOpening, openingOf } from '../lib/run-opening.mjs';
import { describeTimer } from '../lib/thread-ticks.mjs';
import { frameDrops } from '../../modules/core/src/frame-drops.js';
import { BUNDLES_DIR } from '../lib/common.mjs';

const TOOL_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)));

/** A row of the run loop's empty rounds this long is no wait but a fault, ms. */
const IDLE_ROW_MS = 100;
/**
 * When an action happens: a presented-frame count (`120`), or a time since
 * the first presented frame (`12s`) -- the clock, not the frame count, is
 * what a program's screens arrive on, so a route timed in seconds survives
 * a change in the frame rate. An unresolved time is a frame number of -1
 * until the harness sees the clock pass it.
 *
 * @param {string | undefined} text
 */
const afterOf = text=>{
    if (text !== undefined && /^\d+(\.\d+)?s$/.test(text))
    {
        return { after: -1, afterSeconds: Number(text.slice(0, -1)) };
    }
    return { after: Number(text) || 30 };
};
const REPO_ROOT = resolve(TOOL_ROOT, '..', '..');

/**
 * Orders for a run while it goes on, on http://127.0.0.1:PORT:
 *
 *   /shot                    the frame presented last, as a PNG; answers the path
 *   /frames?count=N          the next N presents, every one, as PNGs in a folder
 *                            written as they are read back; answers the folder
 *   /click?x=&y=&hold=MS&settle=MS  a left click at the program's pixels, settle
 *                            after the move (300 ms) and hold the button (120 ms)
 *   /move?x=&y=              the pointer moved there
 *   /key?code=Enter&hold=MS  a key press, by KeyboardEvent.code
 *   /eval?js=EXPR            an expression's value in the page (window.__bottlify__)
 *   /modules                 the wasm modules each thread holds, now and collected (--modules);
 *   /memory                  every browser process's memory by allocator (memory-dump.mjs);
 *                            writes the trace, answers its path and the report's lines
 *   /snapshot                every worker's heap as a snapshot file, one at a time,
 *                            with `--worker --cpu-profile N` (which attaches the
 *                            workers), in its window and after it; answers the files
 *   /stop                    the run ended now, as though its time were up
 *
 * @param {number} port
 * @param {{ shot: () => Promise<string | null>, frames: (count: number) => Promise<string>,
 *     evaluate: (expression: string) => Promise<any>,
 *     snapshots: () => Promise<{ url: string, path: string }[] | string>,
 *     modules: () => Promise<string[]>,
 *     memory: () => Promise<{ path: string, lines: string[] }>,
 *     draws: (seconds: number) => Promise<string[]> }} page
 */
function serveControl(port, page){
    /** @param {any} event */
    const send = event=>page.evaluate(`window.__bottlify__.input(${JSON.stringify(event)})`);
    const hold = (/** @type {number} */ ms)=>new Promise(done=>{
        setTimeout(done, ms);
    });
    /** @type {Record<string, (query: URLSearchParams) => Promise<any>>} */
    const orders = {
        shot: ()=>page.shot(),
        frames: query=>page.frames(Number(query.get('count') ?? 100)),
        // No dx or dy: the router takes the motion from the last position, as
        // from a mouse, so a program reading DirectInput's mouse sees it move.
        move: async query=>send({ kind: 'pointerMove', x: Number(query.get('x')),
            y: Number(query.get('y')) }),
        click: async query=>{
            await send({ kind: 'pointerMove', x: Number(query.get('x')),
                y: Number(query.get('y')) });
            // A game that reads where the pointer is a frame after its button
            // clicks where it was before the move: the move is let settle.
            await hold(Number(query.get('settle') ?? 300));
            await send({ kind: 'pointerButton', button: 'left', down: true });
            await hold(Number(query.get('hold') ?? 120));
            return send({ kind: 'pointerButton', button: 'left', down: false });
        },
        key: async query=>{
            const code = query.get('code') ?? '';
            await send({ kind: 'key', code, down: true });
            await hold(Number(query.get('hold') ?? 120));
            return send({ kind: 'key', code, down: false });
        },
        eval: query=>page.evaluate(query.get('js') ?? 'null'),
        stop: ()=>page.evaluate('window.__bottlify__.stop()'),
        snapshot: ()=>page.snapshots(),
        memory: ()=>page.memory(),
        modules: ()=>page.modules(),
        draws: query=>page.draws(Number(query.get('seconds') ?? 10)),
    };
    const server = createServer((request, response)=>{
        const url = new URL(request.url ?? '/', 'http://localhost');
        const order = orders[url.pathname.slice(1)];
        if (!order)
        {
            response.writeHead(404).end(`orders: ${Object.keys(orders).join(' ')}\n`);
            return;
        }
        order(url.searchParams).then(value=>{
            response.writeHead(200, { 'content-type': 'application/json' })
                .end(`${JSON.stringify(value ?? null)}\n`);
        }, error=>{
            response.writeHead(500).end(`${String(error?.message ?? error)}\n`);
        });
    });
    server.listen(port, '127.0.0.1');
    console.log(`  control: http://127.0.0.1:${port}/ (shot frames click move key eval stop`
        + ' snapshot memory modules draws)');
    return server;
}
const PACKAGE_DIR = join(REPO_ROOT, 'modules', 'core');
// A checkout without bundles of its own (a worktree) names the folder that has them.
const REPORTS_DIR = join(TOOL_ROOT, 'reports');

/** What the engine says each thread of the program waits for, by the page; null where its own
 * thread does not answer. */
const PROGRAM_WAITS = `Promise.race([window.__bottlify__.debug('tables').then(tables=>{
    const of = name=>tables?.find(layer=>layer.name === name)?.metrics ?? {};
    return [...of('kernel').waiting ?? [], ...(of('bridge').suspendedCalls ?? []).map(call=>
        call.thread + ': the call ' + call.name + ', ' + Math.round(call.forMs / 1000) + ' s')];
}), new Promise(done=>setTimeout(done, 2000, null))])`;

/** Lines per round trip when draining the call log. */
const LOG_CHUNK = 20000;
/** Between two looks at what the browser's processes hold, a tenth of a second each. */
const FOOTPRINT_EVERY_MS = 10_000;

/**
 * A compiled shader as text. The reference machine's listing first, which says
 * what each instruction reads; a shader past the limits of its version -- which
 * the compiler warns of and still makes, since WGSL holds it -- is refused
 * there, and is then listed by D3DXDisassembleShader's own code with why.
 *
 * @param {Uint32Array} tokens
 */
function listing(tokens){
    try
    {
        return disassemble(tokens);
    }
    catch (e){
        let text;
        try
        {
            text = disassembleShader(tokens);
        }
        catch (_e){
            text = `not listed: ${/** @type {Error} */ (_e).message}\n`;
        }
        return `; the reference machine refuses it: ${/** @type {Error} */ (e).message}\n${text}`;
    }
}

/** @param {string[]} argv */
function parse(argv){
    const id = argv.find(argument=>!argument.startsWith('--'));
    /** @param {string} flag @param {number} fallback */
    const number = (flag, fallback)=>{
        const at = argv.indexOf(flag);
        return at === -1 ? fallback : Number(argv[at + 1]);
    };
    // The run mode by name, the player's own (`tools/run/play/modes.js`); an
    // explicit --executors or --cork-config goes over it.
    const mode = modeOf(argv.includes('--mode') ? argv[argv.indexOf('--mode') + 1] : null);
    const corkGiven = settingsOf(argv, '--cork-config');
    const cork = corkGiven ? { ...mode.cork, ...corkGiven } : mode.cork;
    const ranges = parseWriteWatches(argv);
    if (argv.includes('--rust-gl-page') && (!argv.includes('--rust-gl-direct')
        || argv.includes('--steam-ticket')
        || argv.includes('--steam')))
    {
        throw new Error('game: --rust-gl-page requires --rust-gl-direct without Steam');
    }
    const rustBytecode = argv.includes('--rust-d3d9-bytecode');
    const rustGraphics = argv.includes('--rust-graphics');
    const rustD3d9 = rustGraphics || argv.includes('--rust-d3d9');
    const rustD3d9Page = argv.includes('--rust-d3d9-page');
    if (rustD3d9Page && (!rustD3d9
        || argv.includes('--steam-ticket') || argv.includes('--steam')))
    {
        throw new Error('game: --rust-d3d9-page requires --rust-d3d9 without Steam');
    }
    if (rustD3d9 && (rustBytecode || !argv.includes('--worker')
        || !argv.includes('--graphics-worker') || !argv.includes('--coi')
        || argv.includes('--fake-gpu')))
    {
        throw new Error('game: --rust-d3d9 requires --worker --graphics-worker --coi'
            + ' and a real GPU, without --rust-d3d9-bytecode');
    }
    if ((rustBytecode && (rustGraphics || argv.includes('--as-shipped')))
        || (rustD3d9 && argv.includes('--rust-gl-direct')))
    {
        throw new Error('game: --rust-d3d9-bytecode goes with the sources and no Rust renderer,'
            + ' --rust-gl-direct with no graphics worker');
    }
    const compactGl = argv.includes('--rust-gl-compact');
    if (compactGl && !argv.includes('--rust-gl-page'))
    {
        throw new Error('game: --rust-gl-compact requires --rust-gl-page');
    }
    const yieldMs = number('--rust-gl-yield-ms', 0);
    if (argv.includes('--rust-gl-yield-ms') && (!argv.includes('--rust-gl-direct')
        || !Number.isFinite(yieldMs) || yieldMs <= 0))
    {
        throw new Error('game: --rust-gl-yield-ms requires --rust-gl-direct and positive ms');
    }
    const playGl = (argv.includes('--headed') || argv.includes('--rust-gl-page'))
        && argv.includes('--rust-gl-direct')
        && !argv.includes('--turns') && !argv.includes('--run-seconds');
    if (argv.includes('--rust-gl-direct') && (!argv.includes('--worker')
        || argv.includes('--graphics-worker')
        || !argv.includes('--coi') || argv.includes('--fake-gpu') || argv.includes('--as-shipped')))
    {
        throw new Error('game: --rust-gl-direct requires --worker --coi and an in-thread GPU');
    }
    if (argv.includes('--graphics-worker') && !argv.includes('--worker'))
    {
        // The graphics worker is lent the memory over the link of an engine in a worker.
        throw new Error('game: --graphics-worker needs --worker: the engine on the page\'s own'
            + ' thread has no way to lend it what a draw reads');
    }
    return {
        mode: mode.name,
        id,
        // A run given a time is bounded by that time: the turn cap alone ended a
        // loading title's run within seconds of the minutes it was given.
        turns: number('--turns', playGl || argv.includes('--run-seconds')
            ? Number.MAX_SAFE_INTEGER : 200000),
        // The arguments the title believes it was started with, so a run can
        // set one cvar (`+set logFile 1`) without editing its files.
        // A disc image mounted as D: for the run, as the disc a program was
        // installed from stays in the drive while it plays.
        disc: argv.includes('--disc') ? resolve(argv[argv.indexOf('--disc') + 1]) : null,
        commandLine: argv.includes('--command-line')
            ? argv[argv.indexOf('--command-line') + 1]
            : null,
        // The arguments alone, as the launcher takes them: the quoted image
        // path goes in front, as it does for the manifest's.
        args: argv.includes('--args') ? argv[argv.indexOf('--args') + 1] : null,
        // The Windows the title runs under, over the one its manifest names.
        windows: argv.includes('--windows') ? argv[argv.indexOf('--windows') + 1] : null,
        // The card the adapter is shown as (`createApp`'s `gpuProfile`), over
        // the one the manifest names: a title picks its render path, and the
        // settings it offers, from the card and its shader model.
        gpu: argv.includes('--gpu') ? argv[argv.indexOf('--gpu') + 1] : null,
        // Files put on the volume before the program starts, as `HOST=GUEST`:
        // what one run wrote, handed to the next.
        files: argv.flatMap((flag, index)=>{
            if (flag !== '--file')
            {
                return [];
            }
            const at = argv[index + 1].indexOf('=');
            if (at < 0)
            {
                throw new Error(`--file wants HOST=GUEST, got ${argv[index + 1]}`);
            }
            return [{
                path: argv[index + 1].slice(at + 1),
                base64: readFileSync(argv[index + 1].slice(0, at)).toString('base64'),
            }];
        }),
        // Keep what the program wrote as the bytes it wrote, whole, rather
        // than as text: a file meant to be fed back in must survive the trip.
        saveFiles: argv.includes('--save-files'),
        // `--session opfs`: the run saves its session into the profile's origin
        // file system as a launcher does, every save the store's to make.
        session: argv.includes('--session') ? argv[argv.indexOf('--session') + 1] : null,
        // `--output FILE`: what the program printed, as it printed it - each
        // write whole, the streams together - for a reader that parses it
        // (tools/run/wine-tests.mjs --browser); the report has it a write a line.
        // `--made FILE`: what each executor made and interpreted, where its `madeLog` is "rows",
        // for `tools/translator/recipe.mjs` to hold two runs against each other.
        madeFile: argv.includes('--made') ? argv[argv.indexOf('--made') + 1] : null,
        outputFile: argv.includes('--output') ? argv[argv.indexOf('--output') + 1] : null,
        // A browser profile of the caller's own, kept after shutdown rather
        // than a fresh temporary one thrown away with it: the OPFS block
        // store `--store local` asks for lives in the profile, and a warm run
        // needs the same profile the run that warmed it used.
        userDataDir: argv.includes('--user-data-dir')
            ? argv[argv.indexOf('--user-data-dir') + 1] : null,
        // Fixed rather than a random one, because `127.0.0.1:<port>` is the
        // origin OPFS is scoped to: a warm store from an earlier run is only
        // there to find if this run serves the bundle from the same port.
        port: number('--port', 0),
        // Where fetched bundle blocks are kept: `'local'` is OPFS, which only
        // a worker can open synchronously (`--worker` is then required too),
        // in the browser profile named by `--user-data-dir`. Unset keeps the
        // old behaviour -- nothing durable, thrown away with the browser.
        store: argv.includes('--store') ? argv[argv.indexOf('--store') + 1] : null,
        // `--quota MB`: the origin's storage quota as a browser on a small disk
        // sets it (`Storage.overrideQuotaForOrigin`): a write past it is refused
        // as it is there, though `estimate()` goes on saying the browser's own.
        quotaMb: number('--quota', 0),
        // Fills the rest of the cache from the bundle in the background,
        // beyond whatever the run itself reads -- a fuller warm-up between
        // runs, at the cost of the bandwidth to do it.
        prefetch: argv.includes('--prefetch'),
        // Where the run's translations go once it ends, as the seed a bundle
        // carries (`node tools/bundles/make-btl.mjs translations <id> <file>`).
        exportTranslations: argv.includes('--export-translations')
            ? argv[argv.indexOf('--export-translations') + 1] : null,
        // How long the engine itself runs before it stops and reports, for a
        // title that reaches its loop and would otherwise run out the turns
        // hours later. Zero means the turns alone decide.
        runSeconds: number('--run-seconds', 0),
        // The bridge's own record of its last N events -- each host call that
        // parked and finished, each call into the guest, each callback that
        // returned -- written out with the report: how a thread's stack got
        // to where a failure found it.
        record: number('--record', 0),
        // The machine's memory in megabytes, as the launcher's setting gives it:
        // 2048 unless said, the launcher's own default, so a run here meets the
        // address space a player's does (the system's shared page inside RAM,
        // the heap as large).
        memory: number('--memory', 2048),
        // The program's own line that says it began to play, where its files do not tell.
        openedBy: argv.includes('--opened-by') ? argv[argv.indexOf('--opened-by') + 1] : undefined,
        // Seconds with no frame after which each thread's place is told; 0, never.
        stands: number('--stands', 0),
        // How much of --memory lies in memory at once, in megabytes (`residentMemory`); 0, all.
        residentMemory: number('--resident-memory', 0),
        // The machine's memory in megabytes (`machineMemory`): every process of
        // the run together; 0, unset, bounds each process by --memory alone.
        machineMemory: number('--machine-memory', 0),
        // Writes into memory given back said, by whose it was (`watchLeft`): a hunt's.
        watchLeft: argv.includes('--watch-left'),
        // Who holds the memory a fault is over, as JSON of what is asked (`fault-report.mjs`).
        faultReport: argv.includes('--fault-report')
            ? JSON.parse(argv[argv.indexOf('--fault-report') + 1]) : null,
        // MiB of each space of the run's cache in memory at most (`cache.hotMost`), as JSON.
        cacheHot: argv.includes('--cache-hot')
            ? JSON.parse(argv[argv.indexOf('--cache-hot') + 1]) : null,
        watch: number('--watch', 0),
        // With --watch: the files under this directory of the volume, counted
        // at every look and listed whenever they change.
        list: argv.includes('--list') ? argv[argv.indexOf('--list') + 1] : null,
        // The frame averages taken once this many frames came after the last
        // long stall (a load): with a program that advances one step a frame,
        // the same frames of play in every run (0: not taken).
        steadyFrames: number('--steady-frames', 0),
        // Which word each thread sleeps on, told each time the frames stop for 300 ms.
        sleeps: argv.includes('--stalls'),
        // A row of the frame split and the draws and calls a frame every this
        // many presents, printed and written as game-<stamp>-series.json: how
        // a frame's cost moves with what it draws, over the run (0: none).
        series: number('--series', 0),
        // The frame this many frames after the last long stall, written beside
        // the report as game-<stamp>-snap.png: a demo's frame N in every run.
        snapFrame: number('--snap-frame', 0),
        // A screenshot every N seconds of the run, beside the report.
        shotsEvery: number('--shots-every', 0),
        // `--control PORT`: the run takes orders over HTTP while it goes on
        // (`serveControl`), so a screen is walked by looking at it, not by
        // guessing when it comes.
        control: number('--control', 0),
        // N seconds in, the next frame written down draw by draw (`dumpFrames(1)`).
        dumpAt: number('--dump-at', 0),
        snapFromStart: argv.includes('--snap-from-start'),
        // With it, this many frames from it, --snap-every apart, each written
        // as game-<stamp>-snap-<frame>.png.
        snapCount: number('--snap-count', 1),
        snapEvery: number('--snap-every', 1),
        // The browser's own sampling profiler on the engine's workers for
        // this many seconds from the start (or until the run ends): which
        // functions -- translated regions by address, the interpreter, the
        // runtime, the layers -- the engine thread's time went to.
        cpuProfile: number('--cpu-profile', 0),
        cpuProfileFrom: number('--cpu-profile-from', 0),
        profileLoad: argv.includes('--profile-load'),
        // With --cpu-profile: the same workers' allocations sampled over the
        // same window, garbage included (`old`: only what lived to be
        // promoted), and their heaps read every second -- what a long
        // collection pause was paid for.
        // Every copy of the guest's memory the workers make, by the line that makes
        // it (`copy-probe.mjs`): what keeps the program's bytes outside its memory.
        copies: argv.includes('--copies') || argv.includes('--allocations')
            || argv.includes('--heap-walk'),
        // Counted anew from these seconds into the run on, past the load, and by the frame.
        copiesFrom: number('--copies-from', 0),
        // Each compared with what it writes over: how many changed nothing. Slower still.
        copiesSame: argv.includes('--copies-same'),
        // At each of these seconds the wasm modules each thread holds, and once collected.
        modules: argv.includes('--modules')
            ? String(argv[argv.indexOf('--modules') + 1]).split(',').map(Number) : [],
        // Walk once while the workers live, or at the end if no time was given.
        heapWalk: argv.includes('--heap-walk') ? number('--heap-walk', 0) || 0 : null,
        // And every buffer the workers make, whatever its bytes are (`copy-probe.mjs`).
        allocations: argv.includes('--allocations') || argv.includes('--heap-walk'),
        // At each of these seconds into the run, what every browser process holds by allocator
        // (`memory-dump.mjs`): the tab's figure in Task Manager, taken apart by owner, and
        // each of the page's isolates collected after it to tell its garbage from the live.
        // Two or more add what changed from each to the last: what a load held only a while.
        memoryDumps: argv.includes('--memory-dump')
            ? argv[argv.indexOf('--memory-dump') + 1].split(',').map(Number) : [],
        // At each of these seconds into the run, the engine worker's heap as a snapshot
        // (collected first), for tools/read/heap-held.mjs: what holds its live heap.
        heapSnapshots: argv.includes('--heap-snapshot')
            ? argv[argv.indexOf('--heap-snapshot') + 1].split(',').map(Number) : [],
        memoryPressure: argv.includes('--memory-pressure'),
        // At this second the whole tab in one table that adds up: the dump, the bottle by who has
        // room in it, both threads' heaps by module, what is left unnamed (`tab-account.mjs`).
        tab: number('--tab', 0),
        // From this second to that, what the browser's GPU process did (`gpu-trace.mjs`).
        gpuTrace: argv.includes('--gpu-trace')
            ? argv[argv.indexOf('--gpu-trace') + 1].split(',').map(Number) : null,
        // At SECONDS into the run, the renderer's live malloc and PartitionAlloc by the
        // native code that holds it, sampled from the page's load (`native-heap.mjs`); its
        // frames have names in the Electron build of tools/run/electron-sym.mjs.
        nativeHeap: number('--native-heap', 0),
        heapOnly: argv.includes('--heap-only'),
        heapProfile: argv.includes('--heap-profile')
            ? argv[argv.indexOf('--heap-profile') + 1] === 'old' ? 'old' : 'all'
            : null,
        // The instruments a shipped bundle leaves out are left out here too (`shippedScript`):
        // what a run costs or makes is then a player's, and the report says less.
        rustBytecode, rustD3d9Page,
        asShipped: argv.includes('--as-shipped'),
        // V8 flags for the browser ("--no-liftoff", "--liftoff-only"): how a run
        // depends on the wasm tiers.
        jsFlags: argv.includes('--js-flags') ? argv[argv.indexOf('--js-flags') + 1] : undefined,
        // `--chrome-flag --use-webgpu-adapter=swiftshader`, repeatable: the same
        // run on another adapter, to tell a GPU's answer from the engine's.
        chromeFlags: argv.flatMap((arg, at)=>(arg === '--chrome-flag' ? [argv[at + 1]] : [])),
        // The translator's own settings as JSON ('{"countTransfers":true}').
        corkConfig: ranges.length
            ? { ...cork, watchWrites: [...(cork?.watchWrites ?? []), ...ranges] } : cork,
        // createApp's `win32` as JSON ('{"handleWords":false}'): a run beside
        // an ordinary one that differs by a Win32 path and nothing else.
        win32Config: argv.includes('--win32-config') || argv.includes('--roots')
            ? {
                ...settingsOf(argv, '--win32-config'),
                // `--roots FILE`: a PEM bundle the machine trusts beside
                // Windows' defaults (relay-option.mjs), as base64 for the page.
                ...argv.includes('--roots') ? { trustedRoots: /** @type {Uint8Array[]} */ (
                    rootsFromArgv(argv)).map(root=>Buffer.from(root).toString('base64')) } : {},
            }
            : undefined,
        // `--steam FILE`: the signed-in Steam account (bottlify-ui/gamehub/tools/steam-account.mjs)
        // the engine's Steam client answers for; the app is the manifest's
        // `steam.appId`.
        steamAccount: argv.includes('--steam')
            ? JSON.parse(readFileSync(argv[argv.indexOf('--steam') + 1], 'utf8')) : null,
        // `--steam-session FILE` (or `-`, stdin): a signed-in session, which the
        // app's ownership ticket is asked for with (bottlify-ui/gamehub/tools/steam-tickets.mjs) --
        // what the launcher's bridge gets -- held in memory for this run only.
        steamSession: argv.includes('--steam-session')
            ? argv[argv.indexOf('--steam-session') + 1] : null,
        // `--steam-ticket APP=FILE` (any number): a ticket already in a file,
        // read by ticketsFromArgv, for a run with no session to ask with.
        // createApp's `cpu` as JSON ('{"cores":1}'), for a run that sets
        // what the flags here do not.
        cpuConfig: settingsOf(argv, '--cpu-config') ?? undefined,
        // The display the program is told it has, as `WxH`; by default the
        // launcher's 1024x768. A program centres its windows on it, so a run
        // on another size is a different picture and different click points.
        screen: argv.includes('--screen')
            ? (()=>{
                const [width, height] = argv[argv.indexOf('--screen') + 1].split('x').map(Number);
                return { width, height, bitsPerPixel: 32 };
            })()
            : { width: 1024, height: 768, bitsPerPixel: 32 },
        // A run that reads a gigabyte of bundle over HTTP one block at a time
        // is slower than one reading a local file, and the page cannot be asked
        // how it is doing while it runs. A run timed by `--run-seconds` answers
        // only once its time is up, so the wait is at least that and the
        // report's read-back after it.
        waitMs: number('--wait', playGl ? Infinity
            : Math.max(900, number('--run-seconds', 0) + 300)) * 1000,
        calls: number('--calls', 40),
        // Every host call written to a file. The ring in a report holds the end
        // of a run, and what a program decided it decided long before that.
        log: argv.includes('--log') ? argv[argv.indexOf('--log') + 1] : null,
        // How many of them to keep. The default holds the head of a run, which
        // is where a program makes its decisions; something that only happens
        // once a title is up needs more than that.
        logLines: number('--log-lines', 0),
        // Only the calls whose line matches this expression are kept, so a
        // question about one family of calls is answered by the whole run.
        logMatch: argv.includes('--log-match') ? argv[argv.indexOf('--log-match') + 1] : null,
        // Each line of the call log led by the page's clock in milliseconds:
        // where a run stood still is the gap between two lines.
        logTimes: argv.includes('--log-times'),
        // Where every draw of the last frame landed, and under what state.
        // Off unless asked for: it transforms every vertex of every draw a
        // second time on the processor.
        // A run measured through a two-minute cinematic measures the
        // cinematic. Not a switch inside the guest: the engine is simply
        // assembled without a decoder, which is an ordinary machine and the
        // one every run had before there was one.
        video: !argv.includes('--no-video'),
        // The bundle's sidecar hooks left unbound, for a pair of runs that
        // differ by them and nothing else.
        hooks: !argv.includes('--no-hooks'),
        // The bottle's list of pipelines (`graphics.pipelines`): left out, for a first run that
        // is given none; or written anew with what this run asked for besides.
        pipelines: !argv.includes('--no-pipelines'),
        keepPipelines: argv.includes('--keep-pipelines'),
        dumpDraws: argv.includes('--dump-draws'),
        // The same account for every N-th frame, the last of them kept, each
        // checked against what the GPU held: a picture wrong in one frame of
        // a few is caught with its draws.
        dumpEvery: number('--dump-every', 0),
        // Every host call timed as a phase of its own, so the report's phase
        // table says which API a frame's host time went to, not only that it
        // went to the crossing.
        profileCalls: argv.includes('--profile-calls'),
        // Every buffer of a megabyte or more (or of MB, `--watch-buffers 0.05`) each
        // thread made, with its owner (`watchBuffers`): the tab's ArrayBuffers, in one run.
        watchBuffers: !argv.includes('--watch-buffers') ? false
            : /^[0-9.]+$/.test(argv[argv.indexOf('--watch-buffers') + 1] ?? '')
                ? Math.round(Number(argv[argv.indexOf('--watch-buffers') + 1]) * 1048576) : true,
        // Draws per frame, for bisecting which one painted a region.
        maxDraws: number('--max-draws', -1),
        // A texture id from a draws dump, e.g. "t4". Every draw sampling it is
        // dropped, so two runs differ by that draw and nothing else.
        // Upload indices (as the report's imageDigests count them) whose
        // texels are written beside the report as PNGs.
        // Every OpenGL upload digested, on both sides: a millisecond a megabyte of the thread
        // the upload holds, so only where the report is to compare them.
        digestTexels: argv.includes('--digest-texels'),
        // What guest code keeps of an OpenGL context held against it at each call into the host.
        verifyBlock: argv.includes('--verify-block'),
        keepImages: argv.includes('--keep-images')
            ? argv[argv.indexOf('--keep-images') + 1].split(',').map(Number) : [],
        skipTexture: argv.includes('--skip-texture')
            ? argv[argv.indexOf('--skip-texture') + 1]
            : null,
        // Every draw rendered as if D3DRS_FOGENABLE were clear, so a run
        // differs from an ordinary one by fog and nothing else.
        probeTexture: argv.includes('--probe') ? argv[argv.indexOf('--probe') + 1] : null,
        // Where to hold the pointer, in the program's own pixels, as `x,y`.
        pointer: argv.includes('--pointer')
            ? (()=>{
                const [x, y, down] = argv[argv.indexOf('--pointer') + 1].split(',');
                return { x: Number(x), y: Number(y), down: down === 'down' };
            })()
            : null,
        // Clicks in the program's own pixels after that many presented
        // frames each, as `x,y,after`: pressed on one frame, released on the
        // next. Given more than once for a path through several screens.
        clicks: argv.flatMap((flag, index)=>{
            if (flag !== '--click')
            {
                return [];
            }
            const [x, y, after] = argv[index + 1].split(',');
            return [{ x: Number(x), y: Number(y), ...afterOf(after) }];
        }),
        // Clicks and key taps at a wall-clock moment, milliseconds after the
        // run starts, as `x,y,ms` and `Code,ms`: a screen that waits for a
        // click without presenting -- a dialog, a film's first frame -- never
        // reaches the frame a frame-counted click would be sent on.
        clickTimes: argv.flatMap((flag, index)=>{
            if (flag !== '--click-at')
            {
                return [];
            }
            const [x, y, atMs] = argv[index + 1].split(',').map(Number);
            return [{ x, y, atMs }];
        }),
        // The pointer moved at a wall-clock moment and left there, as `x,y,ms`:
        // a program that finds the control under the cursor once a frame sees
        // it over a button before a click lands on it, as a person's mouse is.
        // With `--pointer` the position held from then on is this one.
        moveTimes: argv.flatMap((flag, index)=>{
            if (flag !== '--move-at')
            {
                return [];
            }
            const [x, y, atMs] = argv[index + 1].split(',').map(Number);
            return [{ x, y, atMs }];
        }),
        // The buttons a wizard shows, pressed by label as each screen
        // settles, as `next >|install|finish`: the first label an enabled
        // button on the screen carries. An installer's pages come when its
        // work is done, which no frame count or moment foretells.
        presses: argv.includes('--press')
            ? argv[argv.indexOf('--press') + 1].split('|') : [],
        pressSettleMs: number('--press-settle', 1500),
        keyTimes: argv.flatMap((flag, index)=>{
            if (flag !== '--key-at')
            {
                return [];
            }
            // `Code,ms,holdMs`: held that long -- a program that polls its
            // keyboard once a frame misses a tap shorter than its frame.
            const [code, atMs, holdMs] = argv[index + 1].split(',');
            return [{ code, atMs: Number(atMs),
                ...(holdMs === undefined ? {} : { holdMs: Number(holdMs) }) }];
        }),
        // Key taps in the program's own keyboard codes, after that many
        // presented frames each, as `Code,after`: pressed on one frame and
        // released on the next. `Code` is a KeyboardEvent.code -- `Enter`,
        // `Escape`, `Space`, `KeyA`.
        keys: argv.flatMap((flag, index)=>{
            if (flag !== '--key')
            {
                return [];
            }
            const [code, after, frames] = argv[index + 1].split(',');
            return [{ code, ...afterOf(after), frames: frames ? Number(frames) : 1 }];
        }),
        // Guest memory to read when the run ends, `address:length` (hex or
        // decimal), into the report.
        peeks: argv.flatMap((flag, index)=>{
            if (flag !== '--peek')
            {
                return [];
            }
            const [address, length] = argv[index + 1].split(':');
            return [{ address: Number(address), length: Number(length) }];
        }),
        // Every import from a library, `lib.dll` or `lib.dll#268+279` for
        // only those ordinals, as the launcher's `?watch=` takes it: each call
        // and its answer join the log.
        watchImports: argv.flatMap((flag, index)=>(flag === '--watch-import'
            ? [argv[index + 1]] : [])),
        // A watch in front of a routine inside one of the program's own
        // modules, `module:offset:label:argBytes:len,len[:strings]` as the
        // launcher's `?hook=` takes it: its calls and answers join the log.
        watches: argv.flatMap((flag, index)=>{
            if (flag !== '--hook')
            {
                return [];
            }
            const [module, offset, label, argBytes, lengths, strings] = argv[index + 1].split(':');
            // An offset is read off a disassembly, in hex: one without its 0x
            // was taken as decimal and the watch went to another routine.
            if (!/^0x[0-9a-f]+$/i.test(offset ?? ''))
            {
                throw new Error(`--hook ${argv[index + 1]}: the offset is hex with 0x, as 0x17770`);
            }
            return [{ module: module.toLowerCase(), offset: Number(offset), label,
                argBytes: Number(argBytes), lengths: lengths.split(',').map(Number),
                strings: (strings ?? '').split('+').filter(Boolean)
                    .map(s=>(/^\d+$/.test(s) ? Number(s) : s)) }];
        }),
        // Mouse motion without a button, `dx,dy,after,frames`: that much each
        // presented frame for that many frames -- how a view is turned.
        looks: argv.flatMap((flag, index)=>{
            if (flag !== '--turn')
            {
                return [];
            }
            const [dx, dy, after, frames] = argv[index + 1].split(',');
            return [{ dx: Number(dx), dy: Number(dy), ...afterOf(after), frames: Number(frames) }];
        }),
        // Text typed into whatever has the focus, one character per presented
        // frame from `after` on, as `text,after`: each character is a key
        // press with its character, the way the page's own keyboard delivers
        // one. The text may not contain a comma.
        typed: argv.flatMap((flag, index)=>{
            if (flag !== '--type')
            {
                return [];
            }
            const at = argv[index + 1].lastIndexOf(',');
            return [{ text: argv[index + 1].slice(0, at),
                ...afterOf(argv[index + 1].slice(at + 1)) }];
        }),
        // Text pasted into whatever has the focus at frame `after`, as
        // `text,after`: onto the clipboard, then the Control-V a program
        // pastes on, the way the page's paste gesture delivers one.
        pasted: argv.flatMap((flag, index)=>{
            if (flag !== '--paste')
            {
                return [];
            }
            const at = argv[index + 1].lastIndexOf(',');
            return [{ text: argv[index + 1].slice(0, at),
                ...afterOf(argv[index + 1].slice(at + 1)) }];
        }),
        // The relay the run's Winsock reaches the world through, as the
        // launcher names it: `--network wss://host/relay` joins room `harness`.
        network: argv.includes('--network') ? argv[argv.indexOf('--network') + 1] : null,
        fog: !argv.includes('--no-fog'),
        mips: !argv.includes('--no-mips'),
        // Fields of the graphics layer's configuration, as `createApp` takes
        // them: `--graphics-config {"compressedTextures":false}`. Generic, so a
        // run can turn any switch the layer has without a flag of its own.
        graphics: argv.includes('--graphics-config') || rustGraphics
            ? { ...argv.includes('--graphics-config') ? settingsOf(argv, '--graphics-config') : {},
                ...rustGraphics ? { rust: true } : {} }
            : null,
        // Everything the graphics worker is sent, written to FILE for
        // `tools/read/graphics-replay.mjs`: `--graphics-capture FILE`, with the
        // frames to keep marked during the run (`captureFrames(n)`); it stops
        // at `--capture-limit` megabytes before compression.
        graphicsCapture: argv.includes('--graphics-capture') ? {
            file: argv[argv.indexOf('--graphics-capture') + 1],
            limit: number('--capture-limit', 4096) * 2 ** 20,
        } : null,
        // A stretch of the run to run again without the engine: `--stretch FILE`, begun
        // `--stretch-after` seconds in, of `--stretch-millions` million instructions.
        stretch: argv.includes('--stretch') ? {
            file: argv[argv.indexOf('--stretch') + 1],
            afterSeconds: number('--stretch-after', 90),
            instructions: number('--stretch-millions', 1000) * 1e6,
            proof: number('--stretch-proof', 0),
        } : null,
        // The graphics a bottle chooses in the launcher -- `directx8` leaves the
        // machine DirectDraw and Direct3D 8 and reports DirectX 8.1 -- as
        // `createApp`'s `graphicsApi` takes it.
        graphicsApi: argv.includes('--graphics-api')
            ? argv[argv.indexOf('--graphics-api') + 1]
            : null,
        // Fields of the audio layer's configuration, the same way:
        // `--audio-config {"mp3":false}` runs the program's own MP3 decoder.
        entry: argv.includes('--entry') ? argv[argv.indexOf('--entry') + 1] : null,
        audio: settingsOf(argv, '--audio-config'),
        // What the device mixed from FROM to TO seconds of the run, written as
        // a WAV beside the report: `--capture-audio 20:50`.
        captureAudio: argv.includes('--capture-audio')
            ? (([from, to])=>({ fromMs: from * 1000, toMs: to * 1000 }))(
                argv[argv.indexOf('--capture-audio') + 1].split(':').map(Number))
            : null,
        // Peeks every pointer argument of every call for a string. Off unless
        // asked for: a title's draws pay for it, and a measurement run should
        // not without asking.
        trace: argv.includes('--trace'),
        // Guest instructions per scheduler turn: `--quantum N`, or a profile's.
        // Lowering it is what makes a sample a measurement rather than a
        // rumour: a sample lands at a turn boundary, so the turn is the
        // resolution.
        quantum: number('--quantum', argv.includes('--profile')
            ? number('--profile', 2000) || 2000
            : 0),
        // Executors of the program's process (`createApp`'s `cpu.cores`): past
        // one, threads that are ready together run at once.
        executors: number('--executors', mode.cores ?? 0),
        // Where the process's ready threads run past one executor (`createApp`'s
        // `cpu.placement`, a debugging switch): spread or concentrate.
        placement: argv.includes('--placement') ? argv[argv.indexOf('--placement') + 1] : null,
        // Direct3D and OpenGL drawn in a graphics worker, the program's thread
        // keeping only their state, as the player runs them.
        // It has the canvas and shows there, as the player's does; on SwiftShader, which
        // loses `mapAsync` beside a canvas but for some flags, its frames are sent back as
        // bytes. `canvas`, `bitmap` or `pixels` after the flag names the way.
        yieldMs, compactGl,
        rustGlPage: argv.includes('--rust-gl-page'),
        directGl: argv.includes('--rust-gl-direct'),
        graphicsWorker: argv.includes('--graphics-worker')
            && (/^(canvas|bitmap|pixels)$/.exec(argv[argv.indexOf('--graphics-worker') + 1]
                ?? '')?.[0]
                ?? (argv.some(arg=>/--use-webgpu-adapter=swiftshader/.test(arg)) ? 'pixels'
                    : true)),
        // A GPU that takes every call and draws nothing, the devices played in
        // a graphics worker over it: what measures the engine alone, with no
        // software rasteriser taking the machine's cores and holding it for frames.
        fakeGpu: argv.includes('--fake-gpu'),
        fakePipelineMs: number('--fake-pipeline-ms', 0),
        // The call areas a person's report is taken with, traced from the
        // first instruction: what tracing costs a run is part of what it measures.
        journalCalls: argv.includes('--journal-calls'),
        // Journal categories on from the first instruction, each at its level
        // (`input.message=trace,call.net=debug`), their records written out
        // beside the report: what a program was told, where its calls say only
        // what it asked.
        journal: argv.includes('--journal')
            ? Object.fromEntries(argv[argv.indexOf('--journal') + 1].split(',')
                .map(spec=>spec.split('=')).map(([name, level])=>[name, level ?? 'trace']))
            : null,
        // The engine in a worker, with the page's canvas transferred to it;
        // otherwise on the page's own thread.
        worker: argv.includes('--worker'),
        headed: argv.includes('--headed'),
        // Cross-origin isolation headers, so the page comes up
        // `crossOriginIsolated` with `SharedArrayBuffer` -- what the shared-
        // table audio backend and its worklet need to run at all.
        coi: argv.includes('--coi'),
        // How many processes run at once, each child in a worker of its own.
        concurrency: argv.includes('--concurrency')
            ? Number(argv[argv.indexOf('--concurrency') + 1]) : undefined,
    };
}

/**
 * A frame the engine read back, in base64, as the picture the page shows.
 *
 * @param {number} width @param {number} height @param {string} rgba
 */
const framePng = (width, height, rgba)=>
    toPng(width, height, Buffer.from(rgba, 'base64'), { order: 'rgba', alpha: false });

/**
 * Waits for an expression to answer something other than null.
 *
 * A command sent while the engine holds the page's thread is never answered and
 * times out; that is the ordinary case here rather than a failure, so it costs
 * one more turn of the loop and nothing else.
 *
 * @param {CdpEndpoint} cdp
 * @param {string} sessionId
 * @param {string} expression
 * @param {number} timeoutMs
 * @param {() => string | null} [gone]  Why the page will never answer, once it
 *     will not (its renderer died): the wait ends there rather than at the deadline.
 * @returns {Promise<any>}
 */
async function poll(cdp, sessionId, expression, timeoutMs, gone = ()=>null){
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline)
    {
        const why = gone();
        if (why !== null)
        {
            throw new Error(why);
        }
        try
        {
            const answer = await cdp.send(
                'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true },
                sessionId);
            if (answer.exceptionDetails)
            {
                throw new Error(`page threw: ${JSON.stringify(
                    answer.exceptionDetails.exception?.description
                    ?? answer.exceptionDetails)}`);
            }
            if (answer.result.value !== null && answer.result.value !== undefined)
            {
                return JSON.parse(answer.result.value);
            }
        }
        catch (e){
            if (!(e instanceof Error && /timed out/.test(e.message)))
            {
                throw e;
            }
        }
        await new Promise(wait=>setTimeout(wait, 500));
    }
    throw new Error(`the page did not answer within ${timeoutMs}ms`);
}

/**
 * The most text one answer carries, before it is escaped twice on its way. An
 * answer of 4 MB closed the connection where one of 2 MB did not, and a run's
 * result is more than that once the files a title wrote and the last frame's
 * pixels are in it.
 */
const RESULT_CHUNK = 1 << 19;

/** Where the page posts the graphics worker's capture (`--graphics-capture`). */
const GRAPHICS_CAPTURE_PATH = '/__receive/graphics-capture';
/** Where it posts a stretch of the run (`--stretch`). */
const STRETCH_PATH = '/__receive/stretch';

/**
 * How long past the run the page has to answer, at most: the wait counts from
 * when this asks, before the page has loaded the bundle and begun -- a large
 * one took over a minute -- and its result is made once the run ends, the last
 * frame read back after every frame queued before it. A result is read as
 * soon as there is one, so this bounds only a page that never answers.
 */
const RESULT_GRACE_MS = 300000;

/**
 * The page's result, once it has one: its length first, then its text a piece
 * at a time, a piece never ending between the two halves of a character.
 *
 * @param {CdpEndpoint} cdp
 * @param {string} sessionId
 * @param {number} timeoutMs
 * @param {() => string | null} [gone]  as `poll` takes it
 * @returns {Promise<any>}
 */
async function readResult(cdp, sessionId, timeoutMs, gone){
    // A result past what one string can hold (a run with hundreds of processes'
    // tables) is read without the keys too large to write, named in `tooLarge`,
    // rather than losing the whole report.
    const length = await poll(cdp, sessionId, 'window.__bottlify__.result ? String(('
        + 'self.__bottlifyResultText = (()=>{ const result = window.__bottlify__.result;'
        + ' try { return JSON.stringify(result); } catch { const tooLarge = [];'
        + ' const kept = Object.fromEntries(Object.entries(result).filter(([key, value])=>{'
        + ' try { JSON.stringify(value); return true; }'
        + ' catch { tooLarge.push(key); return false; } }));'
        + ' return JSON.stringify({ ...kept, tooLarge }); } })()).length) : null',
    timeoutMs, gone);
    const pieces = [];
    for (let at = 0; at < length;)
    {
        const answer = await cdp.send('Runtime.evaluate', {
            expression: `(()=>{ const text = self.__bottlifyResultText;
                let end = Math.min(text.length, ${at + RESULT_CHUNK});
                const last = text.charCodeAt(end - 1);
                if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
                return JSON.stringify({ piece: text.slice(${at}, end), end }); })()`,
            returnByValue: true,
        }, sessionId);
        const { piece, end } = JSON.parse(answer.result.value);
        pieces.push(piece);
        at = end;
    }
    return JSON.parse(pieces.join(''));
}

/**
 * One host call as a line: where it was called from, what it was given, what it
 * answered, and what error it left behind.
 *
 * @param {any} call
 * @returns {string}
 */
function formatCall(call){
    const args = (call.args ?? []).map((/** @type {number} */ a,
        /** @type {number} */ index)=>(
        call.strings?.[index]
            ? `${JSON.stringify(call.strings[index])}@0x${(a >>> 0).toString(16)}`
            : `0x${(a >>> 0).toString(16)}`)).join(', ');
    const from = `0x${(call.from >>> 0).toString(16).padStart(8, '0')}`
        + (call.fromName ? ` ${call.fromName}` : '');
    const left = call.error ? `  [err ${call.error}]` : '';
    return `${from}  ${call.name}(${args}) = ${call.result}${left}`;
}

/** Groups "dll!name" into a table by library. @param {string[]} unresolved */
function byLibrary(unresolved){
    /** @type {Map<string, string[]>} */
    const grouped = new Map();
    for (const entry of unresolved)
    {
        const [dll, name] = entry.split('!');
        const held = grouped.get(dll.toLowerCase()) ?? [];
        held.push(name);
        grouped.set(dll.toLowerCase(), held);
    }
    return [...grouped].sort((left, right)=>right[1].length - left[1].length);
}

/**
 * Folds an `Image+0xrva` string (`harness.js`'s own naming, `symboliser()`)
 * through the sidecar's function table, so a sampler bucket reads as the
 * function it fell in rather than a bare offset -- the same "largest start
 * at or below the address" rule a debugger's own symbolication uses.
 *
 * @param {string} at
 * @param {Record<string, { rva: number, name: string | null }[]>} [symbols]
 * @returns {string}
 */
function symbolName(at, symbols){
    const match = symbols ? /^(.+)\+0x([0-9a-f]+)$/.exec(at) : null;
    if (!match)
    {
        return at;
    }
    const [, image, rvaHex] = match;
    const starts = symbols[image];
    if (!starts || starts.length === 0)
    {
        return at;
    }
    const rva = parseInt(rvaHex, 16);
    let found = null;
    for (const entry of starts)
    {
        if (entry.rva > rva)
        {
            break;
        }
        found = entry;
    }
    if (!found)
    {
        return at;
    }
    const offset = rva - found.rva;
    const label = found.name ?? `${image}+0x${found.rva.toString(16)}`;
    return offset === 0 ? label : `${label}+0x${offset.toString(16)}`;
}

/**
 * How long a turn of the engine's thread went to the translator, by what held it, the longest
 * first: past `heldOver` it is time a frame has not got.
 * @param {any} cork
 */
function describeHeld({ held, heldOver }){
    if (held === undefined)
    {
        return 'the engine\'s thread held by the translator: not measured (timings off)';
    }
    const rows = Object.entries(held).sort(([, a], [, b])=>b.longestMs - a.longestMs);
    return rows.length === 0
        ? `the engine's thread held by the translator: never ${heldOver} ms`
        : `ABOVE ${heldOver} MS, the engine's thread held by the translator: ${rows.map(
            ([what, { times, longestMs }])=>`${what} ${times} times, ${longestMs.toFixed(1)} ms at`
                + ' most').join('; ')}`;
}

/**
 * The translator's own account: the share of retired instructions it ran, why
 * the rest ran interpreted (the refused opcodes and the untranslated exits by
 * target), and how much translating cost. The loading-phase question -- is a
 * loop left interpreted by a policy or by a decoder gap -- is answered by
 * `exitsByTarget`'s reasons and `refusedWhy`, which the `[ready]` table drops
 * because their shapes are not scalars.
 *
 * @param {any} cork
 * @param {(text: string) => void} say
 */
function describeCork(cork, say){
    say(`  ${describeMemoryRoad(cork, flatBytesOf)}`);
    say(`  ${describeReadSwitches(cork)}`);
    say(`  ${describePageWaits(cork)}`);
    say(`  cork: ${cork.regions} regions, ${cork.entries} entries`
        + (cork.entryLooks ? ` (${cork.entryLooks.mean.toFixed(2)} slots looked at for one,`
            + ` ${cork.entryLooks.most} at the most)` : '') + `, ${cork.modules} modules`
        + `, ${describeShare(cork)}`
        + (cork.relinks || cork.merges ? `, ${cork.relinked} regions relinked in ${cork.relinks}`
            + ` relinks and ${cork.merges ?? 0} merges (${((cork.relinkBytes ?? 0) / 1048576)
                .toFixed(1)} MB made)` : '')
        // Of a relink's or the store's, those a program was about to come to (`compiled-ahead.js`).
        + (cork.compiledAhead ? `, ${cork.compiledAhead} functions compiled ahead` : '')
        + (cork.adopted ? `, ${cork.adopted} regions moved to modules another executor relinked`
            + ` (${cork.adoptions ?? 0} times between its own relinks)` : '')
        // Why a relink due by its count was not begun: each look that waited.
        + (cork.relinkNotQuiet || cork.relinkElsewhere ? `; a relink due waited`
            + ` ${cork.relinkNotQuiet ?? 0} looks for no new code, ${cork.relinkElsewhere ?? 0}`
            + ' for another executor\'s' : ''));
    if (cork.hotWaits?.waited)
    {
        const { waited, waiting, by, slowest, medianMs, tenthMs, longestMs } = cork.hotWaits;
        say(`    hot code waited for its translation: median ${medianMs.toFixed(1)} ms, a tenth`
            + ` ${tenthMs.toFixed(1)} and more, ${longestMs.toFixed(0)} at most, over ${waited}`
            + ` addresses; the longest asked for ${slowest.asks} times, at`
            + ` 0x${slowest.address.toString(16)}; ${waiting} asked for and not translated:`
            + ` ${Object.entries(by).sort((a, b)=>b[1] - a[1]).map(([why, n])=>
                `${n} ${why}`).join(', ')}`);
    }
    if (cork.refusedModules)
    {
        say(`    the browser refused ${cork.refusedModules} modules of ours for ${
            cork.refusedRegions} regions, left as they were`);
    }
    if (cork.firstCalls)
    {
        const { functions, bytes, largest, left } = cork.firstCalls;
        say(`    left to a first call on the engine's thread, whether it comes or not: ${functions}`
            + ` functions of ${(bytes / 1024).toFixed(0)} KB, the largest ${
                (largest / 1024).toFixed(1)} KB, and ${left} no translator was there for; ahead`
            + ` on a translator: ${cork.compiledAhead}, ${cork.waitedCompiled} regions waiting`);
    }
    // Where a relink's functions came from: the run's cache, or emitted again and why.
    say(`    ${describeEntryHash(cork)}`);
    say(`    ${describeRelinked(cork)}`);
    say(`    ${describeRelinkWave(cork)}`);
    say(`    ${describeRelinkTook(cork)}`);
    say(`    ${describeBatchRooms(cork)}`);
    say(`    ${describeStart(cork)}`);
    describeEmitters(cork).forEach(line=>say(`    ${line}`));
    say(`    ${describeNoTranslator(cork)}`);
    say(`    ${describeCodeMarks(cork)}`);
    say(`    ${describeCodeDrops(cork)}`);
    // Modules alive past those held: code a relink replaced that something still keeps.
    say(`    ${describeModuleLives(cork)}`);
    say(`    ${describeModuleFlow(cork)}`);
    say(`    ${describeCodeRoom(cork)}`);
    say(`    ${describeRounds(cork)}`);
    describeUntranslatable(cork).forEach(line=>say(`    ${line}`));
    say(`    ${describeTinyFloats(cork)}`);
    say(`    ${describeX87(cork)}`);
    say(`    ${describeKnownCode(cork)}`);
    describeMetCode(cork).forEach(line=>say(`    ${line}`));
    cork.emitterChecked && say(`    both emitters: ${JSON.stringify(cork.emitterChecked)}`);
    describeRegionPace(cork).forEach(line=>say(`    ${line}`));
    // What the translated code holds, and what of it the engine stopped entering (`coldMs`).
    const mib = (/** @type {number} */ n)=>(n / 1048576).toFixed(1);
    say(`    held: ${cork.heldModules ?? 0} modules, ${mib(cork.heldBytes ?? 0)} MB of`
        + ` ${mib(cork.moduleBytes ?? 0)} MB made (${cork.adoptedBytes === undefined
            ? 'taken: not measured' : `${mib(cork.adoptedBytes)} MB of it taken from the store`})`
        + (cork.heldElsewhereBytes > 0 ? `, and ${mib(cork.heldElsewhereBytes)} MB that another`
            + ' executor runs too and counts' : '')
        + `; not entered for coldMs: ${cork.coldMs > 0
            ? `${cork.evictedCold} let go (${mib(cork.evictedColdBytes ?? 0)} MB)`
            : 'none let go (no coldMs)'}`
        // Modules of which little ran (`coldShare`): what ran of them gathered anew.
        + `; mostly cold: ${cork.thinned === undefined ? 'not measured' : `${cork.thinned.modules
        } let go (${mib(cork.thinned.bytes)} MB), ${cork.thinned.moved} regions of them gathered`
            + ` anew in ${cork.thinned.steps} modules, ${cork.thinned.letGo} not, at most ${
                mib(cork.thinned.most)} MB more held meanwhile`}`
        + `; brought back ${describeReturns(cork.returns)}; kept for other runtimes`
        + ` ${cork.sharedHeld ? `${cork.sharedHeld.held} modules, ${mib(cork.sharedHeld.bytes)} MB`
            // Run here too, so held above as well; taken by a runtime from the keeping.
            + ` (${mib(cork.sharedHeld.activeBytes ?? 0)} MB of it run here), taken`
            + ` ${cork.sharedModules ?? 0} times` : 'none'}`);
    if (cork.madeLog)
    {
        describeMade(cork.madeLog).forEach(line=>say(`    made, ${line}`));
        describeCauses(cork.entered ?? {}).forEach(line=>say(`    why held, ${line}`));
    }
    if (cork.entered)
    {
        // Of the held code, how long ago it was last entered (`enteredMs`), and what came back.
        const { windowMs, windows, bytes, regions, dead, returned, modules } = cork.entered;
        /** @param {Record<string, number>} of @param {(n: number) => string} as */
        const row = (of, as)=>Object.entries(of).map(([age, n])=>`${age}: ${as(n)}`).join(', ');
        say(`    entered, by windows of ${windowMs / 1000} s since (${windows} read): MB held`
            + ` ${row(bytes, mib)}, no region's any more ${mib(dead)};`
            + ` regions ${row(regions, String)}`);
        say(`    entries that came back, by windows idle: ${row(returned, String)}`);
        for (const one of modules)
        {
            say(`      ${mib(one.bytes)} MB, ${one.regions} regions of ${one.functions}`
                + ` functions: ${row(one.byAge, mib)}`);
        }
    }
    if (cork.overlap)
    {
        // Guest code the live regions hold more than once (`translated-once.js` in cork).
        const { regions, bytes, distinctBytes } = cork.overlap;
        say(`    overlap: ${regions} live regions hold ${bytes} bytes of guest code,`
            + ` ${distinctBytes} distinct (${(bytes / Math.max(1, distinctBytes)).toFixed(2)}x);`
            + ` ${cork.onceStops ?? 0} stops where another region held the code;`
            + ` ${cork.unrunStops ?? 0} where the code never ran;`
            + ` ${cork.formedHeld?.held ?? 0} of the ${cork.formedHeld?.blocks ?? 0} blocks`
            + ' formed first another region held already');
    }
    if (cork.copies)
    {
        // What brought each copy (`copyCauses`, `copies.js` in cork).
        const { bytes, distinct, copies, within } = cork.copies;
        const brought = Object.entries(copies).map(([why, one])=>
            `${why} ${one.bytes} (${one.blocks} blocks)`).join(', ');
        const starts = Object.entries(within).map(([why, n])=>`${why} ${n}`).join(', ');
        say(`    copies: ${bytes - distinct} of ${bytes} bytes, by what brought them: ${brought};`
            + ` regions that start inside another: ${starts}`);
    }
    if (cork.framesMapped !== undefined)
    {
        // Flat addressing (no frame-table read) holds until a host maps a frame elsewhere.
        const at = cork.framesMappedAt;
        say(`    addressing: ${cork.framesMapped ? 'frame table' : 'flat'}`
            + ` (${cork.mapSwitches ?? 0} switches${!at ? ''
                : at.frame === undefined ? ', the layout has a space: never flat'
                    : `, first at frame 0x${at.frame.toString(16)} after ${at.retired}`
                        + ' instructions'});`
            + (cork.noRunFor ? ` one run asked for and not had: ${cork.noRunFor};` : '')
            + (cork.runHomes ? ` ${describeRun(cork)};` : '')
            + (cork.stacksNamed ? ` ${cork.stacksNamed.apart} of ${cork.stacksNamed.all} thread`
                + ' stacks not in one row;' : '')
            + ` reads ${cork.readSwitches ? 'tested' : 'untested'};`
            + ` stores through esp ${cork.looseStacks ? 'untested' : 'tested'}${
                cork.stacksTestedFor ? `: ${cork.stacksTestedFor}` : ''}`);
    }
    if (cork.frameRuns)
    {
        say(`    ${describeFrames(cork.frameRuns, cork.frameBacking)}`);
    }
    if (cork.frameAudit)
    {
        say(`    ${describeFrameAudit(cork.frameAudit)}`);
    }
    if (cork.heldGuestBytes !== undefined)
    {
        // What a guest byte of the running regions costs in held wasm, and the functions
        // their batches keep for regions gone (cork's `heldWeight`).
        say(`    weight: ${cork.heldGuestBytes > 0
            ? `${((cork.heldBytes + (cork.heldElsewhereBytes ?? 0)) / cork.heldGuestBytes)
                .toFixed(1)} wasm bytes a guest byte`
            : 'no guest code held'} (${cork.heldGuestBytes} bytes of guest code held);`
            + ` functions of regions gone ${mib(cork.heldDeadBytes ?? 0)} MB of the held`
            + ' (by their share of their module)'
            + (cork.heldUncounted > 0 ? `, ${cork.heldUncounted} modules not counted` : ''));
    }
    if (cork.formedReach)
    {
        // The blocks regions were formed with that the interpreters had not jumped to,
        // and of them those that ran by the end (`blockProfile`, cork's `reachRows`).
        say('    formed with (region reach: blocks, guest bytes; not seen when formed:'
            + ' blocks, bytes, ran later; ran by the end):');
        if (cork.formedPast)
        {
            // Where the regions formed first begin: at a stop of code that never ran another
            // region made, elsewhere inside that region's span, or outside every such span.
            say('    formed first, by entry (regions, blocks, guest bytes): '
                + Object.entries(cork.formedPast).map(([where, one])=>
                    `${where} ${one.regions} ${one.blocks} ${one.bytes}`).join('; '));
        }
        for (const [name, row] of Object.entries(cork.formedReach)
            .sort((a, b)=>b[1].bytes - a[1].bytes))
        {
            say(`      ${name}: ${row.blocks} ${row.bytes}; ${row.unseen} ${row.unseenBytes}`
                + ` ${row.unseenRan}; ${row.ran}`);
        }
    }
    if (cork.stopRows)
    {
        // Where regions stopped at code that had not run yet, and how much of it ran after all.
        const runs = cork.stopRows.reduce((sum, row)=>sum + row[1], 0);
        const ran = cork.stopRows.filter(row=>row[1] > 0);
        let most = 0;
        const hot = ran.slice(0, 1 + ran.findIndex(row=>(most += row[1]) >= 0.9 * runs));
        /** @param {any[]} rows */
        const kinds = rows=>['loop', 'rejoins', 'ends'].map(kind=>
            `${kind} ${rows.filter(row=>row[4] === kind).length}`).join(', ');
        say(`    stops at code that had not run: ${cork.stopRows.length} addresses,`
            + ` ${cork.stopRows.filter(row=>row[3]).length} in the own function,`
            + ` ${kinds(cork.stopRows)}; ran later ${ran.length} (${kinds(ran)});`
            + ` 90 % of ${runs} runs in ${hot.length} (${kinds(hot)})`);
        for (const [at, times, regions, own, kind] of hot.slice(0, 20))
        {
            say(`      0x${at.toString(16)} ran ${times}, ${regions} regions,`
                + ` ${own ? 'own function' : 'elsewhere'}, ${kind}`);
        }
    }
    say(`    x87 precision: ${cork.wide ? 'wide' : 'rounding'}`
        + `, switched ${cork.precisionSwitches ?? 0} times`);
    if (cork.prediction)
    {
        // `callTargets`: the indirect calls whose samples came due, and what became of them.
        const p = cork.prediction;
        say(`    predicted calls: ${p.due} due, ${p.reforms} regions formed again, ${p.quiet ?? 0}`
            + ` calls quiet; left as they were: no share ${p.noShare}, held ${p.held}, reforms`
            + ` out ${p.reformsOut}, not formed ${p.notFormed}, no region ${p.noRegion}`);
    }
    say(`    volatile pages: ${cork.volatilePages ?? 0}`
        + `  invalidations: ${cork.invalidations ?? 0}`
        + `  dropped: ${cork.dropped ?? 0}`
        + `  queued: ${cork.queued ?? 0}`
        + `  barren: ${cork.barren ?? 0}`
        + `  queueDrops: ${cork.queueDrops ?? 0}`
        + `  forced steps: ${cork.forcedSteps ?? 0}`
        + ((cork.forcedAt ?? []).length > 0 ? ` (${cork.forcedAt.join(', ')})` : '')
        + `  cache: ${cork.cacheHits ?? 0} hit / ${cork.cacheMisses ?? 0} miss`
        + ` (no record ${cork.missNoRecord ?? 0}, another region ${cork.missChanged ?? 0},`
        + ` no module ${cork.missNoModule ?? 0}; ${cork.formedAsRecorded ?? 0} hits formed`
        + ` once as their records say, ${cork.hitsFormedAgain ?? 0} formed again so,`
        + ` ${cork.toStoredRegion ?? 0} blocks taken as the stored region`
        + ` holding them; ${cork.formingElsewhere ?? 0} left to another executor forming them)`
        + `  store batches: ${cork.lookedUpNow ?? 0} at once / ${cork.lookedUpLater ?? 0}`
        + ' a turn later');
    if (cork.store)
    {
        // The store's records, bodies of the run's cache: what it opened with and counted.
        const { opened: o, records, bytes, hits, misses, refused, unreadable, brokenBy }
            = cork.store;
        const mb = (/** @type {number} */ n)=>(n / 1048576).toFixed(0);
        say(`    store: ${records} records, ${mb(bytes)} MB; opened with ${o.records} records,`
            + ` ${o.warmed} raised ahead; ${hits} hits, ${misses} misses, ${refused} refused for`
            + ` room, ${unreadable} unreadable${brokenBy ? `, broken by ${brokenBy}` : ''};`
            + ` this run emitted ${mb(cork.moduleBytes ?? 0)} MB of modules`);
        const shared = cork.store.sharing;
        say(shared ? `    store sharing: ${shared.putAgain} keys put again,`
            + ` ${shared.missedInFlight} misses of a put on its way,`
            + ` ${shared.missedThenPut} keys missed then put,`
            + ` ${shared.missedNeverPut} missed and never put, of the run's first`
            + ` ${shared.keys} keys; ${shared.untraced} asks of others`
            : '    store sharing: not measured');
    }
    for (const checks of [cork.transferChecks, cork.belowBlock?.transferChecks])
    {
        if (checks)
        {
            say(`    transfer checks: ${JSON.stringify(checks.checked)}, `
                + `${checks.mismatches} mismatches`);
            for (const mismatch of checks.first)
            {
                say(`    transfer mismatch: ${JSON.stringify(mismatch)}`);
            }
        }
    }
    if (cork.staleRegions)
    {
        // --cork-config checkStale: translated code a write left standing.
        say(`    stale regions: ${cork.staleRegions.length} `
            + cork.staleRegions.slice(0, 20).join(' '));
    }
    // Under precise, a NaN hunt's first events, in the order they came (`#n`).
    const nan = [
        cork.nanFirst && [cork.nanFirst, `NaN made from ${cork.nanFirst.a} and ${cork.nanFirst.c}`],
        cork.stackFaultFirst && [cork.stackFaultFirst, `x87 stack fault in the region at`
            + ` ${cork.stackFaultFirst.region} (entered at top ${cork.stackFaultFirst.entryTop}),`
            + ` empty mask ${cork.stackFaultFirst.empty}, top ${cork.stackFaultFirst.top}`],
        cork.nanResultFirst && [cork.nanResultFirst, 'NaN result'],
        cork.nanLoadFirst && [cork.nanLoadFirst, `NaN loaded from ${cork.nanLoadFirst.from}`],
        cork.nanStoreFirst && [cork.nanStoreFirst, `NaN stored to ${cork.nanStoreFirst.to}`],
    ].filter(Boolean).sort((x, y)=>x[0].order - y[0].order);
    for (const [event, what] of nan)
    {
        say(`    first ${what}: #${event.order} at ${event.eip}, ${event.count} in all`);
    }
    if (cork.topBlocks?.length)
    {
        // The block profile's most executed blocks (--cork-config blockProfile).
        say(`    hottest blocks: ${cork.topBlocks.slice(0, 20).map((/** @type {any} */ b)=>
            `${b.address.toString(16)}x${b.count}${b.shared ? '*' : ''}`).join(' ')}`);
    }
    if (cork.mechanisms)
    {
        // How the profiled window's calls and returns went (cork's `Mechanism`).
        say(`    mechanisms: ${Object.entries(cork.mechanisms).filter(([, n])=>n > 0)
            .map(([name, n])=>`${name}=${n}`).join(' ')}`);
    }
    if (cork.transferTargets?.length)
    {
        // Where the shared transfer's hash probe went, the most often first:
        // the jumps between regions that no direct link took.
        say(`    transfer targets: ${cork.transferTargets.slice(0, 40).map((/** @type {number[]} */ [
            address, count])=>`${address.toString(16)}x${count}`).join(' ')}`);
    }
    if (cork.forms)
    {
        // What the hot code is made of: each form's executions and wasm bytes.
        const { forms } = cork;
        say(`    forms: ${forms.regions} regions holding ${(100 * forms.held).toFixed(0)}% of the`
            + ` executions, ${forms.perInstruction.toFixed(1)} wasm bytes an instruction`);
        for (const row of forms.forms.slice(0, 25))
        {
            const part = `${(100 * row.share).toFixed(1)}%`;
            say(`      ${row.form.padEnd(28)} ${String(row.executed).padStart(12)}`
                + ` ${row.perInstruction.toFixed(0).padStart(5)} B ${part}`);
        }
    }
    say(`    ${describeHeld(cork)}`);
    if (cork.stalls?.length)
    {
        // The engine thread's long holds (host ms): laid beside the audio
        // layer's staleAt, the stall a repeated sound sat through.
        say(`    stalls: ${cork.stalls.map((/** @type {any} */ s)=>`${s.what}@${s.at}+${s.ms}`).join(' ')}`);
    }
    describeStretches(cork).forEach(line=>say(`    ${line}`));
    if (cork.staleAt?.length)
    {
        say(`    repeated sound at: ${cork.staleAt.join(' ')}`);
    }
    if (cork.staleTrail?.length)
    {
        // kind:time:offset:bytes:play:write -- u an unlock, s a repeat.
        say(`    before the last repeat: ${cork.staleTrail.join(' ')}`);
    }
    const exits = cork.exits ?? {};
    say(`    exits: ${Object.entries(exits).map(([kind, count])=>`${kind}=${count}`).join(' ')}`
        + (cork.transfers ? `  transfers through the hash: ${cork.transfers}` : '')
        // Untranslated exits by what left (`untranslatedBy`): held ones land on translated
        // addresses; the switches say when reads and stores through esp began to be tested.
        + (cork.untranslatedBy ? `  untranslated by: ${Object.entries(cork.untranslatedBy)
            .filter(([, count])=>count > 0).map(([why, count])=>`${why}=${count}`).join(' ')}` : '')
        + `  reads tested: ${cork.readSwitches ?? 'not measured'}`
        + `  stack code: ${cork.stackCode ?? 'not measured'}`
        + `  held entries: ${cork.heldEntries ?? 'not measured'}`
        + `  regions without windows: ${cork.windowsOwn ?? 'not measured'}`
        + `  asking for closed pages: ${cork.framesClosed ?? 'not measured'}`
        // What code made for the space's one run left as it lies outside, and who gave the run up.
        + `  accesses past the run: ${cork.runMisses ?? 'not measured'}`
        + `  regions on the frame table for them: ${cork.tabled ?? 'not measured'}`);
    if (typeof cork.translateMs === 'number')
    {
        say(`    translate ms: ${cork.translateMs.toFixed(1)}`
            + ` (forming ${cork.formingMs?.toFixed(1)} lookup ${cork.lookupMs?.toFixed(1)}`
            + ` emit ${cork.emitMs?.toFixed(1)} encode ${cork.encodeMs?.toFixed(1)}`
            + ` store ${cork.storeMs?.toFixed(1)} instantiate ${cork.instantiateMs?.toFixed(1)}`
            + ` publish ${cork.publishMs?.toFixed(1)} worker ${cork.workerMs?.toFixed(1)})`);
        // The translation worker's own: all it was held for, by part.
        const ms = (/** @type {number | undefined} */ value)=>value?.toFixed(1) ?? 'not measured';
        say(`    worker busy ms: ${ms(cork.workerBusyMs)} (emit ${ms(cork.workerEmitMs)}`
            + ` encode ${ms(cork.workerEncodeMs)} pack ${ms(cork.workerPackMs)}), its modules`
            + ` compiled in ${ms(cork.compileMs)}, for ${cork.regions ?? 'not measured'} regions`);
    }
    const refused = Object.entries(cork.refused ?? {});
    if (refused.length > 0)
    {
        say(`    refused opcodes: ${refused.map(([opcode, count])=>`${opcode} x${count}`)
            .join(', ')}`);
        const why = Object.entries(cork.refusedWhy ?? {});
        if (why.length > 0)
        {
            say(`      ${why.map(([reason, count])=>`${reason} x${count}`).join('; ')}`);
        }
    }
    // Where the host's interpreter spent its instructions, by where it began.
    const from = cork.interpretedFrom ?? [];
    if (from.length > 0)
    {
        say(`    interpreted from:`);
        for (const { address, count, first, last } of from)
        {
            say(`      0x${(address >>> 0).toString(16).padStart(8, '0')}`
                + ` ${(count / 1e6).toFixed(2)} M  ${(first / 1000).toFixed(1)}-${(last / 1000).toFixed(1)} s`);
        }
    }
    const byTarget = cork.exitsByTarget ?? [];
    if (byTarget.length > 0)
    {
        say(`    untranslated exits by target:`);
        for (const { address, count, reason, first, last, way } of byTarget)
        {
            // From the first exit to the last seen (to a thousand exits): a loading
            // phase's wait for a translation, or one still paid in play.
            const when = first >= 0 ? `  ${(first / 1000).toFixed(1)}-${(last / 1000).toFixed(1)} s`
                : '';
            // With `timings`: where it waited for its translation (`way`).
            const steps = way ? `  way: ${Object.entries(way).map(([step, value])=>step === 'batch'
                ? `batch ${value}` : `${step} ${(value / 1000).toFixed(2)}`).join(', ')}` : '';
            say(`      0x${(address >>> 0).toString(16).padStart(8, '0')}`
                + ` x${count}  ${reason}${when}${steps}`);
        }
    }
}

/**
 * The whole run as text: what was asked, what answered, and where it stopped.
 *
 * @param {any} result
 * @param {any} context
 * @param {number} calls
 * @param {Record<string, { rva: number, name: string | null }[]>} [symbols]
 * @returns {string}
 */
function describe(result, context, calls, symbols){
    const lines = [];
    /** @param {string} text */
    const say = text=>lines.push(text);

    say(`${[context.title, context.version].filter(Boolean).join(' ')} -- ${context.entry}`);
    for (const line of result.stands ?? [])
    {
        say(`  ${line}`);
    }
    say(`  entry image: ${context.executableBytes} bytes`);
    say(`  mode: ${context.mode}`);
    for (const line of describeTogether(result.together))
    {
        say(`  ${line}`);
    }
    for (const line of describeNeed(result.executorNeed, result.executorRoom))
    {
        say(`  ${line}`);
    }
    for (const line of describeWakes(result.wakes,
        (result.executors?.remotes ?? []).map((/** @type {any} */ one)=>one.spent)))
    {
        say(`  ${line}`);
    }
    const executors = result.executors;
    for (const line of describeOpenings(executors?.opened ?? [], result.frameRecords ?? []))
    {
        say(`  ${line}`);
    }
    if (executors?.refused)
    {
        say(`  executors: REFUSED -- ${executors.refused}`);
    }
    else if (executors?.others > 0 || executors?.remotes?.length > 0)
    {
        say(`  executors: ${executors.others + 1}, ${executors.slices ?? 'not measured'} slices`
            + ` on the others, at most ${executors.mostAtOnce ?? 'not measured'} threads at once`);
        // Each executor's time and how fast it ran guest code in it: an executor the
        // system put on a slower core, or one that mostly waits on the process's
        // answers, shows here.
        /** @param {number} ms */
        const seconds = ms=>`${(ms / 1000).toFixed(1)} s`;
        /** @param {number} retired @param {number} ms */
        const rate = (retired, ms)=>(ms > 0 ? `${Math.round(retired / ms / 1000)} M/s` : 'not measured');
        const placement = executors.placement;
        if (placement)
        {
            say(`    placement: ${placement.way}`);
        }
        const own = executors.own;
        if (own)
        {
            say(`    e0: own slices ${seconds(own.hereMs)} (answers inside them included),`
                + ` answering ${seconds(own.answerMs)}, waiting ${seconds(own.waitMs)},`
                + ` between turns ${seconds(own.betweenMs)}; retired`
                + ` ${(own.hereRetired / 1e9).toFixed(1)} G, ${rate(own.hereRetired, own.hereMs)}`
                + ' in its slices');
        }
        const series = /** @type {any[]} */ (result.series ?? []);
        const half = series[Math.floor(series.length / 2)];
        say(`    ${describeTakenOff('the run', takenOff({ own, remotes: (executors.remotes ?? [])
            .map((/** @type {any} */ one)=>({ index: one.index,
                slicesMs: one.spent?.slicesMs ?? null,
                answerWaitMs: one.spent?.answerWaitMs ?? null })) }))}`);
        if (series.length > 2)
        {
            // Its load and its play are not one figure.
            say(`    ${describeTakenOff(`its last ${((series[series.length - 1].at - half.at)
                / 1000).toFixed(0)} s`, takenOff(series[series.length - 1].executors,
                half.executors))}`);
        }
        for (const one of executors.remotes ?? [])
        {
            const spent = one.spent;
            // What it said unasked: one at work for seconds answers no report.
            describeBrief(one).forEach(line=>say(`    ${line}`));
            if (!spent || one.retired === null)
            {
                say(`    e${one.index}: ${one.answer ?? 'not answered yet'}`);
                continue;
            }
            if (one.unanswered)
            {
                say(`    e${one.index}: its last report ${one.unanswered}; the one before,`
                    + ` ${seconds(one.answeredMsAgo)} old:`);
            }
            const computing = spent.slicesMs - spent.answerWaitMs;
            // Where this executor's interpreter spent its instructions (`timings`).
            const from = (one.interpretedFrom ?? []).slice(0, 12).map((/** @type {any} */ at)=>
                `0x${(at.address >>> 0).toString(16)} ${(at.count / 1e6).toFixed(2)} M`
                + ` ${(at.first / 1000).toFixed(1)}-${(at.last / 1000).toFixed(1)} s`);
            say(`    e${one.index}: slices ${seconds(spent.slicesMs)} of ${seconds(spent.wallMs)},`
                + ` answer waits ${seconds(spent.answerWaitMs)} (${spent.traps} traps), idle`
                + ` ${seconds(spent.idleMs)}; retired ${(one.retired / 1e9).toFixed(1)} G,`
                + ` ${rate(one.retired, computing)} computing`);
            // The answer waits by cause, and the translating its slices did themselves:
            // what is left of `computing` is the translated code and the interpreter.
            const translating = one.cork?.translateMs ?? null;
            say(`      waits: held pages ${spent.heldWaitMs === undefined ? 'not measured'
                : `${seconds(spent.heldWaitMs)} (${spent.held})`}, faults ${spent.faultWaitMs
                === undefined ? 'not measured' : seconds(spent.faultWaitMs)}; translating in its`
                + ` slices ${translating === null ? 'not measured' : seconds(translating)}`);
            if (from.length > 0)
            {
                say(`      interpreted from: ${from.join(', ')}`);
            }
            // Its own translator, as the process's below: the process's figures say
            // nothing of what another executor's runtime formed, took or left.
            if (one.cork)
            {
                describeCork(one.cork, (/** @type {string} */ line)=>say(`    ${line}`));
            }
            // Who woke whom: a notify is a lock every thread shares and a sleeping
            // side's wake tens of microseconds, so the share asleep is the cost.
            const theirs = spent.waits;
            const ours = one.said;
            say(`      wakes: e0 ended ${ours?.said ?? 'not measured'} turns here, woke the`
                + ` executor asleep ${ours?.woke ?? 'not measured'}; it ended`
                + ` ${theirs?.said ?? 'not measured'}, woke e0 asleep on the bell`
                + ` ${theirs?.wokeBell ?? 'not measured'}; its answer waits slept`
                + ` ${theirs?.slept ?? 'not measured'} of ${spent.traps + spent.faults}`);
            // What waited on the link at most, each side: sends it held for want of
            // room, and calls it waited on - what a bound on either would refuse.
            const most = (/** @type {any} */ side, /** @type {string} */ name)=>
                side?.[name] ?? 'not measured';
            say(`      link at most: unsent ${most(ours, 'unsentBytesPeak')} bytes here,`
                + ` ${most(theirs, 'unsentBytesPeak')} there; calls waiting`
                + ` ${most(ours, 'waitingPeak')} here, ${most(theirs, 'waitingPeak')} there`);
            const bounds = spent.answerBoundsUs;
            if (Array.isArray(spent.answerWaits) && Array.isArray(bounds))
            {
                // Each count is of the answers that took up to that bound: a look
                // that long before a sleep catches the counts up to it.
                say(`      answers by wait: ${bounds.map((bound, at)=>`<=${bound} us`
                    + ` ${spent.answerWaits[at]}`).join(', ')}, longer`
                    + ` ${spent.answerWaits[bounds.length]}`);
            }
            else
            {
                say('      answers by wait: not measured');
            }
        }
        // A module several executors run whole is counted by one of them (`heldElsewhereBytes`
        // at the others): the sums have it once.
        const corks = [result.cork, ...(executors.remotes ?? []).map((/** @type {any} */ one)=>
            one.cork)].filter(Boolean);
        say(`    ${describeStoresOnCode(result.cork, executors.remotes ?? [])}`);
        say(`    ${describeHeldTwice(corks)}`);
        describeMadeTwice(corks).forEach(line=>say(`    ${line}`));
        if (corks.every(cork=>cork.adoptedBytes !== undefined))
        {
            const sum = (/** @type {(cork: any) => number} */ of)=>(corks.reduce((total, cork)=>
                total + of(cork), 0) / 1048576).toFixed(1);
            say(`    held by the process: ${sum(cork=>cork.heldBytes - cork.adoptedBytes)} MB made`
                + ` by the executor holding it, and ${sum(cork=>cork.adoptedBytes)} MB taken from`
                + ` the store; ${sum(cork=>cork.heldElsewhereBytes ?? 0)} MB of it run by a second`
                + ' executor or more, counted once');
        }
        else
        {
            say('    held by the process: not measured');
        }
    }
    say(`  browser: ${result.browser ?? 'not recorded'}`);
    say(`  adapter: ${JSON.stringify(result.adapter)}`);
    say(`  ran for ${result.elapsedMs}ms, ${result.instructions} guest instructions`);
    say(`  ${describeMachine(result.machine ?? { readings: [], stolen: null })}`);
    say(`stopped: ${result.stopped ?? result.error ?? 'no answer'}`);
    if (result.teardown)
    {
        say(`!!! ITS TEARDOWN FAILED, the report is from before it: ${result.teardown} !!!`);
    }
    say(`  origin storage: ${typeof result.storage === 'object'
        ? `${(result.storage.usage / 1048576).toFixed(1)} MB used of a quota of ${
            (result.storage.quota / 1048576).toFixed(0)} MB` : result.storage ?? 'not measured'}`);
    if (result.answeredAfterMs !== undefined && result.elapsedMs !== undefined)
    {
        say(`  answered ${(result.answeredAfterMs / 1000).toFixed(1)} s after the start, the run`
            + ` ${(result.elapsedMs / 1000).toFixed(1)} s of it: the rest is setting up and the`
            + ' report, whose read-back of the last frame waits for the device to finish every'
            + ' frame queued before it');
    }
    if (result.stack && !result.ok)
    {
        // A failure before the program ran has only this to say where it came from.
        say(result.stack.replace(/^/gm, '    '));
    }
    say('');

    // What the engine did not do and what it did otherwise than Windows, at
    // the top: a program told no -- E_NOTIMPL, a stub, a refused shader --
    // takes another path silently, and the line saying so was a thousand
    // lines down or past the events' cap. Errors first, then the messages.
    /** @type {Map<string, number>} */
    const errors = new Map();
    /** @type {Map<string, number>} */
    const notes = new Map();
    for (const { kind, payload } of result.divergences ?? [])
    {
        const line = kind === 'unimplemented'
            ? `${payload.import}: not implemented, answered with nothing`
            : kind === 'divergence' || kind === 'loss' ? `${payload.api}: ${payload.detail}`
                : `${kind}: ${JSON.stringify(payload).slice(0, 300)}`;
        // A loss is something the program made that did not happen.
        const failed = kind === 'unimplemented' || kind === 'loss'
            || /E_NOTIMPL|refused|not implemented|not supported|error X\d/i.test(line);
        const into = failed ? errors : notes;
        into.set(line, (into.get(line) ?? 0) + 1);
    }
    for (const [title, entries] of [['errors -- what the engine did not do:', errors],
        ['messages -- what it did otherwise than Windows:', notes]])
    {
        if (/** @type {Map<string, number>} */ (entries).size > 0)
        {
            say(/** @type {string} */ (title));
            for (const [line, count] of /** @type {Map<string, number>} */ (entries))
            {
                say(`  ${count > 1 ? `${count}x ` : ''}${line}`);
            }
            say('');
        }
    }

    for (const peek of result.peeks ?? [])
    {
        say(`peek 0x${(peek.address >>> 0).toString(16)}: ${peek.bytes}`);
    }
    const unresolved = byLibrary(result.unresolved ?? []);
    if (unresolved.length === 0)
    {
        say('every import bound.');
    }
    else
    {
        const total = unresolved.reduce((sum, [, names])=>sum + names.length, 0);
        say(`${total} imports nothing claimed:`);
        for (const [dll, names] of unresolved)
        {
            say(`  ${dll}  (${names.length})`);
            say(`    ${[...new Set(names)].sort().join(', ')}`);
        }
    }
    say('');

    if ((result.missing ?? []).length > 0)
    {
        say('asked for by name at run time and not found:');
        for (const name of result.missing)
        {
            say(`  ${name}`);
        }
        say('');
    }


    if ((result.layout ?? []).length > 0)
    {
        say('  address space:');
        for (const entry of result.layout)
        {
            say(`    ${entry}`);
        }
    }
    for (const line of [...describeProcesses(result.processes, result.processesFailed),
        ...describeAccounts(result.accounts)])
    {
        say(`  ${line}`);
    }
    say(`  ${describeRunCache(result.runCache)}`);
    say(`  ${describeOnHomes(result.runCache)}`);
    say(`  ${describeBottle(result.runPlaces, result.runCache)}`);
    say(`  ${describeRunPlaces(result.runPlaces)}`);
    say(`  ${describeStanding(result.fileMappings?.roomWaits?.standing)}`);
    say(`  ${describeGuestHeld(result.guestHeld)}`);
    say(`  ${describePaging(result.layers, result.elapsedMs / 1000)}`);
    result.watchedLeft && say(`  ${describeWatchedLeft(result.watchedLeft)}`);
    say(`  ${describeStoreModules(result.storeModules)}`);
    say(`  machine memory: ${result.machineMemory ? JSON.stringify(result.machineMemory)
        : 'not measured'}`);
    say(`  ${describeFootprint(result.footprint ?? [])}`);
    say(`  ${describeTabMemory(result.tabMemory)}`);
    say(`  ${describeMappings(result.fileMappings)}`);
    for (const line of describeLinks(result))
    {
        say(`  ${line}`);
    }
    for (const line of describeBuffers(result.buffers))
    {
        say(`  ${line}`);
    }
    for (const layer of result.layers ?? [])
    {
        // A metric that is a structure prints as its own JSON rather than as
        // "[object Object]", which is what a nested one used to come out as --
        // a line that looks like a measurement and carries none. The page holds
        // have a line of their own, below.
        const metrics = Object.entries(layer.metrics ?? {})
            .filter(([name])=>!(layer.name === 'memory' && name === 'pageHolds'))
            .map(([name, value])=>`${name}=${
                value !== null && typeof value === 'object' ? JSON.stringify(value) : value}`)
            .join(' ');
        say(`  ${layer.name} [${layer.status}] ${metrics}`);
        const row = layer.metrics?.idleRow;
        if (row?.ms >= IDLE_ROW_MS)
        {
            say(`  !!! THE RUN LOOP WENT ROUND IDLE ${row.ms} ms on end, ${row.rounds} rounds:`
                + ' idleRow above says why (process/idle-rounds.js) !!!');
        }
    }
    // What the graphics worker's lends cost the program (memory/internal/page-holds.js):
    // stores that waited on a page a lend held, how long, and holds refused.
    const holds = (result.layers ?? []).find(layer=>layer.name === 'memory')?.metrics?.pageHolds;
    say(holds ? `  page holds: ${holds.waited} stores waited, ${holds.waitedMs.toFixed(1)} ms`
        + ` in all, ${holds.maxWaitMs.toFixed(1)} ms at most, ${holds.timedOut} past their limit,`
        + ` ${holds.refused} holds refused (${holds.refusedFor === undefined ? 'why: not measured'
            : holds.refusedFor || 'none'}), ${holds.untested === undefined ? 'not measured'
            : holds.untested} over pages whose stores test none, ${holds.copied
            ?? 'not measured'} short ones copied at once, ${holds.roomless
            ?? 'not measured'} held for no room to, ${holds.rewritten
            ?? 'not measured'} copied after a race (pages of ${holds.rewrittenBytes === undefined
            ? 'not measured' : (holds.rewrittenBytes / 1048576).toFixed(1)} MB),`
        + ` ${(holds.held / 1048576).toFixed(1)} MB held so far in ${holds.ranges
            ?? 'not measured'} ranges,`
        + ` ${holds.holds} ranges closed not looked at since; waits by what was lent: ${
            holds.waitedBy === undefined ? 'not measured' : holds.waitedBy || 'none'}`
        : '  page holds: not measured');
    say('');

    say(`  ${describePageFile(result.layers)}`);
    say(`  ${describeAway(result.layers)}`);
    if (result.cork)
    {
        describeCork({ ...result.cork, staleAt: result.staleAt, staleTrail: result.staleTrail },
            say);
        say('');
    }

    if (context.watchWrites || result.cork?.writeWatch)
    {
        for (const line of describeWriteWatch(result.cork?.writeWatch))
        {
            say('  ' + line);
        }
        say('');
    }

    const phases = result.phases;
    if (phases && phases.top.length > 0)
    {
        say(`  where the time went (self time, milliseconds):`);
        for (const row of phases.top)
        {
            say(`    ${row}`);
        }
        say('');
    }

    const graphics = result.graphics;
    if (graphics)
    {
        say(`  graphics: created=[${graphics.created.join(' ')}]`);
        const drawsLeft = Object.entries(graphics.openglDrawsLeft ?? {});
        if (drawsLeft.length > 0)
        {
            say(`    OpenGL draws the ring left to the host: ${drawsLeft.map(
                ([why, left])=>`${why}: ${left.calls} (${left.elements})`).join('; ')}`);
        }
        if (graphics.openglMs)
        {
            say(`    OpenGL host time, estimated: playing the ring ${graphics.openglMs.ring} ms,`
                + ` the calls ${graphics.openglMs.calls} ms`);
        }
        // A host call's time holds the guest's calls before it, which it played first: a cheap
        // call after many draws reads as a dear one.
        const { playedFor, hostMaps, rings } = graphics.direct3d10 ?? {};
        if (playedFor)
        {
            const dear = Object.entries(playedFor).sort((a, b)=>b[1].playedMs - a[1].playedMs);
            say('    Direct3D 10 and 11, in the time of a host call the calls before it, played on'
                + ` its way in: ${dear.slice(0, 12).map(([name, { calls: count, playedMs }])=>
                    `${name} ${count} ${playedMs} ms`).join(', ') || 'none'}`);
            say(`    maps the host made: ${Object.entries(hostMaps).sort((a, b)=>
                b[1].maps - a[1].maps).map(([kind, { maps, bytes }])=>
                `${kind} ${maps} of ${Math.round(bytes / maps)} bytes`).join(', ') || 'none'}`);
            say(`    their rings, and why a dynamic buffer's map left the guest: ${rings}`);
        }
        if (graphics.sentToWorker)
        {
            const { batches, bytes, ms, fences, fenceMs, unlent, openFlushes }
                = graphics.sentToWorker;
            say(`    to the graphics worker: ${batches} batches, ${bytes} bytes, posting them`
                + ` ${ms} ms; ${fences ?? 'not measured'} fences waited`
                + ` ${fenceMs === undefined ? 'not measured' : fenceMs.toFixed(0)} ms`
                + ` for ${unlent ?? 'not measured'} bytes that could not be lent,`
                + ` batches sent inside a call's record ${openFlushes ?? 'not measured'}`);
            say(`      fenced for: ${graphics.fencedForWorker ?? 'not measured'}`);
            say(`      the ring's walk: ${graphics.ringWalk ?? 'not measured'}`);
            say(`      the objects its records name: ${graphics.ringNames ?? 'not measured'}`);
            graphics.ringReads && say(`      rings the worker reads too: ${graphics.ringReads}`);
            graphics.ringCheck && say(`      and compared there: ${graphics.ringCheck}`);
            graphics.bufferRules && say(`      ${graphics.bufferRules}`);
            const ring = graphics.sentToWorker;
            say(`      ring: ${ring.waited ?? 'not measured'} waits,`
                + ` ${ring.waitedMs?.toFixed(1) ?? 'not measured'} ms, the longest`
                + ` ${ring.waitedMost?.toFixed(1) ?? 'not measured'};`
                + ` ${ring.waitedLong ?? 'not measured'} past a second`);
            // Each a task on the other thread: the batches there, these here.
            const back = graphics.receivedFromWorker;
            say(`      messages back: ${back ? Object.entries(back)
                .map(([type, count])=>`${type} ${count}`).join(', ') : 'not measured'}`);
            const read = graphics.readBackFromWorker;
            say(`      read back: ${read ? `${read.shared} bytes in place, ${read.sent} sent, their`
                + ` place asked for ${read.asked}, given and unused ${read.unused};`
                + ` locks given at once ${read.given}, touched after all ${read.touched}`
                : 'not measured'}`);
            const waits = graphics.waitsOnWorker;
            say(`      calls waited on: ${waits ? Object.entries(waits)
                .map(([name, one])=>`${name} ${one.count} (${one.ms} ms)`).join(', ') || 'none'
                : 'not measured'}`);
            if (graphics.shippedToWorker)
            {
                say(`      guest memory in them: ${Object.entries(graphics.shippedToWorker)
                    .map(([kind, count])=>`${kind} ${count}`).join(', ')}`);
            }
            const lent = graphics.lentToWorker;
            if (lent)
            {
                say(`      lends: ${lent.lent} made, ${lent.outstanding} out,`
                    + ` waits ${lent.waitedFor === undefined ? 'not measured'
                        : Object.entries(lent.waitedFor).map(([what, one])=>`for ${what}`
                            + ` ${one.count} (${one.ms} ms, at most ${one.msPeak} for a lend of`
                            + ` ${one.msPeakBytes} bytes)`).join(', ')},`
                    + ` ${lent.stashed} copied into the stash by a claim`
                    + ` (${lent.pieced ?? 'not measured'} in pieces,`
                    + ` ${lent.roomless ?? 'not measured'} that found no room);`
                    + ` not lent: Cellar refused ${lent.refused} (no slot`
                    + ` ${lent.noSlot ?? 'not measured'}, a frame that would not pin`
                    + ` ${lent.unpinned ?? 'not measured'}), not whole in the memory`
                    + ` ${lent.unplaced}, too long ${lent.tooLong ?? 'not measured'}`);
            }
            const long = lent?.longWaits;
            if (lent)
            {
                say(`      waits for room or an answer over 20 ms: ${long?.long
                    ?? 'not measured'}`);
            }
            for (const wait of [...long?.longest ?? []].sort((a, b)=>b.ms - a.ms).slice(0, 10))
            {
                const mb = (/** @type {any} */ size)=>(Number(size) / 2 ** 20).toFixed(1);
                const stash = Object.entries(wait.stash)
                    .sort((a, b)=>Number(b[1]) - Number(a[1]))
                    .map(([kind, held])=>`${kind} ${mb(held)}`).join(', ');
                say(`        ${wait.ms} ms for ${wait.for}${wait.bytes === 0 ? ''
                    : `, a copy of ${wait.bytes} bytes; the stash held ${mb(wait.stashed)} MB:`
                        + ` ${stash || 'nothing unread'}`}`);
                for (const one of wait.worker)
                {
                    say(`          ${String(one.ms).padStart(5)} ms  ${one.did}${one.short > 0
                        ? `, after ${one.short} under 1 ms` : ''}`);
                }
            }
            if (graphics.callsToWorker)
            {
                const heaviest = graphics.callsToWorker.split(' | ').slice(0, 8);
                say(`      by call: ${heaviest.join(' | ')}`);
            }
            for (const check of graphics.drawChecks ?? [])
            {
                say(`      draws checked (checkDraws): ${check.draws}, stale ${check.stale}`
                    + ` (${check.staleBytes} bytes), never sent ${check.unknownBytes} bytes`);
                for (const sample of check.samples)
                {
                    say(`        ${JSON.stringify(sample)}`);
                }
            }
        }
        const handoff = graphics.handoff;
        if (handoff)
        {
            // One frame at a time to the screen: the way there, its showing
            // and the answer back bound the frames shown a second.
            const mean = (/** @type {number} */ ms, /** @type {number} */ count)=>
                (count > 0 ? (ms / count).toFixed(2) : 'not measured');
            say(`    frames to the screen: ${handoff.frames},`
                + ` replaced unsent ${graphics.dropped ?? 0},`
                + ` waited there ${mean(handoff.waitedMs, handoff.frames)} ms, way here`
                + ` ${mean(handoff.thereMs, handoff.frames)} ms, answers back`
                + ` ${mean(handoff.back?.ms ?? 0, handoff.back?.count ?? 0)} ms,`
                + ` sent before their answer ${handoff.back?.early ?? 'not measured'}`);
        }
        const held = graphics.latency;
        if (held)
        {
            say(`    presents held for the worker's GPU: ${held.held} of ${held.frames},`
                + ` ${Math.round(held.heldMs)} ms (bound ${held.limit})`);
        }
        const shadow = graphics.shadow;
        if (shadow?.placed)
        {
            // Why Direct3D 8/9's guest routines and locks reached the host.
            const counts = (/** @type {Record<string, number> | undefined} */ table)=>Object
                .entries(table ?? {}).filter(([, count])=>count > 0)
                .map(([why, count])=>`${why} ${count}`).join(', ') || 'none';
            say(`    guest block: commands ${shadow.commandCalls}, buffer locks in the guest`
                + ` ${shadow.lockCalls}, host waits for a routine ${shadow.heldWaits}`
                + ` (${shadow.heldWaitMs} ms, ${shadow.heldBroken} broken)`);
            say(`      routines left for the host: ${counts(shadow.left)}`);
            say(`      host buffer locks: ${counts(shadow.hostLocks)}`);
            say(`      host level locks: ${counts(shadow.hostLevelLocks)}`);
            say(`        by level: ${counts(shadow.hostLevelKinds)}`);
            say('      UpdateTexture in the ring and by the host, and those a texture let go of or'
                + ` locked had played early: ${counts(shadow.updates)}`);
        }
        if (graphics.compressedTextures && !(options.digestTexels || options.keepImages.length > 0))
        {
            say('    uploads digested: not asked for (--digest-texels)');
        }
        else if (graphics.compressedTextures)
        {
            // count:bytes:hash of every compressed block the program handed
            // over: two runs of a deterministic load that differ here were
            // given different data by the program itself.
            say(`    compressed textures handed over: ${graphics.compressedTextures}`);
        }
        if (!options.digestTexels && options.keepImages.length === 0)
        {
            // Said above.
        }
        else if (graphics.playedTextures?.notAnswered)
        {
            say(`    textures the graphics worker read: ${graphics.playedTextures.notAnswered}`);
        }
        else if (graphics.playedTextures)
        {
            // The same as the graphics worker read them: a digest that differs is texels
            // that changed between the call and the worker's read.
            const played = graphics.playedTextures;
            say(`    compressed textures the graphics worker read: ${played.compressed}`
                + (played.compressed === graphics.compressedTextures ? ' (the same)'
                    : ' (DIFFERENT from what was handed over)'));
            say(`    uncompressed images the graphics worker read: ${played.images.length}`);
            // The uploads whose bytes differ, the first few: level, size, where read.
            for (const [kind, handed, read] of [
                ['compressed uploads', graphics.compressedList, played.compressedList],
                ['uncompressed images', graphics.pixelList, played.pixelList]])
            {
                const mine = handed ?? [];
                const differ = (read ?? []).map((one, k)=>[k, mine[k], one])
                    .filter(([, given, taken])=>given !== taken);
                say(`    ${kind} that differ: ${differ.length} of ${mine.length}`
                    + (differ.length > 0 ? `, first: ${differ.slice(0, 8)
                        .map(([k, given, taken])=>`#${k} ${given} -> ${taken}`).join('; ')}`
                        : ''));
            }
        }
        if (graphics.uploads)
        {
            say(`    texture uploads=${graphics.uploads.textures}`
                + ` staged=${graphics.uploads.staged} bytes=${graphics.uploads.bytes}`);
        }
        // What the graphics worker's device holds at the end, by label: a
        // run that made and let go of several devices should hold one's.
        const gpuHeld = graphics.gpuMemory;
        if (gpuHeld?.names)
        {
            say(`    GPU holds: buffers ${gpuHeld.buffers.count} (${gpuHeld.buffers.bytes} bytes),`
                + ` textures ${gpuHeld.textures.count} (${gpuHeld.textures.bytes} bytes);`
                + ` by name ${gpuHeld.names}`);
        }
        else if (gpuHeld)
        {
            const mb = (/** @type {number} */ bytes)=>(bytes / 2 ** 20).toFixed(1);
            say(`    GPU holds: buffers ${gpuHeld.buffers.count} (${mb(gpuHeld.buffers.bytes)} MB),`
                + ` textures ${gpuHeld.textures.count} (${mb(gpuHeld.textures.bytes)} MB);`
                + ` made ${gpuHeld.made.buffers} buffers, ${gpuHeld.made.textures} textures;`
                + ` dropped without destroy: ${JSON.stringify(gpuHeld.droppedWithoutDestroy)}`);
            say(`      heaviest buffer kinds: ${gpuHeld.heaviestBufferKinds.join(', ') || 'none'}`);
            const kinds = gpuHeld.heaviestTextureKinds.join(', ') || 'none';
            say(`      heaviest texture kinds: ${kinds}`);
            // The browser's graphics process holds its half of each until the collector comes.
            say(`      with no destroy(), alive of made: ${gpuHeld.byCollector
                ? Object.entries(gpuHeld.byCollector).map(([kind, one])=>
                    `${kind} ${one.alive} of ${one.made}`).join(', ') : 'not measured'}`);
            // Those that waited say how many a load asked for in one go.
            say(`      shader modules: ${gpuHeld.shaders ? `${gpuHeld.shaders.builds} made,`
                + ` ${gpuHeld.shaders.reused} asked for again, at most`
                + ` ${gpuHeld.shaders.waitedMost} waiting their turn` : 'not measured'}`);
            // A held count that only grows is groups kept over objects the program let go of.
            const groups = gpuHeld.bindGroups;
            say(groups ? `      bind groups: made ${groups.created}, found again ${groups.reused},`
                + ` held ${groups.held}, let go ${groups.letGo} in ${groups.generations}`
                + ` generations; misses by what they met first: ${Object.entries(
                    groups.missedFor).map(([kind, count])=>`${kind} ${count}`).join(', ')
                    || 'none'}` : '      bind groups: not measured');
            // A load shows no frame: its texels are memory until the GPU has taken them.
            const under = gpuHeld.uploadsUnderWay;
            say(under ? `      texture uploads under way: at most ${mb(under.mostFlying)} MB`
                + ` submitted and not done, ${mb(under.mostLoose)} MB with no submit between;`
                + ` ${under.submits} submits of their own, ${under.waits} waits for the GPU;`
                + ` staging buffers at most ${mb(gpuHeld.holders?.staging?.peakBytes ?? NaN)} MB`
                : '      texture uploads under way: not measured');
            // Each through a view leaves it for the collector.
            const copies = gpuHeld.copies;
            say(copies ? `      copies past 64 bytes: ${copies.within} within the run's memory,`
                + ` ${copies.worded} by words, ${copies.viewed} through a view, ${copies.long}`
                + ` of them longer than 32 KB, ${copies.longKb} KB` : '      copies: not measured');
        }
        // How often a present waited for the device, and how far behind the
        // device ever was: a run on a slow adapter goes at the device's pace.
        const latency = graphics.presenter?.latency;
        if (latency?.frames > 0)
        {
            say(`    frames in flight: bound ${latency.limit || 'none'}; ${latency.held} of`
                + ` ${latency.frames} presents waited for the device,`
                + ` ${(latency.heldMs / 1000).toFixed(1)} s in all;`
                + ` at most ${latency.peak} unfinished`);
        }
        const device = graphics.device;
        if (device)
        {
            say(`    frames=${device.frames} draws=${device.draws} clears=${device.clears}`);
            // A frame that draws a state for the first time in the run waits for
            // its pipeline's shaders to be compiled: a hitch a warm translation
            // store does not take away.
            const waits = device.pipelineWaits;
            say(`    frames waiting for pipelines being built: ${waits
                ? `${waits.frames}, ${waits.ms} ms in all, the longest ${waits.worst} ms`
                : 'not measured'}; pipelines built: fixed-function`
                + ` ${device.fixedPipelines?.built ?? 'not measured'}, shader programs`
                + ` ${device.programs?.built ?? 'not measured'}`);
            // Whether a shader's text could be compiled as the program makes the shader.
            for (const [kind, use] of Object.entries(device.shaderUse ?? {}))
            {
                say(`      ${kind} shaders: ${device.shadersMade?.[kind] ?? 'not measured'} made,`
                    + ` ${use.drawn} drawn with, in ${use.texts} texts, at most ${use.most} of one;`
                    + ` first drawn ${use.leadMs === null ? 'not measured'
                        : `${Math.round(use.leadMs)} ms`} after its making in the middle,`
                    + ` ${use.within100} within 100 ms; ${use.firstKinds} kinds of first text`);
                for (const [tag, count] of use.first)
                {
                    say(`        ${count} first as ${tag}`);
                }
            }
            const verified = device.verifyDynamic;
            if (verified)
            {
                say(`    dynamic draws verified: draws=${verified.draws} ranges=${verified.ranges}`
                    + ` bytes=${verified.bytes} copy-stale=${verified.copyStale}`
                    + ` gpu-checked=${verified.gpuChecked} gpu-stale=${verified.gpuStale}`
                    + ` gpu-unknown=${verified.gpuUnknown} gpu-skipped=${verified.gpuSkipped}`
                    + ` reads pending=${verified.readsPending} failed=${verified.readsFailed}`
                    + ` beyond-declared=${verified.beyond}`
                    + ` by size ${JSON.stringify(verified.staleBySize)}`);
                const moves = (verified.lastMoves ?? []).slice(-8)
                    .map((/** @type {any} */ move)=>`${move.size}@${move.base}[${move.storage}]`
                        + ` ${move.frame}:${move.draw}`);
                say(`      last moves: ${moves.join(', ')}`);
                for (const [name, list] of [['copy', verified.copySamples],
                    ['gpu', verified.gpuSamples], ['beyond', verified.beyondSamples]])
                {
                    for (const sample of list ?? [])
                    {
                        say(`      ${name}: ${JSON.stringify(sample)}`);
                    }
                }
            }
            const skipped = Object.entries(device.skipped ?? {})
                .filter(([, count])=>count > 0)
                .map(([name, count])=>`${name}=${count}`).join(' ');
            if (skipped)
            {
                say(`    skipped: ${skipped}`);
            }
            const cascade = device.cascade;
            if (cascade && (cascade.noTexture > 0 || cascade.noCoordSet > 0))
            {
                // A draw whose stage cascade stopped early is a draw that ran
                // untextured and said nothing. It is the shape of "a texture
                // disappeared", so a run names it rather than leaving it to a
                // screenshot.
                say(`    cascade cut: no-texture=${cascade.noTexture}`
                    + ` no-coord-set=${cascade.noCoordSet}`);
                for (const line of cascade.truncations)
                {
                    say(`      ${line}`);
                }
            }
            // Frame by frame, the frames that were not like the others: a
            // picture wrong for one frame in fifty is invisible in a total.
            /** @type {any[]} */
            const recent = device.recentFrames ?? [];
            if (recent.length > 0)
            {
                /** @param {(frame: any) => number} of */
                const usual = of=>{
                    /** @type {Map<number, number>} */
                    const seen = new Map();
                    for (const frame of recent)
                    {
                        seen.set(of(frame), (seen.get(of(frame)) ?? 0) + 1);
                    }
                    return [...seen].sort((left, right)=>right[1] - left[1])[0][0];
                };
                const usualTextures = usual(frame=>frame.textures);
                const usualDraws = usual(frame=>frame.draws);
                const odd = recent.filter(frame=>frame.placeholder > 0 || frame.truncated > 0
                    || frame.textures !== usualTextures
                    || Math.abs(frame.draws - usualDraws) > usualDraws / 5);
                say(`    recent frames: ${recent.length}, usually ${usualDraws} draws with`
                    + ` ${usualTextures} textures; ${odd.length} not like that`);
                for (const frame of odd.slice(0, 16))
                {
                    say(`      frame ${frame.index}: ${frame.draws} draws,`
                        + ` ${frame.textures} textures, ${frame.placeholder} placeholder,`
                        + ` ${frame.truncated} cut, ${frame.uploads} uploaded`);
                }
                // The fog each frame's draws ran under, as settings with a
                // draw count each. A frame whose sky ran under its ground's
                // fog is one where a count moved between settings, and that
                // shows here and nowhere else.
                /** @type {Map<string, number>} */
                const fogs = new Map();
                for (const frame of recent)
                {
                    const key = frame.fogs ?? '';
                    fogs.set(key, (fogs.get(key) ?? 0) + 1);
                }
                for (const [key, count] of [...fogs].sort((left, right)=>right[1] - left[1]))
                {
                    say(`      fog on ${count} frames: ${key === '' ? 'none' : key}`);
                }
            }
            const lighting = device.lighting;
            if (lighting)
            {
                say(`    lighting: lit=${lighting.lit} unlit=${lighting.unlit}`
                    + ` no-normal=${lighting.noNormal} pre-transformed=${lighting.preTransformed}`);
                say(`    lights: most=${lighting.mostLights}`
                    + ` types=[${lighting.types.join(' ')}]`
                    + ` ambient=[${lighting.ambients.join(' ')}]`);
                for (const value of lighting.lightValues ?? [])
                {
                    say(`      light    ${value}`);
                }
                for (const value of lighting.materials ?? [])
                {
                    say(`      material ${value}`);
                }
                for (const value of lighting.worlds ?? [])
                {
                    say(`      world    ${value}`);
                }
                const withFog = lighting.fog;
                if (withFog && (withFog.transformed > 0 || withFog.preTransformed > 0))
                {
                    say(`    fog: modes=[${withFog.modes.join(' ')}]`
                        + ` transformed=${withFog.transformed}`
                        + ` pre-transformed=${withFog.preTransformed}`);
                    for (const value of withFog.settings ?? [])
                    {
                        say(`      fog      ${value}`);
                    }
                    for (const value of withFog.depths ?? [])
                    {
                        say(`      fogged   ${value}`);
                    }
                    for (const value of withFog.screenSpace ?? [])
                    {
                        say(`      screen   ${value}`);
                    }
                }
            }
            for (const failure of (device.failures ?? []).slice(0, 8))
            {
                say(`    failed: ${failure}`);
            }
        }
        say('');
    }

    say(`  threads: ${JSON.stringify(result.threads?.byState ?? {})}`);
    for (const waiting of result.threads?.waiting ?? [])
    {
        say(`    blocked  ${waiting}`);
    }
    say('');

    const sequence = result.bridge?.sequence ?? [];
    if (sequence.length > 0)
    {
        say('  in order:');
        for (let at = 0; at < sequence.length; at += 6)
        {
            say(`    ${sequence.slice(at, at + 6).join('  ')}`);
        }
        say('');
    }

    say('  the last calls, with arguments:');
    for (const call of (result.bridge?.recent ?? []).slice(-calls))
    {
        say(`    ${formatCall(call)}`);
    }
    say('');

    if ((result.bridge?.hot ?? []).length > 0)
    {
        say('  what it was calling, most recent first:');
        for (const [name, count] of result.bridge.hot)
        {
            say(`    ${String(count).padStart(5)}  ${name}`);
        }
        say('');
    }

    for (const line of describeAwaitedAnswers(result.bridge?.awaitedAnswers))
    {
        say(`  ${line}`);
    }
    for (const line of describeHanded((result.layers ?? [])
        .find((/** @type {any} */ layer)=>layer.name === 'win32')?.metrics))
    {
        say(`  ${line}`);
    }
    if ((result.bridge?.byFunction ?? []).length > 0)
    {
        say('  host functions since the start, by host time (name, calls, ms):');
        for (const line of result.bridge.byFunction)
        {
            say(`    ${line}`);
        }
        say('');
    }

    if ((result.bridge?.hooks ?? []).length > 0)
    {
        say('  sidecar hooks:');
        for (const hook of result.bridge.hooks)
        {
            const perCall = hook.calls > 0 ? (hook.ms * 1000) / hook.calls : 0;
            say(`    ${hook.name}  calls=${hook.calls} handled=${hook.handled} `
                + `fellThrough=${hook.fellThrough} mismatches=${hook.mismatches} `
                + `ms=${hook.ms.toFixed(2)} µs/call=${perCall.toFixed(2)}`);
        }
        say(`    kernelGlCalls=${result.bridge.kernelGlCalls ?? 0}`);
        say('');
    }

    const samples = result.samples;
    if (samples?.top?.length > 0)
    {
        const overflow = samples.overflow > 0 ? `, ${samples.overflow} buckets overflowed` : '';
        say(`  guest code, since boot (${samples.slices} slices${overflow}):`);
        const total = samples.top.reduce((sum, row)=>sum + row.instructions, 0);
        for (const row of samples.top.slice(0, 16))
        {
            const share = total > 0 ? (100 * row.instructions / total).toFixed(1) : '0.0';
            say(`    ${share.padStart(5)}%  ${(row.instructions / 1e6).toFixed(2)}M instr`
                + `  ${symbolName(row.at, symbols)}`);
        }
        say('');
    }

    const seconds = result.seconds ?? [];
    const opening = openingOf(seconds, result.openedLine ?? null);
    say(`  frames presented: ${result.presents ?? 0}, shown ${result.framesShown ?? 'not said'}`);
    say(`  ${describeOpening(seconds, opening)}`);
    say(`  ${describeTimer(seconds.map((/** @type {any} */ { at })=>at), 1000)}`);
    if ((result.inputs ?? []).length > 0)
    {
        // What the route sent and on which present, so a click that did not
        // land can be told from one that was never sent.
        say(`  input sent: ${result.inputs.map((/** @type {any} */ one)=>`#${one.present} ${
            one.kind === 'pointerMove' ? `move ${one.x},${one.y} by ${one.dx},${one.dy}`
                : one.kind === 'pointerButton' ? `${one.button} ${one.down ? 'down' : 'up'}`
                    : `${one.kind} ${one.code ?? one.text ?? ''}${one.down === false ? ' up' : ''}`
        }`).join('; ')}`);
    }
    // How the page read the sound: the shared table a worklet reads, or the ring.
    say(`  sound drained through: ${result.drain ?? '?'}`);
    say(`  ${describeSoundTaken((result.layers ?? [])
        .find(layer=>layer.name === 'audio')?.metrics)}`);
    if (result.steady)
    {
        const steady = result.steady;
        say(`  steady, ${steady.frames} frames after the load, over the last 240:`
            + ` frame ${steady.averageFrameMs.toFixed(1)} ms,`
            + ` guest ${steady.averageGuestMs.toFixed(1)} ms,`
            + ` host ${steady.averageHostMs.toFixed(1)} ms`);
        if (steady.cork)
        {
            const exits = Object.entries(steady.cork.exits)
                .filter(([, count])=>count > 0)
                .map(([kind, count])=>`${kind} ${Math.round(count)}`).join(', ');
            say(`    a frame: ${(steady.cork.retired / 1e6).toFixed(1)} M instructions,`
                + (steady.cork.transfers === undefined ? ' transfers not counted'
                    : ` ${Math.round(steady.cork.transfers)} transfers through the hash`)
                + `, exits to the host: ${exits}`);
        }
    }
    // Every frame the profiler recorded, each drop told why (frame-drops.js).
    // Those of the play alone where the load is told from it.
    for (const line of describeLongCalls(result.bridge?.longCalls,
        opening === null ? null : (result.began ?? 0) + opening.at))
    {
        say(`  ${line}`);
    }
    const evenly = frameDrops((result.frameRecords ?? []).filter((/** @type {any} */ frame)=>
        !opening || frame.startedAt - (result.began ?? 0) >= opening.at));
    if (evenly.frames > 0)
    {
        say(`  how evenly ${evenly.frames} frames came${opening ? ' once it played' : ''}: ${
            opening ? `${evenly.fps.toFixed(1)} fps on average`
                : 'no average, the load is not told from the play'},`
            + ` 1% low ${evenly.low1.toFixed(1)}, 0.1% low ${evenly.low01.toFixed(1)};`
            + ` median ${evenly.medianMs.toFixed(1)} ms,`
            + ` worst ${evenly.worstMs.map(ms=>ms.toFixed(0)).join(' ')} ms`);
        say(`  ${evenly.drops.length} drop(s) (past 2x the median and 16.7 ms), by what grew`
            + ` (GPU time ${evenly.gpu}, GC ${evenly.gc}):`);
        for (const [cause, count] of Object.entries(evenly.byCause)
            .sort((one, two)=>two[1] - one[1]))
        {
            say(`    ${String(count).padStart(5)}  ${cause}`);
        }
    }
    else
    {
        say('  how evenly the frames came: not measured (the profiler recorded no frame)');
    }
    const series = /** @type {any[]} */ (result.series ?? []);
    if (series.length > 1)
    {
        say('  frame series (a row per window of presents; per frame, and per draw where it'
            + ' divides):');
        say('      s   frames  frame ms  host ms  guest ms  draws  calls  host us/draw'
            + '  guest us/draw  calls/draw  upload KB  heap MB  M instr');
        for (let i = 1; i < series.length; i++)
        {
            const row = series[i];
            const before = series[i - 1];
            const frames = row.frames > 0 ? row.frames : 1;
            const draws = (row.draws - before.draws) / frames;
            const crossings = (row.calls - before.calls) / frames;
            /** @param {number} ms */
            const perDraw = ms=>(draws > 0 ? (ms * 1000 / draws).toFixed(1) : '-');
            say(`  ${(row.at / 1000).toFixed(0).padStart(5)}  ${String(row.frames).padStart(7)}`
                + `  ${row.frameMs.toFixed(1).padStart(8)}  ${row.hostMs.toFixed(1).padStart(7)}`
                + `  ${row.guestMs.toFixed(1).padStart(8)}  ${draws.toFixed(0).padStart(5)}`
                + `  ${crossings.toFixed(0).padStart(5)}  ${perDraw(row.hostMs).padStart(12)}`
                + `  ${perDraw(row.guestMs).padStart(13)}`
                + `  ${(draws > 0 ? crossings / draws : 0).toFixed(1).padStart(10)}`
                + `  ${((row.uploadBytes - before.uploadBytes) / frames / 1024).toFixed(0)
                    .padStart(9)}  ${row.heapMb.toFixed(0).padStart(7)}`
                + `  ${row.instructions === null || before.instructions === null ? 'n/a'
                    : ((row.instructions - before.instructions) / frames / 1e6).toFixed(1)
                        .padStart(7)}`);
        }
        // The last window's frame by thread and by host function: what a level
        // costs a frame, where the totals since the start are mostly its load.
        const row = series[series.length - 1];
        const before = series[series.length - 2];
        if (row.byThread && before.byThread)
        {
            const frames = row.frames > 0 ? row.frames : 1;
            /** @param {Record<string, number[]>} now @param {Record<string, number[]>} then @param {number} at */
            const deltas = (now, then, at)=>Object.entries(now)
                .map(([name, values])=>[name, (values[at] - (then[name]?.[at] ?? 0)) / frames])
                .filter(([, value])=>Number(value) > 0)
                .sort((left, right)=>Number(right[1]) - Number(left[1]));
            const threads = deltas(row.byThread, before.byThread, 0).slice(0, 6)
                .map(([name, count])=>`${name} ${(Number(count) / 1e6).toFixed(2)}`);
            say(`  a frame from ${(before.at / 1000).toFixed(0)} s to ${(row.at / 1000).toFixed(0)} s`
                + `, M instructions by thread: ${threads.join(', ')}`);
            const heaviest = deltas(row.byFunction, before.byFunction, 1).slice(0, 12)
                .map(([name, ms])=>`${name} ${((row.byFunction[name][0]
                    - (before.byFunction[name]?.[0] ?? 0)) / frames).toFixed(1)} calls ${
                    Number(ms).toFixed(2)} ms`);
            // The bridge names the 80 functions heaviest since the start: one
            // light over the run and heavy in the window can be missing here.
            say(`  its host calls by host ms: ${heaviest.join('; ')}`);
        }
        if (row.threadTimes && before.threadTimes)
        {
            say(`  ${threadWindow(before, row).join('\n  ')}`);
        }
    }
    // The gaps between presents are the shape a stutter has, and the page's
    // long tasks say whether the thread the person's browser lives on was held.
    const gaps = [...result.presentGaps ?? []].sort((left, right)=>left - right);
    if (gaps.length > 0)
    {
        const at = (/** @type {number} */ share)=>gaps[Math.min(gaps.length - 1,
            Math.floor(gaps.length * share))].toFixed(1);
        say(`  present gap ms: median ${at(0.5)}, p90 ${at(0.9)}, max ${at(1)}`);
        // In order as well: a run that starts smooth and slows down, or one
        // that stutters every few seconds, has a shape the quantiles hide.
        const inOrder = /** @type {number[]} */ (result.presentGaps ?? []);
        const bucket = Math.max(1, Math.ceil(inOrder.length / 24));
        /** @type {string[]} */
        const shape = [];
        for (let from = 0; from < inOrder.length; from += bucket)
        {
            const slice = inOrder.slice(from, from + bucket);
            shape.push((slice.reduce((sum, gap)=>sum + gap, 0) / slice.length).toFixed(0));
        }
        say(`  present gap ms in order (${bucket} presents a bucket): ${shape.join(' ')}`);
    }
    if (result.longTasks)
    {
        say(`  page long tasks: ${result.longTasks.count}, `
            + `${result.longTasks.totalMs.toFixed(0)}ms total, `
            + `${result.longTasks.maxMs.toFixed(0)}ms longest`);
    }
    if (result.frame)
    {
        say(`  frame: ${JSON.stringify(result.frame)}`);
        say(`  colours: ${JSON.stringify(result.colours)}`);
        say(`  opacity: ${JSON.stringify(result.opacity)}`);
    }
    if (result.frameError)
    {
        say(`  frame: not read back -- ${result.frameError}`);
    }
    say('');

    for (const failure of (result.failures ?? []).slice(0, 3))
    {
        say(`  reason: ${failure.reason}${failure.message ? ` -- ${failure.message}` : ''}`);
        if (failure.stack)
        {
            say(failure.stack);
        }
        if (failure.trace)
        {
            say(failure.trace);
        }
        say('');
    }
    if (result.trace)
    {
        say('  the trace the run stopped with:');
        say(result.trace);
        say('');
    }

    for (const line of result.output ?? [])
    {
        say(`  [guest] ${line.trimEnd()}`);
    }
    for (const line of result.events ?? [])
    {
        say(`  ${line}`);
    }
    for (const hook of result.hookLog ?? [])
    {
        say(`  [hook-log] ${JSON.stringify(hook)}`);
    }
    for (const line of result.errors ?? [])
    {
        say(`  [page] ${line}`);
    }

    if (result.heapSnapshots)
    {
        say('engine heap snapshots (read with tools/read/heap-held.mjs):');
        for (const line of result.heapSnapshots)
        {
            say(`  ${line}`);
        }
    }
    if (result.gpuTrace)
    {
        say('');
        say(`the browser's GPU process from ${result.gpuTrace.span.join(' to ')} s:`);
        for (const line of result.gpuTrace.lines)
        {
            say(`  ${line}`);
        }
    }
    if (result.tab)
    {
        say('');
        say(`the tab at ${result.tab.at} s, in MB of 2^20 bytes:`);
        for (const line of result.tab.lines)
        {
            say(`  ${line}`);
        }
    }
    const dumps = result.memoryDumps ?? [];
    const spoiled = dumps.length > 0 ? describeSpoiled(context.instruments) : null;
    if (spoiled)
    {
        say('');
        say(spoiled);
    }
    for (const { at, dump } of dumps)
    {
        say('');
        say(`memory of every browser process at ${at} s, by allocator:`);
        for (const line of typeof dump === 'string' ? [dump] : memoryLines(dump))
        {
            say(`  ${line}`);
        }
    }
    const last = dumps.at(-1);
    for (const { at, dump } of dumps.slice(0, -1))
    {
        if (last && typeof dump !== 'string' && typeof last.dump !== 'string')
        {
            say('');
            say(`memory from ${at} s to ${last.at} s:`);
            for (const line of diffLines(dump, last.dump))
            {
                say(`  ${line}`);
            }
        }
    }

    if (result.nativeHeap)
    {
        say('');
        say('native heap of the page\'s renderer, live, by the code that holds it:');
        for (const line of typeof result.nativeHeap === 'string' ? [result.nativeHeap]
            : result.nativeHeap)
        {
            say(`  ${line}`);
        }
    }

    for (const one of result.heapWalk ?? [])
    {
        if (one.unavailable)
        {
            say(`  heap walk ${one.worker} unavailable: ${one.unavailable}`);
            continue;
        }
        say(`  heap walk ${one.worker}: ${one.count} live ArrayBuffers, ${one.bytes} bytes,`
            + ` backing storage before/after ${one.before ?? '?'} / ${one.after ?? '?'}`);
        for (const row of one.largest)
        {
            say(`    ${row.count} x ${row.size} bytes  ${row.site}`);
        }
    }
    for (const { at, looked } of result.wasmModules ?? [])
    {
        say('');
        say(`  at ${at} s:`);
        for (const line of typeof looked === 'string'
            ? [`wasm modules by thread: not measured (${looked})`] : describeModules(looked))
        {
            say(`  ${line}`);
        }
        // Whose modules they were: a run of the JavaScript emitter answers nothing of the Rust.
        const emitted = describeEmitters(result.accounts?.sum);
        (emitted.length > 0 ? emitted : ['emitted by the JavaScript alone: this engine counts no'
            + ' other emitter']).forEach(line=>say(`    ${line}`));
    }
    if (result.copies)
    {
        say('');
        say(result.allocationsCounted
            ? 'copies of the guest memory and buffers made, by worker and the line that made them:'
            : 'copies of the guest memory, by worker and the line that made them:');
        if (options.copiesFrom > 0)
        {
            say(result.copiesFrom === null ? '  the run ended before --copies-from: all of it'
                : `  from ${result.copiesFrom} s on, ${result.copiesFrames} frames presented`);
        }
        for (const line of copyLines(result.copies, result.allocationsCounted ? 40 : 25,
            result.copiesFrames, options.copiesSame))
        {
            say(`  ${line}`);
        }
    }

    for (const one of result.cpuProfiles ?? [])
    {
        say('');
        for (const line of describeProfile(one.url, one.summary, one.windowMs))
        {
            say(line);
        }
        if (one.frames > 0)
        {
            say(`  frames presented in the window: ${one.frames}`
                + `, ${(one.windowMs / one.frames).toFixed(1)} ms a frame`);
        }
        if (one.allocations)
        {
            say('  allocated in the window, sampled:');
            for (const line of siteLines(one.allocations,
                { seconds: one.windowMs / 1000, frames: one.frames }))
            {
                say(`    ${line}`);
            }
        }
    }

    if (result.profile)
    {
        say('');
        say(`  guest execution, ${result.profile.samples} samples by page:`);
        for (const row of result.profile.pages)
        {
            say(`    ${String(row.count).padStart(7)}  `
                + `${(row.share * 100).toFixed(1).padStart(5)}%  ${row.at}`);
        }
        say('');
        say('  the addresses it sat on:');
        for (const row of result.profile.exact)
        {
            say(`    ${String(row.count).padStart(7)}  `
                + `${(row.share * 100).toFixed(1).padStart(5)}%  ${row.at}`);
        }
    }

    for (const file of result.files ?? [])
    {
        say('');
        say(`  ${file.path} (${file.bytes} bytes${file.saved ? `, saved as ${file.saved}` : ''})`);
        // The whole file is beside the report; its end is what the program
        // wrote last, which is the part that says why it stopped.
        say(file.text.split('\n').slice(-40).map((/** @type {string} */ text)=>`    ${text}`).join('\n'));
    }

    return `${lines.join('\n')}\n`;
}

/**
 * Several sets of the test server's hooks as one: a script goes through each, a request is
 * answered by the first that knows it.
 *
 * @param {{ script?: (path: string, code: string) => string,
 *     answer?: (url: URL, body: string | null) => any }[]} sets
 */
function hooked(sets){
    const [scripts, answers] = [sets.flatMap(({ script })=>script ?? []),
        sets.flatMap(({ answer })=>answer ?? [])];
    return {
        ...scripts.length === 0 ? {} : {
            /** @param {string} path @param {string} code */
            script(path, code){
                for (const script of scripts)
                {
                    code = script(path, code);
                }
                return code;
            } },
        ...answers.length === 0 ? {} : {
            /** @param {URL} url @param {string | null} body */
            answer(url, body){
                for (const answer of answers)
                {
                    const found = answer(url, body);
                    if (found)
                    {
                        return found;
                    }
                }
                return null;
            } },
    };
}

/**
 * Runs the scenario end to end.
 *
 * @param {ReturnType<typeof parse>} options
 * @returns {Promise<any>}
 */
export async function game(options){
    const directory = join(BUNDLES_DIR, options.id ?? '');
    const bundlePath = join(directory, 'bundle.btl');
    if (!existsSync(bundlePath))
    {
        throw new Error(
            `no bundle at ${bundlePath}. A title's bundle is not part of this `
            + 'repository; build one and put it there before running this scenario.');
    }

    const manifest = JSON.parse(
        await readFile(join(directory, 'manifest.json'), 'utf8'));
    // The Windows the bottle runs under, which createApp would refuse by name
    // if it were not one of its four -- refused here, before a browser starts.
    const windows = options.windows ?? manifest.windows ?? undefined;
    windowsVersion(windows);
    // A profile the adapter does not know would be shown as the browser's
    // card without a word: refused here instead.
    const gpuProfile = options.gpu ?? manifest.gpuProfile ?? undefined;
    if (gpuProfile !== undefined && gpuProfile !== 'host' && !(gpuProfile in VIDEO_CARDS))
    {
        throw new Error(`--gpu ${gpuProfile}: not one of ${Object.keys(VIDEO_CARDS).join(', ')}`
            + ', host');
    }

    // A bundle's own hooks.json/hooks.mjs, beside its manifest.json and never
    // inside the bundle: read here, the same way this driver already reads
    // the manifest, and handed to createApp as `sidecarHooks`.
    const hooksJsonPath = join(directory, 'hooks.json');
    const sidecarHooks = options.hooks && existsSync(hooksJsonPath)
        ? {
            spec: JSON.parse(await readFile(hooksJsonPath, 'utf8')),
            source: await readFile(join(directory, 'hooks.mjs'), 'utf8'),
        }
        : undefined;

    const pipelines = options.pipelines ? readList(directory) : undefined;

    // The same sidecar convention as `hooks.json`: per-title content beside
    // the manifest, absent for most bundles. Maps an image name to its
    // function starts, sorted ascending, for folding the sampler's address
    // buckets into names below -- this driver's own job, never the engine's.
    const symbolsPath = join(directory, 'symbols.json');
    const symbols = existsSync(symbolsPath)
        ? JSON.parse(await readFile(symbolsPath, 'utf8'))
        : undefined;

    // The tools-side reader takes a path and does its own reading, which is how
    // the entry image is lifted out here; the engine's takes a byte range and
    // gets one over HTTP, which is how the page reads everything else.
    const opened = await openBundle(bundlePath);
    // Another program of the bundle than the one the manifest starts, when
    // asked: `--entry game.exe` starts the game itself where the manifest's
    // entry is its launcher.
    const entry = options.entry ?? manifest.entry;
    const executable = await opened.read(entry);
    await opened.close();
    // The page fetches the image rather than being handed it in the request:
    // an installer's image carries its whole payload, and a protocol message
    // of hundreds of megabytes closes the connection instead of arriving.
    const entryDirectory = mkdtempSync(join(tmpdir(), 'bottlify-entry-'));
    writeFileSync(join(entryDirectory, 'entry.exe'), executable);
    process.on('exit', ()=>rmSync(entryDirectory, { recursive: true, force: true }));

    // Steam's tools are GameHub's, in the launcher's checkout beside this one;
    // only a run that asks for Steam loads them.
    const steaming = options.steamAccount || process.argv.includes('--steam-ticket');
    /** @type {any} */
    const steam = steaming ? {
        ...await import('../../../bottlify-ui/gamehub/tools/steam-client.mjs'),
        ...await import('../../../bottlify-ui/gamehub/tools/steam-tickets.mjs'),
    } : null;
    /** @param {any} of */
    const steamAppOf = of=>(steam ? steam.steamAppOf(of) : undefined);
    const steamClient = options.steamAccount ? await steam.clientFilesCached() : null;
    const tickets = steam ? { ...steam.ticketsFromArgv(process.argv.slice(2)),
        ...options.steamAccount && options.steamSession && steamAppOf(manifest)
            ? await steam.ownershipTickets(options.steamSession, [steamAppOf(manifest)]) : {} }
        : {};
    let automatic = '';
    const compactDir = join(entryDirectory, 'compact');
    const server = await serveStatic({
        ...hooked([options.rustD3d9Page
            ? (await import('./rust-d3d9-live.mjs')).workerHooks(()=>automatic) : {},
        options.rustBytecode ? (await import('./rust-d3d9-bytecode.mjs')).bytecodeHooks : {},
        options.asShipped ? { script: shippedScript } : {},
        options.directGl ? {
            script(path, code){
                if (options.compactGl && path.endsWith('/test/page/game/harness.js'))
                {
                    const open = 'const app = await createApp({';
                    if (!code.includes(open))
                    {
                        throw new Error('game: compact cache hook is missing');
                    }
                    return code.replace(open, open + ' cache: { hotMost: { blocks: 8 << 20 } },');
                }
                if (options.compactGl && path.endsWith('/test/page/game/game.js'))
                {
                    const worker = "new URL('./worker.js', import.meta.url)";
                    if (!code.includes(worker))
                    {
                        throw new Error('game: compact worker hook is missing');
                    }
                    code = code.replace(worker, "new URL('/compact/worker.js', import.meta.url)");
                }
                if (path.endsWith('/test/page/game/game.js'))
                {
                    return "import '/rust-gl/rust-gl-page.mjs';\n"
                        + code + automatic;
                }
                let patched;
                if (options.yieldMs && path.endsWith('/host/engine-pacing.js'))
                {
                    // Only this test server changes the engine worker's periodic yield.
                    patched = code.replace('threaded ? WORKER_YIELD_MS :',
                        'threaded ? ' + options.yieldMs + ' :');
                }
                else if (path.endsWith('/layers/graphics/module.js'))
                {
                    patched = code.replace("apiCode.get('opengl').createOpengl({",
                        "apiCode.get('opengl').createOpengl({ gpuDevice: device.device,");
                }
                else if (path.endsWith('/layers/graphics/opengl/exports.js'))
                {
                    const direct = code.replace(': createOpenglRoot(rootServices);',
                        ': directRoot(rootServices, services.gpuDevice);')
                        .replace('playRing(context, records, entry.since, left)',
                            'context.takeRing(records)');
                    if (!direct.includes('context.takeRing(records)')
                        || !direct.includes('directRoot(rootServices'))
                    {
                        throw new Error('game: missing direct GL entry points');
                    }
                    return "import { directRoot } from '../opengl-core/live/direct.mjs';\n" + direct;
                }
                else if (path.endsWith('/layers/graphics/opengl/gpu.js'))
                {
                    patched = code.replace('function createGpuRenderer(services){',
                        'function createGpuRenderer(services){ throw Error("JS GL disabled");');
                }
                else
                {
                    return code;
                }
                if (patched === code)
                {
                    throw new Error('game: cannot install Rust GL adapter in ' + path);
                }
                return patched;
            },
            answer(url, body){
                if (url.pathname !== '/rust-status' || body === null)
                {
                    return null;
                }
                console.log('[Rust GL]', body.slice(0, 1500).replace(/[\r\n]/g, ' '));
                return { json: true };
            },
        } : {}]),
        sandboxDir: PACKAGE_DIR,
        srcDir: join(PACKAGE_DIR, 'src'),
        extra: [
            ...options.compactGl ? [{ prefix: '/compact/', root: compactDir }] : [],
            ...options.directGl ? [{ prefix: '/rust-gl/', root: TOOL_ROOT }] : [],
            ...options.faultReport ? [{ prefix: '/fault-report/', root: join(TOOL_ROOT, '..', 'lib') }]
                : [],
            { prefix: '/bundle/', root: directory },
            { prefix: '/entry/', root: entryDirectory },
            ...(options.disc ? [{ prefix: '/disc/', root: dirname(options.disc) }] : []),
            // The translator package beside core, where app.js resolves it.
            { prefix: '/cork/', root: join(PACKAGE_DIR, '..', 'cork') },
            // The networking client, for a run that names a relay.
            { prefix: '/networking/', root: join(PACKAGE_DIR, '..', 'networking', 'src') },
            // The Steam client's own files, from this machine's cache of Valve's
            // (bottlify-ui/gamehub/tools/steam-client.mjs), for a run with a Steam account.
            ...steamClient ? [{ prefix: '/steam-client/', root: steamClient.folder }] : [],
        ],
        coi: options.coi,
        port: options.port,
        // What the page hands back that no answer over the protocol carries.
        receive: [...options.graphicsCapture
            ? [{ path: GRAPHICS_CAPTURE_PATH, file: options.graphicsCapture.file, pieces: true }]
            : [],
        ...options.stretch ? [{ path: STRETCH_PATH, file: options.stretch.file }] : []],
    });
    const win32Config = options.faultReport ? { ...options.win32Config, faultWatch: {
        module: `http://127.0.0.1:${server.port}/fault-report/fault-report.mjs`,
        asked: options.faultReport } } : options.win32Config;
    const pageUrl = `http://127.0.0.1:${server.port}/sandbox/test/page/game/index.html`
        + (options.worker ? '?worker=1' : '');
    function requestForPage(){
        // Where the bundle is mounted and the program started from: where its
        // installation put it, when the manifest says, as the launcher does.
        const { prefix: bundlePrefix, imagePath } = placementOf({ ...manifest, entry });
        return settingsText({
            exeUrl: `http://127.0.0.1:${server.port}/entry/entry.exe`,
            bundleUrl: `http://127.0.0.1:${server.port}/bundle/bundle.btl`,
            discUrl: options.disc
                ? `http://127.0.0.1:${server.port}/disc/${encodeURIComponent(basename(options.disc))}`
                : undefined,
            bundlePrefix,
            imagePath,
            // The bundle's own launch arguments, appended after the quoted
            // image path the same way createApp's own default is built,
            // unless `--command-line` overrides them.
            commandLine: options.commandLine
                ?? ((options.args ?? manifest.commandLine)
                    ? `"${imagePath}" ${options.args ?? manifest.commandLine}` : undefined),
            windows,
            gpuProfile,
            sidecarHooks,
            hooks: options.watches,
            record: options.record,
            openedBy: options.openedBy,
            memorySize: options.memory > 0 ? options.memory * 1024 * 1024 : undefined,
            watchLeft: options.watchLeft || undefined,
            cache: options.cacheHot ? { hotMost: hotBytesOf(options.cacheHot) } : undefined,
            residentMemory: options.residentMemory > 0
                ? options.residentMemory * 1024 * 1024 : undefined,
            machineMemory: options.machineMemory > 0
                ? options.machineMemory * 1024 * 1024 : undefined,
            watch: options.watchImports.length > 0
                ? { libraries: Object.fromEntries(options.watchImports.map(spec=>{
                    const [dll, ordinals] = spec.toLowerCase().split('#');
                    return [dll, ordinals ? ordinals.split('+').map(Number) : null];
                })), strings: [] }
                : undefined,
            peeks: options.peeks,
            maxTurns: options.turns,
            concurrency: options.concurrency,
            maxMs: options.runSeconds > 0 ? options.runSeconds * 1000 : null,
            // A harness run is a diagnostic one: the translator's timings and its
            // record of long holds are on unless the run turns them off, or is as shipped.
            cork: { config: { timings: !options.asShipped, ...options.corkConfig,
                // A stretch is of a run on the guest's own clock.
                ...options.stretch ? { clock: 'virtual' } : {} } },
            steamClientUrls: steamClient ? Object.fromEntries(Object.keys(steamClient.files)
                .map(name=>[name, `http://127.0.0.1:${server.port}/steam-client/${name}`])) : undefined,
            steamTickets: Object.fromEntries(Object.entries(tickets)
                .map(([app, ticket])=>[app, Buffer.from(ticket).toString('base64')])),
            win32: options.steamAccount
                ? { ...win32Config, steam: { ...options.steamAccount,
                    ...steamAppOf(manifest) ? { appId: steamAppOf(manifest) } : {} } }
                : win32Config,
            screen: options.screen,
            quantum: options.quantum,
            cores: options.stretch ? 1 : options.executors,
            placement: options.placement,
            cpu: options.stretch ? { ...options.cpuConfig, stretch: true } : options.cpuConfig,
            stretch: options.stretch ? { afterSeconds: options.stretch.afterSeconds,
                instructions: options.stretch.instructions, proof: options.stretch.proof,
                to: STRETCH_PATH } : undefined,
            graphicsWorker: options.graphicsWorker,
            fakeGpu: options.fakeGpu,
            fakePipelineMs: options.fakePipelineMs,
            ...options.journalCalls ? { logCapacity: 100000, logCategories: {
                'call.cpu': 'trace', 'call.gpu': 'trace', 'call.net': 'trace' } } : {},
            // The ring lies in the bottle's memory: a share of it, or the run measured is
            // one short of memory for its own journal.
            ...options.journal ? { logCapacity: options.memory * 512,
                logBytes: Math.min(256, options.memory / 32) * 2 ** 20,
                journalLines: 1000000,
                logCategories: options.journal } : {},
            log: Boolean(options.log),
            logLines: options.logLines,
            video: options.video,
            dumpDraws: options.dumpDraws,
            // Page benchmarks present every frame even in headless Chrome.
            live: options.headed || options.rustGlPage || options.rustD3d9Page,
            dumpEvery: options.dumpEvery || undefined,
            profileCalls: options.profileCalls,
            watchBuffers: options.watchBuffers,
            maxDraws: options.maxDraws,
            skipTexture: options.skipTexture,
            keepImages: options.keepImages,
            digestTexels: options.digestTexels,
            verifyBlock: options.verifyBlock,
            probeTexture: options.probeTexture,
            fog: options.fog,
            graphics: options.graphics,
            pipelines,
            keepPipelines: options.keepPipelines || undefined,
            captureGraphics: options.graphicsCapture ? { to: GRAPHICS_CAPTURE_PATH,
                limit: options.graphicsCapture.limit,
                commit: commitHere() } : undefined,
            graphicsApi: options.graphicsApi ?? undefined,
            audio: options.audio ?? undefined,
            captureAudio: options.captureAudio ?? undefined,
            trace: options.trace,
            pointer: options.pointer,
            steadyFrames: options.steadyFrames || undefined,
            sleeps: options.sleeps || undefined,
            series: options.series || undefined,
            snapFrame: options.snapFrame || undefined,
            snapFromStart: options.snapFromStart,
            snapCount: options.snapCount,
            snapEvery: options.snapEvery,
            clicks: options.clicks,
            clickTimes: options.clickTimes,
            moveTimes: options.moveTimes,
            presses: options.presses,
            pressSettleMs: options.pressSettleMs,
            keyTimes: options.keyTimes,
            typed: options.typed,
            looks: options.looks,
            pasted: options.pasted,
            logMatch: options.logMatch,
            logTimes: options.logTimes,
            network: options.network
                ? {
                    module: new URL('/networking/client/index.js', pageUrl).href,
                    url: options.network,
                    room: 'harness',
                }
                : undefined,
            keys: options.keys,
            files: options.files,
            wholeFiles: options.saveFiles,
            session: options.session ?? undefined,
            store: options.store ?? undefined,
            prefetch: options.prefetch,
            exportTranslations: options.exportTranslations !== null,
            bundleId: options.id,
        });
    }
    if (options.rustD3d9Page)
    {
        automatic = '\n;(' + (await import('./rust-d3d9-live.mjs')).startBenchmark.toString()
            + ')(' + requestForPage() + ');\n';
        console.log('D3D9 URL ' + pageUrl);
        await new Promise(done=>process.once('SIGINT', done));
        await server.close();
        process.exit(0);
    }
    if (options.rustGlPage)
    {
        automatic = "\nimport { play } from '/rust-gl/rust-gl-page.mjs';"
            + `\nplay(${requestForPage()});\n`;
        if (options.compactGl)
        {
            try
            {
                await buildCompactWorker(new URL(pageUrl).origin, compactDir);
            }
            catch (e){
                await server.close();
                throw e;
            }
        }
        console.log('OpenGL URL ' + pageUrl);
        // Keep the loopback server alive for reloads and other browsers.
        await new Promise(done=>process.once('SIGINT', done));
        await server.close();
        process.exit(0);
    }
    const browser = await launchWithGpu({ profileDir: options.userDataDir ?? undefined,
        headed: options.headed,
        extraFlags: [...options.jsFlags ? [`--js-flags=${options.jsFlags}`] : [],
            ...options.chromeFlags] });
    // A run stopped by a signal takes its browser with it: one left behind
    // goes on running the title, and every run after it is measured beside it.
    for (const signal of /** @type {const} */ (['SIGTERM', 'SIGINT']))
    {
        process.once(signal, ()=>{
            shutdown(browser).finally(()=>process.exit(128 + (signal === 'SIGINT' ? 2 : 15)));
        });
    }
    mkdirSync(REPORTS_DIR, { recursive: true });
    const machine = watchMachine();

    /** @type {CdpEndpoint | null} */
    let cdp = null;
    try
    {
        cdp = new CdpEndpoint(browser.browserWs);
        await cdp.open();
        const { sessionId } = await openPage(cdp, pageUrl);
        // A page's session takes it, the browser's does not; the engine first
        // writes once the page has a device, well after this.
        if (options.quotaMb > 0)
        {
            await cdp.send('Storage.overrideQuotaForOrigin', { origin: `http://127.0.0.1:${
                server.port}`, quotaSize: options.quotaMb * 1048576 }, sessionId);
        }
        await cdp.send('Runtime.enable', {}, sessionId);
        await cdp.send('Page.enable', {}, sessionId);
        // A renderer that dies -- out of memory, a crash in the browser's own
        // code -- answers nothing again, and a wait for it said only that the
        // page did not answer. Its death is an event of the inspector's.
        const openedAt = Date.now();
        /** @type {string | null} */
        let crashed = null;
        await cdp.send('Inspector.enable', {}, sessionId).catch(()=>{});
        cdp.on('Inspector.targetCrashed', ()=>{
            crashed ??= `the page's renderer crashed ${((Date.now() - openedAt) / 1000)
                .toFixed(0)} s after it opened`;
        });

        /** @type {string[]} */
        const thrown = [];
        cdp.on('Runtime.exceptionThrown', params=>{
            thrown.push(`exception: ${params.exceptionDetails?.exception?.description
                ?? JSON.stringify(params)}`);
        });
        if (options.sleeps)
        {
            cdp.on('Runtime.consoleAPICalled', (/** @type {any} */ params)=>{
                const text = String(params.args?.[0]?.value ?? '');
                text.startsWith('stall: ') && console.log(`  ${
                    ((Date.now() - openedAt) / 1000).toFixed(1)} s: ${text}`);
            });
        }
        if (options.faultReport)
        {
            cdp.on('Runtime.consoleAPICalled', (/** @type {any} */ params)=>{
                const text = String(params.args?.[0]?.value ?? '');
                text.startsWith(FAULT_REPORT) && console.log(text);
            });
        }
        if (options.watchLeft || options.faultReport)
        {
            // Said on the console of whichever thread found it, a worker's of a worker too.
            cdp.on('Target.attachedToTarget', (/** @type {any} */ params)=>{
                params.targetInfo?.type === 'worker'
                    && cdp?.send('Runtime.enable', {}, params.sessionId).catch(()=>{});
            });
        }
        if (options.watchLeft)
        {
            cdp.on('Runtime.consoleAPICalled', (/** @type {any} */ params)=>{
                const text = String(params.args?.[0]?.value ?? '');
                if (/was written after it was given back/.test(text))
                {
                    thrown.push(text);
                    console.log(`  ${((Date.now() - openedAt) / 1000).toFixed(1)} s: ${text}`);
                }
            });
        }

        const gpu = await poll(cdp, sessionId,
            'window.__bottlify__ && window.__bottlify__.gpu'
            + ' ? window.__bottlify__.gpu.then(function(g){ return JSON.stringify(g); })'
            + ' : null',
            30000);
        if (!gpu.available)
        {
            return {
                ok: false, measured: false, pageUrl, events: thrown,
                reason: `no WebGPU device in this browser: ${gpu.reason}`,
            };
        }
        // From here, before the engine starts: only what is allocated after it is seen.
        const nativeHeapStarted = options.nativeHeap > 0
            ? await startNativeHeap(cdp, sessionId)
                .then(()=>null, e=>`not measured: ${e?.message ?? e}`)
            : null;

        const request = requestForPage();
        // Made before the profiler asks for the page's workers, so the engine
        // worker is seen whichever request attaches it.
        const device = watchDevice(cdp, sessionId, { worker: options.worker });
        // Every isolate of the page, for a memory dump to measure each, and the guest's
        // memory, a wasm memory of the bottle's size, for it to find among the regions.
        const page = { session: sessionId, workers: followWorkers(cdp),
            memories: [{ name: 'the guest\'s memory', bytes: options.memory * 1048576 }],
            pressure: options.memoryPressure };
        /** @type {Awaited<ReturnType<typeof profileWorkers>> | null} */
        const profiler = options.cpuProfile > 0 && options.worker
            ? await profileWorkers(cdp, sessionId, { heap: options.heapProfile,
                cpu: !options.heapOnly }) : null;
        const copies = options.copies
            ? await watchCopies(cdp, sessionId, { allocations: options.allocations,
                same: options.copiesSame }) : null;
        const modules = options.modules.length > 0 ? await watchModules(cdp, sessionId) : null;
        /** When the copies are counted from, by the clock the presents are told in. */
        let copiesSince = 0;
        const copiesTimer = copies && options.copiesFrom > 0 ? setTimeout(async()=>{
            await copies.restart();
            copiesSince = Date.now();
        }, options.copiesFrom * 1000) : null;
        /** @type {{ at: number, dumped: Promise<any> }[]} */
        const memoryDumped = [];
        /** @type {Promise<any[]> | null} */
        let walked = null;
        const walkTimer = copies && options.heapWalk !== null && options.heapWalk > 0
            ? setTimeout(()=>{
                walked = copies.walk();
            }, options.heapWalk * 1000) : null;
        // Each dump's trace, beside the report, read again by tools/read/memory-dump.mjs.
        const memoryTrace = ()=>join(REPORTS_DIR, `game-${
            new Date().toISOString().replace(/[:.]/g, '-')}-memory.json`);
        /** @type {Promise<string[] | string> | null} */
        let nativeHeld = null;
        const nativeTimer = options.nativeHeap > 0 && nativeHeapStarted === null ? setTimeout(()=>{
            const raw = join(REPORTS_DIR, `game-${new Date().toISOString().replace(/[:.]/g, '-')}-native-heap.json`);
            nativeHeld = fetchNativeHeap(/** @type {CdpEndpoint} */ (cdp), sessionId, raw,
                page.workers.keys())
                .then(profile=>nameNativeHeap(profile, SYMBOLS_DIR))
                .then(named=>[`raw profile: ${raw}`, ...nativeHeapLines(named)])
                .catch(e=>`not measured: ${e?.message ?? e}`);
        }, options.nativeHeap * 1000) : null;
        /** @type {Promise<string>[]} */
        const heapSnapshots = [];
        const snapshotTimers = options.heapSnapshots.map(at=>setTimeout(()=>{
            const engine = [...page.workers].find(([, url])=>url.endsWith('/game/worker.js'));
            const path = join(REPORTS_DIR, `game-${
                new Date().toISOString().replace(/[:.]/g, '-')}-engine-${at}s.heapsnapshot`);
            heapSnapshots.push(engine === undefined
                ? Promise.resolve(`at ${at} s: not taken, no engine worker`)
                : heapSnapshot(cdp, engine[0], path).then(taken=>(taken
                    ? `at ${at} s: ${path}` : `at ${at} s: not taken, the worker went away`)));
        }, at * 1000));
        // One dump at a time: each collects every isolate, and two at once would mix.
        let dumping = Promise.resolve();
        /** @type {Promise<string[] | string> | null} */
        let gpuTraced = null;
        const [traceFrom, traceTo] = options.gpuTrace ?? [0, 0];
        const gpuTimer = traceTo > traceFrom ? setTimeout(()=>{
            const path = memoryTrace().replace(/-memory\.json$/, '-gpu.json');
            // In the dumps' turn: the browser takes one trace at a time.
            const taken = dumping.then(()=>takeGpuTrace(/** @type {CdpEndpoint} */ (cdp),
                (traceTo - traceFrom) * 1000, path))
                .then(events=>[...gpuTraceLines(events), `the trace: ${path}`])
                .catch(e=>`not measured: ${e?.message ?? e}`);
            dumping = taken.then(()=>undefined);
            gpuTraced = taken;
        }, traceFrom * 1000) : null;
        /** @type {Promise<string[] | string> | null} */
        let tabTaken = null;
        const tabTimer = options.tab > 0 ? setTimeout(()=>{
            const taken = dumping.then(()=>takeTab({ cdp: /** @type {CdpEndpoint} */ (cdp),
                sessionId, page, path: memoryTrace().replace(/-memory\.json$/, '-tab') }))
                .catch(e=>`not measured: ${e?.message ?? e}`);
            dumping = taken.then(()=>undefined);
            tabTaken = taken;
        }, options.tab * 1000) : null;
        /** @type {Map<number, Promise<any>>} */
        const modulesLooked = new Map();
        const moduleTimers = options.modules.map(at=>setTimeout(()=>{
            const looked = dumping.then(()=>modules?.look())
                .catch(e=>String(e?.message ?? e));
            dumping = looked.then(()=>undefined);
            modulesLooked.set(at, looked);
        }, at * 1000));
        const memoryTimers = options.memoryDumps.map(at=>setTimeout(()=>{
            const dumped = dumping.then(()=>dumpMemory(cdp, memoryTrace(), page))
                .catch(e=>`not measured: ${e?.message ?? e}`);
            dumping = dumped.then(()=>undefined);
            memoryDumped.push({ at, dumped });
        }, at * 1000));
        /** @type {Parameters<typeof describeFootprint>[0]} */
        const footprint = [];
        const footprintFrom = Date.now();
        let looking = false;
        const footprintTimer = setInterval(()=>{
            // Behind a dump of minutes, one look waits and not one for each interval.
            if (looking)
            {
                return;
            }
            looking = true;
            const at = Math.round((Date.now() - footprintFrom) / 1000);
            // In the dumps' turn: the browser takes one trace at a time.
            dumping = dumping.then(()=>footprintNow(/** @type {CdpEndpoint} */ (cdp)))
                .then(held=>void footprint.push({ at, held }),
                    e=>void footprint.push({ at, failed: e?.message ?? String(e) }))
                .then(()=>{
                    looking = false;
                });
        }, FOOTPRINT_EVERY_MS);
        // A run that fails leaves it: it holds the tool no longer than the browser does.
        footprintTimer.unref();
        const deviceWatched = await device.install({ attach: profiler === null });
        let profilingFrom = Date.now();
        /** @type {{ url: string, name: string, profile: any, allocations: any,
         *     windowMs: number, from: number }[] | null} */
        let cpuProfiles = null;
        /** @type {{ at: number, workers: any[] }[]} */
        const heapSeries = [];
        const heapTimer = profiler !== null && options.heapProfile
            ? setInterval(()=>{
                profiler.usage().then(workers=>heapSeries.push({ at: Date.now(), workers }))
                    .catch(()=>{});
            }, 1000)
            : null;
        /** @type {Promise<void> | null} */
        let stopping = null;
        // Once, whoever asks: a second stop has nothing to read, and would take the first's place.
        const stopProfiling = ()=>stopping ??= readProfiles();
        const readProfiles = async()=>{
            if (profiler === null)
            {
                return;
            }
            if (heapTimer !== null)
            {
                clearInterval(heapTimer);
            }
            const windowMs = Date.now() - profilingFrom;
            const from = profilingFrom;
            cpuProfiles = (await profiler.stop()).map(one=>({ ...one, windowMs, from }));
        };
        // A later window: the profilers restart after the load, and the window
        // runs its length from there.
        const profileTimer = profiler === null
            ? null
            : setTimeout(()=>{
                stopProfiling().catch(()=>{});
            }, (options.cpuProfileFrom + options.cpuProfile) * 1000);
        /** Where the program began to play, as told when the profile ended there. */
        let loadedAt = /** @type {number | null} */ (null);
        const loadTimer = profiler === null || !options.profileLoad ? null : setInterval(()=>{
            /** @type {CdpEndpoint} */ (cdp).send('Runtime.evaluate', { returnByValue: true,
                awaitPromise: true, expression: 'window.__bottlify__.seconds?.() ?? []' },
            sessionId).then(told=>{
                const opening = openingOf(told.result.value);
                if (opening !== null && stopping === null)
                {
                    loadedAt = opening.at;
                    return stopProfiling();
                }
            }).catch(()=>{});
        }, 1000);
        loadTimer?.unref();
        if (profiler !== null && options.cpuProfileFrom > 0)
        {
            setTimeout(()=>{
                profilingFrom = Date.now();
                profiler.restart().catch(()=>{});
            }, options.cpuProfileFrom * 1000);
        }
        // The frames the program presented inside a profile's window, so its milliseconds
        // and bytes divide into a frame's.
        const framesIn = (/** @type {{ from: number, windowMs: number }} */ one,
            /** @type {number[]} */ presents)=>
            presents.filter(at=>at >= one.from && at < one.from + one.windowMs).length;
        /**
         * @param {string} stampFor
         * @param {number[]} [presents]  the presents' times, where the run lived to say them
         */
        const saveProfiles = (stampFor, presents)=>{
            for (const [index, one] of (cpuProfiles ?? []).entries())
            {
                writeFileSync(join(REPORTS_DIR, `game-${stampFor}-cpu-${index}.cpuprofile`),
                    JSON.stringify(one.profile));
                if (one.allocations)
                {
                    writeFileSync(join(REPORTS_DIR, `game-${stampFor}-heap-${index}.heapprofile`),
                        JSON.stringify({ ...one.allocations, bottlify: { name: one.name,
                            url: one.url, seconds: one.windowMs / 1000,
                            frames: presents ? framesIn(one, presents) : null,
                            garbage: options.heapProfile, interval: HEAP_INTERVAL,
                            ...options.profileLoad ? { loadedAt } : {} } }));
                }
            }
            if (heapSeries.length > 0)
            {
                writeFileSync(join(REPORTS_DIR, `game-${stampFor}-heap-usage.json`),
                    JSON.stringify(heapSeries));
            }
        };
        await cdp.send('Runtime.evaluate',
            { expression: `window.__bottlify__.start(${request}); null`,
                returnByValue: true },
            sessionId);

        const watchFrom = Date.now();
        const watchStamp = new Date().toISOString().replace(/[:.]/g, '-');
        let eventsSeen = 0;
        let filesSeen = '';
        const watchTimer = options.watch > 0
            ? setInterval(()=>{
                const at = ((Date.now() - watchFrom) / 1000).toFixed(0).padStart(5, '0');
                cdp.send('Runtime.evaluate', {
                    expression: `window.__bottlify__.standing(${JSON.stringify(options.list)})`,
                    awaitPromise: true, returnByValue: true }, sessionId).then(answer=>{
                    const { processes = [], events = [], desktop = null, files = [] } =
                        answer.result?.value ?? {};
                    if (options.list)
                    {
                        const bytes = files.reduce((/** @type {number} */ total,
                            /** @type {any} */ file)=>total + file.size, 0);
                        console.log(`${at} s  files ${files.length}, ${bytes} bytes`
                            + ` under ${options.list}`);
                        const now = JSON.stringify(files);
                        if (now !== filesSeen)
                        {
                            filesSeen = now;
                            for (const file of files)
                            {
                                console.log(`${at} s    file ${String(file.size).padStart(10)}`
                                    + ` ${file.path}`);
                            }
                        }
                    }
                    for (const event of events.slice(eventsSeen))
                    {
                        console.log(`${at} s  event ${event}`);
                    }
                    eventsSeen = events.length;
                    for (const one of processes)
                    {
                        const { image, windows: shownWindows, cpu, ...rest } = one;
                        console.log(`${at} s  ${String(image).split('\\').pop()}`
                            + ` ${JSON.stringify(rest).slice(0, 1200)}`);
                        console.log(`${at} s    cpu ${JSON.stringify(cpu)}`);
                        for (const shown of shownWindows)
                        {
                            console.log(`${at} s    window ${shown.hwnd}`
                                + `${shown.parent ? ` in ${shown.parent}` : ''}`
                                + ` ${shown.className} "${shown.title}"`
                                + ` ${shown.x},${shown.y} ${shown.width}x${shown.height}`);
                        }
                    }
                    if (desktop)
                    {
                        const path = join(REPORTS_DIR, `game-${watchStamp}-desktop-${at}.png`);
                        writeFileSync(path, toPng(desktop.width, desktop.height,
                            Buffer.from(desktop.pixels, 'base64'),
                            { order: 'bgra', alpha: false, pitch: desktop.pitch }));
                        console.log(`${at} s  desktop ${path}`);
                    }
                }, (/** @type {any} */ e)=>{
                    console.log(`${at} s  no answer: ${e?.message ?? e}`);
                });
            }, options.watch * 1000)
            : null;

        // The whole call stream, drained in pieces: a quarter of a million
        // lines is more than one evaluation carries. Factored out so a run that
        // never readies a result -- a title that does not exit, slowed by its
        // own freezing past any wait -- still leaves behind the stream up to the
        // point it reached, which is the whole reason the log was asked for.
        const drainLog = async()=>{
            if (!options.log)
            {
                return;
            }
            const lines = [];
            for (let at = 0; ; at += LOG_CHUNK)
            {
                const piece = await cdp.send('Runtime.evaluate', {
                    expression: `window.__bottlify__.drainLog(${at}, ${LOG_CHUNK})`,
                    returnByValue: true,
                }, sessionId);
                const text = piece.result?.value ?? '';
                if (text === '')
                {
                    break;
                }
                lines.push(text);
            }
            writeFileSync(options.log, lines.join(String.fromCharCode(10)));
            console.log(`call log: ${options.log}`);
        };

        const watching = options.corkConfig?.watchWrites?.length;
        /** @param {string[]} lines */
        const logWatch = lines=>{
            if (options.log)
            {
                appendFileSync(options.log, lines.map(line=>'\n# ' + line).join(''));
            }
        };

        // The report reads the last frame back, so it answers only once the
        // device has finished everything queued before that read: said as it
        // happens, so a wait for the device does not read as a page that hangs.
        const startedAt = Date.now();
        // Counted on the page, which answers when the engine's own thread does not.
        const stands = options.worker && options.stands > 0 ? watchStands({
            forMs: options.stands * 1000,
            presents: async()=>(await cdp?.send('Runtime.evaluate', { returnByValue: true,
                expression: 'window.__bottlify__?.presentsNow?.() ?? null' }, sessionId))
                ?.result?.value ?? null,
            look: ()=>lookAtThreads(browser.browserWs, pageUrl),
            ask: async()=>(await cdp?.send('Runtime.evaluate', { returnByValue: true,
                awaitPromise: true, expression: PROGRAM_WAITS }, sessionId))?.result?.value ?? null,
            say: lines=>lines.forEach(line=>console.log(`  ${line}`)) }) : null;
        /** @type {import('../lib/device-lag.mjs').DeviceState | null} */
        let lastDevice = null;
        const deviceTimer = deviceWatched
            ? setInterval(()=>{
                device.read().then(state=>{
                    lastDevice = state ?? lastDevice;
                    if (state && state.oldestMs >= 5000)
                    {
                        console.log(`  waiting at ${Math.round((Date.now() - startedAt) / 1000)} s:`
                            + ` ${describeDevice(state)}`);
                    }
                }, ()=>{});
            }, 30000)
            : null;
        // `--shots-every S`: the page as it stands every S seconds, written at
        // once, so a run that never comes back still leaves what it showed.
        const shotsStamp = new Date().toISOString().replace(/[:.]/g, '-');
        /**
         * The frame presented last, read back from the device -- the page's
         * own canvas shows nothing while a run goes on headless -- written
         * as a PNG named by the second it was taken at.
         *
         * @returns {Promise<string | null>} its path, or null before any frame
         */
        const takeShot = async()=>{
            const at = Math.round((Date.now() - startedAt) / 1000);
            const answer = await cdp.send('Runtime.evaluate', {
                expression: 'window.__bottlify__.frameShot()', returnByValue: true,
                awaitPromise: true }, sessionId);
            const shot = answer?.result?.value;
            if (!shot)
            {
                console.log(`  shot at ${at} s: no frame presented yet`);
                return null;
            }
            const image = framePng(shot.width, shot.height, shot.pixels);
            const path = join(REPORTS_DIR,
                `game-${shotsStamp}-at-${String(at).padStart(5, '0')}s.png`);
            writeFileSync(path, image);
            console.log(`  shot at ${at} s: ${path} (frame ${shot.frameIndex}`
                + ` of ${shot.presents} presented)`);
            return path;
        };
        let shooting = false;
        const shotsTimer = options.shotsEvery > 0
            ? setInterval(()=>{
                if (shooting)
                {
                    return;
                }
                shooting = true;
                takeShot().catch(()=>null).finally(()=>{
                    shooting = false;
                });
            }, options.shotsEvery * 1000)
            : null;
        /** @type {ReturnType<typeof setInterval> | null} */
        let framesPoll = null;
        /**
         * The next `count` presents, every one, read back by the page as each
         * is presented and written here as PNGs as they come, named by the
         * frame's index and the page's count of presents: a defect that lasts
         * a few frames is caught whole, where shots seconds apart fall
         * between. A later series replaces one still being written.
         *
         * @param {number} count
         * @returns {Promise<string>} the folder
         */
        const takeFrames = async count=>{
            const folder = join(REPORTS_DIR, `game-${shotsStamp}-frames-`
                + `${String(Math.round((Date.now() - startedAt) / 1000)).padStart(5, '0')}s`);
            mkdirSync(folder, { recursive: true });
            const evaluate = (/** @type {string} */ expression)=>cdp.send('Runtime.evaluate',
                { expression, returnByValue: true, awaitPromise: true }, sessionId);
            await evaluate(`window.__bottlify__.frameSeries(${Math.max(0, count | 0)})`);
            if (framesPoll !== null)
            {
                clearInterval(framesPoll);
            }
            let written = 0;
            let fetching = false;
            const pulling = setInterval(()=>{
                if (fetching)
                {
                    return;
                }
                fetching = true;
                evaluate('window.__bottlify__.takeFrames(2)').then(answer=>{
                    const taken = answer?.result?.value;
                    for (const frame of taken?.frames ?? [])
                    {
                        const image = framePng(frame.width, frame.height, frame.pixels);
                        writeFileSync(join(folder, `f${String(frame.frameIndex).padStart(7, '0')}`
                            + `-p${frame.presents}.png`), image);
                        written++;
                    }
                    const finished = !taken || !taken.running
                        || (taken.left === 0 && taken.reading === 0 && taken.frames.length === 0);
                    if (finished && framesPoll === pulling)
                    {
                        clearInterval(pulling);
                        framesPoll = null;
                        console.log(`  frames: ${written} written in ${folder}`);
                    }
                }, ()=>{}).finally(()=>{
                    fetching = false;
                });
            }, 250);
            framesPoll = pulling;
            return folder;
        };
        const control = options.control > 0
            ? serveControl(options.control, {
                shot: takeShot,
                frames: takeFrames,
                evaluate: async(/** @type {string} */ expression)=>{
                    const answer = await cdp.send('Runtime.evaluate', { expression,
                        returnByValue: true, awaitPromise: true }, sessionId);
                    return answer?.result?.value ?? answer?.exceptionDetails?.text ?? null;
                },
                draws: async(/** @type {number} */ seconds)=>
                    describeDraws(await drawsOf(browser.browserWs, pageUrl, seconds)),
                memory: async()=>{
                    const path = memoryTrace();
                    return { path, lines: memoryLines(await dumpMemory(cdp, path, page)) };
                },
                modules: async()=>describeModules(await modules?.look()),
                snapshots: async()=>{
                    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
                    return workerSnapshots(profiler, index=>join(REPORTS_DIR,
                        `game-${stamp}-snapshot-${index}.heapsnapshot`));
                },
            })
            : null;
        // `--dump-at S`: the next frame with draws written down S seconds in,
        // by the device that draws it -- a frame of the level rather than of
        // the loading screen -- and written to a file of its own as soon as
        // the graphics worker sends it.
        /** @type {ReturnType<typeof setInterval> | null} */
        let dumpPoll = null;
        const dumpTimer = options.dumpAt > 0
            ? setTimeout(()=>{
                const evaluate = (/** @type {string} */ expression)=>cdp.send('Runtime.evaluate',
                    { expression, returnByValue: true, awaitPromise: true }, sessionId);
                evaluate('window.__bottlify__.dumpFrames(1)').then(answer=>{
                    console.log(`  dump at ${options.dumpAt} s: ${
                        JSON.stringify(answer?.result?.value ?? answer?.exceptionDetails?.text)}`);
                }, ()=>{});
                dumpPoll = setInterval(()=>{
                    evaluate('window.__bottlify__.lastDumped()').then(answer=>{
                        const dumped = answer?.result?.value;
                        if (!dumped || dumpPoll === null)
                        {
                            return;
                        }
                        clearInterval(dumpPoll);
                        dumpPoll = null;
                        const path = join(REPORTS_DIR, `game-${shotsStamp}-frame${dumped.frame}`
                            + '-draws.txt');
                        writeFileSync(path, `${dumped.lines.join('\n')}\n`);
                        console.log(`  dumped frame ${dumped.frame}: ${dumped.lines.length}`
                            + ` lines in ${path}`);
                    }, ()=>{});
                }, 5000);
            }, options.dumpAt * 1000)
            : null;
        let result;
        try
        {
            result = await readResult(cdp, sessionId, options.waitMs + RESULT_GRACE_MS,
                ()=>crashed);
            result.answeredAfterMs = Date.now() - startedAt;
            moduleTimers.forEach(clearTimeout);
            result.wasmModules = await Promise.all(options.modules.map(async at=>({ at,
                looked: await modulesLooked.get(at) ?? 'the run ended first' })));
            if (copies !== null)
            {
                if (options.heapWalk !== null)
                {
                    if (walkTimer !== null)
                    {
                        clearTimeout(walkTimer);
                    }
                    result.heapWalk = await (walked ?? copies.walk());
                }
                clearTimeout(copiesTimer ?? undefined);
                result.copies = await copies.collect();
                result.copiesFrom = copiesSince > 0 ? options.copiesFrom : null;
                result.copiesFrames = copiesSince > 0 ? (result.presentTimes ?? []).filter(
                    (/** @type {number} */ at)=>at >= copiesSince).length : 0;
                result.allocationsCounted = options.allocations;
            }
            if (options.nativeHeap > 0)
            {
                if (nativeTimer !== null)
                {
                    clearTimeout(nativeTimer);
                }
                result.nativeHeap = await (nativeHeapStarted ?? nativeHeld
                    ?? 'not measured: the run ended first');
            }
            snapshotTimers.forEach(clearTimeout);
            if (options.heapSnapshots.length > 0)
            {
                result.heapSnapshots = await Promise.all(heapSnapshots);
            }
            memoryTimers.forEach(clearTimeout);
            if (options.gpuTrace)
            {
                clearTimeout(gpuTimer ?? undefined);
                const traced = await (gpuTraced ?? 'not measured: the run ended first');
                result.gpuTrace = { span: options.gpuTrace, lines: [traced].flat() };
            }
            if (tabTimer !== null)
            {
                clearTimeout(tabTimer);
                const taken = await (tabTaken ?? 'not measured: the run ended first');
                result.tab = { at: options.tab, lines: [taken].flat() };
            }
            clearInterval(footprintTimer);
            result.footprint = footprint;
            result.browser = browser.browser;
            result.memoryDumps = await Promise.all(options.memoryDumps.map(async at=>({ at,
                dump: await memoryDumped.find(one=>one.at === at)?.dumped
                    ?? 'not measured: the run ended first' })));
            if (result.tooLarge?.length > 0)
            {
                console.log(`  result: ${result.tooLarge.join(', ')} left out,`
                    + ' too large to read back');
            }
            // What the origin holds once the run is over: the block cache, the
            // translations, the session (`navigator.storage.estimate()`).
            const estimate = await cdp.send('Runtime.evaluate', {
                expression: 'navigator.storage.estimate().then(function(e){'
                    + ' return JSON.stringify({ usage: e.usage, quota: e.quota }); })',
                returnByValue: true, awaitPromise: true }, sessionId).catch(()=>null);
            result.storage = estimate?.result?.value ? JSON.parse(estimate.result.value)
                : 'not measured';
            if (options.stretch)
            {
                const { failed = 'the page did not say', bytes, instructions, presents, ms }
                    = result.stretch ?? {};
                console.log(bytes === undefined ? `stretch: not measured, ${failed}`
                    : `stretch: ${options.stretch.file} (${(bytes / 2 ** 20).toFixed(1)} MB;`
                        + ` ${(instructions / 1e6).toFixed(0)} M instructions, ${presents} frames,`
                        + ` ${ms.all.toFixed(0)} ms of which the program's code ${
                            ms.guest.toFixed(0)})`);
            }
            if (options.graphicsCapture && result.graphicsCapture)
            {
                const capture = result.graphicsCapture;
                const { counts } = capture;
                const { file } = options.graphicsCapture;
                const mb = (/** @type {number} */ bytes)=>(bytes / 1048576).toFixed(0);
                console.log(counts
                    ? `graphics capture: ${file} (${(statSync(file).size / 1048576).toFixed(1)}`
                        + ` MB; ${counts.batches} batches, ${counts.presents} presents, ${
                            mb(counts.sent)} MB sent, ${counts.ranges} ranges of memory, ${
                            mb(counts.rangeBytes)} MB${
                            counts.left < 0 ? '; never marked: the whole run' : ''}${
                            counts.failed ? `; it stopped: ${counts.failed}` : ''})`
                    : `graphics capture: ${file} is not known to be whole (${
                        capture.notAnswered ?? 'the graphics worker made none'})`);
            }
        }
        catch (e){
            const behind = deviceWatched ? await device.read() ?? lastDevice : null;
            if (profileTimer !== null)
            {
                clearTimeout(profileTimer);
            }
            await stopProfiling().catch(()=>{});
            await drainLog();
            const stampOut = new Date().toISOString().replace(/[:.]/g, '-');
            let liveReport;
            let reason = await reportTimeout({
                reason: `${e instanceof Error ? e.message : String(e)}`
                    + `${deviceWatched ? ` -- ${describeDevice(behind)}` : ''}`
                    + `${options.log ? ` -- call log drained to ${options.log}` : ''}`,
                save(){
                    saveProfiles(stampOut);
                    for (const one of cpuProfiles ?? [])
                    {
                        console.log(describeProfile(one.url,
                            summarise(one.profile, one.windowMs), one.windowMs).join('\n'));
                    }
                },
                capture: async()=>(await cdp.send(
                    'Page.captureScreenshot', { format: 'png' }, sessionId)).data,
                stack: async()=>{
                    const stack = await pausedStack(cdp, sessionId);
                    // The page answers between the engine's turns: every layer's
                    // metrics as the run stands, since no report will come.
                    // A promise from the worker, a string from the page.
                    const live = await cdp.send('Runtime.evaluate', {
                        expression: 'window.__bottlify__.frameReport()', returnByValue: true,
                        awaitPromise: true,
                    }, sessionId).catch(()=>null);
                    if (live?.result?.value)
                    {
                        const path = join(REPORTS_DIR, `game-${stampOut}-live.json`);
                        liveReport = live.result.value;
                        writeFileSync(path, liveReport);
                        // And the frame presented last, which a page screenshot
                        // of a WebGPU canvas does not hold.
                        const shot = await cdp.send('Runtime.evaluate', {
                            expression: 'window.__bottlify__.frameShot()'
                                + '.then(function(s){ return JSON.stringify(s); })',
                            returnByValue: true, awaitPromise: true,
                        }, sessionId).catch(()=>null);
                        const frame = shot?.result?.value ? JSON.parse(shot.result.value) : null;
                        if (frame)
                        {
                            writeFileSync(join(REPORTS_DIR, `game-${stampOut}-frame.png`),
                                framePng(frame.width, frame.height, frame.pixels));
                        }
                        return `${stack}
the run as it stands: ${path}`;
                    }
                    return stack;
                },
                write: data=>writeFileSync(join(REPORTS_DIR, `game-${stampOut}.png`),
                    Buffer.from(data, 'base64')),
            });
            if (watching)
            {
                const lines = liveWriteWatch(liveReport);
                logWatch(lines);
                reason += '\n' + lines.join('\n');
            }
            return { ok: false, measured: false, pageUrl, events: thrown, reason };
        }
        finally
        {
            if (walkTimer !== null)
            {
                clearTimeout(walkTimer);
            }
            if (deviceTimer !== null)
            {
                clearInterval(deviceTimer);
            }
            if (shotsTimer !== null)
            {
                clearInterval(shotsTimer);
            }
            control?.close();
            stands?.end();
            if (framesPoll !== null)
            {
                clearInterval(framesPoll);
            }
            if (dumpTimer !== null)
            {
                clearTimeout(dumpTimer);
            }
            if (dumpPoll !== null)
            {
                clearInterval(dumpPoll);
            }
            if (watchTimer !== null)
            {
                clearInterval(watchTimer);
            }
        }

        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const shotPath = join(REPORTS_DIR, `game-${stamp}.png`);
        const reportPath = join(REPORTS_DIR, `game-${stamp}.txt`);
        if (profileTimer !== null)
        {
            clearTimeout(profileTimer);
        }
        await stopProfiling().catch(()=>{});
        saveProfiles(stamp, result.presentTimes ?? []);
        if (options.profileLoad)
        {
            console.log(`  ${describeLoadWindow(loadedAt, openingOf(result.seconds ?? []))}`);
        }
        // Every present's wall-clock time, for comparing two runs over the same
        // frames rather than the same seconds (tools/run/frame-span.mjs).
        writeFileSync(join(REPORTS_DIR, `game-${stamp}-presents.json`),
            JSON.stringify(result.presentTimes ?? []));
        if ((result.frameRecords ?? []).length > 0)
        {
            writeFileSync(join(REPORTS_DIR, `game-${stamp}-frames.json`),
                JSON.stringify(result.frameRecords));
        }
        if ((result.series ?? []).length > 0)
        {
            writeFileSync(join(REPORTS_DIR, `game-${stamp}-series.json`),
                JSON.stringify(result.series));
        }
        result.cpuProfiles = (cpuProfiles ?? []).map(one=>({
            url: one.url, windowMs: one.windowMs,
            summary: summarise(one.profile, one.windowMs, 40, result.memoryLayout ?? []),
            allocations: one.allocations
                ? heapSites(one.allocations, { interval: HEAP_INTERVAL }) : null,
            frames: framesIn(one, result.presentTimes ?? []),
        }));
        // The whole page: a picture taller than the window is cut off otherwise.
        // A window that is not drawn (Electron's hidden one) has none; the report stands.
        await cdp.send('Page.captureScreenshot',
            { format: 'png', captureBeyondViewport: true }, sessionId)
            .then(shot=>writeFileSync(shotPath, Buffer.from(shot.data, 'base64')))
            .catch(e=>console.log(`screenshot: not taken, ${e?.message ?? e}`));
        // The last presented frame as the engine read it back, beside the
        // page's screenshot: the screenshot is what the compositor showed at
        // the moment of the stop, the frame is what the program drew.
        for (const [index, one] of (result.snaps ?? []).entries())
        {
            // The first as -snap.png as before, every one also by its frame.
            const image = framePng(one.width, one.height, one.rgba);
            if (index === 0)
            {
                writeFileSync(join(REPORTS_DIR, `game-${stamp}-snap.png`), image);
            }
            writeFileSync(join(REPORTS_DIR, `game-${stamp}-snap-${one.frame}.png`), image);
        }
        delete result.snaps;
        if (result.audioCapture)
        {
            // Sixteen-bit stereo PCM behind a 44-byte RIFF header.
            const pcm = Buffer.from(result.audioCapture.pcm, 'base64');
            const rate = result.audioCapture.sampleRate;
            const head = Buffer.alloc(44);
            head.write('RIFF', 0);
            head.writeUInt32LE(36 + pcm.length, 4);
            head.write('WAVEfmt ', 8);
            head.writeUInt32LE(16, 16);
            head.writeUInt16LE(1, 20);
            head.writeUInt16LE(2, 22);
            head.writeUInt32LE(rate, 24);
            head.writeUInt32LE(rate * 4, 28);
            head.writeUInt16LE(4, 32);
            head.writeUInt16LE(16, 34);
            head.write('data', 36);
            head.writeUInt32LE(pcm.length, 40);
            writeFileSync(join(REPORTS_DIR, `game-${stamp}-audio.wav`), Buffer.concat([head, pcm]));
            delete result.audioCapture;
        }
        if (result.frameRgba && result.frame)
        {
            writeFileSync(join(REPORTS_DIR, `game-${stamp}-frame.png`), framePng(
                result.frame.width, result.frame.height, result.frameRgba));
            delete result.frameRgba;
        }
        if (options.journal && Array.isArray(result.journal))
        {
            const file = join(REPORTS_DIR, `game-${stamp}-journal.txt`);
            writeFileSync(file, result.journal.map((/** @type {any} */ record)=>
                `${record.time.toFixed(1)} ${record.levelName} ${record.category} ${record.text}`)
                .join(String.fromCharCode(10)));
            console.log(`journal: ${file}`);
        }

        await drainLog();
        if (watching && options.log)
        {
            logWatch(describeWriteWatch(result.cork?.writeWatch));
        }

        // Everything the program wrote, kept as files rather than as excerpts.
        // A game's own crash report is its account of what went wrong and beats
        // any trace taken from outside it -- but only if all of it survives.
        if (options.keepPipelines)
        {
            console.log(writeList(directory, result.pipelines));
            delete result.pipelines;
        }
        for (const file of result.files ?? [])
        {
            const name = `game-${stamp}-${file.path.replace(/[\\/:]+/g, '_')}`;
            const saved = join(REPORTS_DIR, name);
            writeFileSync(saved, file.base64 ? Buffer.from(file.base64, 'base64') : file.text,
                file.base64 ? undefined : 'latin1');
            file.saved = saved;
        }

        // The seed goes to its own file, not into the report.
        if (options.exportTranslations !== null)
        {
            if (result.translations)
            {
                writeFileSync(options.exportTranslations,
                    Buffer.from(result.translations, 'base64'));
                console.log(`translations: ${options.exportTranslations}`);
            }
            else
            {
                console.log('translations: none (no store)');
            }
            delete result.translations;
        }

        result.machine = await machine.end();
        result.stands = stands?.end();
        // The engine's thread has the frames, by its own clock.
        result.frameRecords &&= withoutHolds(result.frameRecords, stands?.holds('worker.js') ?? []);
        const text = describe(result, {
            title: manifest.title,
            version: manifest.version,
            entry: manifest.entry,
            executableBytes: executable.length,
            watchWrites: watching,
            instruments: options,
            mode: `${options.mode}, ${options.executors || 1} executor(s), cork`
                + ` ${settingsText(options.corkConfig ?? {})}`,
        }, options.calls, symbols);
        writeFileSync(reportPath, text);
        if (options.outputFile)
        {
            writeFileSync(options.outputFile, (result.output ?? [])
                .map((/** @type {string} */ line)=>line.replace(/^\[\d+\] /, '')).join(''));
        }
        // The store's keys put and missed (`traceStore` in --cork-config), for
        // comparing a cold run's keys with a warm run's.
        if (result.cork?.storeTrace)
        {
            writeFileSync(join(REPORTS_DIR, `game-${stamp}-store.json`),
                JSON.stringify(result.cork.storeTrace));
            delete result.cork.storeTrace;
        }
        // Every counted block (`blockProfile` in --cork-config), for tools/translator/cork-mix.mjs.
        if (result.cork?.blockCounts)
        {
            writeFileSync(join(REPORTS_DIR, `game-${stamp}-blocks.json`),
                JSON.stringify({ bundle: options.id, blocks: result.cork.blockCounts,
                    regions: result.cork.regionBytes }));
            delete result.cork.blockCounts;
            delete result.cork.regionBytes;
        }
        // Every executor's live regions (`regionRows` in --cork-config), for
        // tools/translator/two-writers.mjs.
        if (options.madeFile && result.cork?.madeLog)
        {
            writeFileSync(options.madeFile, JSON.stringify([result.cork,
                ...(result.executors?.remotes ?? []).map((/** @type {any} */ one)=>one.cork)]
                .map(cork=>cork?.madeLog ?? null)));
            // Megabytes of rows are the file's, not the report's.
            delete result.cork.madeLog.interpreted;
        }
        if (result.cork?.regionRows)
        {
            const path = join(REPORTS_DIR, `game-${stamp}-regions.json`);
            const rows = [{ index: 0, cork: result.cork }, ...result.executors?.remotes ?? []]
                .filter(({ cork })=>cork?.regionRows)
                .map(({ index, cork, answeredMsAgo, closed })=>{
                    const { regionRows, heldDigests } = cork;
                    delete cork.regionRows;
                    return { index, answeredMsAgo, closed, cork: { regionRows, heldDigests } };
                });
            writeFileSync(path, JSON.stringify(rows));
            console.log(`regions of executors ${rows.map(({ index })=>index).join(', ')}: ${path}`);
        }

        // The graphics layer's whole account as JSON beside the report: the
        // frame records, the presenter's copies by source, every counter --
        // what a black or a frozen picture is read from.
        for (const kept of result.graphics?.keptImages ?? [])
        {
            writeFileSync(join(REPORTS_DIR, `game-${stamp}-image-${kept.index}.png`),
                toPng(kept.width, kept.height, Buffer.from(kept.rgba, 'base64'),
                    { order: 'rgba', alpha: true }));
        }
        // Every kept frame's lines, one block a frame, beside the graphics
        // dump rather than inside it: tens of megabytes to grep.
        const everyDump = result.graphics?.device?.dumps ?? [];
        if (everyDump.length > 0)
        {
            writeFileSync(join(REPORTS_DIR, `game-${stamp}-dumps.txt`), everyDump
                .map((/** @type {any} */ one)=>`== frame ${one.frame}\n${one.lines.join('\n')}\n`)
                .join(''));
            delete result.graphics.device.dumps;
        }
        else if (options.dumpEvery > 0)
        {
            // Direct3D 7 to 9 and OpenGL keep them; any other API, or a run whose device
            // made no frame, has none to give.
            console.log(`dump-every: not measured for ${(result.graphics?.created ?? []).join(', ')
                || 'this run (no graphics API was made)'}`);
        }
        if (result.graphics)
        {
            delete result.graphics.keptImages;
            writeFileSync(join(REPORTS_DIR, `game-${stamp}-graphics.json`),
                JSON.stringify(result.graphics, null, 1));
        }
        // A file of its own: one line per draw is thousands of lines, which is
        // a thing to grep rather than a thing to read past.
        const drawn = result.graphics?.device?.lastDump ?? [];
        let drawsPath = null;
        if (drawn.length > 0)
        {
            drawsPath = join(REPORTS_DIR, `game-${stamp}-draws.txt`);
            writeFileSync(drawsPath, `${drawn.join('\n')}\n`);
        }
        if ((result.recorded ?? []).length > 0)
        {
            const path = join(REPORTS_DIR, `game-${stamp}-bridge.jsonl`);
            writeFileSync(path, `${result.recorded.map((/** @type {any} */ event)=>
                JSON.stringify(event)).join('\n')}\n`);
            console.log(`bridge:     ${result.recorded.length} events in ${path}`);
        }
        // Every shader the program compiled: its source and, beside it, what
        // the compiler made of it, disassembled -- a picture wrong in a shader
        // is read by comparing the two.
        if ((result.shaders ?? []).length > 0)
        {
            const shaderDirectory = join(REPORTS_DIR, `game-${stamp}-shaders`);
            mkdirSync(shaderDirectory, { recursive: true });
            result.shaders.forEach((/** @type {any} */ shader, /** @type {number} */ index)=>{
                const name = `${String(index).padStart(3, '0')}-${shader.profile}-${
                    String(shader.entry).replace(/[^\w]/g, '_')}`;
                // The program's macros and flags first, as the defines the
                // source was compiled under: the same text is many shaders.
                writeFileSync(join(shaderDirectory, `${name}.hlsl`), `${(shader.defines ?? [])
                    .map((/** @type {string[]} */ [key, value])=>`#define ${key} ${value}\n`)
                    .join('')}// flags 0x${(shader.flags ?? 0).toString(16)}\n${shader.source}`);
                // What its includes handed over, under their own names, so a
                // reference compiler can read the same tree.
                for (const [file, body] of Object.entries(shader.included ?? {}))
                {
                    writeFileSync(join(shaderDirectory, String(file).replace(/[\\/:*?"<>|]/g, '_')),
                        String(body));
                }
                const bytes = shader.tokens ? Buffer.from(shader.tokens, 'base64') : null;
                writeFileSync(join(shaderDirectory, `${name}.txt`), `${shader.messages}${bytes
                    ? listing(new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4))
                    : 'no bytecode\n'}`);
            });
            console.log(`shaders:    ${result.shaders.length} in ${shaderDirectory}`);
        }
        // The texels behind those draws, as images. A rectangle in a frame is
        // either something a draw put there or something already in what it
        // sampled, and only the texture itself tells those apart.
        for (const texture of result.graphics?.device?.textures ?? [])
        {
            const name = `game-${stamp}-${texture.id}-fmt${texture.format}`;
            writeFileSync(join(REPORTS_DIR, `${name}.png`),
                toPng(texture.width, texture.height, Buffer.from(texture.bgra, 'base64'),
                    { order: 'bgra', alpha: true }));
            if (texture.deviceBgra)
            {
                writeFileSync(join(REPORTS_DIR, `${name}-device.png`), toPng(
                    texture.width, texture.height, Buffer.from(texture.deviceBgra, 'base64'),
                    { order: 'bgra', alpha: true }));
            }
        }

        return {
            ok: result.ok === true,
            measured: true,
            adapter: gpu.adapter,
            browser: browser.browser,
            pageUrl,
            report: text,
            reportPath,
            drawsPath,
            screenshot: shotPath,
            events: thrown,
        };
    }
    finally
    {
        cdp?.close();
        await shutdown(browser);
        await server.close();
    }
}

/**
 * The arguments with a title's saved route behind them: `--route` reads
 * route.json beside the bundle, whose `args` are the clicks and keys that take
 * the title from its start to where `reaches` says. Behind, so a flag given by
 * hand wins over the route's.
 *
 * @param {string[]} argv
 */
function withRoute(argv){
    if (!argv.includes('--route'))
    {
        return argv;
    }
    const id = argv.find(argument=>!argument.startsWith('--'));
    const file = join(BUNDLES_DIR, id ?? '', 'route.json');
    if (!existsSync(file))
    {
        throw new Error(`--route: no route saved for ${id} (${file})`);
    }
    const route = JSON.parse(readFileSync(file, 'utf8'));
    console.log(`route: ${route.reaches ?? 'where it goes is not written'}`);
    return [...argv.filter(argument=>argument !== '--route'), ...route.args];
}

const options = parse(withRoute(process.argv.slice(2)));
if (!options.id)
{
    console.error(
        'usage: node tools/run/game.mjs <bundle-id> [--turns N] [--wait SECONDS] [--worker]');
    process.exit(2);
}

try
{
    const answer = await game(options);
    if (answer.report)
    {
        console.log(answer.report);
    }
    console.log(`report:     ${answer.reportPath ?? '-'}`);
    if (answer.drawsPath)
    {
        console.log(`draws:      ${answer.drawsPath}`);
    }
    console.log(`screenshot: ${answer.screenshot ?? '-'}`);
    for (const line of answer.events ?? [])
    {
        console.log(line);
    }
    if (!answer.measured)
    {
        console.error(answer.reason);
    }
    // Into a pipe stdout is written later: an exit now loses what is still
    // queued, the report's path among it after a long report.
    process.stdout.write('', ()=>process.exit(answer.ok ? 0 : 1));
}
catch (e){
    console.error(`game scenario failed: ${e.stack ?? e.message}`);
    process.exit(1);
}


/**
 * Bundle only the engine worker. Load from the stand itself so the transformed GL
 * imports and the chosen pacing are identical to the separate source modules.
 * Keep assets, nested workers and wasm relative to their original modules.
 *
 * @param {string} origin
 * @param {string} outdir
 */
async function buildCompactWorker(origin, outdir){
    const { build } = await import('esbuild');
    await build({
        entryPoints: { worker: '/sandbox/test/page/game/worker.js' },
        outdir, format: 'esm', target: 'es2022', platform: 'browser',
        splitting: true, bundle: true, minify: true,
        plugins: [{
            name: 'compact-worker',
            setup(builder){
                builder.onResolve({ filter: /.*/ }, ({ path, importer })=>{
                    if (path.startsWith('node:'))
                    {
                        return { external: true, path };
                    }
                    if (!path.startsWith('/') && !path.startsWith('.'))
                    {
                        throw new Error('game: unresolved worker import ' + path);
                    }
                    const url = new URL(path, origin + importer);
                    if (url.origin !== origin)
                    {
                        throw new Error('game: expected a local module');
                    }
                    return { path: url.pathname, namespace: 'stand' };
                });
                builder.onLoad({ filter: /.*/, namespace: 'stand' }, async({ path })=>{
                    const response = await fetch(origin + path, { redirect: 'error' });
                    if (!response.ok)
                    {
                        throw new Error('game: ' + path + ' returned ' + response.status);
                    }
                    const source = await response.text();
                    const here = 'new URL(' + JSON.stringify(path) + ',self.location.origin).href';
                    return { contents: source.replaceAll('import.meta.url', here),
                        loader: path.endsWith('.json') ? 'json' : 'js' };
                });
            },
        }],
    });
}
