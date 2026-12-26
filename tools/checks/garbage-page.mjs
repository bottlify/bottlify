/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One scenario of the garbage gate (`check-garbage.mjs --chrome`) on a page, the engine in a
 * worker of it as a site has it, headless on a GPU that draws nothing. The scene, the windows and
 * what is printed are the node run's (`garbage-run.mjs`); the samplers are held by the browser's
 * protocol, on every worker from before its first line. A browser's V8 is not node's: it boxes a
 * number past 2^30, and has its own streams, timers and messages. The code is as a player has it
 * (`shipped-script.mjs`).
 *
 *     node tools/checks/garbage-page.mjs <scenario> objects|numbers [times longer] [V8 flags]
 *
 * A scene is small, and V8 builds a small function into its caller, where a number needs no object.
 * In a game's large ones it does not: `numbers --no-turbo-inlining --no-maglev-inlining` shows what
 * they pay for (the hash of the states: nothing with inlining, 25.7 KB a frame without).
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint, openPage } from '../lib/cdp.mjs';
import { REPO_ROOT } from '../lib/common.mjs';
import { sceneOf } from '../lib/endless-programs.mjs';
import { serveStatic } from '../lib/server.mjs';
import { shippedScript } from '../lib/shipped-script.mjs';
import { INTERVAL } from './check-garbage.mjs';
import { measureWindows, orders } from './garbage-windows.mjs';

/** The rate of the page's sound. */
const RATE = 48000;
/** A worker by its script; a worklet is told of by its page's. @type {[RegExp, string][]} */
const KINDS = [[/garbage-scene\.worker/, 'engine'], [/executor\.worker/, 'executor'],
    [/graphics\.worker/, 'graphics'], [/translator\.worker/, 'translator']];
const SAMPLING = { samplingInterval: INTERVAL, includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true };

/** Runs in the page. @param {any} scene */
function start(scene){
    return new Promise((done, fail)=>{
        const worker = new Worker('/tools/lib/garbage-scene.worker.mjs', { type: 'module' });
        worker.onerror = event=>fail(new Error(event.message || 'the engine\'s worker failed'));
        worker.onmessage = async({ data })=>{
            if (data.output)
            {
                const { openSpeaker } = await import(/** @type {any} */ (
                    '/modules/core/src/host/speaker.js'));
                const speaker = openSpeaker({ worklet:
                    '/modules/core/src/layers/audio/output/worklet.js' });
                const { running, reason } = await speaker.ready();
                if (!running)
                {
                    fail(new Error(`no sound: ${reason}`));
                    return;
                }
                speaker.connect({ audio: { format: ()=>({ channels: 2 }) },
                    soundOutput: ()=>data.output });
            }
            else if (data.failed)
            {
                fail(new Error(data.failed));
            }
            else
            {
                done(true);
            }
        };
        worker.postMessage(scene);
    });
}

const argv = process.argv.slice(2);
const flags = argv.filter(arg=>arg.startsWith('--'));
const { name, what, longer } = orders(argv.filter(arg=>!arg.startsWith('--')));
if (what === 'sleeps')
{
    throw new Error('sleeps are counted in node alone');
}
const folder = mkdtempSync(join(tmpdir(), 'garbage-page-'));
const { executable, settle, ...scene } = sceneOf(name, '', RATE);
writeFileSync(join(folder, 'program.exe'), executable);
writeFileSync(join(folder, 'index.html'), '<!doctype html><title>garbage</title>');
const server = await serveStatic({ sandboxDir: folder, srcDir: join(REPO_ROOT, 'modules/core/src'),
    coi: true, script: shippedScript, extra: ['modules', 'tools'].map(one=>
        ({ prefix: `/${one}/`, root: join(REPO_ROOT, one) })) });
const browser = await launchWithGpu({
    extraFlags: flags.length > 0 ? [`--js-flags=${flags.join(',')}`] : [] });
const cdp = new CdpEndpoint(browser.browserWs);
try
{
    await cdp.open();
    const site = `http://127.0.0.1:${server.port}`;
    const { sessionId } = await openPage(cdp, `${site}/sandbox/index.html`);
    /** The engine's threads, by their sessions. @type {Map<string, string>} */
    const threads = new Map();
    let open = false;
    const attach = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
    cdp.on('Target.attachedToTarget', ({ sessionId: own, targetInfo })=>{
        const kind = targetInfo.type === 'worklet' ? 'audio'
            : KINDS.find(([script])=>script.test(targetInfo.url))?.[1];
        kind && threads.set(own, kind);
        // In the order sent: the sampler and its own workers' before its first line.
        Promise.all([cdp.send('Target.setAutoAttach', attach, own),
            ...kind && open ? [cdp.send('HeapProfiler.startSampling', SAMPLING, own)] : [],
            cdp.send('Runtime.runIfWaitingForDebugger', {}, own)]).catch(()=>{});
    });
    /** @type {string[]} */
    const lost = [];
    cdp.on('Target.detachedFromTarget', ({ sessionId: own })=>{
        const kind = threads.get(own);
        // A translator out of work is let go seconds into a run, and makes nothing by then.
        kind && kind !== 'translator' && open && lost.push(kind);
        threads.delete(own);
    });
    await cdp.send('Target.setAutoAttach', attach, sessionId);
    /** @param {string} expression @param {string} session @returns {Promise<any>} */
    const ask = async(expression, session)=>{
        const { result, exceptionDetails } = await cdp.send('Runtime.evaluate',
            { expression, awaitPromise: true, returnByValue: true }, session, 60_000);
        if (exceptionDetails)
        {
            throw new Error(`not measured: ${
                exceptionDetails.exception?.description ?? exceptionDetails.text}`);
        }
        return result.value;
    };
    scene.options.cork &&= { config: { workerUrl:
        `${site}/modules/cork/src/runtime/translator.worker.js` } };
    await ask(`(${start})(${JSON.stringify({ ...scene, program: `${site}/sandbox/program.exe` })})`,
        sessionId);
    const engine = [...threads].find(([, kind])=>kind === 'engine')?.[0] ?? '';
    await new Promise(done=>setTimeout(done, settle));
    console.log(JSON.stringify(await measureWindows({ word: 4, mark: ()=>ask('__mark()', engine),
        known: count=>ask(`__known(${count})`, engine),
        begin: async()=>{
            open = true;
            await Promise.all([...threads.keys()].map(own=>
                cdp.send('HeapProfiler.startSampling', SAMPLING, own)));
        },
        end: async()=>{
            const read = (await Promise.all([...threads].map(async([own, kind])=>({ kind,
                profile: await cdp.send('HeapProfiler.stopSampling', {}, own)
                    .then((/** @type {any} */ { profile })=>profile, (/** @type {Error} */ e)=>{
                        if (threads.has(own))
                        {
                            throw e;
                        }
                        return null;
                    }) })))).filter(({ profile })=>profile !== null);
            open = false;
            if (lost.length > 0)
            {
                throw new Error(`not measured: ${lost.join(', ')} ended before it was read`);
            }
            return read;
        } }, { what, longer })));
}
finally
{
    cdp.close();
    await shutdown(browser);
    await server.close();
    rmSync(folder, { recursive: true, force: true });
}
