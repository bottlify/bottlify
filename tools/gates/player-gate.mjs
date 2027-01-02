/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The player's way, in a browser: small programs (`fixtures/still-programs.mjs`) played by the
 * player page (`run/play/`) from the engine's build, the canvas in the graphics worker, and the
 * browser's own screenshot of it compared pixel for pixel with the same program's whose frames
 * come back to the engine's thread. The other picture gates take their frames from a sink and
 * never give the canvas away.
 *
 *     node tools/gates/player-gate.mjs [--only NAME] [--seconds 40] [--headed] [--rust]
 *         [--rust-as KEY] [--bitmap]
 *
 * `--bitmap` has the canvas stay the page's and each frame sent to it, as in Safari
 * (`device.shownBy`). `--rust-as KEY` is any value `graphics.rust` takes, which choose nothing now.
 *
 * Always on the software adapter. Exits 0 when all agree, 1 when one does not (the pictures are
 * left in `reports/`), 3 where the browser's screenshots have no WebGPU canvas in them: the
 * programs are played all the same, and judged by all but their pictures. A program the build
 * lacks a file for (a film without the video decoder) is said as not measured.
 */

import { execFileSync } from 'node:child_process';
import {
    existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STILL } from '../fixtures/still-programs.mjs';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint, openPage } from '../lib/cdp.mjs';
import { heapPaths } from '../lib/heap-paths.mjs';
import { REPO_ROOT, isMain, number, option } from '../lib/common.mjs';
import { ensureEntry, servePlayer } from '../run/play.mjs';

const REPORTS = join(REPO_ROOT, 'tools', 'gates', 'reports');
/** SwiftShader shows a WebGPU canvas, and reads back beside one, only with the last three. */
const SOFTWARE = ['--use-webgpu-adapter=swiftshader', '--enable-features=Vulkan',
    '--use-vulkan=swiftshader', '--use-angle=swiftshader'];
/** Chrome shows it so; its headless shell only with the flag, with which Chrome shows none. */
const FLAGS = [SOFTWARE, [...SOFTWARE, '--disable-vulkan-surface']];
/** The way compared with, and the player's. */
const WAYS = /** @type {const} */ (['pixels', 'canvas']);

/** The engine's worker: each program's own, but where it shows the frames itself. */
const ENGINE = 'engine.worker.js';
/** The page among its workers. */
const PAGE = 'the page';

/** What a program's pictures are of, by `picturesOf`: as it stands, and the next program's. */
const MOMENTS = ['', ' in the next program'];
/** The same of one that draws while its page is hidden (`later`). */
const HIDDEN_MOMENTS = ['', ' once hidden and shown again', ' after a frame drawn while hidden'];
/** How long a page stays hidden with nothing drawn meanwhile. */
const HIDDEN_FOR = 1500;

/** @param {number} ms */
const pause = ms=>new Promise(done=>setTimeout(done, ms));

/**
 * Run in a worker before its first line: what it asks of the browser's GPU, and each device made
 * or destroyed, is told to the page that stays (`DEVICES`), which an ended worker is not there to.
 */
const COUNTS = `(()=>{
    const gpu = navigator.gpu;
    const askAdapter = gpu?.requestAdapter;
    if (!askAdapter)
    {
        return;
    }
    // Each at its first use: this runs while the worker waits for the debugger, before its first
    // line, and Chrome 159's tab dies of either there.
    const by = ()=>location.pathname.split('/').at(-1);
    let channel = null;
    const told = { postMessage: what=>
        (channel ??= new BroadcastChannel('gpu-devices')).postMessage(what) };
    gpu.requestAdapter = async function(...args){
        told.postMessage({ by: by(), asked: 'adapters' });
        const adapter = await askAdapter.apply(gpu, args);
        const askDevice = adapter?.requestDevice;
        if (adapter)
        {
            adapter.requestDevice = function(...how){
                told.postMessage({ by: by(), asked: 'devices' });
                return askDevice.apply(adapter, how).then(device=>{
                    const id = Math.random();
                    const { destroy } = device;
                    told.postMessage({ id, made: true });
                    device.destroy = function(){
                        told.postMessage({ id, made: false });
                        return destroy.apply(device);
                    };
                    return device;
                });
            };
        }
        return adapter;
    };
})()`;

