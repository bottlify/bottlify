/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's screen and the backend that draws on it, for the gates that hold a screen that
 * borrows the surfaces presented against one that copies every frame.
 */

import { testScratch } from '../../../cache/testing.fixture.js';
import { createBackend } from '../backend.js';
import { createFakeDevice } from './checked-device.fixture.js';
import { createRunScreen } from './run-screen.js';

export const FORMAT = 'bgra8unorm';
/** Render attachment, texture binding and both copies: what a drawing API makes its own of. */
export const DRAWN = 0x17;
export const STORAGE = 0x08;
export const TEXTURE_BINDING = 0x04;

/** @typedef {{ left: number, top: number, right: number, bottom: number }} Rect */

/**
 * A device, the one backend of the graphics worker on it, and the screen: `borrows`, or every
 * frame is copied as it is presented.
 *
 * @param {boolean} borrows
 */
export function rig(borrows){
    const gpu = createFakeDevice();
    /** @type {{ processId: number, rect: Rect, visible: boolean }[]} the topmost first */
    let windows = [];
    /** Whose frame is being played. */
    let playing = 1;
    /** Presented in this task and not shown yet, by process. @type {Map<number, any>} */
    const waiting = new Map();
    let frames = 0;
    const screen = createRunScreen({ device: gpu.device, queue: gpu.queue, screen: gpu.screen,
        canvas: gpu.canvas, windows: ()=>windows, foreground: ()=>null, now: ()=>0 });
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        now: ()=>0,
        onScreen: { wrote: screen.wrote, overwriting: screen.overwriting,
            submitting: presents=>screen.submitting(presents ? playing : null) },
        presentTo: ({ surface })=>{
            const frame = { surface, frameIndex: ++frames, source: playing, lent: borrows };
            screen.take(frame);
            waiting.set(playing, frame);
        } });
    /** @param {any} frame @param {any} surface @param {number} value */
    const fill = (frame, surface, value)=>frame.beginPass({ target: surface, clear: true,
        clearValue: { r: value / 255, g: value / 255, b: value / 255, a: 1 } });
    return { gpu, screen, backend, waiting,
        /** @param {string} label @param {number} width @param {number} [usage]
         * @param {string} [format] */
        surface: (label, width, usage = DRAWN, format = FORMAT)=>backend.createSurface({ label,
            width, height: 4, format, usage }),
        /** @param {typeof windows} next */
        place: next=>{
            windows = next;
        },
        /**
         * A frame of `source`: passes that fill surfaces, `more` of it, then a present or, with
         * none, a flush.
         *
         * @param {number} source @param {[any, number][]} passes @param {any} [shown]
         * @param {(frame: any) => void} [more]
         */
        frame(source, passes, shown, more){
            playing = source;
            const frame = backend.beginFrame({ cut: null });
            passes.forEach(([surface, value])=>fill(frame, surface, value));
            more?.(frame);
            shown && frame.present(shown);
            frame.end();
            // A device over this backend ends its frames when it will: they are the first's.
            playing = 1;
        },
        /** Texels for a surface, at once or `staged` for the next frame, whoever's it is.
         * @param {any} surface @param {number} value @param {boolean} staged */
        upload: ({ texture, width }, value, staged)=>backend.uploadTexture({ texture,
            format: FORMAT, width, height: 4, staging: staged,
            data: new Uint8Array(width * 16).fill(value) }),
        /** The task ends: what was presented in it is shown. */
        task(){
            const ended = [...waiting.values()];
            waiting.clear();
            ended.forEach(frame=>screen.show(frame));
        },
        /** The canvas, and what a tool reads of the screen: a byte a pixel. */
        seen(){
            const texels = (/** @type {any} */ texture)=>texture?.bytes
                ? [...texture.bytes].filter((_, at)=>at % 4 === 0).join(' ') : 'nothing';
            const standing = screen.standing();
            return { canvas: gpu.screen.canvas.width > 0
                ? texels(gpu.screen.getCurrentTexture()) : 'nothing',
            size: [gpu.canvas.width, gpu.canvas.height],
            standing: standing && [texels(standing.surface.texture), standing.surface.width] };
        } };
}

/** The whole of a screen, and a part. */
const WHOLE = { left: 0, top: 0, right: 8, bottom: 4 };
export const PART = { left: 2, top: 1, right: 5, bottom: 3 };
/** @param {number} processId @param {Rect} [rect] */
export const window = (processId, rect = WHOLE)=>({ processId, rect, visible: true });
export const VEIL = new Uint8Array(3 * 2 * 4).fill(0x77);
