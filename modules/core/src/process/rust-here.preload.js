/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Loaded before each test of a pass by the Rust (`tools/run/test-stages.mjs --rust`), and in the
 * workers it starts: a run that names no emitter has the Rust, on its own thread, and so has a host
 * a test builds itself, whose `createCorkHost` is the pass's (`test/rust-pass/cork-host.js`).
 */

import { registerHooks } from 'node:module';
import { emitByRustHere } from './cork-emitter.js';

emitByRustHere();

const HOST = new URL('../layers/cpu/internal/cork-host.js', import.meta.url).href;
const OURS = new URL('../../test/rust-pass/cork-host.js', import.meta.url).href;

registerHooks({ resolve(specifier, context, next){
    const found = next(specifier, context);
    return found.url === HOST && context.parentURL !== OURS
        && /(?:test|fixture)\.m?js$/.test(context.parentURL ?? '') ? { ...found, url: OURS } : found;
} });
