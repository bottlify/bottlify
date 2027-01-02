/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { deviceCaches } from './device-caches.fixture.js';
import { createPipelineState as direct3d10Bindings } from './d3d10/pipeline.fixture.js';
import { createRenderer as direct3d10Renderer } from './d3d10/render.js';
import { createRenderer } from './d3d8/render.js';

/** Direct3D 10's and 11's renderer in JavaScript with its bindings, for a device no core draws. */
export const drawnInJavaScript = Object.freeze({ direct3d10Renderer, direct3d10Bindings });

/**
 * A device's caches (`deviceCaches`) with the renderers in JavaScript, which no package has and a
 * player never sees. A test of what the product draws takes `remote/drawn-here.fixture.js`.
 */
export const deviceRooms = ()=>({ ...deviceCaches(), direct3dRenderer: createRenderer,
    ...drawnInJavaScript });
