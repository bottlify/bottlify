/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's graphics worker for a node test: `fake-graphics-worker.mjs` in a
 * worker thread, opened with `open`, seen as the browser's worker is (its
 * messages through `addEventListener`) and as a node worker by the run that
 * attaches it (`on`, `terminate`).
 */

import { requireGraphicsWorker } from './graphics-worker.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { MessageChannel, Worker } from 'node:worker_threads';
import { createApp } from '../app.js';
import { createFakeDevice } from '../layers/graphics/webgpu/internal/fake-device.fixture.js';

/**
 * @param {Record<string, unknown>} open  the `open` message's options
 * @param {Uint8Array[]} [look]  bytes to look for in what the thread's device is given
 * @param {{ vendor?: string, features?: string[], keeps?: boolean, lag?: number,
 *     late?: number }} [card]  its
 *     adapter, and whether its device keeps the bytes it is given, for a test that reads them back
 *
 * Not said, it keeps them only where bytes are looked for or a picture is asked: a
 * copy of every upload, 600 MB a second of them in one scene of the garbage gate, had V8 collect
 * without a pause, and what a measure read was that.
 */
export function graphicsThread(open, look, card){
    const { port1, port2 } = new MessageChannel();
    const keeps = card?.keeps ?? (look !== undefined || open.frames !== 'none');
    const thread = new Worker(new URL('../../../../tools/fixtures/fake-graphics-worker.mjs',
        import.meta.url), look
        ? { workerData: { look, port: port2, card, keeps }, transferList: [port2] }
        : { workerData: { card, keeps } });
    /**
     * Which of them it saw, and the draws submitted.
     *
     * @returns {Promise<{ seen: boolean[], draws: number }>}
     */
    const saw = ()=>new Promise(resolve=>{
        port1.once('message', resolve);
        port1.postMessage('saw');
    });
    /** @type {Map<Function, (data: any) => void>} */
    const listeners = new Map();
    const worker = {
        postMessage: (/** @type {any} */ message, /** @type {any} */ transfer)=>
            thread.postMessage(message, transfer),
        addEventListener: (/** @type {string} */ type, /** @type {Function} */ listener)=>{
            const relay = (/** @type {any} */ data)=>listener(type === 'message' ? { data } : data);
            listeners.set(listener, relay);
            thread.on(type, relay);
        },
        // As an EventTarget's: one never added is no error.
        removeEventListener: (/** @type {string} */ type, /** @type {Function} */ listener)=>{
            const relay = listeners.get(listener);
            if (relay)
            {
                listeners.delete(listener);
                thread.off(type, /** @type {any} */ (relay));
            }
        },
        on: thread.on.bind(thread),
        off: thread.off.bind(thread),
        once: thread.once.bind(thread),
        terminate: ()=>thread.terminate(),
    };
    thread.once('exit', ()=>port1.close());
    return { thread, saw, worker,
        openWorker: requireGraphicsWorker({ ...open, make: ()=>worker }) };
}

/**
 * A program run to its end with its devices in such a thread: its exit code, what it
 * printed, what the run reported as lost or diverging, the graphics
 * and the memory layer's figures, what drew it
 * (`by`), and
 * which of `look`'s bytes its device was given and how many draws. The thread outlives the
 * process and may still be at its last frames: `draws` of them and all of `look` are waited for,
 * twenty seconds at most.
 *
 * @param {Uint8Array} executable @param {Uint8Array[]} [look] @param {number} [draws]
 * @param {object} [options]  the app's, beside them
 * @param {Uint8Array[]} [never]  bytes the device should not be given: which of them it was, in
 *     `given`
 * @param {Parameters<typeof graphicsThread>[2]} [card]
 */
export async function runInGraphicsThread(executable, look, draws = 0, options = {}, never = [],
    card = undefined)
{
    const gpu = createFakeDevice();
    const gpuDevice = /** @type {any} */ (gpu.device);
    gpuDevice.features = new Set();
    gpuDevice.createSampler = (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor });
    const { thread, saw, openWorker } = graphicsThread({ frames: 'none' },
        look && [...look, ...never], card);
    try
    {
        const app = await createApp({ ...options, executable, device: { device: gpu.device,
            queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas, openWorker,
            adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' } } });
        /** @type {string[]} */
        const divergences = [];
        for (const name of ['divergence', 'loss'])
        {
            app.on(name, (/** @type {any} */ seen)=>divergences.push(seen.detail));
        }
        /** @type {string[]} */
        const output = [];
        app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
            output.push(text));
        // Asked as it runs: a root let go of answers no more. A look shows what was answered last.
        // One takes milliseconds of the program's thread where its memory lies in many runs: once
        // it was told, the next comes ten times as long after.
        let by = '';
        const ask = ()=>{
            const began = performance.now();
            const said = app.debug.tables().find((/** @type {any} */ one)=>
                one.name === 'graphics')?.metrics.drawnBy ?? '';
            by = /not said/.test(said) ? by : said;
            asking = setTimeout(ask, by === '' ? 2 : Math.max(2, 10 * (performance.now() - began)));
        };
        let asking = setTimeout(ask, 2);
        const code = await app.run({ timeoutMs: 100000 }).catch(async(/** @type {any} */ error)=>{
            // One left running holds the test's process.
            clearTimeout(asking);
            await app.dispose();
            throw error;
        });
        clearTimeout(asking);
        const layers = app.diagnostics();
        /** @param {string} name */
        const figures = name=>layers.find((/** @type {any} */ layer)=>layer.name === name)?.metrics;
        const [graphics, memory] = [figures('graphics'), figures('memory')];
        await app.dispose();
        let given = look ? await saw() : { seen: [], draws: 0 };
        for (let tries = 0; (given.draws < draws
            || given.seen.slice(0, look?.length).includes(false)) && tries < 1000;
            tries++)
        {
            await sleep(20);
            given = await saw();
        }
        return { code, text: output.join(''), divergences, graphics, memory, by,
            draws: given.draws,
            seen: given.seen.slice(0, look?.length), given: given.seen.slice(look?.length) };
    }
    finally
    {
        await thread.terminate();
    }
}
