/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { COMPILED } from './inguest.calls.js';

/** What each does, by its export's name. */
const ROUTINES = /** @type {const} */ (['memmove', 'memset', 'strlen', 'strcmp', 'memcmp',
    'strchr']);

/**
 * The engine's own C runtime routines a translator may form as the operation
 * they do (cork's `helpersAlso`), told by their whole bytes at the process's
 * width. One that hands a case to the host has its trap's address written
 * into it as placed, so none of those is here.
 *
 * @param {32 | 64} bits
 * @returns {{ name: string, does: string, code: number[], bits?: 64 }[]}
 */
export const knownRoutines = bits=>ROUTINES.flatMap(name=>{
    const compiled = COMPILED[name].at(bits);
    return compiled === undefined || compiled.host !== undefined ? []
        : [{ name: `msvcrt ${name}`, does: name, code: [...compiled.code],
            ...bits === 64 ? { bits: /** @type {64} */ (64) } : {} }];
});
