/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The graphics acceptance scenario: a guest program draws on a real GPU, and
 * the pixels it produced are checked as numbers.
 *
 * Nothing here looks at a picture. The screenshot beside the report exists for
 * a person who wants to see what happened; what decides the outcome is the
 * colour of four named pixels, compared byte for byte.
 *
 * The report says more than pass or fail, because a frame can be wrong in ways
 * that a pass/fail hides: which calls the program made and what each of them
 * answered, how many pixels of each colour the frame holds, and what the
 * renderer believes it submitted. A frame that was cleared and never drawn on,
 * one that was never cleared, and one that never reached the GPU are three
 * different failures, and each of those numbers separates them.
 *
 * `--glsl` runs the OpenGL 2.0 program instead (`tools/fixtures/gl-glsl-program.mjs`):
 * GLSL drawn into a framebuffer object's texture and the texture drawn into
 * the window, its four pixels saying the texture arrived neither flipped nor
 * mirrored, and its dumped answers that every call succeeded. `--rust` with
 * `--graphics-worker` has it drawn by the renderer in Rust (`graphics.rust`), and `--whole`
 * in its place the program answered by it too.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint } from '../lib/cdp.mjs';
import { serveStatic } from '../lib/server.mjs';
import { TRIANGLE_COLOURS, TRIANGLE_REPORT } from '../fixtures/make-pe.mjs';
import { waitingParent } from '../fixtures/spawn-program.mjs';
import { GLSL_SAMPLES, OUT, glslProgram } from '../fixtures/gl-glsl-program.mjs';
import { bytesOfHex } from '../fixtures/gl-program.mjs';
import { isMain } from '../lib/common.mjs';

const WHOLE = process.argv.includes('--whole');
const GLSL = process.argv.includes('--glsl');

const TOOL_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)));
const REPO_ROOT = resolve(TOOL_ROOT, '..', '..');
const PACKAGE_DIR = join(REPO_ROOT, 'modules', 'core');
const FIXTURE = join(PACKAGE_DIR, 'test', 'fixtures', 'triangle.exe');
const REPORTS_DIR = join(TOOL_ROOT, 'reports');

/**
 * Where the frame is read, and what has to be there.
 *
 * Two points inside the triangle and two outside it, so a frame that was
 * cleared and never drawn on fails differently from one that was never cleared.
 */
const EXPECTED = GLSL ? GLSL_SAMPLES : [
    { name: 'triangle-middle', x: 160, y: 150, colour: TRIANGLE_COLOURS.triangle },
    { name: 'triangle-upper', x: 160, y: 120, colour: TRIANGLE_COLOURS.triangle },
    { name: 'cleared-top-left', x: 10, y: 10, colour: TRIANGLE_COLOURS.clear },
    { name: 'cleared-bottom-right', x: 310, y: 230, colour: TRIANGLE_COLOURS.clear },
];

/**
 * Waits for an expression to answer something other than null, polling.
 *
 * A run takes longer than one CDP command will wait, so the page is asked to
 * leave its result behind rather than to hold the command open.
 *
 * @param {CdpEndpoint} cdp
 * @param {string} sessionId
 * @param {string} expression
 * @param {number} timeoutMs
 * @returns {Promise<any>}
 */
async function poll(cdp, sessionId, expression, timeoutMs){
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline)
    {
        const answer = await cdp.send(
            'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true },
            sessionId);
        if (answer.exceptionDetails)
        {
            throw new Error(`page threw: ${JSON.stringify(
                answer.exceptionDetails.exception?.description ?? answer.exceptionDetails)}`);
        }
        if (answer.result.value !== null && answer.result.value !== undefined)
        {
            return JSON.parse(answer.result.value);
        }
        await new Promise(resolveDelay=>setTimeout(resolveDelay, 200));
    }
    throw new Error(`the page did not answer within ${timeoutMs}ms`);
}

/**
 * What the fixture reported, by name rather than by index.
 *
 * @param {number[] | undefined} words
 */
