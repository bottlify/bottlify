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
 * @param {any} device @param {Present | undefined} presentTo @param {() => void} refused
 */
export function framePresenter(device, presentTo, refused){
    /**
     * The one texture frames go into, with what a copy into it is handed, made with it.
     * @type {{ texture: any, view: any, width: number, height: number, format: string,
     *     destination: { texture: any }, extent: number[] } | null}
     */
    let surface = null;
    let frames = 0;
    // A copy's source and a write's layout, filled again a frame: the queue reads them
    // before it returns.
    /** @type {{ source: any }} */
    const external = { source: null };
    const layout = { bytesPerRow: 0 };
    /**
     * @param {{ bitmap?: any, pixels?: Uint8Array, bytesPerRow?: number, width?: number,
     *     height?: number, frameIndex: number, format: string, source?: number }} frame
     */
    const present = frame=>{
        const { bitmap, pixels, bytesPerRow, frameIndex, format, source: drewFor } = frame;
        if (!device || !presentTo)
        {
            bitmap?.close?.();
            return;
        }
        // A frame counted, not sent: presented with no picture to show.
        if (!bitmap && !pixels)
        {
            frames++;
            presentTo(drewFor === undefined ? { surface: null, frameIndex }
                : { surface: null, frameIndex, source: drewFor });
            return;
        }
        const width = bitmap ? bitmap.width : /** @type {number} */ (frame.width);
        const height = bitmap ? bitmap.height : /** @type {number} */ (frame.height);
        if (!surface || surface.width !== width || surface.height !== height
            || surface.format !== format)
        {
            surface?.texture.destroy();
            const texture = device.createTexture({
                label: 'graphics-worker-frame',
                size: [width, height],
                format,
                usage: USAGE.COPY_SRC | USAGE.COPY_DST | USAGE.TEXTURE_BINDING
                    | USAGE.RENDER_ATTACHMENT,
            });
            surface = { texture, view: texture.createView(), width, height, format,
                destination: { texture }, extent: [width, height] };
        }
        // The queue keeps the copy behind the presenter's use of the last
        // frame, so one texture serves every frame.
        if (bitmap)
        {
            try
            {
                external.source = bitmap;
                device.queue.copyExternalImageToTexture(external, surface.destination,
                    surface.extent);
            }
            catch (e){
                // Safari refuses a picture taken from the worker's WebGPU
                // canvas as an external image (InvalidStateError). The worker
                // sends the frames as bytes from the next on; this one is not
                // shown.
                if (/** @type {any} */ (e)?.name !== 'InvalidStateError')
                {
                    throw e;
                }
                refused();
                return;
            }
            finally
            {
                external.source = null;
                bitmap.close?.();
            }
        }
        else
        {
            // Held where there is no bitmap: a frame of neither is not presented.
            layout.bytesPerRow = bytesPerRow ?? width * 4;
            writeTextureFrom(device.queue, surface.destination, /** @type {Uint8Array} */ (pixels),
                layout, surface.extent);
        }
        frames++;
        presentTo(drewFor === undefined ? { surface, frameIndex }
            : { surface, frameIndex, source: drewFor });
    };

    return { present, frames: ()=>frames, dispose(){
        surface?.texture.destroy();
        surface = null;
    } };
}

/**
 * The process holds the pixels until this side has submitted the upload.
 * A final drain on the same link orders their release after the last frame.
 *
 * @param {Pick<import('@bottlify/cellar').MemoryHandle, 'place' | 'memory' | 'give'>} run
 * @param {any} device @param {Present} presentTo
 */
