/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's screen on the graphics thread, a trial: the canvas is the worker's, a played
 * device's frame goes onto it there, once a turn, the newest, and nothing of a frame comes back
 * to the engine's thread. The surfaces a process draws itself go over as bytes in the run's
 * memory, as a child's do. What it does not do yet is said when it is met.
 */

import { bufferReaching } from '@bottlify/cellar';
import { createPresenter } from '../webgpu/internal/presenter.js';
import { tellOpen } from '../../../system/link-tell.js';
import { openShown } from './shown.js';
import { processDisplay, sendFrames } from './pictures.js';

/** @typedef {import('@bottlify/cellar').Link} Link */
/** @typedef {import('./connect.js').RunMemory} RunMemory */

/**
 * The engine's end: the canvas handed to the worker, which has answered with a device.
 *
 * @param {RunMemory} run @param {any} worker
 * @param {{ link: Link, handlers: Record<string, any> }} link @param {any} canvas
 * @param {{ at: number, length: number } | null} clock  the run's frame clock in its memory
 * @param {{ shown: (width: number, height: number, count: number) => void,
 *     said: (detail: string) => void }} on
 */
export async function giveCanvas(run, worker, link, canvas, clock, on){
    link.handlers.screen = on;
    worker.postMessage({ type: 'canvas', canvas }, [canvas]);
    await link.link.call('graphics', 'show', [clock?.at ?? -1, clock?.length ?? 0]);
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
        bufferReaching(run.memory, at + 1))), at);
    return {
        at,
        handlers: {
            /** @param {any[]} frame */
            frame: (...frame)=>void tellOpen(link, 'graphics', 'surface', [source, ...frame]),
            drain: ()=>shown.serial(),
        },
        dispose: ()=>void tellOpen(link, 'graphics', 'surfacesGone', [source]),
    };
}

/**
 * What the engine's thread keeps of the presenter for its own process: its surfaces read,
 * converted and sent.
 *
 * @param {RunMemory} run @param {Link} link @param {number} source
 * @param {import('../../cache/scratch.js').Hold | null} hold
 * @param {(detail: string) => void} lost
 */
export async function displayThere(run, link, source, hold, lost){
    const { at, handlers } = await surfacesThere(run, link, source);
    const sent = sendFrames(/** @type {any} */ ({ tell: (/** @type {string} */ _to,
        /** @type {string} */ _method, /** @type {any[]} */ frame)=>handlers.frame(...frame) }),
    run.memory, at, hold, lost);
    return { ...sent,
        /** @param {any} ramp */
        gamma: ramp=>void tellOpen(link, 'graphics', 'gamma', [ramp
            && { red: [...ramp.red], green: [...ramp.green], blue: [...ramp.blue] }]) };
}

/**
 * The worker's end.
 *
 * @param {Object} options
 * @param {any} options.scope  the worker's, whose message brings the canvas
 * @param {() => Promise<{ run: RunMemory, device: any }>} options.opened
 * @param {(method: string, args: any[]) => void} options.tell  to the engine's `screen`
 * @param {(at: number, length: number) => { tick: (at: number) => void }} options.clockAt
 */
export function screenHere({ scope, opened, tell, clockAt }){
    /** @type {Promise<any>} */
    const canvas = new Promise(resolve=>{
        /** @param {any} event */
        const take = event=>{
            if (event.data?.type === 'canvas')
            {
                scope.removeEventListener('message', take);
                resolve(event.data.canvas);
            }
        };
        scope.addEventListener?.('message', take);
    });
    /** @type {ReturnType<typeof createPresenter> | null} */
    let screen = null;
    /** The newest frame presented and not on the canvas yet. @type {any} */
    let newest = null;
    /** Frames a newer one took the place of before the turn's end. */
    let unseen = 0;
    /** @type {number | undefined} */
    let first;
    const said = new Set();
    /** @param {string} detail */
    const say = detail=>{
        if (!said.has(detail))
        {
            said.add(detail);
            tell('said', [detail]);
        }
    };
    const show = ()=>{
        const frame = newest;
        newest = null;
        if (frame.source !== undefined)
        {
            first ??= frame.source;
            if (frame.source !== first)
            {
                say('frames of more than one process are shown one over the other, not composed');
            }
        }
        // Its process is not said: with it the presenter keeps the picture, for what it does
        // not lay over it here yet.
        /** @type {NonNullable<typeof screen>} */ (screen).show({ surface: frame.surface,
            frameIndex: frame.frameIndex });
    };
    /** A frame presented on this thread: on the canvas as the task ends. @param {any} frame */
    const put = frame=>{
        if (newest === null)
        {
            queueMicrotask(show);
        }
        else
        {
            unseen++;
        }
        newest = frame;
    };
    /** @type {Map<number, ReturnType<typeof processDisplay>>} */
    const displays = new Map();
    return {
        put,
        showing: ()=>screen !== null,
        figures: ()=>(screen ? { unseen, ...screen.diagnostics() } : null),
        answers: {
            /** @param {number} at @param {number} length */
            async show(at, length){
                const [given, { device }] = await Promise.all([canvas, opened()]);
                const context = given.getContext('webgpu');
                if (!context)
                {
                    throw new Error('the canvas gave the graphics worker no WebGPU context');
                }
                screen = createPresenter({ device, queue: device.queue, screen: context,
                    canvas: given, now: ()=>performance.now(), maxFrameLatency: 0,
                    // Nothing is converted here: surfaces come converted.
                    scratches: ()=>/** @type {any} */ ({ release(){} }),
                    ...at >= 0 ? { frameClock: clockAt(at, length) } : {},
                    onFrame: ({ width, height, presented })=>
                        tell('shown', [width, height, presented]),
                    onPresentFailed: ({ message })=>say(`a frame did not reach the canvas:`
                        + ` ${message}`) });
            },
            /** @param {number} source */
            async surfaces(source){
                const { run, device } = await opened();
                const display = processDisplay(run, device, put, source);
                displays.set(source, display);
                return display.at;
            },
            /** @param {number} source @param {any[]} frame */
            surface(source, ...frame){
                /** @type {any} */ (displays.get(source)?.handlers)?.frame(...frame);
            },
            /** @param {number} source */
            surfacesGone(source){
                displays.get(source)?.dispose();
                displays.delete(source);
            },
            /** @param {any} ramp */
            gamma(ramp){
                screen?.setGammaRamp('run', ramp);
            },
        },
    };
}