/** In the page that stays: the devices made by the others and not destroyed, and what was asked
 * by each worker's file. */
const DEVICES = `new BroadcastChannel('gpu-devices').onmessage = ({ data })=>{
    globalThis.__gpuDevices ??= { made: 0, left: new Set(), asked: {} };
    const { left, asked } = globalThis.__gpuDevices;
    if (data.asked)
    {
        (asked[data.by] ??= { adapters: 0, devices: 0 })[data.asked]++;
        return;
    }
    data.made ? (globalThis.__gpuDevices.made++, left.add(data.id)) : left.delete(data.id);
}; true`;

const STATUS = 'document.getElementById(\'status\')?.textContent ?? \'\'';

/**
 * @param {CdpEndpoint} cdp @param {string} sessionId @param {string} expression
 * @returns {Promise<any>}
 */
async function evaluate(cdp, sessionId, expression){
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true, userGesture: true }, sessionId);
    if (exceptionDetails)
    {
        throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    }
    return result.value;
}

/**
 * @param {string} folder @param {string} name @param {Uint8Array} program
 * @param {Record<string, Uint8Array>} [beside]  other files of its folder
 */
export async function packBottle(folder, name, program, beside = {}){
    const files = join(folder, 'files', name);
    mkdirSync(files, { recursive: true });
    for (const [file, bytes] of Object.entries({ 'still.exe': program, ...beside }))
    {
        writeFileSync(join(files, file), bytes);
    }
    execFileSync(process.execPath, [join(REPO_ROOT, 'tools', 'bundles', 'make-btl.mjs'), 'pack',
        files, name, '--entry=still.exe'], { stdio: ['ignore', 'ignore', 'inherit'],
        env: { ...process.env, BOTTLIFY_BUNDLES: join(folder, 'bundles') } });
    await ensureEntry(join(folder, 'bundles', name));
}

/**
 * The page's canvas once it stands still, and where the program `ends` again with the next in the
 * same canvas: the browser's screenshots of it, as PNG in base64. One that draws `later` has its
 * page hidden and shown twice: with no frame meanwhile, and for the frame.
 *
 * @param {CdpEndpoint} cdp @param {string} url @param {boolean} ends @param {number} seconds
 * @param {boolean} kept  its graphics worker lives on past the run, and is to hold none of it: the
 *     engine's thread ends with it
 * @param {boolean} later @param {boolean} falls
 * @param {string | null} says  a line of the program's the picture waits for
 */