function named(words){
    if (GLSL)
    {
        return null;
    }
    /** @type {Record<string, string>} */
    const report = {};
    TRIANGLE_REPORT.forEach((name, index)=>{
        report[name] = words && index < words.length
            ? `0x${words[index].toString(16).padStart(8, '0')}`
            : 'not reported';
    });
    return report;
}

/**
 * The pixel checks, as numbers.
 *
 * Alpha is reported and not compared: what a D3DCOLOR's alpha means on a back
 * buffer with no alpha channel is a separate question from whether the colour
 * arrived, and this scenario is asking the second one.
 *
 * @param {any} result
 */
function checks(result){
    /** @param {number} colour */
    const rgb = colour=>[colour >> 16 & 0xff, colour >> 8 & 0xff, colour & 0xff];
    return EXPECTED.map(expectation=>{
        const found = (result.samples ?? []).find(
            (/** @type {any} */ entry)=>entry.name === expectation.name);
        const wanted = rgb(expectation.colour);
        return {
            name: expectation.name,
            at: [expectation.x, expectation.y],
            expected: wanted,
            found: found ? found.rgba.slice(0, 3) : null,
            alpha: found ? found.rgba[3] : null,
            ok: Boolean(found) && wanted.every((value, index)=>value === found.rgba[index]),
        };
    });
}

/**
 * What the GLSL program dumped, by name; ok when both shaders compiled, the
 * program linked, the framebuffer was complete and no call raised an error.
 *
 * @param {string} text
 */
function glslAnswers(text){
    const bytes = bytesOfHex(text.trim());
    if (bytes.length < OUT.SIZE)
    {
        return { ok: false, error: `dumped ${bytes.length} bytes of ${OUT.SIZE}` };
    }
    const view = new DataView(bytes.buffer);
    /** @type {Record<string, number>} */
    const answers = {};
    for (const [name, at] of Object.entries(OUT))
    {
        if (name !== 'SIZE')
        {
            answers[name] = view.getInt32(at, true);
        }
    }
    return { ok: answers.vs === 1 && answers.fs === 1 && answers.link === 1
        && answers.framebuffer === 0x8cd5 && answers.error === 0 && answers.procs === 0,
    ...answers };
}

/**
 * One program, run in the page, with the frame it produced checked.
 *
 * @param {Object} deps
 * @param {CdpEndpoint} deps.cdp
 * @param {string} deps.sessionId
 * @param {Uint8Array} deps.executable
 * @returns {Promise<any>}
 */
async function runOne({ cdp, sessionId, executable }){
    // A program that has lost its way ends by its turns, not by the driver's patience.
    // `--child`: the program runs as a child in a worker of its own, which a
    // parent starts and waits on; its frames are the run's all the same.
    const child = process.argv.includes('--child');
    const request = JSON.stringify({
        exe: Buffer.from(child ? waitingParent() : executable).toString('base64'),
        child: child ? Buffer.from(executable).toString('base64') : undefined,
        words: TRIANGLE_REPORT.length,
        maxTurns: 20000,
        samples: EXPECTED.map(entry=>({ name: entry.name, x: entry.x, y: entry.y })),
        // The Direct3D device drawn in the graphics worker, its frame sent back.
        // `--graphics-worker pixels`: as its bytes.
        graphicsWorker: process.argv.includes('--graphics-worker')
            && (/^[^-]/.exec(process.argv[process.argv.indexOf('--graphics-worker') + 1] ?? '')
                ?.input ?? true),
        rust: WHOLE ? 'opengl-whole'
            : process.argv.includes('--rust'),
    });
    await cdp.send('Runtime.evaluate',
        { expression: `window.__bottlify__.start(${request}); null`, returnByValue: true },
        sessionId);

    const result = await poll(cdp, sessionId,
        'window.__bottlify__.result ? JSON.stringify(window.__bottlify__.result) : null',
        180000);

    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const shotPath = join(REPORTS_DIR, `${GLSL ? 'glsl' : 'triangle'}-${stamp}.png`);
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    writeFileSync(shotPath, Buffer.from(shot.data, 'base64'));

    const pixels = checks(result);
    const answers = GLSL ? glslAnswers(result.text ?? '') : null;
    return {
        ran: result.ok === true,
        exitCode: result.exitCode,
        error: result.error,
        reason: result.reason,
        trace: result.trace,
        report: named(result.report),
        answers,
        frame: result.frame ?? null,
        colours: result.colours ?? null,
        pixels,
        // Nothing said to be lost either.
        lost: result.lost ?? [],
        drew: pixels.every(check=>check.ok) && (answers === null || answers.ok)
            && (result.lost ?? []).length === 0
            // Asked for and not had, it would be the run without it that passes.
            && (!WHOLE || result.graphics?.openglAnswered > 0),
        calls: result.bridge,
        sharedMemory: result.sharedMemory ?? null,
        translation: result.translation ?? null,
        graphics: result.graphics?.seam ?? null,
        renderer: result.graphics?.backend ?? null,
        pageErrors: result.errors ?? [],
        screenshot: `tools/gates/reports/${shotPath.split(/[\\/]/).pop()}`,
    };
}

