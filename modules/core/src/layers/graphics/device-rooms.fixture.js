/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { devicesRun, roomy, testScratch } from '../cache/testing.fixture.js';
import { createRenderer } from './d3d8/render.js';

/**
 * What a device that draws is handed by a test: names of its own in the tests' cache (`roomy`) for
 * the texels it keeps, the cache's scratches and holds, and for Direct3D 7 to 9 their renderer in
 * JavaScript, which only tests draw by; and the run
 * one of Direct3D 10 or 11 that only records keeps what is bound in.
 */
export const deviceRooms = ()=>({
    run: devicesRun,
    direct3dRenderer: createRenderer,
    texelCache: /** @type {NonNullable<ReturnType<typeof roomy.api.owner>>} */ (
        roomy.api.owner('texels')),
    scratches: testScratch,
    holds: (/** @type {string} */ name, /** @type {number} */ length)=>roomy.api.hold(name, length),
});
