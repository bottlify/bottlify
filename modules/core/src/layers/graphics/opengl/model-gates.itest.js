/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gates of what the engine's side of OpenGL answers, with the core in Rust there
 * (roadmap/opengl-one-core.md): a buffer's bytes kept by the side that draws alone, a thread that
 * ends with its context, what a program leaves behind, and a program's memory past 4 GiB.
 */

process.env.BOTTLIFY_GL_MODELS = 'engine';
await import('./stores-away.itest.js');
await import('./left-behind.itest.js');
await import('./thread-ended.itest.js');
await import('./far-memory.itest.js');