/**
 * Runs the scenario end to end.
 *
 * @returns {Promise<any>}
 */
export async function triangle(){
    const server = await serveStatic({
        // The whole package, because the page reaches the sources through
        // ordinary relative URLs; giving it a root per directory would mean an
        // import map that says the same thing.
        sandboxDir: PACKAGE_DIR,
        srcDir: join(PACKAGE_DIR, 'src'),
        // The translator package beside core, where app.js resolves the default engine.
        extra: [{ prefix: '/cork/', root: join(PACKAGE_DIR, '..', 'cork') }],
        // Cross-origin isolated, as the product serves it: guest memory is a
        // SharedArrayBuffer, which the kernel cannot start without.
        coi: true,
    });
    // `--chrome-flag F` (repeatable): `--use-webgpu-adapter=swiftshader` to judge pixels on
    // the software adapter rather than a driver's.
    const browser = await launchWithGpu({ extraFlags: process.argv
        .flatMap((arg, at, all)=>(arg === '--chrome-flag' && all[at + 1] ? [all[at + 1]] : [])) });
    mkdirSync(REPORTS_DIR, { recursive: true });

    const pageUrl = `http://127.0.0.1:${server.port}/sandbox/test/page/gpu/index.html`;
    /** @type {CdpEndpoint | null} */
    let cdp = null;
    try
    {
        cdp = new CdpEndpoint(browser.browserWs);
        await cdp.open();
        const { targetId } = await cdp.send('Target.createTarget', { url: pageUrl });
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
        await cdp.send('Runtime.enable', {}, sessionId);
        await cdp.send('Page.enable', {}, sessionId);

        /** @type {string[]} */
        const console_ = [];
        cdp.on('Runtime.exceptionThrown', params=>{
            console_.push(`exception: ${params.exceptionDetails?.exception?.description
                ?? JSON.stringify(params)}`);
        });

        const gpu = await poll(cdp, sessionId,
            'window.__bottlify__ && window.__bottlify__.gpu'
            + ' ? window.__bottlify__.gpu.then(function(g){ return JSON.stringify(g); })'
            + ' : null',
            30000);
        if (!gpu.available)
        {
            return {
                ok: false,
                measured: false,
                reason: `no WebGPU device in this browser: ${gpu.reason}`,
                pageUrl,
                events: console_,
            };
        }

        // The committed fixture rather than a freshly built one: what is checked
        // has to be the file that ships, or the check is of this script.
        const fixture = await runOne({
            cdp, sessionId,
            executable: GLSL ? glslProgram() : new Uint8Array(await readFile(FIXTURE)),
        });

        return {
            ok: fixture.drew,
            measured: true,
            adapter: gpu.adapter,
            pageUrl,
            fixture,
            events: console_,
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
 * Prints the run as JSON and answers with a process exit code.
 *
 * @returns {Promise<number>}
 */
export async function runTriangleAndExit(){
    try
    {
        const result = await triangle();
        console.log(JSON.stringify(result, null, 2));
        return result.ok ? 0 : 1;
    }
    catch (e){
        console.error(`triangle scenario failed: ${/** @type {Error} */ (e).stack}`);
        return 1;
    }
}

if (isMain(import.meta.url))
{
    process.exit(await runTriangleAndExit());
}
