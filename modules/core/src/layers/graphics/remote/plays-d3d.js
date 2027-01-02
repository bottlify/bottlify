/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Direct3D 7, 8 and 9 roots played by the renderer in JavaScript, which the gates hold the one in
 * Rust to (`apis.js`): one renderer, so one part. No package has it.
 */

import { createDirect3D8 } from '../d3d8/device.js';
import { createDirect3D9 } from '../d3d9/device.js';
import { createRenderer as direct3dRenderer } from '../d3d8/render.js';
import { playedDirect3D7 } from './d3d7.js';
import { playedDirect3D } from './direct3d.js';
import { createValuesInScript } from '../d3d9/values-in-script.fixture.js';

export { dumpDigits, srgbHonoured } from '../d3d8/render.js';

/** The played device of a root, by its API. @type {Record<string, (services: any) => any>} */
export const PLAY = {
    // cold: each once a root.
    d3d7: services=>playedDirect3D7({ ...services, direct3dRenderer }),
    // cold: as above.
    d3d8: services=>playedDirect3D(createDirect3D8, { ...services, direct3dRenderer }),
    // cold: as above.
    d3d9: services=>playedDirect3D(createDirect3D9,
        // cold: once a root, in no package.
        { ...services, direct3dRenderer, direct3dValues: createValuesInScript }),
};
