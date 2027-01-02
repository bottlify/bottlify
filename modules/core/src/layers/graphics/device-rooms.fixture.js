/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { devicesRun, roomy, testScratch } from '../cache/testing.fixture.js';
import { createPipelineState as direct3d10Bindings } from './d3d10/pipeline.fixture.js';
import { createRenderer as direct3d10Renderer } from './d3d10/render.js';
import { createRenderer } from './d3d8/render.js';
import { createValuesInScript } from './d3d9/values-in-script.fixture.js';

/** Direct3D 10's and 11's renderer in JavaScript with its bindings, for a device no core draws. */
export const drawnInJavaScript = Object.freeze({ direct3d10Renderer, direct3d10Bindings });

/**
 * What a device is handed by a test: names of its own in the tests' cache (`roomy`) for the texels
 * it keeps, the cache's scratches and holds, the renderers in JavaScript and the values that
 * Direct3D 9's reads, which only tests draw by, and the run Direct3D 10 and 11 keep what is
 * bound in.
 */
export const deviceRooms = ()=>({
    run: devicesRun,
    direct3dRenderer: createRenderer,
    direct3dValues: createValuesInScript,
    ...drawnInJavaScript,
    texelCache: /** @type {NonNullable<ReturnType<typeof roomy.api.owner>>} */ (
        roomy.api.owner('texels')),
    scratches: testScratch,
    holds: (/** @type {string} */ name, /** @type {number} */ length)=>roomy.api.hold(name, length),
});
