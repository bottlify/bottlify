/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Loaded before a suite (`--import`), it puts `rust-builds.js` in the place of the interpreter's
 * modules, on this thread and on those it starts. It has to come before anything that loads them.
 */

import { registerHooks } from 'node:module';

registerHooks({
    resolve: (specifier, context, next)=>next(specifier.endsWith('/interp-builds.js')
        ? new URL('./rust-builds.js', import.meta.url).href : specifier, context),
});