async function picturesOf(cdp, url, ends, seconds, kept, later, falls, says){
    const { targetId, sessionId } = await openPage(cdp, url);
    let crashed = false;
    const off = cdp.on('Inspector.targetCrashed', (_params, from)=>{
        crashed ||= from === sessionId;
    });
    await cdp.send('Inspector.enable', {}, sessionId);
    let saidIt = says === null;
    const offSaid = cdp.on('Runtime.consoleAPICalled', ({ args }, from)=>{
        saidIt ||= from === sessionId && String(args[0]?.value).includes(says ?? '');
    });
    await cdp.send('Runtime.enable', {}, sessionId);
    // The page's workers, and theirs: each on a session of its own.
    const auto = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
    /** The workers' sessions, by their files' names. @type {Record<string, string>} */
    const workers = { [PAGE]: sessionId };
    const offWorkers = cdp.on('Target.attachedToTarget', ({ sessionId: worker, targetInfo })=>{
        const file = targetInfo.url.split('/').at(-1);
        // Each in turn, and the worker's first line after them all.
        Promise.all([
            cdp.send('Target.setAutoAttach', auto, worker),
            ...targetInfo.type === 'worker' ? [cdp.send('Runtime.evaluate',
                { expression: COUNTS }, worker)] : [],
            cdp.send('Runtime.runIfWaitingForDebugger', {}, worker),
        ]).catch(()=>{});
        if (targetInfo.type === 'worker')
        {
            workers[file] = worker;
        }
    });
    const offEnded = cdp.on('Target.detachedFromTarget', ({ sessionId: worker })=>{
        for (const file of Object.keys(workers).filter(one=>workers[one] === worker))
        {
            delete workers[file];
        }
    });
    await cdp.send('Target.setAutoAttach', auto, sessionId);
    /**
     * The memories a worker still reaches, garbage collected before: once a run ended all of them,
     * and while one is on the shared ones, which are runs' - a renderer in Rust has its own.
     *
     * @param {string} file @param {boolean} ended
     */
    const memories = async(file, ended)=>{
        const session = workers[file];
        if (!session)
        {
            throw new Error(`no ${file} was found, its memory not measured`);
        }
        const { result } = await cdp.send('Runtime.evaluate',
            { expression: 'WebAssembly.Memory.prototype' }, session);
        const { objects } = await cdp.send('Runtime.queryObjects',
            { prototypeObjectId: result.objectId }, session);
        const { result: count } = await cdp.send('Runtime.callFunctionOn', { returnByValue: true,
            objectId: objects.objectId, functionDeclaration: `function(){ return ${ended}
                ? this.length
                : this.filter(m=>m.buffer instanceof SharedArrayBuffer).length; }` },
        session);
        await cdp.send('Runtime.releaseObject', { objectId: objects.objectId }, session);
        return count.value;
    };
    /** Who holds each memory a worker reaches, by a snapshot of its heap. @param {string} file */
    const holders = async file=>{
        /** @type {string[]} */
        const parts = [];
        const offParts = cdp.on('HeapProfiler.addHeapSnapshotChunk', ({ chunk }, from)=>{
            if (from === workers[file])
            {
                parts.push(chunk);
            }
        });
        try
        {
            await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false },
                workers[file], 60000);
            return heapPaths(JSON.parse(parts.join('')), /^Memory$/)
                .map(steps=>`\n  held by ${steps.join('\n    ')}`).join('');
        }
        catch (e){
            return `, by whom is not known: ${e instanceof Error ? e.message : e}`;
        }
        finally
        {
            offParts();
        }
    };
    /** @param {string} expression */
    const ask = expression=>evaluate(cdp, sessionId, expression);
    const deadline = Date.now() + seconds * 1000;
    /**
     * Looks until `look` answers something.
     *
     * @template T @param {string} what @param {() => Promise<T | null | false>} look
     * @returns {Promise<T>}
     */
    const until = async(what, look)=>{
        while (Date.now() < deadline)
        {
            await pause(400);
            if (crashed)
            {
                throw new Error('the page crashed');
            }
            const found = await look();
            if (found)
            {
                return found;
            }
        }
        throw new Error(`${what} not within ${seconds} s (${await ask(STATUS)})`);
    };
    const still = ()=>{
        let before = '';
        return until('a picture that stands still', async()=>{
            const clip = await ask(`(()=>{ const { x, y, width, height } =
                document.getElementById('screen').getBoundingClientRect();
                return { x, y, width, height, scale: 1 }; })()`);
            const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', clip },
                sessionId);
            const same = data === before;
            before = data;
            return same && data;
        });
    };
    try
    {
        await until('the page', ()=>ask('document.getElementById(\'start\')?.hidden === false'));
        /** The engine's session of the program played last. */
        let playedBy = '';
        const play = async()=>{
            playedBy = '';
            await ask('document.getElementById(\'start\').click()');
            await until('the last frame', async()=>{
                playedBy ||= workers[ENGINE];
                const status = await ask(STATUS);
                if (/^failed/.test(status) || !ends && /^exited/.test(status))
                {
                    throw new Error(status);
                }
                return saidIt && (ends ? /^exited/ : /\d+×\d+/).test(status);
            });
            return still();
        };
        const pictures = [];
        // Another program in the same canvas, which was given away for good.
        for (let programs = ends || falls ? 2 : 1; programs > 0; programs--)
        {
            pictures.push(await play());
            // It says it exited before its app is disposed of, and the worker out of the run.
            const runs = ends ? 0 : 1;
            kept && ends && await until('the end of its engine\'s thread', async()=>
                playedBy !== workers[ENGINE]);
            for (const file of [ENGINE, ...ends ? [PAGE] : [],
                ...kept ? ['graphics.worker.js'] : []])
            {
                let held = -1;
                await until(`${file} with the memory of ${runs} runs`, async()=>{
                    held = await memories(file, ends);
                    return held === runs;
                }).catch(async e=>{
                    throw new Error(`${e.message}, it holds ${held}${await holders(file)}`);
                });
            }
            if (falls && programs > 1)
            {
                // The canvas is with the page's graphics worker and outlives the engine; one that
                // shows the frames itself would take it along, and is let end.
                kept && await cdp.send('Runtime.evaluate', { expression:
                    'setTimeout(()=>{ throw new Error(\'broken on purpose\'); }, 0)' },
                workers[ENGINE]);
                kept && await until('the failure told', async()=>/^failed/.test(await ask(STATUS)));
                await ask('window.bottlify.dispose().then(()=>true)');
            }
        }
        const presentedNow = async()=>(await ask('window.bottlify.presented()')).count;
        /**
         * The page behind another tab while `meanwhile` goes on.
         *
         * @param {() => Promise<any>} meanwhile
         */
        const hidden = async meanwhile=>{
            const seen = (/** @type {string} */ state)=>until(`the page ${state}`,
                ()=>ask(`document.visibilityState === '${state}'`));
            const { targetId: over } = await cdp.send('Target.createTarget',
                { url: 'about:blank' });
            try
            {
                await cdp.send('Target.activateTarget', { targetId: over });
                await seen('hidden');
                await meanwhile();
            }
            finally
            {
                await cdp.send('Target.activateTarget', { targetId });
                await cdp.send('Target.closeTarget', { targetId: over });
            }
            await seen('visible');
        };
        if (later)
        {
            const before = await presentedNow();
            await hidden(()=>pause(HIDDEN_FOR));
            pictures.push(await still());
            await hidden(async()=>{
                if (await presentedNow() !== before)
                {
                    throw new Error('not measured: the program drew before its page was hidden');
                }
                await until('a frame drawn while hidden', async()=>await presentedNow() > before);
            });
            pictures.push(await still());
        }
        // A program that ended answers nothing more: its worker was asked above.
        const { count, notRecorded } = ends
            ? { count: 'its frames', notRecorded: kept || undefined }
            : await ask('window.bottlify.presented()');
        return { pictures, count, inWorker: notRecorded !== undefined };
    }
    finally
    {
        off();
        offSaid();
        offWorkers();
        offEnded();
        await cdp.send('Target.closeTarget', { targetId }).catch(()=>{});
    }
}

