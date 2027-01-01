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
 * never give the canvas away. Two programs that draw frame after frame are counted beside them:
 * the canvas is given a picture each refresh of the display and no more, by the frame's own submit
 * where the program keeps to the display.
 *
 *     node tools/gates/player-gate.mjs [--only NAME] [--seconds 40] [--headed] [--rust]
 *         [--bitmap]
 *
 * `--bitmap` has the canvas stay the page's and each frame sent to it, as in Safari
 * (`device.shownBy`). Direct3D 7 to 9 is drawn in Rust as by any run; OpenGL in JavaScript, which
 * programs with GLSL still are, and with `--rust` in Rust on the canvas's side (`graphics.rust`).
 *
 * Always on the software adapter. Exits 0 when all agree, 1 when one does not (the pictures are
 * left in `reports/`), 3 where the browser's screenshots have no WebGPU canvas in them.
 */

import { execFileSync } from 'node:child_process';
import {
    existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { glFramesProgram } from '../fixtures/gl-frames-program.mjs';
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

/** The engine's worker, which plays one program after another. */
const ENGINE = 'engine.worker.js';

/** What a program's pictures are of, by `picturesOf`: as it stands, and the next program's. */
const MOMENTS = ['', ' in the next program'];
/** The same of one that draws while its page is hidden (`later`). */
const HIDDEN_MOMENTS = ['', ' once hidden and shown again', ' after a frame drawn while hidden'];
/** How long a page stays hidden with nothing drawn meanwhile. */
const HIDDEN_FOR = 1500;

/** @param {number} ms */
const pause = ms=>new Promise(done=>setTimeout(done, ms));

/**
 * Run in a worker before its first line: what it asks of the browser's GPU is counted, and each
 * device made or destroyed is told to the page that stays (`DEVICES`).
 */
const COUNTS = `(()=>{
    const gpu = navigator.gpu;
    const askAdapter = gpu?.requestAdapter;
    if (!askAdapter)
    {
        return;
    }
    const asked = globalThis.__gpuAsked = { adapters: 0, devices: 0 };
    gpu.requestAdapter = async function(...args){
        asked.adapters++;
        const adapter = await askAdapter.apply(gpu, args);
        const askDevice = adapter?.requestDevice;
        if (adapter)
        {
            adapter.requestDevice = function(...how){
                asked.devices++;
                return askDevice.apply(adapter, how).then(device=>{
                    const told = new BroadcastChannel('gpu-devices');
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

/** In the page that stays: the devices made by the others and not destroyed. */
const DEVICES = `new BroadcastChannel('gpu-devices').onmessage = ({ data })=>{
    globalThis.__gpuDevices ??= { made: 0, left: new Set() };
    const { left } = globalThis.__gpuDevices;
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
 */
export async function packBottle(folder, name, program){
    const files = join(folder, 'files', name);
    mkdirSync(files, { recursive: true });
    writeFileSync(join(files, 'still.exe'), program);
    execFileSync(process.execPath, [join(REPO_ROOT, 'tools', 'bundles', 'make-btl.mjs'), 'pack',
        files, name, '--entry=still.exe'], { stdio: ['ignore', 'ignore', 'inherit'],
        env: { ...process.env, BOTTLIFY_BUNDLES: join(folder, 'bundles') } });
    await ensureEntry(join(folder, 'bundles', name));
}

/**
 * A page's workers, and theirs: each on a session of its own, `first` evaluated in it before a line
 * of its own.
 *
 * @param {CdpEndpoint} cdp @param {string} first
 */
function workersOf(cdp, first){
    const auto = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
    /** Their sessions, by their files' names. @type {Record<string, string>} */
    const workers = {};
    const off = cdp.on('Target.attachedToTarget', ({ sessionId: worker, targetInfo })=>{
        const file = targetInfo.url.split('/').at(-1);
        // Each in turn, and the worker's first line after them all.
        Promise.all([
            cdp.send('Target.setAutoAttach', auto, worker),
            ...targetInfo.type === 'worker' ? [cdp.send('Runtime.evaluate',
                { expression: first }, worker)] : [],
            cdp.send('Runtime.runIfWaitingForDebugger', {}, worker),
        ]).catch(()=>{});
        if (targetInfo.type === 'worker')
        {
            workers[file] = worker;
        }
    });
    return { workers, off,
        watch: (/** @type {string} */ sessionId)=>cdp.send('Target.setAutoAttach', auto, sessionId) };
}

/**
 * The page's canvas once it stands still, and where the program `ends` again with the next in the
 * same canvas: the browser's screenshots of it, as PNG in base64. One that draws `later` has its
 * page hidden and shown twice: with no frame meanwhile, and for the frame.
 *
 * @param {CdpEndpoint} cdp @param {string} url @param {boolean} ends @param {number} seconds
 * @param {boolean} kept  its graphics worker lives on past the run as the engine's does, and is
 *     to hold none of it
 * @param {boolean} later
 */
async function picturesOf(cdp, url, ends, seconds, kept, later){
    const { targetId, sessionId } = await openPage(cdp, url);
    let crashed = false;
    const off = cdp.on('Inspector.targetCrashed', (_params, from)=>{
        crashed ||= from === sessionId;
    });
    await cdp.send('Inspector.enable', {}, sessionId);
    const { workers, off: offWorkers, watch } = workersOf(cdp, COUNTS);
    /** What that worker asked of the browser's GPU. @param {string} file */
    const askedOf = async file=>{
        const { result } = await cdp.send('Runtime.evaluate', { returnByValue: true,
            expression: 'globalThis.__gpuAsked' }, workers[file]);
        if (typeof result.value?.devices !== 'number')
        {
            throw new Error(`what ${file} asked of the GPU was not counted`);
        }
        return result.value;
    };
    await watch(sessionId);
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
        const play = async()=>{
            await ask('document.getElementById(\'start\').click()');
            await until('the last frame', async()=>{
                const status = await ask(STATUS);
                if (/^failed/.test(status) || !ends && /^exited/.test(status))
                {
                    throw new Error(status);
                }
                return (ends ? /^exited/ : /\d+×\d+/).test(status);
            });
            return still();
        };
        const pictures = [];
        // Another program in the same canvas, which was given away for good.
        for (let programs = ends ? 2 : 1; programs > 0; programs--)
        {
            pictures.push(await play());
            // It says it exited before its app is disposed of, and the worker out of the run.
            const runs = ends ? 0 : 1;
            for (const file of [ENGINE, ...kept ? ['graphics.worker.js'] : []])
            {
                let held = -1;
                await until(`${file} with the memory of ${runs} runs`, async()=>{
                    held = await memories(file, ends);
                    return held === runs;
                }).catch(async e=>{
                    throw new Error(`${e.message}, it holds ${held}${await holders(file)}`);
                });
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
        return { pictures, count, inWorker: notRecorded !== undefined,
            engineAsked: await askedOf(ENGINE) };
    }
    finally
    {
        off();
        offWorkers();
        await cdp.send('Target.closeTarget', { targetId }).catch(()=>{});
    }
}

/** What a worker gives its canvas and its GPU's queue, counted from the first look on. A worker
 * stopped before its first line has not these interfaces yet, and the engine keeps the queue's
 * method as it makes its device: looked at from the worker's start until it answers. */
const GIVEN = `(()=>{
    if (globalThis.__given || !globalThis.GPUQueue)
    {
        return globalThis.__given && { ...__given, at: performance.now() };
    }
    const given = globalThis.__given = { pictures: 0, submits: 0 };
    const counted = (type, name, of)=>{
        const was = type?.prototype[name];
        if (was)
        {
            type.prototype[name] = function(...args){
                given[of]++;
                return was.apply(this, args);
            };
        }
    };
    counted(globalThis.GPUCanvasContext, 'getCurrentTexture', 'pictures');
    counted(globalThis.GPUQueue, 'submit', 'submits');
})()`;
/** Programs that draw frame after frame, and whether each waits for its display. A still one says
 * nothing of a canvas that stopped at its first picture. */
const MOVING = { 'moving-fast': { frames: 4000, vsync: false },
    'moving-paced': { frames: 300, vsync: true } };
/** Pictures a second a canvas on a display of 60 Hz is given, at the least and the most. */
const PICTURES = [45, 80];

/**
 * How many pictures the canvas of a program that moves is given a second, and how many submits
 * each of its frames takes, over the run without its first and last half second.
 *
 * @param {CdpEndpoint} cdp @param {string} url @param {number} seconds
 */
async function movingOf(cdp, url, seconds){
    const { targetId, sessionId } = await openPage(cdp, url);
    const { workers, off, watch } = workersOf(cdp, '');
    await watch(sessionId);
    const ask = (/** @type {string} */ expression)=>evaluate(cdp, sessionId, expression);
    const deadline = Date.now() + seconds * 1000;
    /** @type {{ pictures: number, submits: number, at: number }[]} */
    const looks = [];
    try
    {
        while (await ask('document.getElementById(\'start\')?.hidden !== false'))
        {
            await pause(200);
        }
        await ask('document.getElementById(\'start\').click()');
        for (let status = ''; !/^exited/.test(status); status = await ask(STATUS))
        {
            if (Date.now() > deadline || /^failed/.test(status))
            {
                throw new Error(`the program did not end: ${status}`);
            }
            await pause(looks.length > 0 ? 250 : 5);
            const session = workers['graphics.worker.js'];
            const { result } = session ? await cdp.send('Runtime.evaluate', { returnByValue: true,
                expression: GIVEN }, session) : { result: {} };
            result.value && looks.push(result.value);
        }
        const moving = looks.filter((look, k)=>k > 0 && look.submits > looks[k - 1].submits)
            .slice(2, -2);
        if (moving.length < 3)
        {
            throw new Error(`not measured: ${moving.length} looks while it moved`);
        }
        const [first, last] = [moving[0], /** @type {any} */ (moving.at(-1))];
        const took = (last.at - first.at) / 1000;
        return { pictures: (last.pictures - first.pictures) / took,
            submits: (last.submits - first.submits) / took };
    }
    finally
    {
        off();
        await cdp.send('Target.closeTarget', { targetId }).catch(()=>{});
    }
}

/** What is wrong with what a moving program's canvas was given; empty for nothing.
 * @param {{ pictures: number, submits: number }} given @param {boolean} vsync */
export function movingFaults({ pictures, submits }, vsync){
    const [least, most] = PICTURES;
    return [
        ...pictures < least ? [`the canvas is given ${pictures.toFixed(1)} pictures a second`] : [],
        ...pictures > most ? [`the canvas is given ${pictures.toFixed(1)} pictures a second,`
            + ' more than its display shows'] : [],
        ...vsync && submits > pictures * 1.2 ? [`a frame takes ${(submits / pictures).toFixed(2)}`
            + ' submits: its picture is not put on the canvas by its own'] : [],
        ...!vsync && submits < most * 1.5 ? [`not measured: ${submits.toFixed(0)} frames a second`
            + ' are not more than the display shows'] : [],
    ];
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
 * @param {{ only?: string, seconds?: number, headed?: boolean, rust?: boolean,
 *     bitmap?: boolean }} [options]
 * @returns {Promise<{ available: boolean, said: string[], failed: string[] }>}
 */
export async function playerGate({ only, seconds = 40, headed = false, rust = false,
    bitmap = false } = {})
{
    const names = Object.keys(STILL).filter(name=>!only || name === only);
    // By bitmaps the page takes them as it can.
    const moving = bitmap ? [] : Object.entries(MOVING).filter(([name])=>!only || name === only);
    if (names.length + moving.length === 0)
    {
        throw new Error(`no program ${only}: ${
            [...Object.keys(STILL), ...Object.keys(MOVING)].join(', ')}`);
    }
    refuseStaleBuild();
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
            await packBottle(folder, name, STILL[name].program());
        }
        for (const [name, how] of moving)
        {
            await packBottle(folder, name, glFramesProgram({ ...how, draws: 2 }));
        }
        server = await servePlayer({ bundles: join(folder, 'bundles') });
        const base = `http://127.0.0.1:${server.port}/`;
        shows = await browserThatShows(headed, base);
        if (!shows)
        {
            return { available: false, said, failed };
        }
        const { cdp, sessionId } = shows;
        await evaluate(cdp, sessionId, DEVICES);
        for (const name of names)
        {
            const { samples, ends = false, ownDevice = false, concurrency = 1,
                executors = 1, later = null }
                = STILL[name];
            try
            {
                /** @type {Awaited<ReturnType<typeof picturesOf>>[]} */
                const shown = [];
                /** @type {string[]} */
                const gone = [];
                for (const way of WAYS)
                {
                    shown.push(await picturesOf(cdp, `${base}?bottle=${name}&graphics=${way}`
                        + `&concurrency=${concurrency}&cores=${executors}`
                        + (way === 'canvas' ? `&rust=${rust ? '1' : 'direct3d'}` : '')
                        + (bitmap && way === 'canvas' ? '&shown=bitmap' : ''),
                    ends, seconds, way === 'canvas', later !== null).catch(e=>{
                        throw new Error(`${way}: ${e.message}`);
                    }));
                    const left = await devicesLeft(cdp, sessionId);
                    left && gone.push(`${way}: ${left}`);
                }
                const faults = shown.flatMap(({ inWorker }, i)=>(
                    inWorker === (WAYS[i] === 'canvas') ? []
                        : [`${WAYS[i]}: the canvas was ${inWorker ? '' : 'not '}in the worker`]));
                faults.push(...gone);
                // The worker's draws and shows: the engine has one only for a program that draws
                // on its thread, and where the frames come back to it.
                for (const [i, { engineAsked: { adapters, devices } }] of shown.entries())
                {
                    const wanted = WAYS[i] === 'canvas' && !ownDevice ? 0 : ends ? 2 : 1;
                    faults.push(...adapters === wanted && devices === wanted ? []
                        : [`${WAYS[i]}: the engine asked for ${adapters} adapters and ${devices}`
                            + ` devices, not ${wanted}`]);
                }
                for (const [at, when] of (later ? HIDDEN_MOMENTS : MOMENTS.slice(0, ends ? 2 : 1))
                    .entries())
                {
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
        for (const [name, { vsync }] of moving)
        {
            try
            {
                const given = await movingOf(cdp, `${base}?bottle=${name}&graphics=canvas`
                    + `&rust=${rust ? '1' : 'direct3d'}`, seconds);
                said.push(`${name}: ${given.pictures.toFixed(1)} pictures and`
                    + ` ${given.submits.toFixed(1)} submits a second`);
                const faults = movingFaults(given, vsync);
                faults.length && failed.push(`${name}: ${faults.join('; ')}`);
            }
            catch (e){
                failed.push(`${name}: ${e instanceof Error ? e.message : e}`);
            }
        }
        return { available: true, said, failed };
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
    const { available, said, failed } = await playerGate({ only: option(argv, '--only', undefined),
        seconds: number(argv, '--seconds', 40), headed: argv.includes('--headed'),
        rust: argv.includes('--rust'), bitmap: argv.includes('--bitmap') });
    said.forEach(line=>console.log(line));
    if (!available)
    {
        console.error('not measured: no WebGPU canvas of this browser is in its screenshots');
        process.exit(3);
    }
    failed.forEach(line=>console.error(`FAILED ${line}`));
    console.log(failed.length ? `player gate: ${failed.length} of the programs failed`
        : `player gate: ${said.length} programs, the canvas the same both ways`);
    process.exit(failed.length ? 1 : 0);
}
