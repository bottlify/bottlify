/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every test of the OpenGL core again with the core on the engine's side too, as a model without a
 * device: what it answers the program and what it has recorded must be what JavaScript's context
 * does (roadmap/opengl-one-core.md).
 */

process.env.BOTTLIFY_GL_MODELS = '1';
await import('./build-opengl-live.test.js');
