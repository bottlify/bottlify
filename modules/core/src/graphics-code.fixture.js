/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Run as a process of its own by `graphics-code.itest.js`: starts the program named on
 * the command line with a graphics worker, and prints, as JSON, its exit code and every
 * module that worker's thread loaded (`loaded-threads.fixture.js`).
 *
 *   node --import ./loaded-threads.fixture.js graphics-code.fixture.js <exe>
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createApp } from './app.js';
import { graphicsThread } from './host/graphics-thread.fixture.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';

const gpu = createFakeDevice();
const { thread, openWorker } = graphicsThread({ frames: 'none' });
const at = join(process.env.LOADED_AT ?? '', String(thread.threadId));
const app = await createApp(/** @type {any} */ ({
    executable: new Uint8Array(await readFile(process.argv[2])),
    device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
        adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' }, openWorker },
}));
const code = await app.run({ timeoutMs: 60000 });
const loaded = (await readFile(at, 'utf8')).trim().split('\n');
await app.dispose();
process.stdout.write(JSON.stringify({ code, loaded }));
process.exit(0);
