/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Vulkan's library: one part of the drawing APIs' code (`api-code.js`). */

import { createVulkanSeam } from './vulkan.js';

/** @param {import('./library-services.js').LibraryServices} services */
export function createVulkanLibraries({ graphics, memory, divergence, resolution, shownIn }){
    const seam = createVulkanSeam({ graphics, guest: memory.guest, divergence, resolution,
        shownIn });
    return { libraries: { 'vulkan-1.dll': ()=>seam.library }, diagnostics: seam.diagnostics };
}
