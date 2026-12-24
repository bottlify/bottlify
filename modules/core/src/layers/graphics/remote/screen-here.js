/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's screen on the graphics thread, which has the canvas: the end `screen-there.js` talks
 * to from the engine's.
 */

import { bufferReaching } from '@bottlify/cellar';
import { windowsReader } from '../../../system/placed-windows.js';
import { createRunScreen } from '../webgpu/internal/run-screen.js';
import { sharedNow } from './channel.js';
import { framePresenter } from './pictures.js';
import { SHOWN_BYTES, openShown } from './shown.js';

/** @typedef {import('./connect.js').RunMemory} RunMemory */
/** @typedef {import('../webgpu/internal/compose.js').Rect} Rect */
/** @typedef {import('./screen-there.js').Range} Range */
/**
 * @typedef {(buffer: ArrayBufferLike, at: number, length: number) =>
 *     { tick: (at: number) => void }} ClockAt
 */

/**
 * @param {{ scope: any, opened: () => Promise<{ run: RunMemory, device: any }>,
 *     tell: (method: string, args: any[]) => void, clockAt?: ClockAt }} options
 *     `scope` the worker's, whose message brings the canvas; `tell`, to the engine's `screen`
 */
export function screenHere({ scope, opened, tell, clockAt }){
    /** @type {(canvas: any) => void} */
    let give;
    /** @type {Promise<any>} */
    const canvas = new Promise(resolve=>{
        give = resolve;
    });
    scope.addEventListener?.('message', (/** @type {any} */ { data })=>{
        if (data?.type === 'canvas')
        {
            give(data.canvas);
        }
        else if (data?.type === 'picture')
        {
            upload(data.source, data, data.at);
        }
    });
    /** @type {ReturnType<typeof createRunScreen> | null} */
    let screen = null;
    /** @type {ReturnType<typeof windowsReader> | null} */
    let windows = null;
    /**
     * Each process's newest frame presented and not shown yet.
     *
     * @type {Map<number | undefined, any>}
     */
    const newest = new Map();
    /** When the newest frame of each process was presented, on its own thread's clock. */
    const newestAt = /** @type {Map<number | undefined, number>} */ (new Map());
    /** The processes that ended: a frame of one played late is not to bring it back. */
    const ended = new Set();
    /** Frames a newer one took the place of before they were seen. */
    let unseen = 0;
    const show = ()=>{
        const frames = [...newest.values()];
        newest.clear();
        frames.forEach(frame=>screen?.show(frame));
    };
    /**
     * Whether a picture is not to be shown: its process ended, or one presented later came before
     * it. A process's played frames and its own surfaces come by two ways.
     *
     * @param {number | undefined} source @param {number} at  when the program presented it
     */
    const late = (source, at)=>{
        const is = ended.has(source) || at < (newestAt.get(source) ?? 0);
        unseen += Number(is);
        return is;
    };
    /**
     * A frame presented on this thread: on the canvas as the task ends, where of several drawn in
     * one task only the last would be seen.
     *
     * @param {{ surface: any, frameIndex: number, source?: number }} frame
     * @param {number} at  when the program presented it
     */
    const put = (frame, at)=>{
        const { source } = frame;
        if (late(source, at))
        {
            return;
        }
        newestAt.set(source, at);
        if (newest.size === 0)
        {
            queueMicrotask(show);
        }
        unseen += Number(newest.has(source));
        newest.set(source, frame);
    };
    /**
     * Where each process with a link of its own hands its pictures over, and says it is done.
     *
     * @type {Map<number, { taken: ReturnType<typeof openShown>, at: number, run: RunMemory }>}
     */
    const displays = new Map();
    /** @type {any} */
    let device = null;
    /** What uploads each process's own pictures, each into one texture.
     * @type {Map<number, ReturnType<typeof framePresenter>>} */
    const uploads = new Map();
    /** When the picture being uploaded was presented. */
    let uploading = 0;
    /** @param {number} source @param {any} picture @param {number} at */
    const upload = (source, picture, at)=>{
        // Asked before the upload: it writes over the picture that may be waiting.
        if (late(source, at))
        {
            picture.bitmap?.close();
            return;
        }
        let own = uploads.get(source);
        if (!own)
        {
            own = framePresenter(device, frame=>put({ ...frame }, uploading), ()=>{});
            uploads.set(source, own);
        }
        uploading = at;
        own.present({ ...picture, source });
    };
    /**
     * A picture where it lies in the run's memory, read before `use` returns and then given back.
     *
     * @param {number} from  the process that handed it over
     * @param {number} at @param {number} length @param {number} serial
     * @param {(bytes: Uint8Array) => void} use
     */
    const taking = (from, at, length, serial, use)=>{
        const display = displays.get(from);
        if (!display)
        {
            return;
        }
        try
        {
            use(new Uint8Array(bufferReaching(display.run.memory, at + length), at, length));
        }
        finally
        {
            display.taken.show(serial, sharedNow());
        }
    };
    return {
        put,
        showing: ()=>screen !== null,
        figures: ()=>(screen ? { unseen, ...screen.figures() } : null),
        answers: {
            /** @param {Range | null} clock */
            async canvas(clock){
                const [given, { run, ...here }] = await Promise.all([canvas, opened()]);
                device = here.device;
                const context = given.getContext('webgpu');
                if (!context)
                {
                    throw new Error('the canvas gave the graphics worker no WebGPU context');
                }
                screen = createRunScreen({ device, queue: device.queue, screen: context,
                    canvas: given,
                    windows: ()=>windows?.windows() ?? [],
                    foreground: ()=>windows?.foreground() ?? null,
                    ...clock && clockAt ? { frameClock: clockAt(bufferReaching(run.memory,
                        clock.at + clock.length), clock.at, clock.length) } : {},
                    onFrame: ({ width, height, presented })=>
                        tell('shown', [width, height, presented]),
                    onPresentFailed: ({ message })=>tell('failed', [message]) });
            },
            /** @param {number} at  the run's windows in its memory, -1 for none */
            async windows(at){
                const { run } = await opened();
                windows = at < 0 ? null : windowsReader({ at, buffer:
                /** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (
                    bufferReaching(run.memory, at + 1))) });
            },
            /** @param {number} source @returns {Promise<number>} */
            async surfaces(source){
                const { run } = await opened();
                const at = run.place(SHOWN_BYTES);
                displays.set(source, { at, run,
                    taken: openShown(/** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (
                        bufferReaching(run.memory, at + SHOWN_BYTES))), at, true) });
                ended.delete(source);
                return at;
            },
            /**
             * @param {number} from @param {number} source  whose it is
             * @param {number} at @param {number} length
             * @param {number} width @param {number} height @param {number} bytesPerRow
             * @param {string} format @param {number} serial @param {number} presentedAt
             */
            surface: (from, source, at, length, width, height, bytesPerRow, format, serial,
                presentedAt)=>taking(from, at, length, serial, pixels=>upload(source, { pixels,
                width, height, bytesPerRow, format, frameIndex: serial }, presentedAt)),
            /** @param {number} from */
            surfacesGone(from){
                const display = displays.get(from);
                display?.run.give(display.at);
                displays.delete(from);
            },
            /**
             * @param {number} from @param {number} source @param {number} at
             * @param {number} length @param {number} width @param {number} height
             * @param {number[]} edges @param {number} serial
             */
            veil: (from, source, at, length, width, height, edges, serial)=>
                taking(from, at, length, serial, bytes=>{
                    /** @type {Rect[]} */
                    const rects = [];
                    for (let i = 0; i < edges.length; i += 4)
                    {
                        rects.push({ left: edges[i], top: edges[i + 1], right: edges[i + 2],
                            bottom: edges[i + 3] });
                    }
                    screen?.veil(source, { width, height }, rects, bytes);
                }),
            /** @param {number} source */
            unveil: source=>void screen?.unveil(source),
            /** @param {number} source */
            forgetPicture(source){
                ended.add(source);
                newest.delete(source);
                newestAt.delete(source);
                uploads.get(source)?.dispose();
                uploads.delete(source);
                screen?.forget(source);
            },
            /** @param {number[][] | null} ramp */
            ramp: ramp=>void screen?.ramp(ramp && { red: Uint16Array.from(ramp[0]),
                green: Uint16Array.from(ramp[1]), blue: Uint16Array.from(ramp[2]) }),
        },
    };
}