/**
 * What is left on the GPU by the pages that are gone: null once every device they made was
 * destroyed, which a browser's graphics process may otherwise keep.
 *
 * @param {CdpEndpoint} cdp @param {string} sessionId  the page that stays
 */
async function devicesLeft(cdp, sessionId){
    let made = 0;
    let left = 0;
    for (let looks = 0; looks < 20; looks++)
    {
        [made, left] = await evaluate(cdp, sessionId,
            '[globalThis.__gpuDevices?.made ?? 0, globalThis.__gpuDevices?.left.size ?? 0]');
        if (made > 0 && left === 0)
        {
            return null;
        }
        await pause(100);
    }
    await evaluate(cdp, sessionId, 'globalThis.__gpuDevices?.left.clear()');
    return `the page went and ${left} of the ${made} GPU devices made so far were not destroyed`;
}

/**
 * Two screenshots, looked at in a page: where they differ, and what the second has at each sample.
 *
 * @param {CdpEndpoint} cdp @param {string} sessionId @param {string[]} pictures
 * @param {import('../fixtures/still-programs.mjs').Sample[]} samples
 * @returns {Promise<{ sizes: string[], differing: number, first: number[] | null,
 *     wrong: string[][] }>}
 */
const compare = (cdp, sessionId, pictures, samples)=>evaluate(cdp, sessionId, `(async()=>{
            const samples = ${JSON.stringify(samples)};
            const [a, b] = await Promise.all(${JSON.stringify(pictures)}.map(async data=>{
                const image = await createImageBitmap(await (await fetch(
                    'data:image/png;base64,' + data)).blob());
                const context = new OffscreenCanvas(image.width, image.height).getContext('2d');
                context.drawImage(image, 0, 0);
                return context.getImageData(0, 0, image.width, image.height);
            }));
            const sizes = [a, b].map(({ width, height })=>width + 'x' + height);
            const at = ({ data, width }, x, y)=>[0, 1, 2].reduce((rgb, i)=>
                rgb * 256 + (data[(y * width + x) * 4 + i] ?? 0), 0);
            const hex = rgb=>rgb.toString(16).padStart(6, '0');
            const wrong = [a, b].map(image=>samples.filter(({ x, y, rgb })=>
                at(image, x, y) !== rgb).map(({ x, y, rgb })=>x + ',' + y + ' is '
                + hex(at(image, x, y)) + ', not ' + hex(rgb)));
            let differing = 0;
            let first = null;
            for (let i = 0; sizes[0] === sizes[1] && i < a.data.length; i += 4)
            {
                if ([0, 1, 2].some(k=>a.data[i + k] !== b.data[i + k]))
                {
                    differing++;
                    first ??= [i / 4 % a.width, Math.floor(i / 4 / a.width)];
                }
            }
            return { sizes, differing, first, wrong };
        })()`);

