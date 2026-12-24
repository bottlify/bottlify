/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Pictures that cross threads: a process's own surfaces sent as bytes in the run's memory
 * (`sendFrames`) and shown where the GPU is (`processDisplay`), and the graphics worker's
 * frames where another thread shows them (`framePresenter`).
 */

import { bufferReaching } from '@bottlify/cellar';
import { tellOpen } from '../../../system/link-tell.js';
import { writeTextureFrom } from '../webgpu/internal/uploadable.js';
import { sharedNow } from './channel.js';
import { SHOWN_BYTES, openShown } from './shown.js';

/** GPUTextureUsage, here without the browser's global. */
const USAGE = { COPY_SRC: 0x01, COPY_DST: 0x02, TEXTURE_BINDING: 0x04, RENDER_ATTACHMENT: 0x10 };

/**
 * @typedef {(frame: { surface: any, frameIndex: number, source?: number }) => void} Present
 * @typedef {{ bitmap?: any, pixels?: Uint8Array, bytesPerRow?: number, width?: number,
 *     height?: number, frameIndex: number, format: string, source?: number }} Picture
 * @typedef {{ texture: any, view: any, width: number, height: number, format: string,
 *     destination: { texture: any }, extent: number[] }} Upload
 * @typedef {ReturnType<typeof import(
 *     '../webgpu/internal/presenter.js').createPresenter>['uploadLayer']} UploadLayer
 */

/**
 * @param {any} device @param {Present | undefined} presentTo @param {() => void} refused
 * @param {UploadLayer} [uploadLayer]
 */
export function framePresenter(device, presentTo, refused, uploadLayer){
    /** An unnamed frame or a sink with no layers needs a texture here. @type {Upload | null} */
    let own = null;
    let frames = 0;
    // A copy's source and a write's layout, filled again a frame: the queue reads them
    // before it returns.
    /** @type {{ source: any }} */
    const external = { source: null };
    const layout = { bytesPerRow: 0 };
    /** What `presentTo` is handed, read before it returns and filled again for the next. */
    const shown = { surface: /** @type {Upload | null} */ (null), frameIndex: 0,
        source: /** @type {number | undefined} */ (undefined) };
    /**
     * The queue orders the upload after the previous use of the layer. Keep
     * the old picture through a resize until the queue accepts the new one.
     * @param {Upload | null | undefined} previous @param {Picture} frame
     */
    const write = (previous, frame)=>{
        const { bitmap, pixels, bytesPerRow, format } = frame;
        let surface = previous;
        let texture;
        try
        {
            const width = bitmap ? bitmap.width : /** @type {number} */ (frame.width);
            const height = bitmap ? bitmap.height : /** @type {number} */ (frame.height);
            if (!surface || surface.width !== width || surface.height !== height
                || surface.format !== format)
            {
                const extent = [width, height];
                texture = device.createTexture({
                    label: frame.source === undefined ? 'graphics-worker-frame'
                        : `layer of process ${frame.source >>> 0}`,
                    size: extent,
                    format,
                    usage: USAGE.COPY_SRC | USAGE.COPY_DST | USAGE.TEXTURE_BINDING
                        | USAGE.RENDER_ATTACHMENT,
                });
                surface = { texture, view: texture.createView(), width, height, format,
                    destination: { texture }, extent };
            }
            if (bitmap)
            {
                external.source = bitmap;
                device.queue.copyExternalImageToTexture(external, surface.destination,
                    surface.extent);
            }
            else
            {
                layout.bytesPerRow = bytesPerRow ?? width * 4;
                writeTextureFrom(device.queue, surface.destination,
                    /** @type {Uint8Array} */ (pixels), layout, surface.extent);
            }
        }
        catch (e){
            texture?.destroy();
            // Safari can refuse a picture taken from the worker's WebGPU
            // canvas. From the next frame the worker sends pixels instead.
            if (external.source && /** @type {any} */ (e)?.name === 'InvalidStateError')
            {
                refused();
                return null;
            }
            throw e;
        }
        return surface;
    };
    /** @param {Upload | null} surface @param {number} frameIndex @param {number} [source] */
    const hand = (surface, frameIndex, source)=>{
        shown.surface = surface;
        shown.frameIndex = frameIndex;
        shown.source = source;
        /** @type {Present} */ (presentTo)(shown);
    };
    /** @param {Picture} frame */
    const present = frame=>{
        const { bitmap, pixels, frameIndex, source: drewFor } = frame;
        if (!device || !presentTo)
        {
            bitmap?.close?.();
            return;
        }
        // A frame counted, not sent: presented with no picture to show.
        if (!bitmap && !pixels)
        {
            frames++;
            hand(null, frameIndex, drewFor);
            return;
        }
        let surface;
        try
        {
            surface = drewFor === undefined ? undefined
                : uploadLayer?.(device, drewFor, frame, write);
            if (surface === undefined)
            {
                surface = write(own, frame);
                if (surface && own !== surface)
                {
                    own?.texture.destroy();
                    own = surface;
                }
            }
        }
        finally
        {
            external.source = null;
            bitmap?.close?.();
        }
        if (surface)
        {
            frames++;
            hand(surface, frameIndex, drewFor);
        }
    };

    return { present, frames: ()=>frames, dispose(){
        own?.texture.destroy();
        own = null;
    } };
}

