/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The ring with two threads (`gl-threads-contract.itest.js`) as the core in Rust draws what the
 * context in JavaScript answers: what the program is told and keeps is as with every call at once,
 * and no call of its own that was an error is said to be one Rust could not draw.
 */

process.env.BOTTLIFY_GL_MODELS = 'player';
await import('./gl-threads-contract.itest.js');