/**
 * A browser on the software adapter whose screenshots have a WebGPU canvas in them, tried on one
 * cleared red; null where none has: every picture would be the same black.
 *
 * @param {boolean} headed @param {string} page  any of the server's
 */
async function browserThatShows(headed, page){
    for (const extraFlags of FLAGS)
    {
        const browser = await launchWithGpu({ headed, extraFlags });
        const cdp = new CdpEndpoint(browser.browserWs);
        try
        {
            await cdp.open();
            const { sessionId } = await openPage(cdp, page);
            await pause(500);
            const drawn = await evaluate(cdp, sessionId, `(async()=>{
                const device = await (await navigator.gpu?.requestAdapter())?.requestDevice();
                const canvas = document.createElement('canvas');
                canvas.style = 'position: fixed; left: 0; top: 0; z-index: 9';
                canvas.width = canvas.height = 64;
                document.body.append(canvas);
                const context = canvas.getContext('webgpu');
                if (!device || !context)
                {
                    return false;
                }
                context.configure({ device, format: 'bgra8unorm', alphaMode: 'opaque' });
                const encoder = device.createCommandEncoder();
                encoder.beginRenderPass({ colorAttachments: [{
                    view: context.getCurrentTexture().createView(), loadOp: 'clear',
                    storeOp: 'store', clearValue: [1, 0, 0, 1] }] }).end();
                device.queue.submit([encoder.finish()]);
                return true;
            })()`);
            await pause(500);
            if (drawn)
            {
                const { data } = await cdp.send('Page.captureScreenshot', { format: 'png',
                    clip: { x: 0, y: 0, width: 64, height: 64, scale: 1 } }, sessionId, 8000);
                const { wrong } = await compare(cdp, sessionId, [data, data],
                    [{ x: 32, y: 32, rgb: 0xff0000 }]);
                if (wrong[0].length === 0)
                {
                    return { browser, cdp, sessionId };
                }
            }
        }
        catch (e){
            console.error(`a browser that did not answer: ${e instanceof Error ? e.message : e}`);
        }
        cdp.close();
        await shutdown(browser);
    }
    return null;
}

/**
 * A browser on the software adapter whose screenshots lack the canvas.
 *
 * @param {boolean} headed @param {string} page  any of the server's
 */
