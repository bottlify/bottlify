/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { TextureUsage } from '../webgpu/gpu-flags.js';

/**
 * A shown frame and an extra chain's latest presentation can share an
 * image. Hold its actual texture across flips. Detach it only on a write,
 * never by mapping pixels or waiting for the queue at Present.
 *
 * @param {any} device @param {any} stats @param {any} [onScreen]
 */
export function frontImages(device, stats, onScreen){
    // The pinned are linked frame to frame: a table taken from and put into at each is made anew.
    /** @type {any} */
    let pinned = null;
    /** @param {any} gpu */
    function pin(gpu){
        let frame = pinned;
        while (frame && frame.gpu !== gpu) frame = frame.next;
        return frame;
    }
    /** @param {any} frame */
    function unpin(frame){
        let before = pinned;
        while (before !== frame && before.next !== frame) before = before.next;
        before === frame ? pinned = frame.next : before.next = frame.next;
    }
    // A reserve in use is null under its owner.
    const extra = new Map(), spare = new Map();
    /** @type {any} */
    let shown = null;
    /** @type {any} */
    let recycled = null;
    Object.assign(stats, { frontBytes: 0, peakFrontBytes: 0, frontAllocations: 0,
        frontCopies: 0, frontRotations: 0, frontRecords: 0 });
    /**
     * Logical payload, excluding backend alignment and driver allocations.
     *
     * @param {any} gpu
     */
    function bytes(gpu){
        const { width, height, format } = gpu;
        const unit = format === 'rgba32float' ? 16
            : format === 'rgba16float' || format === 'rg32float' ? 8
                : format === 'r16float' || format === 'rg8unorm' ? 2 : 4;
        return width * height * unit;
    }
    /** @param {any} pair */
    function dispose(pair){
        onScreen?.overwriting(pair.gpu);
        pair.gpu.destroy();
        stats.frontBytes -= bytes(pair.gpu);
    }
    /** @param {any} owner @param {any} source */
    function storage(owner, source){
        const { width, height, format } = source;
        const idle = spare.get(owner);
        if (idle)
        {
            spare.set(owner, null);
            if (idle.gpu.width === width && idle.gpu.height === height
                && idle.gpu.format === format)
            {
                return idle;
            }
            dispose(idle);
        }
        const gpu = device.createTexture({ label: 'D3D9 front reserve', format,
            size: [width, height],
            usage: TextureUsage.RENDER_ATTACHMENT | TextureUsage.COPY_SRC
                | TextureUsage.TEXTURE_BINDING | TextureUsage.COPY_DST });
        stats.frontAllocations++;
        stats.frontBytes += bytes(gpu);
        stats.peakFrontBytes = Math.max(stats.frontBytes, stats.peakFrontBytes);
        return { gpu, view: gpu.createView() };
    }
    /** @param {any} frame */
    function drop(frame){
        if (!frame || shown === frame || extra.get(frame.owner) === frame)
        {
            return;
        }
        const { owner, saved } = frame;
        if (!saved)
        {
            unpin(frame);
        }
        else if (!spare.get(owner) && (shown?.owner === owner || extra.has(owner)))
        {
            spare.set(owner, saved);
        }
        else
        {
            dispose(saved);
        }
        if (spare.has(owner) && shown?.owner !== owner && !extra.has(owner))
        {
            spare.get(owner) && dispose(spare.get(owner));
            spare.delete(owner);
        }
        // Keep one descriptor only. Never keep its texture or chain alive.
        frame.owner = frame.gpu = frame.saved = null;
        recycled = frame;
    }
    /** @param {any} owner @param {any} visible @param {any} gpu */
    function remember(owner, visible, gpu){
        if (!owner && !visible)
        {
            return;
        }
        const previous = shown, last = extra.get(owner);
        let frame = pin(gpu);
        if (!frame)
        {
            stats.frontRecords += recycled ? 0 : 1;
            frame = recycled ?? { owner, gpu, saved: null, next: null };
            recycled = null;
            frame.owner = owner;
            frame.gpu = gpu;
            frame.next = pinned;
            pinned = frame;
        }
        if (visible)
        {
            shown = frame;
        }
        if (owner)
        {
            extra.set(owner, frame);
        }
        drop(previous);
        if (last !== previous)
        {
            drop(last);
        }
    }
    /** @param {any} owner */
    function forget(owner){
        const previous = shown, last = extra.get(owner);
        if (previous?.owner === owner)
        {
            shown = null;
        }
        extra.delete(owner);
        drop(previous);
        if (last !== previous)
        {
            drop(last);
        }
    }
    function reset(){
        forget(null);
        for (const owner of extra.keys()) forget(owner);
    }
    /**
     * Whether a write to this surface leaves what is on the screen behind.
     *
     * @param {any} target
     */
    function shows(target){
        return pin(target?.gpu) !== null;
    }
    /**
     * Whether it did, by a kept copy or by another image under the surface.
     *
     * @param {any} target @param {any} discard @param {any} commands
     */
    function writing(target, discard, commands){
        const source = target?.gpu;
        const frame = source && pin(source);
        if (!frame)
        {
            return false;
        }
        const pair = storage(frame.owner, source);
        if (discard)
        {
            // A full clear replaces every pixel. Reuse the old back
            // buffer as the immutable front and clear the reserve.
            const oldView = target.view;
            target.gpu = pair.gpu;
            target.view = pair.view;
            pair.gpu = source;
            pair.view = oldView;
            frame.saved = pair;
            stats.frontRotations++;
        }
        else
        {
            // A draw, subrectangle or upload still needs old texels.
            commands.copyTextureToTexture({ texture: source }, { texture: pair.gpu },
                [source.width, source.height]);
            frame.saved = pair;
            stats.frontCopies++;
        }
        unpin(frame);
        return true;
    }
    /** @param {any} owner */
    function read(owner){
        const frame = owner ? extra.get(owner) : shown;
        return frame?.saved?.gpu ?? frame?.gpu;
    }
    return { remember, forget, read, reset, shows, writing };
}
