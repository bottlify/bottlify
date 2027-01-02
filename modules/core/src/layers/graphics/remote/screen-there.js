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

import { portOf } from '../webgpu/internal/shown-bitmaps.js';
import { tellOpen } from '../../../system/link-tell.js';
import { sharedNow } from './channel.js';
import { bitmapMaker, edgesOf, handPictures } from './pictures.js';
import { openShown } from './shown.js';

/** @typedef {import('@bottlify/cellar').Link} Link */
/** @typedef {import('./connect.js').RunMemory} RunMemory */
/** @typedef {import('../webgpu/internal/compose.js').Rect} Rect */
/** @typedef {{ at: number, length: number }} Range */
/**
 * The run's link to the worker with the canvas. `lost`, null while its screen has a device: the
 * pictures not handed over since it has none for good.
 *
 * `instead`: why the page's own canvas is drawn on (`sureCanvas`).
 *
 * @typedef {{ link: Link, handlers: Record<string, any>, lost?: number | null,
 *     instead?: string | null }} ScreenLink
 */

/**
 * Tells a report of the frames that did not reach the canvas, each reason once.
 *
 * @param {(detail: string) => void} lost
 */
export const lostFrame = lost=>{
    const said = new Set();
    return (/** @type {string} */ message)=>{
        if (said.size < 8 && !said.has(message))
        {
            said.add(message);
            lost(`a frame did not reach the screen: ${message}`);
        }
    };
};

/** The bitmaps on their way at once: each is a whole picture in the GPU's process. */
export const BITMAPS_UNDER_WAY = 2;

/**
 * The canvas, handed to the worker once that has answered with a device. False, and it stays
 * here, where the browser gives a worker's canvas no WebGPU context.
 *
 * @param {any} worker @param {ScreenLink} link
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
    link.lost = null;
    link.handlers.screen = { ...on, taken(){}, lost(){}, given(){}, unshown: on.failed, gone(){
        link.lost ??= 0;
    } };
    if (canvas)
    {
        const port = portOf(canvas);
        worker.postMessage({ type: 'canvas', canvas, port }, port ? [canvas, port] : [canvas]);
    }
    link.instead = await link.link.call('graphics', 'canvas', [clock]);
    return true;
}

/**
 * Where a process's own surfaces are shown on the graphics thread: what `processDisplay` is on
 * this one, its frames handed on.
 *
 * @param {RunMemory} run @param {ScreenLink} there @param {number} source
 */
export async function surfacesThere(run, there, source){
    const { link } = there;
    const at = Number(await link.call('graphics', 'surfaces', [source]));
    const shown = openShown(run.memory, at, true);
    /** @param {string} method @param {number} serial @param {any[]} picture */
    const handOn = (method, serial, picture)=>{
        if (typeof there.lost === 'number')
        {
            // Nobody there takes it any more: its memory is given back from here.
            there.lost++;
            shown.show(serial, sharedNow());
            return;
        }
        tellOpen(link, 'graphics', method, [source, source, ...picture]);
    };
    return {
        at,
        handlers: {
            /** @param {any[]} frame  its number the seventh */
            frame: (...frame)=>handOn('surface', frame[6], frame),
            /** @param {any[]} veil  its number the sixth */
            veil: (...veil)=>handOn('veil', veil[5], veil),
            unveil: ()=>void tellOpen(link, 'graphics', 'unveil', [source]),
            drain: ()=>shown.serial(),
        },
        dispose: ()=>void tellOpen(link, 'graphics', 'surfacesGone', [source]),
    };
}

/**
 * The first process's display and the screen there, as the presenter's half beside it calls them.
 * @param {RunMemory} run @param {any} worker  which `giveCanvas` gave the canvas
 * @param {ScreenLink} there @param {number} source
 * @param {import('../../../system/placed-windows.js').PlacedWindows | null} windows
 * @param {() => number} count  the frames shown so far
 * @param {import('../../cache/scratch.js').Hold | null} hold @param {(detail: string) => void} lost
 * @param {() => any} [device]  this thread's, once it has one
 * @param {(width: number, height: number) => any} [canvas]
 */
export async function displayThere(run, worker, there, source, windows, count, hold, lost, device,
    canvas = (width, height)=>new OffscreenCanvas(width, height))
{
    const { link, handlers: { screen } } = there;
    const { at } = await surfacesThere(run, there, source);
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
    /** What the canvas was given there, as it said last: of the frames presented those shown,
     * those put there by the frame's own commands, those a newer one came before; and the longest
     * it stood with one to show, how many times over two refreshes, and how long a refresh is. */
    let given = { shown: 0, within: 0, unseen: 0, stoodMs: 0, stoodLong: 0, refreshMs: 0 };
    screen.given = (/** @type {typeof given} */ said)=>{
        given = said;
    };
    /** The frames lost on the graphics thread, as it counts them. */
    let lostThere = 0;
    /** @param {number} all */
    screen.lost = all=>{
        if (lostThere === 0 && typeof there.lost !== 'number')
        {
            lost('the GPU device was lost: what the program draws with it is not shown from here'
                + ' on');
        }
        lostThere = all;
    };
    const { failed, gone } = screen;
    const lose = lostFrame(lost);
    screen.unshown = (/** @type {string} */ message)=>{
        failed(message);
        lose(message);
    };
    screen.gone = ()=>{
        gone();
        lost('the screen has no GPU device any more: no picture is shown from here on');
    };
    /** Whether a picture is lost, and counted so, as nobody can show it. */
    const nowhere = ()=>{
        if (typeof there.lost !== 'number')
        {
            return false;
        }
        there.lost++;
        return true;
    };
    /** @param {string} method @param {any[]} args */
    const tell = (method, args)=>tellOpen(link, 'graphics', method, args);
    return {
        /** @param {number} length */
        bytes: length=>(nowhere() ? null : pictures.bytes(length)),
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
                if (nowhere())
                {
                    return;
                }
                const picture = { type: 'picture', bitmap: toBitmap(device?.(), surface),
                    frameIndex, format: surface.format, source: from, at: sharedNow() };
                if (underWay < BITMAPS_UNDER_WAY)
                {
                    sendBitmap(picture);
                    return;
                }
                unseen += Number(waiting.has(from));
                waiting.get(from)?.bitmap.close();
                waiting.set(from, picture);
            },
            /**
             * @param {number} of @param {{ width: number, height: number }} desktop
             * @param {Rect[]} rects @param {Uint8Array} bytes
             */
            veil: (of, { width, height }, rects, bytes)=>pictures.send(bytes, serial=>
                tell('veil', [source, of, bytes.byteOffset, bytes.length, width, height,
                    edgesOf(rects), serial])),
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
            figures: ()=>({ shown: count(), unseen, lost: lostThere + (there.lost ?? 0),
                composes: true, on: 'graphics worker', canvas: given }),
            dispose(){},
        },
    };
}