async function browserWithout(headed, page){
    const browser = await launchWithGpu({ headed, extraFlags: SOFTWARE.slice(0, 1) });
    const cdp = new CdpEndpoint(browser.browserWs);
    await cdp.open();
    return { browser, cdp, sessionId: (await openPage(cdp, page)).sessionId };
}

/**
 * The player runs the build and not the sources: one older than a source of the product's would
 * be judged in the place of what is in the tree.
 */
export function refuseStaleBuild(root = REPO_ROOT){
    const build = join(root, 'modules', 'core', 'dist', 'core.js');
    if (!existsSync(build))
    {
        throw new Error('the engine has no build: run npm run build first');
    }
    const built = statSync(build).mtimeMs;
    for (const name of ['core', 'cork'])
    {
        const source = join(root, 'modules', name, 'src');
        const newer = /** @type {string[]} */ (readdirSync(source, { recursive: true })).find(file=>
            file.endsWith('.js') && !/\.(?:i?test|fixture)\.js$/.test(file)
                && statSync(join(source, file)).mtimeMs > built);
        if (newer !== undefined)
        {
            throw new Error(`the build is older than modules/${name}/src/${newer}:`
                + ' run npm run build first');
        }
    }
}

/**
 * @param {{ only?: string, seconds?: number, headed?: boolean, rust?: boolean | string,
 *     bitmap?: boolean }} [options]
 * @returns {Promise<{ available: boolean, said: string[], failed: string[],
 *     unmeasured: string[] }>}
 */
