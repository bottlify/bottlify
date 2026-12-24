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
            displays.get(data.source)?.pictures.present(data);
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
    /** Frames a newer one took the place of before the task's end. */
    let unseen = 0;
    const show = ()=>{
        const frames = [...newest.values()];
        newest.clear();
        frames.forEach(frame=>screen?.show(frame));
    };
    /**
     * A frame presented on this thread: on the canvas as the task ends, where of several drawn in
     * one task only the last would be seen.
     *
     * @param {{ surface: any, frameIndex: number, source?: number }} frame
     */
    const put = frame=>{
        if (newest.size === 0)
        {
            queueMicrotask(show);
        }
        unseen += Number(newest.has(frame.source));
        newest.set(frame.source, frame);
    };
    /**
     * @type {Map<number, { taken: ReturnType<typeof openShown>, at: number,
     *     run: RunMemory, pictures: ReturnType<typeof framePresenter> }>}
     */
    const displays = new Map();
    /**
     * A picture where it lies in the run's memory, read before `use` returns and then given back.
     *
     * @param {number} source @param {number} at @param {number} length @param {number} serial
     * @param {(bytes: Uint8Array, display: any) => void} use
     */
    const taking = (source, at, length, serial, use)=>{
        const display = displays.get(source);
        if (!display)
        {
            return;
        }
        try
        {
            use(new Uint8Array(bufferReaching(display.run.memory, at + length), at, length),
                display);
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
                const [given, { run, device }] = await Promise.all([canvas, opened()]);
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
                const { run, device } = await opened();
                const at = run.place(SHOWN_BYTES);
                displays.set(source, { at, run,
                    taken: openShown(/** @type {SharedArrayBuffer} */ (/** @type {unknown} */ (
                        bufferReaching(run.memory, at + SHOWN_BYTES))), at, true),
                    pictures: framePresenter(device, put, ()=>{}) });
                return at;
            },
            /**
             * @param {number} source @param {number} at @param {number} length
             * @param {number} width @param {number} height @param {number} bytesPerRow
             * @param {string} format @param {number} serial
             */
            surface: (source, at, length, width, height, bytesPerRow, format, serial)=>
                taking(source, at, length, serial, (pixels, { pictures })=>pictures.present({
                    pixels, width, height, bytesPerRow, format, frameIndex: serial, source })),
            /** @param {number} source */
            surfacesGone(source){
                const display = displays.get(source);
                display?.pictures.dispose();
                display?.run.give(display.at);
                displays.delete(source);
            },
            /**
             * @param {number} source @param {number} at @param {number} length
             * @param {number} width @param {number} height @param {number[]} edges
             * @param {number} serial
             */
            veil: (source, at, length, width, height, edges, serial)=>
                taking(source, at, length, serial, bytes=>{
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
            forgetPicture: source=>void screen?.forget(source),
            /** @param {number[][] | null} ramp */
            ramp: ramp=>void screen?.ramp(ramp && { red: Uint16Array.from(ramp[0]),
                green: Uint16Array.from(ramp[1]), blue: Uint16Array.from(ramp[2]) }),
        },
    };
}