export function processDisplay(run, device, presentTo){
    const at = run.place(SHOWN_BYTES);
    const shown = openShown(/** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (
        run.memory.buffer)), at, true);
    const presentation = framePresenter(device, presentTo, ()=>{});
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
                        frameIndex });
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
 * What makes a frame of this thread's device a bitmap: the one form in which a picture passes to a
 * device of another thread without its bytes being read back.
 *
 * @param {(width: number, height: number) => any} canvas
 * @returns {(device: any, surface: { texture: any, width: number, height: number,
 *     format: string }) => any}
 */
export function bitmapMaker(canvas){
    /** @type {any} */
    let screen = null;
    /** @type {string | null} */
    let configured = null;
    return (device, { texture, width, height, format })=>{
        if (!screen || screen.canvas.width !== width || screen.canvas.height !== height)
        {
            screen = canvas(width, height).getContext('webgpu');
            configured = null;
        }
        if (configured !== format)
        {
            screen.configure({ device, format, usage: USAGE.COPY_DST, alphaMode: 'opaque' });
            configured = format;
        }
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToTexture({ texture }, { texture: screen.getCurrentTexture() },
            [width, height]);
        device.queue.submit([encoder.finish()]);
        return screen.canvas.transferToImageBitmap();
    };
}

/**
 * Pictures handed to the thread that shows them: each written into memory held in the run's cache
 * (`hold`), read in place there, and let go of once that thread says it took it (`shown.js`),
 * looked at with the next one. One in flight is held under the lowest free `frame/<n>`, so they
 * name as many as fly at once. One with no room is not sent, and said once (`lost`).
 *
 * @param {WebAssembly.Memory} memory @param {number} at
 * @param {import('../../cache/scratch.js').Hold | null} hold  the process's frame names
 * @param {(detail: string) => void} lost
 */
export const handPictures = (memory, at, hold, lost)=>{
    /**
     * Those sent and not yet seen taken, the oldest first.
     *
     * @type {{ slot: number, release: () => void, serial: number }[]}
     */
    const sent = [];
    /** @type {{ slot: number, release: () => void, bytes: Uint8Array } | null} */
    let writing = null;
    let serial = 0;
    let refused = 0;
    const takenBy = openShown(/** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (
        bufferReaching(memory, at + SHOWN_BYTES))), at);
    const letGoTaken = ()=>{
        const taken = takenBy.serial();
        while (sent.length && ((taken - sent[0].serial) | 0) >= 0)
        {
            sent.shift()?.release();
        }
    };
    return {
        /** Room to write the next one in. @param {number} length @returns {Uint8Array | null} */
        bytes: length=>{
            writing?.release();
            letGoTaken();
            let slot = 0;
            while (sent.some(picture=>picture.slot === slot))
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
        /**
         * The one just written, told by `tell` with its number.
         *
         * @param {Uint8Array} pixels @param {(serial: number) => boolean} tell  false: not told
         */
        send: (pixels, tell)=>{
            serial++;
            const held = writing;
            if (!held || pixels.byteOffset !== held.bytes.byteOffset
                || pixels.buffer !== held.bytes.buffer || pixels.length > held.bytes.length)
            {
                throw new Error('a process frame must use its held pixels');
            }
            writing = null;
            let told = false;
            try
            {
                told = tell(serial);
                if (told)
                {
                    sent.push({ slot: held.slot, release: held.release, serial });
                }
            }
            finally
            {
                if (!told)
                {
                    held.release();
                }
            }
        },
        figures: ()=>{
            letGoTaken();
            return { held: sent.length, refused };
        },
    };
};

/**
 * The pictures of this process's surfaces, sent over the process link for the thread with the GPU
 * to show.
 *
 * @param {import('@bottlify/cellar').Link} link
 * @param {Parameters<typeof handPictures>} held
 */
export const sendFrames = (link, ...held)=>{
    const pictures = handPictures(...held);
    return {
        bytes: pictures.bytes,
        /** @param {{ pixels: Uint8Array, width: number, height: number, bytesPerRow: number,
         *     format: string }} frame */
        send: ({ pixels, width, height, bytesPerRow, format })=>pictures.send(pixels,
            serial=>tellOpen(link, 'surfaces', 'frame', [pixels.byteOffset, pixels.length, width,
                height, bytesPerRow, format, serial, sharedNow()])),
        figures: pictures.figures,
    };
};
