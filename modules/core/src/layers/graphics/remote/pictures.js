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
import { liesIn } from '../../../system/buffer-now.js';
import { tellOpen } from '../../../system/link-tell.js';
import { sharedNow } from './channel.js';
import { SHOWN_BYTES, openShown } from './shown.js';

/** GPUTextureUsage, here without the browser's global. */
const USAGE = { COPY_SRC: 0x01, COPY_DST: 0x02, TEXTURE_BINDING: 0x04, RENDER_ATTACHMENT: 0x10 };

/**
 * @typedef {(frame: { surface: any, frameIndex: number, source?: number }) => void} Present
 * @typedef {{ bitmap?: any, pixels?: Uint8Array, bytesPerRow?: number, width?: number,
 *     height?: number, frameIndex: number, format: string, source?: number,
 *     at?: number }} Picture  `at`: when the program presented it, on the threads' one clock
 */
/**
 * @typedef {{ texture: any, view: any, width: number, height: number, format: string,
 *     destination: { texture: any }, extent: number[] }} Upload
 * @typedef {import('../webgpu/internal/compose.js').Rect} Rect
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
                device.queue.writeTexture(surface.destination,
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

/** Rectangles as they cross: four edges each. @param {Rect[]} rects */
export const edgesOf = rects=>rects.flatMap(({ left, top, right, bottom })=>
    [left, top, right, bottom]);

/** @param {number[]} edges @returns {Rect[]} */
export const rectsOf = edges=>Array.from({ length: edges.length / 4 }, (_, i)=>({
    left: edges[4 * i], top: edges[4 * i + 1], right: edges[4 * i + 2],
    bottom: edges[4 * i + 3] }));

/**
 * The process holds the pixels until this side has submitted the upload.
 * A final drain on the same link orders their release after the last frame.
 *
 * @param {Pick<import('@bottlify/cellar').MemoryHandle, 'place' | 'memory' | 'give'>} run
 * @param {any} device @param {Present} presentTo
 * @param {number} [source] @param {UploadLayer} [uploadLayer]
 * @param {Pick<ReturnType<typeof import('../webgpu/internal/run-screen.js').createRunScreen>,
 *     'veil' | 'unveil'>} [screen]  which lays its windows over its GPU's picture
 */
export function processDisplay(run, device, presentTo, source = 0, uploadLayer, screen){
    const at = run.place(SHOWN_BYTES, { name: 'shown' });
    const shown = openShown(run.memory, at, true);
    const presentation = framePresenter(device, presentTo, ()=>{}, uploadLayer);
    /**
     * @param {number} start @param {number} length @param {number} serial
     * @param {(bytes: Uint8Array) => void} use
     */
    const taking = (start, length, serial, use)=>{
        try
        {
            use(new Uint8Array(bufferReaching(run.memory, start + length), start, length));
        }
        finally
        {
            shown.show(serial, sharedNow());
        }
    };
    return {
        at,
        handlers: {
            /**
             * @param {number} start @param {number} length @param {number} width
             * @param {number} height @param {number} bytesPerRow @param {string} format
             * @param {number} frameIndex
             */
            frame: (start, length, width, height, bytesPerRow, format, frameIndex)=>
                taking(start, length, frameIndex, pixels=>presentation.present({ pixels, width,
                    height, bytesPerRow, format, frameIndex, source })),
            /**
             * @param {number} start @param {number} length @param {number} width
             * @param {number} height @param {number[]} edges @param {number} serial
             */
            veil: (start, length, width, height, edges, serial)=>taking(start, length, serial,
                bytes=>screen?.veil(source, { width, height }, rectsOf(edges), bytes)),
            unveil: ()=>void screen?.unveil(source),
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
        // Taken in this turn: past what waits for a pipeline (`webgpu/late-pipelines.js`).
        (device.directQueue ?? device.queue).submit([encoder.finish()]);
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
    const takenBy = openShown(memory, at);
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
                || !liesIn(pixels, held.bytes.buffer) || pixels.length > held.bytes.length)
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
        /**
         * Its windows over its GPU's picture, laid on where the screen is.
         *
         * @param {number} _source  the link says whose
         * @param {{ width: number, height: number }} desktop
         * @param {Rect[]} rects @param {Uint8Array} bytes
         */
        veil: (_source, { width, height }, rects, bytes)=>pictures.send(bytes,
            serial=>tellOpen(link, 'surfaces', 'veil', [bytes.byteOffset, bytes.length, width,
                height, edgesOf(rects), serial])),
        unveil: ()=>void tellOpen(link, 'surfaces', 'unveil', []),
        figures: pictures.figures,
    };
};
