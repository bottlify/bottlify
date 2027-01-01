/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A GPU for the shipped build that takes every call and draws nothing, as `--fake-gpu` is for the
 * sources: a module a page or worker imports before its own code, which puts the test device
 * in `navigator.gpu` and gives a canvas a plain texture to draw into.
 */

import { resolve } from 'node:path';
import { CANVAS_ON_TEXTURE } from './canvas-texture.mjs';
import { REPO_ROOT } from './common.mjs';

const DEVICE = resolve(REPO_ROOT,
    'modules/core/src/layers/graphics/webgpu/internal/fake-device.fixture.js');

/** The device keeps no log and no texels: those would be the GPU's memory, not the tab's. */
const PLACED = `import { createFakeDevice } from ${JSON.stringify(DEVICE)};
const features = new Set(['texture-compression-bc']);
// A device an ask, as a browser's: what was kept of one by the run before is not the next one's.
const device = ()=>{
    const made = createFakeDevice({ quiet: true, empty: true, features: [...features] });
    return Object.assign(made.device, { queue: made.queue, features,
        createSampler: descriptor => ({ kind: 'sampler', descriptor }) });
};
const adapter = { features, limits: device().limits ?? {}, info: { vendor: 'fake' },
    requestDevice: async () => device() };
Object.defineProperty(navigator, 'gpu', { configurable: true, value: {
    requestAdapter: async () => adapter, wgslLanguageFeatures: new Set(),
    getPreferredCanvasFormat: () => 'bgra8unorm' } });
${CANVAS_ON_TEXTURE}`;

/** @returns {Promise<string>} the module's text */
export async function fakeGpuModule(){
    // Here and not at the top: who imports this file for a name alone needs no bundler.
    const { build } = await import('esbuild');
    const { outputFiles } = await build({ bundle: true, write: false, format: 'esm',
        platform: 'browser', target: 'es2022', logLevel: 'error',
        stdin: { contents: PLACED, resolveDir: REPO_ROOT, loader: 'js' } });
    return outputFiles[0].text;
}
