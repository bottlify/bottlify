/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The page's audio thread in node: a worker, named `audio`, that runs the real worklet over a
 * run's sound output, a block of 128 frames at a time by its own clock whatever the engine is
 * doing. The tables each process plays into are handed to it as the page's speaker hands them
 * (`speaker.js`), and taken between two blocks.
 */

import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { connectSound } from '../../modules/core/src/layers/audio/output/directory.js';

/** The thread's script: it makes nothing a block, so what is made there is the worklet's. */
const THREAD = `
    const { workerData } = require('node:worker_threads');
    const { rate, output, worklet } = workerData;
    let registered = null;
    class AudioWorkletProcessor {
        constructor(){ this.port = { onmessage: null, postMessage(){} }; }
    }
    // In this thread's own realm, as an audio worklet is alone in its own: in a vm context
    // the buffer of a memory another thread grew was the context's, no SharedArrayBuffer
    // of this realm, and the table would not open.
    new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', worklet)(
        AudioWorkletProcessor, (name, cls)=>{ registered = cls; }, rate);
    const processor = new registered({ processorOptions: { output, channels: 2 } });
    const heard = workerData.heard ? new Float32Array(workerData.heard) : null;
    const stop = new Int32Array(workerData.stop);
    const late = new Float64Array(workerData.late);
    const nap = new Int32Array(new SharedArrayBuffer(4));
    const block = 128;
    const inputs = [];
    const outputs = [[new Float32Array(block), new Float32Array(block)]];
    const started = performance.now();
    let at = 0;
    // A turn of the event loop between bursts lets the inspector in, where one is asked for.
    function play(){
        for (let n = 0; n < workerData.burst; n++, at += block)
        {
            if ((heard && at + block > heard.length) || Atomics.load(stop, 0) !== 0)
            {
                return;
            }
            const due = started + at / rate * 1000;
            const wait = due - performance.now();
            if (wait > 0) Atomics.wait(nap, 0, 0, wait);
            late[0] = Math.max(late[0], performance.now() - due);
            outputs[0][0].fill(0);
            outputs[0][1].fill(0);
            processor.process(inputs, outputs);
            if (heard) heard.set(outputs[0][0], at);
        }
        setImmediate(play);
    }
    play();
`;

/**
 * Starts the thread over a run's output (`app.soundOutput()`).
 *
 * @param {any} output
 * @param {{ rate: number, seconds?: number, burst?: number }} options  `seconds` of the left
 *     channel kept, none by default; `burst`, the blocks between two turns of its event loop
 */
export async function listen(output, { rate, seconds = 0, burst = Infinity }){
    // worklet.js with what it imports, one script as the build ships it: it imports mix.js.
    const { outputFiles } = await build({ entryPoints: [fileURLToPath(new URL(
        '../../modules/core/src/layers/audio/output/worklet.js', import.meta.url))],
    bundle: true, write: false, format: 'iife', target: 'es2022' });
    // Named, so that a profile tells its functions from the thread's own.
    const worklet = `${outputFiles[0].text}\n//# sourceURL=audio/output/worklet.js`;
    const heard = seconds > 0 ? new SharedArrayBuffer(Math.ceil(seconds * rate) * 4) : null;
    const stop = new SharedArrayBuffer(4);
    // The most the machine woke the audio thread late, in ms: past a block's
    // worth of slack the gaps are the machine's, not the engine's.
    const late = new SharedArrayBuffer(8);
    const device = connectSound(output);
    const worker = new Worker(THREAD, { eval: true, name: 'audio',
        workerData: { output: device.output, heard, stop, late, worklet, rate, burst } });
    // Taken now: a run longer than the listening has the worker gone before it is asked to stop.
    const exited = new Promise(resolve=>worker.once('exit', resolve));
    return {
        heard: heard ? new Float32Array(heard) : new Float32Array(0),
        lateMs: ()=>new Float64Array(late)[0],
        done: ()=>{
            Atomics.store(new Int32Array(stop), 0, 1);
            device.close();
            return exited;
        },
    };
}
