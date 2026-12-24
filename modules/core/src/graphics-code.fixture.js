/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Run as a process of its own by `graphics-code.itest.js`: starts the program named on
 * the command line, and the child it may run, with a graphics worker, and prints, as JSON,
 * its exit code and every module that worker's thread loaded and its own did
 * (`loaded-threads.fixture.js`).
 *
 *   node --import ./loaded-threads.fixture.js graphics-code.fixture.js <exe> [child]
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApp } from './app.js';
import { graphicsThread } from './host/graphics-thread.fixture.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';

const gpu = createFakeDevice();
const { thread, openWorker } = graphicsThread({ frames: 'none' });
const at = join(process.env.LOADED_AT ?? '', String(thread.threadId));
const [executable, child] = await Promise.all(process.argv.slice(2).map(async path=>
    new Uint8Array(await readFile(path))));
const app = await createApp(/** @type {any} */ ({
    executable,
    imagePath: 'C:\\App\\program.exe',
    ...child === undefined ? {} : { storage: { load: async()=>({
        files: [{ path: 'C:\\App\\child.exe', bytes: child }] }) } },
    device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
        adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' }, openWorker },
}));
const code = await app.run({ timeoutMs: 60000 });
const [loaded, own] = await Promise.all([at, join(process.env.LOADED_AT ?? '', '0')]
    .map(async file=>(await readFile(file, 'utf8')).trim().split('\n')));
await app.dispose();
// Out once it is all written: a pipe takes 64 KiB at a time, and exit drops the rest.
process.stdout.write(JSON.stringify({ code, loaded, own }), ()=>process.exit(0));
