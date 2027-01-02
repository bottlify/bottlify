/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { devicesRun, roomy, testScratch } from '../cache/testing.fixture.js';

/**
 * What a device is handed by a test, whoever draws it: names of its own in the tests' cache
 * (`roomy`) for the texels it keeps, the cache's scratches and holds, and the run Direct3D 10 and
 * 11 keep what is bound in.
 */
export const deviceCaches = ()=>({
    run: devicesRun,
    texelCache: /** @type {NonNullable<ReturnType<typeof roomy.api.owner>>} */ (
        roomy.api.owner('texels')),
    scratches: testScratch,
    holds: (/** @type {string} */ name, /** @type {number} */ length)=>roomy.api.hold(name, length),
});
