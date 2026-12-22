/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that never yields, its ring of calls full, while the graphics worker holds its
 * reading until a recording is sent (`remote/opengl.js` `spent`), which waits for a shader to
 * compile. The two are threads here, as in a run: with both on one the program's sleep for
 * room keeps the worker's promise from ever settling. This thread only watches.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';

const DRAWS = 60_000;
const DEADLINE_MS = 60_000;

const PLAYED = `
const { parentPort, workerData } = require('node:worker_threads');
const at = path=>import(new URL(path, workerData.here).href);
Promise.all([at('./opengl.js'), at('./channel.js'), at('./lending.js'), at('./ring.js'),
    at('../opengl/root.js'), at('../webgpu/backend.js'), at('../webgpu/internal/fake-device.js'),
    at('../../cache/testing.fixture.js'), import(workerData.cellar)]).then(([{ playedOpengl },
    { createReceiver }, { createBorrower }, { ringsAt }, { createOpenglRoot }, { createBackend },
    { createFakeDevice }, { deviceRooms, testScratch }, { openMemory }])=>{
    const { memory, lending, places, ramAt } = workerData;
    const run = openMemory(memory);
    const gpu = createFakeDevice({ quiet: true });
    const { createShaderModule } = gpu.device;
    gpu.device.createShaderModule = descriptor=>{
        const module = createShaderModule(descriptor);
        const { getCompilationInfo } = module;
        module.getCompilationInfo = async()=>{
            await new Promise(resolve=>setTimeout(resolve, workerData.compileMs));
            return getCompilationInfo();
        };
        return module;
    };
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{} });
    const played = playedOpengl(createOpenglRoot, { ...deviceRooms(), run,
        backend: ()=>backend, createSampler: descriptor=>({ descriptor }),
        borrower: createBorrower(lending, address=>ramAt + address, run),
        writeBack: ()=>{} });
    const { root } = played;
    const { filled } = root;
    let held = 0;
    root.filled = ()=>{
        const sent = filled();
        held += sent ? 1 : 0;
        return sent;
    };
    createReceiver({ played, rings: ringsAt(memory, places), run });
    const said = setInterval(()=>parentPort.postMessage({ draws: gpu.stats.draws, held }), 50);
    parentPort.on('message', ()=>clearInterval(said));
    parentPort.postMessage('ready');
}).catch(e=>parentPort.postMessage({ error: String(e?.stack ?? e) }));`;

const PROGRAM = `
const { parentPort, workerData } = require('node:worker_threads');
const at = path=>import(new URL(path, workerData.here).href);
Promise.all([at('./opengl.js'), at('./channel.js'), at('./lending.fixture.js'), at('./ring.js'),
    at('../opengl/exports.js'), at('../opengl/constants.js'), at('../opengl/run.fixture.js'),
    at('../../cache/testing.fixture.js'), at('./lending.js')]).then(async([{ recordedOpengl }, { createSender },
    { sharedGuest }, { placeRings }, { createOpengl }, { GL }, { glRun }, { roomy },
    { placeLending }])=>{
    const shared = await sharedGuest({ ramBytes: 4 << 20, cacheBytes: 32 << 20 });
    // One whose borrower is the other thread's to open: the fixture has opened its own.
    const lending = placeLending(shared.run);
    const lent = { ...shared.lent, lending };
    const rings = placeRings(shared.run);
    parentPort.postMessage({ shared: { memory: shared.run.memory, lending,
        places: rings.places, ramAt: shared.ram.byteOffset } });
    await new Promise(resolve=>parentPort.once('message', resolve));
    let sender = null;
    const { table } = createOpengl({ run: glRun, guest: shared.guest,
        watchWrites: shared.watchWrites, holds: roomy.api.hold,
        screen: ()=>({ width: 8, height: 8 }), present: ()=>{}, presenter: ()=>({ claim: ()=>{} }),
        remote: (factory, services)=>{
            sender = createSender({ rings, lending: lent, run: shared.run });
            return recordedOpengl(factory, services, sender, shared.holdPages);
        } });
    const gl = (name, ...args)=>table[name].handler(args);
    gl('wglSetPixelFormat', 0x900d, 1, 0);
    gl('wglMakeCurrent', 0x900d, gl('wglCreateContext', 0x900d));
    gl('glGenBuffersARB', 1, 0x100);
    gl('glBindBufferARB', GL.ARRAY_BUFFER, new DataView(shared.ram.buffer,
        shared.ram.byteOffset).getUint32(0x100, true));
    gl('glBufferDataARB', GL.ARRAY_BUFFER, 256, 0x1000, GL.STATIC_DRAW);
    gl('glVertexPointer', 2, GL.FLOAT, 0, 0);
    gl('glEnableClientState', GL.VERTEX_ARRAY);
    // One turn of the program: it goes on until the ring has it wait for room.
    for (let draw = 0; draw < workerData.draws; draw++)
    {
        gl('glColor4ub', draw & 255, 0, 0, 255);
        gl('glDrawArrays', GL.TRIANGLES, 0, 3);
    }
    await gl('wglSwapBuffers', 0x900d);
    sender.flush();
    parentPort.postMessage({ made: workerData.draws, waited: sender.sent().waited });
}).catch(e=>parentPort.postMessage({ error: String(e?.stack ?? e) }));`;

/**
 * The first message of `worker` that `wanted` takes; a failure where it says one, or where
 * nothing comes in time.
 *
 * @param {Worker} worker @param {(data: any) => boolean} wanted
 * @returns {Promise<any>}
 */
const heard = (worker, wanted)=>new Promise((resolve, reject)=>{
    /** @type {any} */
    let last = null;
    const timer = setTimeout(()=>reject(new Error(`hung; last heard ${JSON.stringify(last)}`)),
        DEADLINE_MS);
    worker.on('message', data=>{
        last = data;
        if (data.error || wanted(data))
        {
            clearTimeout(timer);
            (data.error ? reject : resolve)(data.error ? new Error(data.error) : data);
        }
    });
    worker.on('error', reject);
});

test('a program that fills its ring while a full recording waits for a shader goes on once it is'
    + ' compiled: every draw is sent, once', { timeout: 2 * DEADLINE_MS }, async()=>{
    const here = import.meta.url;
    const program = new Worker(PROGRAM, { eval: true, workerData: { here, draws: DRAWS } });
    /** @type {Worker | null} */
    let played = null;
    try
    {
        const { shared } = await heard(program, data=>data.shared);
        played = new Worker(PLAYED, { eval: true, workerData: { ...shared, here, compileMs: 500,
            cellar: import.meta.resolve('@bottlify/cellar') } });
        await heard(played, data=>data === 'ready');
        const done = heard(program, data=>data.made);
        program.postMessage('go');
        // The frame shown is a draw as well.
        const drawn = await heard(played, data=>data.draws >= DRAWS + 1);
        const { waited } = await done;
        assert.equal(drawn.draws, DRAWS + 1);
        assert.ok(drawn.held > 0, 'the reading was held for a full recording');
        assert.ok(waited > 0, 'the program waited for room');
    }
    finally
    {
        await Promise.all([program.terminate(), played?.terminate()]);
    }
});
