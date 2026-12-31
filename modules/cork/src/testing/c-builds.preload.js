/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Loaded before a program (`--import`), it puts the interpreter in C in the place of the product's
 * (`c-builds.js`). It has to come before anything that loads the interpreter's modules.
 */

import { registerHooks } from 'node:module';

registerHooks({
    resolve: (specifier, context, next)=>next(specifier.endsWith('/interp-builds.js')
        ? new URL('./c-builds.js', import.meta.url).href : specifier, context),
});
