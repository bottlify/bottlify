#!/usr/bin/env node
/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program that draws by OpenGL on another executor waits for the process's thread, which
 * has a computing thread of its own (`glFramesProgram`'s `beside`): a call the command ring cannot
 * take - it is full, or the call is SwapBuffers - is answered there, the ring played first.
 *
 *     node tools/bench/gl-executor-waits.mjs [FRAMES] [DRAWS] [lists]
 *
 * With `lists` each draw has indices of its own, 25 KB in the mean, so that some forty fill a ring.
 */

import { createApp } from '../../modules/core/src/app.js';
import { graphicsThread } from '../../modules/core/src/host/graphics-thread.fixture.js';
import {
    createFakeDevice,
} from '../../modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js';
import { glFramesProgram } from '../fixtures/gl-frames-program.mjs';
import { describeAwaitedAnswers } from '../lib/run-report.mjs';

const [frames = '2000', draws = '60', lists] = process.argv.slice(2);
const gpu = createFakeDevice();
/** @type {any} */ (gpu.device).features = new Set();
const { openWorker } = graphicsThread({ frames: 'none' });
const app = await createApp({ executable: glFramesProgram({ frames: Number(frames),
    draws: Number(draws), lists: lists === 'lists', buffered: true, beside: true }),
cpu: { cores: 2, executorNeed: { closeAfter: Number.MAX_SAFE_INTEGER } },
device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas, openWorker,
    adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' } } });
const began = performance.now();
const code = await app.run({ timeoutMs: 120_000 });
console.log(`${frames} frames of ${draws} draws in ${Math.round(performance.now() - began)} ms,`
    + ` exit code ${code}`);
const bridge = /** @type {any[]} */ (app.debug.tables()).find(one=>one.name === 'bridge');
console.log(describeAwaitedAnswers(bridge.metrics.awaitedAnswers, 8).join('\n'));
await app.dispose();
process.exit(code);
