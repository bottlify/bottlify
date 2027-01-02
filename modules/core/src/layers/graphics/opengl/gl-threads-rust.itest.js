/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The ring with two threads (`gl-threads-contract.itest.js`) with no context in JavaScript: the
 * core in Rust answers and draws, and both of its sides keep the same lists of indices, named in
 * the ring by their address. Held is the ring's library against the one of every call at once.
 */

process.env.BOTTLIFY_GL_MODELS = 'both';
await import('./gl-threads-contract.itest.js');
