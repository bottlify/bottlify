/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The OpenGL command ring's contract (`gl-ring-contract.itest.js`), every case and seeded program
 * of it, by the routines of a 64-bit process on a 64-bit processor.
 */

process.env.BOTTLIFY_GL_RING_BITS = '64';
await import('./gl-ring-contract.itest.js');
