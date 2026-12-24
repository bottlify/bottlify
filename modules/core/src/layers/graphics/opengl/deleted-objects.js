/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** When what the program deleted goes, of the objects others may still refer to. */

import { attachedObject } from './objects.js';

/**
 * A texture or a renderbuffer a call may have been the last to refer to. One deleted lives on
 * while a framebuffer has it attached (3.0 section 4.4.2) or a view is over it (4.3 section
 * 8.18). Referred to by nothing - and no other context may have it bound - its copy on the
 * device and its levels' bytes go now, rather than when the collector finds them.
 *
 * @param {import('./kernel.js').ContextKernel} kernel
 * @param {import('./objects.js').TextureObject
 *     | import('./objects.js').RenderbufferObject} object
 */
export function collectDeleted(kernel, object){
    const group = kernel.shareGroup();
    const texture = 'levels' in object ? object : null;
    if (group.contexts > 1
        || (texture ? group.textures : group.renderbuffers).objects.get(object.name) === object
        || [...group.framebuffers.values()].some(fbo=>fbo
            && [...fbo.attachments.values()].some(held=>attachedObject(held) === object))
        || (texture && [...group.textures.objects.values()].some(other=>other?.view?.root
            === texture)))
    {
        return;
    }
    if (texture)
    {
        kernel.textureGone?.(texture);
        texture.levels.clear();
        return;
    }
    kernel.renderbufferGone?.(/** @type {import('./objects.js').RenderbufferObject} */ (object));
}