/**
 * The process holds the pixels until this side has submitted the upload.
 * A final drain on the same link orders their release after the last frame.
 *
 * @param {Pick<import('@bottlify/cellar').MemoryHandle, 'place' | 'memory' | 'give'>} run
 * @param {any} device @param {Present} presentTo
 * @param {number} [source] @param {UploadLayer} [uploadLayer]
 */
export function processDisplay(run, device, presentTo, source, uploadLayer){
    const at = run.place(SHOWN_BYTES);
    const shown = openShown(/** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (
        run.memory.buffer)), at, true);
    const presentation = framePresenter(device, presentTo, ()=>{}, uploadLayer);
    return {
        at,
        handlers: {
            /**
             * @param {number} start @param {number} length @param {number} width
             * @param {number} height @param {number} bytesPerRow @param {string} format
             * @param {number} frameIndex
             */
            frame(start, length, width, height, bytesPerRow, format, frameIndex){
                try
                {
                    const pixels = new Uint8Array(bufferReaching(run.memory, start + length),
                        start, length);
                    presentation.present({ pixels, width, height, bytesPerRow, format,
                        frameIndex, source });
                }
                finally
                {
                    shown.show(frameIndex, sharedNow());
                }
            },
            drain: ()=>shown.serial(),
        },
        dispose(){
            presentation.dispose();
            run.give(at);
        },
    };
}

/**
 * The pictures of this process's surfaces, sent over the process link for the thread with
 * the GPU to show: each written into memory held in the run's cache (`hold`),
 * whose place the link carries for that thread to read in place, and let go
 * of once that thread says it took it (`shown.js`), read at the next frame -
 * this thread blocks while it idles.
 * A frame in flight is held under the lowest free `frame/<n>`, so a run of
 * frames names as many as are in flight at once, not one each; the room a
 * shown one let go of is the keeper's again at the next hold. One with no
 * room is not sent, and said once (`lost`).
 *
 * @param {import('@bottlify/cellar').Link} link
 * @param {WebAssembly.Memory} memory @param {number} at
 * @param {import('../../cache/scratch.js').Hold | null} hold  the process's frame names
 * @param {(detail: string) => void} lost
 */
export const sendFrames = (link, memory, at, hold, lost)=>{
    /**
     * The frames sent and not yet seen shown, the oldest first.
     *
     * @type {{ slot: number, release: () => void, serial: number }[]}
     */
    const shown = [];
    /** @type {{ slot: number, release: () => void, bytes: Uint8Array } | null} */
    let writing = null;
    let frameIndex = 0;
    let refused = 0;
    const shownBy = openShown(/** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (
        bufferReaching(memory, at + SHOWN_BYTES))), at);
    const letGoShown = ()=>{
        const taken = shownBy.serial();
        while (shown.length && ((taken - shown[0].serial) | 0) >= 0)
        {
            shown.shift()?.release();
        }
    };
    return {
        /** @param {number} length @returns {Uint8Array | null} */
        bytes: length=>{
            writing?.release();
            letGoShown();
            let slot = 0;
            while (shown.some(frame=>frame.slot === slot))
            {
                slot++;
            }
            const held = hold?.(`frame/${slot}`, length) ?? null;
            writing = held && { slot, ...held };
            if (held === null && refused++ === 0)
            {
                lost(`a picture of ${length} bytes found no room in the run's cache, and is`
                    + ' not shown');
            }
            return held?.bytes ?? null;
        },
        /** @param {{ pixels: Uint8Array, width: number, height: number, bytesPerRow: number,
         *     format: string }} frame */
        send: frame=>{
            frameIndex++;
            const held = writing;
            if (!held || frame.pixels.byteOffset !== held.bytes.byteOffset
                || frame.pixels.buffer !== held.bytes.buffer
                || frame.pixels.length > held.bytes.length)
            {
                throw new Error('a process frame must use its held pixels');
            }
            writing = null;
            let sent = false;
            try
            {
                sent = tellOpen(link, 'surfaces', 'frame', [frame.pixels.byteOffset,
                    frame.pixels.length, frame.width, frame.height, frame.bytesPerRow,
                    frame.format, frameIndex]);
                if (sent)
                {
                    shown.push({ slot: held.slot, release: held.release, serial: frameIndex });
                }
            }
            finally
            {
                if (!sent)
                {
                    held.release();
                }
            }
        },
        figures: ()=>{
            letGoShown();
            return { held: shown.length, refused };
        },
    };
};
