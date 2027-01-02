/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** DirectDraw and Direct3D up to 9: what makes its roots and its libraries (`../api-code.js`). */

export { createDirectDraw } from '../ddraw/objects.js';
export { DirectDrawTable } from '../ddraw/table.js';
export { createDirect3D8 } from '../d3d8/device.js';
export { createDirect3D9 } from '../d3d9/device.js';
export { createDirect3DLibraries } from '../seam/direct3d-libraries.js';
export { recordedDirect3D } from '../remote/direct3d.js';
export { recordedDirect3D7 } from '../remote/d3d7.js';
export { ringWalks } from '../remote/ring-walk.js';
export { valuesInCrate } from '../d3d9/values-in-crate.js';
