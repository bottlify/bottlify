/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { roomy, testScratch } from '../cache/testing.fixture.js';
import { createRenderer } from './d3d8/render.js';
import { createValuesInScript } from './d3d9/values-in-script.js';

/**
 * What a device that draws is handed by a test: names of its own in the tests' cache (`roomy`) for
 * the texels it keeps, the cache's scratches and holds, and for Direct3D 7 to 9 their renderer and
 * the values they are set to in JavaScript, which only tests draw by.
 */
export const deviceRooms = ()=>({
    direct3dRenderer: createRenderer,
    direct3dValues: createValuesInScript,
    texelCache: /** @type {NonNullable<ReturnType<typeof roomy.api.owner>>} */ (
        roomy.api.owner('texels')),
    scratches: testScratch,
    holds: (/** @type {string} */ name, /** @type {number} */ length)=>roomy.api.hold(name, length),
});
