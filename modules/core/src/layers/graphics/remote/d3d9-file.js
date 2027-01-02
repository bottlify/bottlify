/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The module that draws Direct3D 7 to 9, by its name: a build names it with its digest, so it also
 * tells this build's translations from another's, before the renderer itself is loaded.
 */
export const D3D9_FILE = /** @type {{ BOTTLIFY_D3D9_RUST?: string }} */ (import.meta)
    .BOTTLIFY_D3D9_RUST ?? '../d3d9-core/d3d9.wasm';