export async function playerGate({ only, seconds = 40, headed = false, rust = false,
    bitmap = false } = {})
{
    const listed = Object.keys(STILL).filter(name=>!only || name === only);
    if (listed.length === 0)
    {
        throw new Error(`no program ${only}: ${Object.keys(STILL).join(', ')}`);
    }
    refuseStaleBuild();
    /** @param {string} name */
    const lacks = name=>{
        const { needs } = STILL[name];
        return needs !== undefined
            && !existsSync(join(REPO_ROOT, 'modules', 'core', 'dist', needs));
    };
    const names = listed.filter(name=>!lacks(name));
    const unmeasured = listed.filter(lacks)
        .map(name=>`${name}: the build has no ${STILL[name].needs}`);
    const folder = mkdtempSync(join(tmpdir(), 'bottlify-player-'));
    /** @type {string[]} */
    const said = [];
    /** @type {string[]} */
    const failed = [];
    /** @type {Awaited<ReturnType<typeof servePlayer>> | null} */
    let server = null;
    /** @type {Awaited<ReturnType<typeof browserThatShows>>} */
    let shows = null;
    try
    {
        for (const name of names)
        {
            await packBottle(folder, name, STILL[name].program(), STILL[name].files?.());
        }
        server = await servePlayer({ bundles: join(folder, 'bundles') });
        const base = `http://127.0.0.1:${server.port}/`;
        shows = await browserThatShows(headed, base);
        const pictured = shows !== null;
        shows ??= await browserWithout(headed, base);
        const { cdp, sessionId } = shows;
        await evaluate(cdp, sessionId, DEVICES);
        for (const name of names)
        {
            const { samples, ends = false, falls = false, ownDevice = false, concurrency = 1,
                executors = 1, later = null, says = null }
                = STILL[name];
            try
            {
                /** @type {Awaited<ReturnType<typeof picturesOf>>[]} */
                const shown = [];
                /** @type {string[]} */
                const gone = [];
                /** What each way's engines asked of the GPU. @type {{ adapters: number,
                 *     devices: number }[]} */
                const asked = [];
                for (const way of WAYS)
                {
                    shown.push(await picturesOf(cdp, `${base}?bottle=${name}&graphics=${way}`
                        + `&concurrency=${concurrency}&cores=${executors}`
                        + (way === 'canvas' && rust ? `&rust=${rust === true ? '1' : rust}` : '')
                        + (bitmap && way === 'canvas' ? '&shown=bitmap' : ''),
                    ends, seconds, way === 'canvas', later !== null, falls, says).catch(e=>{
                        throw new Error(`${way}: ${e.message}`);
                    }));
                    const left = await devicesLeft(cdp, sessionId);
                    left && gone.push(`${way}: ${left}`);
                    asked.push(await evaluate(cdp, sessionId, `(()=>{
                        const all = globalThis.__gpuDevices?.asked ?? {};
                        const its = all['${ENGINE}'] ?? { adapters: 0, devices: 0 };
                        delete all['${ENGINE}'];
                        return its; })()`));
                }
                const faults = shown.flatMap(({ inWorker }, i)=>(
                    inWorker === (WAYS[i] === 'canvas') ? []
                        : [`${WAYS[i]}: the canvas was ${inWorker ? '' : 'not '}in the worker`]));
                faults.push(...gone);
                // The worker's draws and shows: the engine has one only for a program that draws
                // on its thread, and where the frames come back to it.
                for (const [i, { adapters, devices }] of asked.entries())
                {
                    const wanted = WAYS[i] === 'canvas' && !ownDevice ? 0 : ends || falls ? 2 : 1;
                    faults.push(...adapters === wanted && devices === wanted ? []
                        : [`${WAYS[i]}: the engine asked for ${adapters} adapters and ${devices}`
                            + ` devices, not ${wanted}`]);
                }
                for (const [at, when] of (later ? HIDDEN_MOMENTS : MOMENTS.slice(0, ends || falls
                    ? 2 : 1))
                    .entries())
                {
                    if (!pictured)
                    {
                        break;
                    }
                    const { sizes, differing, first, wrong } = await compare(cdp, sessionId,
                        shown.map(({ pictures })=>pictures[at]),
                        later && at === 2 ? later : samples);
                    faults.push(
                        ...sizes[0] === sizes[1] ? []
                            : [`the sizes differ${when}: ${sizes.join(' and ')}`],
                        ...differing ? [`${differing} pixels differ${when}, the first at ${first}`]
                            : [],
                        ...wrong.flatMap((each, i)=>each.map(one=>`${WAYS[i]}: ${one}${when}`)));
                }
                said.push(`${name}: ${shown.map(({ count }, i)=>
                    `${count} shown by ${WAYS[i]}`).join(', ')}`);
                if (faults.length)
                {
                    mkdirSync(REPORTS, { recursive: true });
                    shown.forEach(({ pictures }, i)=>pictures.forEach((data, at)=>
                        writeFileSync(join(REPORTS, `player-${name}-${WAYS[i]}-${at}.png`),
                            Buffer.from(data, 'base64'))));
                    failed.push(`${name}: ${faults.join('; ')}`);
                }
            }
            catch (e){
                failed.push(`${name}: ${e instanceof Error ? e.message : e}`);
            }
        }
        return { available: pictured, said, failed, unmeasured };
    }
    finally
    {
        if (shows)
        {
            shows.cdp.close();
            await shutdown(shows.browser);
        }
        await server?.close();
        rmSync(folder, { recursive: true, force: true });
    }
}

if (isMain(import.meta.url))
{
    const argv = process.argv.slice(2);
    const { available, said, failed, unmeasured } = await playerGate({
        only: option(argv, '--only', undefined),
        seconds: number(argv, '--seconds', 40), headed: argv.includes('--headed'),
        rust: option(argv, '--rust-as', undefined) ?? argv.includes('--rust'),
        bitmap: argv.includes('--bitmap') });
    said.forEach(line=>console.log(line));
    unmeasured.forEach(line=>console.error(`NOT MEASURED ${line}`));
    if (said.length === 0 && failed.length === 0)
    {
        process.exit(3);
    }
    if (!available && failed.length === 0)
    {
        console.error('not measured: no WebGPU canvas of this browser is in its screenshots');
        process.exit(3);
    }
    failed.forEach(line=>console.error(`FAILED ${line}`));
    console.log(failed.length ? `player gate: ${failed.length} of the programs failed`
        : `player gate: ${said.length} programs, the canvas the same both ways`);
    process.exit(failed.length ? 1 : 0);
}
