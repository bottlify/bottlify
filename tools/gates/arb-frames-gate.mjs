/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The ARB frames gate: does an OpenGL program that loads an ARB vertex
 * program and then clears and swaps show its frames in a browser, with the
 * run still going?
 *
 * Every unit test of the engine runs in Node, where two things a browser
 * does differently are invisible: a TextDecoder handed a view of shared
 * memory (Node's takes it, a browser's refuses, and the guest's memory is
 * shared), and the frames of a graphics worker reaching the page. Doom 3
 * met both on its first ARB program and stopped, and no test noticed. This
 * runs `fixtures/gl-arb-program.mjs` the way the launcher does (`arb-frames-page.mjs`:
 * createApp with the engine in a worker, the program's process in a process
 * worker, the drawing in a graphics worker) and requires `--frames` frames shown on the
 * page within `--seconds`, and the run not stopped.
 *
 *     node tools/gates/arb-frames-gate.mjs [--frames 30] [--seconds 60] [--headed]
 *
 * Exits 0 when the frames came, 1 when they did not, 3 where there is no WebGPU.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint, openPage } from '../lib/cdp.mjs';
import { serveStatic } from '../lib/server.mjs';
import { CANVAS_ON_TEXTURE } from '../lib/canvas-texture.mjs';
import { isMain } from '../lib/common.mjs';
import { openGatePage } from './gate-page.mjs';
import { glArbProgram } from '../fixtures/gl-arb-program.mjs';

const TOOL_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)));
const REPO_ROOT = resolve(TOOL_ROOT, '..', '..');
const PACKAGE_DIR = join(REPO_ROOT, 'modules', 'core');

/** @param {string} flag @param {number} fallback */
const number = (flag, fallback)=>{
    const at = process.argv.indexOf(flag);
    return at === -1 ? fallback : Number(process.argv[at + 1]);
};

/**
 * Runs the gate.
 *
 * @param {{ frames?: number, seconds?: number, headed?: boolean }} [options]
 * @returns {Promise<{ ok: boolean, available: boolean, presents: number, reason: string }>}
 */
export async function arbFramesGate({ frames = 30, seconds = 60, headed = false } = {}){
    const folder = mkdtempSync(join(tmpdir(), 'bottlify-arb-'));
    writeFileSync(join(folder, 'entry.exe'), glArbProgram());
    let software = false;
    const server = await serveStatic({
        // A software GPU loses its device to a real canvas (`canvas-texture.mjs`).
        script: (pathname, code)=>(software && pathname.endsWith('.worker.js')
            ? `${code}\n${CANVAS_ON_TEXTURE}` : code),
        sandboxDir: PACKAGE_DIR,
        srcDir: join(PACKAGE_DIR, 'src'),
        extra: [
            { prefix: '/gate/', root: TOOL_ROOT },
            { prefix: '/entry/', root: folder },
            { prefix: '/cork/', root: join(PACKAGE_DIR, '..', 'cork') },
        ],
        // The engine runs only where memory is shared.
        coi: true,
    });
    const browser = await launchWithGpu({ headed });
    /** @type {CdpEndpoint | null} */
    let cdp = null;
    try
    {
        cdp = new CdpEndpoint(browser.browserWs);
        await cdp.open();
        const ask = await openGatePage(cdp, server.port, '/gate/');
        software = await ask('navigator.gpu?.requestAdapter()'
            + '.then(one => one?.info?.architecture === \'swiftshader\')') === true;
        const { sessionId } = await openPage(cdp,
            `http://127.0.0.1:${server.port}/gate/arb-frames.html`);
        await cdp.send('Runtime.enable', {}, sessionId);
        await cdp.send('Log.enable', {}, sessionId);
        await cdp.send('Network.enable', {}, sessionId);
        // What the browser itself said (a worker that would not load says why here).
        /** @type {string[]} */
        const said = [];
        cdp.on('Log.entryAdded', params=>{
            if (params.entry.level === 'error'
                && !String(params.entry.url).endsWith('/favicon.ico'))
            {
                said.push(`${params.entry.text} ${params.entry.url ?? ''}`);
            }
        });
        cdp.on('Network.responseReceived', params=>{
            if (params.response.status >= 400 && !params.response.url.endsWith('/favicon.ico'))
            {
                said.push(`${params.response.status} ${params.response.url}`);
            }
        });
        cdp.on('Network.loadingFailed', params=>{
            said.push(`load failed: ${params.errorText} ${params.blockedReason ?? ''}`);
        });
        // The page's workers say their own errors (a module that would not load,
        // a throw before the engine answers) on sessions of their own.
        cdp.on('Target.attachedToTarget', params=>{
            cdp?.send('Runtime.enable', {}, params.sessionId).catch(()=>{});
        });
        cdp.on('Runtime.consoleAPICalled', params=>{
            if (params.type === 'warning' || params.type === 'error')
            {
                said.push(params.args.map(/** @param {any} arg */ arg=>arg.value
                    ?? arg.description ?? '').join(' ').slice(0, 300));
            }
        });
        cdp.on('Runtime.exceptionThrown', params=>{
            said.push(String(params.exceptionDetails?.exception?.description
                ?? params.exceptionDetails?.text).slice(0, 300));
        });
        await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false,
            flatten: true }, sessionId);
        /** @returns {Promise<{ state: string, frames: number, ended: string | null,
         *      errors: string[] }>} */
        const read = async()=>{
            const answer = await cdp?.send('Runtime.evaluate', {
                expression: 'JSON.stringify(window.__gate ?? null)', returnByValue: true,
            }, sessionId);
            return JSON.parse(answer.result.value) ?? { state: 'no page', frames: 0,
                ended: null, errors: [] };
        };
        const deadline = Date.now() + seconds * 1000;
        let seen = await read();
        while (Date.now() < deadline)
        {
            await new Promise(done=>setTimeout(done, 250));
            seen = await read();
            if (seen.ended !== null)
            {
                const why = /no WebGPU/.test(seen.ended);
                return { ok: false, available: !why, presents: seen.frames,
                    reason: `the run stopped: ${seen.ended}${[...seen.errors, ...said].length > 0
                        ? ` (${[...seen.errors, ...said].join('; ')})` : ''}` };
            }
            if (seen.frames >= frames)
            {
                return { ok: true, available: true, presents: seen.frames,
                    reason: `${seen.frames} frames shown` };
            }
        }
        return { ok: false, available: true, presents: seen.frames,
            reason: `${seconds} s passed with ${seen.frames} of ${frames} frames shown`
                + ` (${[seen.state, ...seen.errors, ...said].join('; ')})` };
    }
    finally
    {
        cdp?.close();
        await shutdown(browser);
        await server.close();
        rmSync(folder, { recursive: true, force: true });
    }
}

if (isMain(import.meta.url))
{
    const answer = await arbFramesGate({ frames: number('--frames', 30),
        seconds: number('--seconds', 60), headed: process.argv.includes('--headed') });
    if (!answer.available)
    {
        console.error(`no WebGPU device in this browser: ${answer.reason}`);
        process.exit(3);
    }
    console.log(answer.ok ? `arb frames gate: ${answer.reason}`
        : `arb frames gate FAILED: ${answer.reason}`);
    process.exit(answer.ok ? 0 : 1);
}
