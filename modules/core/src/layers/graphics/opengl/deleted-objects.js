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
        || (group.framebuffers.size > 0 && attachedIn(group, object))
        || (texture?.levels.viewed && viewedIn(group, texture)))
    {
        return;
    }
    if (texture)
    {
        giveBackTexture(kernel, texture);
        // A view's levels are its root's, and no lists of its own.
        texture.view === undefined && group.textures.letGo(texture);
        return;
    }
    kernel.renderbufferGone?.(/** @type {import('./objects.js').RenderbufferObject} */ (object));
}

/** Whether a framebuffer has `object` attached. @param {import('./objects.js').ShareGroup} group
 * @param {object} object */
const attachedIn = (group, object)=>[...group.framebuffers.values()].some(fbo=>fbo
    && [...fbo.attachments.values()].some(held=>attachedObject(held) === object));

/** Whether a view of `texture` lives. @param {import('./objects.js').ShareGroup} group
 * @param {object} texture */
const viewedIn = (group, texture)=>[...group.textures.objects.values()].some(other=>
    other?.view?.root === texture);

/**
 * A texture's copy on the device and its levels' bytes.
 *
 * @param {import('./kernel.js').ContextKernel} kernel
 * @param {import('./objects.js').TextureObject} texture
 */
export function giveBackTexture(kernel, texture){
    kernel.textureGone?.(texture);
    texture.levels.clear();
}

/**
 * The bytes a display list keeps of its calls.
 *
 * @param {{ held: { release: () => void }[] } | undefined} list
 */
export function giveBackList(list){
    list?.held.forEach(held=>held.release());
}

/** What a store given back reads as. */
const NO_WORDS = new ArrayBuffer(0);

/**
 * A linked program's uniforms, once nothing runs it: draws have copied what they read of them.
 *
 * @param {import('./glsl-link.js').Executable | null} executable
 */
export function giveBackExecutable(executable){
    if (executable)
    {
        executable.held.release();
        executable.store = new Uint8Array(NO_WORDS);
        executable.floats = new Float32Array(NO_WORDS);
        executable.ints = new Int32Array(NO_WORDS);
        executable.words = new Uint32Array(NO_WORDS);
    }
}

/**
 * Every object of a group whose last context is deleted: no name of it can be asked for
 * again, so what they hold goes now. A context sharing the group later finds it empty.
 *
 * @param {import('./kernel.js').ContextKernel} kernel
 */
export function giveBackGroup(kernel){
    const group = kernel.shareGroup();
    group.textures.objects.forEach(texture=>giveBackTexture(kernel, texture));
    group.renderbuffers.objects.forEach(object=>kernel.renderbufferGone?.(object));
    group.buffers.objects.forEach(buffer=>kernel.side.giveBackBuffer?.(buffer));
    group.lists.objects.forEach(giveBackList);
    group.glsl.objects.forEach(object=>giveBackExecutable(object?.executable ?? null));
    group.framebuffers.clear();
    for (const names of [group.textures, group.renderbuffers, group.buffers, group.lists,
        group.programs, group.glsl])
    {
        names.clear();
    }
}
