/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's screen (`webgpu/internal/run-screen.js`) on the graphics thread, which has the canvas:
 * a played device's frame goes onto it there and nothing of it comes back. What the engine's
 * thread has to say to the screen - a process's own surfaces, windows over a picture, a gamma
 * ramp, a process that ended - goes there on the run's link, pictures by their place in the run's
 * memory. The end there is `screen-here.js`.
 */

import { bufferReaching } from '@bottlify/cellar';
import { tellOpen } from '../../../system/link-tell.js';
import { sharedNow } from './channel.js';
import { bitmapMaker, handPictures } from './pictures.js';
import { SHOWN_BYTES, openShown } from './shown.js';

/** @typedef {import('@bottlify/cellar').Link} Link */
/** @typedef {import('./connect.js').RunMemory} RunMemory */
/** @typedef {import('../webgpu/internal/compose.js').Rect} Rect */
/** @typedef {{ at: number, length: number }} Range */

/** The bitmaps on their way at once: each is a whole picture in the GPU's process. */
export const BITMAPS_UNDER_WAY = 2;

/**
 * The canvas, handed to the worker once that has answered with a device. False, and it stays
 * here, where the browser gives a worker's canvas no WebGPU context.
 *
 * @param {any} worker @param {{ link: Link, handlers: Record<string, any> }} link
 * @param {any} canvas  null where the worker has it from the run before
 * @param {Range | null} clock  the run's frame clock in its memory, which the worker ticks
 * @param {{ shown: (width: number, height: number, count: number) => void,
 *     failed: (message: string) => void }} on
 */
export async function giveCanvas(worker, link, canvas, clock, on){
    if (canvas && !await link.link.call('graphics', 'takesCanvas', []))
    {
        return false;
    }
    link.handlers.screen = on;
    if (canvas)
    {
        worker.postMessage({ type: 'canvas', canvas }, [canvas]);
    }
    await link.link.call('graphics', 'canvas', [clock]);
    return true;
}

/**
 * Where a process's own surfaces are shown on the graphics thread: what `processDisplay` is on
 * this one, its frames handed on.
 *
 * @param {RunMemory} run @param {Link} link @param {number} source
 */
export async function surfacesThere(run, link, source){
    const at = Number(await link.call('graphics', 'surfaces', [source]));
    const shown = openShown(/** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (
        bufferReaching(run.memory, at + SHOWN_BYTES))), at);
    return {
        at,
        handlers: {
            /** @param {any[]} frame */
            frame: (...frame)=>void tellOpen(link, 'graphics', 'surface',
                [source, source, ...frame]),
            drain: ()=>shown.serial(),
        },
        dispose: ()=>void tellOpen(link, 'graphics', 'surfacesGone', [source]),
    };
}

/**
 * The first process's display and the screen there, as the presenter's half beside it calls them.
 *
 * @param {RunMemory} run @param {any} worker  which `giveCanvas` gave the canvas
 * @param {{ link: Link, handlers: Record<string, any> }} link @param {number} source
 * @param {import('../../../system/placed-windows.js').PlacedWindows | null} windows
 * @param {() => number} count  the frames shown so far
 * @param {import('../../cache/scratch.js').Hold | null} hold @param {(detail: string) => void} lost
 * @param {any} [device]  this thread's @param {(width: number, height: number) => any} [canvas]
 */
export async function displayThere(run, worker, { link, handlers: { screen } }, source, windows,
    count, hold, lost, device,
    canvas = (width, height)=>new OffscreenCanvas(width, height))
{
    const { at } = await surfacesThere(run, link, source);
    await link.call('graphics', 'windows', [windows?.at ?? -1]);
    const pictures = handPictures(run.memory, at, hold, lost);
    const toBitmap = bitmapMaker(canvas);
    /** Bitmaps sent and not yet said to be taken. */
    let underWay = 0;
    /** Each process's newest one while no more may go, the longest waiting first.
     * @type {Map<number, any>} */
    const waiting = new Map();
    let unseen = 0;
    /** @param {any} picture */
    const sendBitmap = picture=>{
        underWay++;
        worker.postMessage(picture, [picture.bitmap]);
    };
    screen.taken = ()=>{
        underWay--;
        const [next] = waiting;
        if (next)
        {
            waiting.delete(next[0]);
            sendBitmap(next[1]);
        }
    };
    /** @param {string} method @param {any[]} args */
    const tell = (method, args)=>tellOpen(link, 'graphics', method, args);
    return {
        bytes: pictures.bytes,
        /** @param {{ pixels: Uint8Array, width: number, height: number, bytesPerRow: number,
         *     format: string, source?: number }} frame  `source` whose, where not this one's */
        send: ({ pixels, width, height, bytesPerRow, format, source: of = source })=>
            pictures.send(pixels, serial=>tell('surface', [source, of, pixels.byteOffset,
                pixels.length, width, height, bytesPerRow, format, serial, sharedNow()])),
        figures: pictures.figures,
        screen: {
            keeps: true,
            appliesGamma: true,
            /**
             * A frame of this thread's own device (Vulkan's): two devices share no texture.
             *
             * @param {{ surface: any, frameIndex: number, source?: number }} frame
             */
            show({ surface, frameIndex, source: from = source }){
                const picture = { type: 'picture', bitmap: toBitmap(device, surface), frameIndex,
                    format: surface.format, source: from, at: sharedNow() };
                if (underWay < BITMAPS_UNDER_WAY)
                {
                    sendBitmap(picture);
                    return;
                }
                unseen += Number(waiting.has(from));
                waiting.get(from)?.bitmap.close();
                waiting.set(from, picture);
            },
            uploadLayer: undefined,
            /**
             * @param {number} of @param {{ width: number, height: number }} desktop
             * @param {Rect[]} rects @param {Uint8Array} bytes
             */
            veil: (of, { width, height }, rects, bytes)=>pictures.send(bytes, serial=>
                tell('veil', [source, of, bytes.byteOffset, bytes.length, width, height,
                    rects.flatMap(rect=>[rect.left, rect.top, rect.right, rect.bottom]),
                    serial])),
            /** @param {number} of */
            unveil: of=>void tell('unveil', [of]),
            /** @param {number} of */
            forget(of){
                waiting.get(of)?.bitmap.close();
                waiting.delete(of);
                tell('forgetPicture', [of]);
            },
            /** @param {import('../webgpu/internal/run-screen.js').GammaRamp | null} ramp */
            ramp: ramp=>void tell('ramp', [ramp
                && [ramp.red, ramp.green, ramp.blue].map(channel=>Array.from(channel))]),
            // Each frame's time and label are not kept there: said, so that none reads as none.
            presented: ()=>({ count: count(), history: null,
                notRecorded: 'the frames are shown on the graphics thread' }),
            shown: ()=>({ count: count(), by: {} }),
            figures: ()=>({ shown: count(), unseen, composes: true, on: 'graphics worker' }),
            dispose(){},
        },
    };
}
