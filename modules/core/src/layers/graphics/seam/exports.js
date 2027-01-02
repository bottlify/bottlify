/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The libraries a program links against to reach any of this.
 *
 * Every drawing API in this layer is unreachable without these: a program does
 * not construct a Direct3D object, it calls `Direct3DCreate8` in `d3d8.dll` and
 * is handed one. So these tables are shaped exactly like a win32 library's --
 * `{ Name: { sig, handler } }` -- and the caller assembling the process
 * binds them the same way, with no special case for graphics.
 *
 * What a library is made of is in the part of its API (`../api-code.js`), brought before
 * the library is read; here is what the parts share and what a report asks of them.
 */

import { apiCode, DRAWING_LIBRARIES } from '../api-code.js';
import { sharedServices } from './library-services.js';
import { LIBRARIES_32 } from '../../../system/libraries-32.js';
import { once } from '../../../system/once.js';
import { createPresentedWindow } from './present-window.js';

/**
 * gdi32's half of OpenGL in a bottle without OpenGL: the answers of a machine
 * with no OpenGL driver -- no pixel format, none set, no swap.
 */
const NO_OPENGL = Object.freeze({
    pixelFormat: Object.freeze({
        size: ()=>0, count: ()=>0, choose: ()=>0, describe: ()=>null, set: ()=>false, get: ()=>0,
    }),
    swapBuffers: ()=>0,
    entry: ()=>null,
});

/**
 * Every entry point in one place.
 *
 * @param {Parameters<typeof sharedServices>[0]} deps
 * @returns {{ libraries: Record<string, Record<string, any>>,
 *             opengl: { pixelFormat: { size: () => number, count: () => number,
 *                                      choose: (bytes: import('../opengl/pixelformat.js')
 *                                          .PixelFormatInput) => number,
 *                                      describe: (index: number, bytes: number) =>
 *                                          Uint8Array | null,
 *                                      set: (hdc: number, index: number) => boolean,
 *                                      get: (hdc: number) => number },
 *                       swapBuffers: (hdc: number) => number | Promise<number>,
 *                       entry: (name: string) => ((args: number[]) => number) | null },
 *             diagnostics: () => any,
 *             figures: () => import('../figures.js').FrameFigures | null,
 *             ringNames: () => string | null, drainRings: (least: number) => number,
 *             shadow: () => any, screenHeld: () => number,
 *             presentedWindow: () => { window: number, fullscreen: boolean } | null,
 *             shownIn: import('./present-window.js').ShownIn, windowRepainted: () => void }}
 */
export function createGraphicsLibraries(deps){
    const { only, pointerSize = 4 } = deps;
    // The desktop follows the last picture shown through any graphics API.
    const { shownIn, read: presentedWindow, clear: windowRepainted } = createPresentedWindow();
    /** What a program has actually asked us to make, for a report. @type {string[]} */
    const created = [];
    const services = sharedServices(deps, { created, shownIn });
    /** Each part's libraries, made when the first of them is, once its code is here. */
    const parts = {
        direct3d: once(()=>apiCode.get('direct3d').createDirect3DLibraries(services)),
        direct3d10: once(()=>apiCode.get('direct3d10').createDirect3D10Libraries(services)),
        opengl: once(()=>apiCode.get('opengl').createOpenglLibraries(services)),
        vulkan: once(()=>apiCode.get('vulkan').createVulkanLibraries(services)),
    };
    /** @param {string} library */
    const has = library=>!only || only.includes(library);

    // The bottle's libraries alone: one it lacks is absent as a missing file
    // is, and nothing behind it was built. Each is made when first read, so a
    // process that never loads OpenGL never makes its 1,400 entries.
    /** @type {Record<string, Record<string, any>>} */
    const libraries = {};
    for (const [name, { code }] of Object.entries(DRAWING_LIBRARIES))
    {
        if (has(name) && !(pointerSize === 8 && LIBRARIES_32.has(name.toLowerCase())))
        {
            Object.defineProperty(libraries, name, { enumerable: true, configurable: true,
                get: once(()=>/** @type {Record<string, () => Record<string, any>>} */ (
                    parts[code]().libraries)[name]()) });
        }
    }

    return {
        libraries,

        /** The half of OpenGL that gdi32 owns the entry points for (`opengl-libraries.js`). */
        get opengl(){
            return has('OPENGL32.dll') ? parts.opengl().gdi : NO_OPENGL;
        },

        /**
         * What a live view reads once a frame of the Direct3D 8 or 9 device that
         * draws on this thread (`figures.js`); null for any other.
         *
         * @returns {import('../figures.js').FrameFigures | null}
         */
        figures: ()=>parts.direct3d.made()?.figures() ?? null,

        /** How the objects Direct3D 7 to 9's rings named were found (`ring-names.js`). */
        ringNames: ()=>parts.direct3d.made()?.ringNames() ?? null,

        /**
         * The Direct3D 8 and 9 devices' and OpenGL contexts' command rings played where they
         * hold `least` bytes or more, between the engine's turns: how many were played.
         *
         * @param {number} least
         */
        drainRings: least=>(parts.direct3d.made()?.drainRings(least) ?? 0)
            + (parts.direct3d10.made()?.drainRings(least) ?? 0)
            + (parts.opengl.made()?.drainRings(least) ?? 0),

        diagnostics(){
            const direct3d = parts.direct3d.made();
            // Each snapshot copies the upload lists and walks every texture.
            const gl = parts.opengl.made()?.diagnostics();
            return {
                created: [...created],
                interfaces: services.publisher.count(),
                device: direct3d?.device() ?? (gl ? gl.gpu : null),
                // Every compressed block the program handed OpenGL, as a digest.
                compressedTextures: gl ? gl.compressed : null,
                compressedList: gl ? gl.compressedList : [],
                pixelList: gl ? gl.pixelList : [],
                imageDigests: gl ? gl.images : [],
                keptImages: gl ? gl.kept : [],
                imageTimes: gl ? gl.imageTimes : [],
                // OpenGL calls the command ring carried past the bridge.
                openglLevels: gl?.gpu?.heldTexels ?? null,
                openglBlockAt: gl ? gl.blockAt : 0,
                openglCommandCalls: gl ? gl.commandCalls : 0,
                // Of those, the ones of runs in no doubt: played without what the engine knows.
                openglCallsUndoubted: gl ? gl.ringLeft : 0,
                // And of these, the ones of runs played without binds and pointers too.
                openglCallsUnbound: gl ? gl.ringUnbound : 0,
                // Calls that wrote a parameter what it held, which made no record, and how often
                // what was kept to tell was made unknown.
                openglRepeats: gl ? gl.repeats : null,
                // Client-index draws that named the indices by address.
                openglRingIndices: gl ? gl.ringIndices : null,
                openglDoubts: gl ? gl.doubts : null,
                // Draws the guest's routine left to the host, by the call and why.
                openglDrawsLeft: gl ? gl.drawsLeft : null,
                // Of these each is Rust's to compile too, where it draws.
                glslPrograms: gl ? gl.glslPrograms : null,
                // Buffer objects' bytes this side asked the worker for, by the call.
                openglStoresAsked: gl ? gl.storesAsked : null,
                // Of the host time OpenGL's entry points took, what playing the
                // ring before each cost and what the calls themselves did.
                openglRingMs: gl ? gl.ringMs : 0,
                openglCallMs: gl ? gl.callMs : 0,
                // What OpenGL's textures hold on this side: their levels' texels
                // and compressed blocks.
                openglHeld: gl ? gl.held : null,
                vulkan: parts.vulkan.made()?.diagnostics() ?? null,
                direct3d10: parts.direct3d10.made()?.diagnostics() ?? null,
                presentPacing: direct3d?.presentPacing() ?? null,
            };
        },

        /**
         * What the guest set without crossing, and how much of it. Flat, so a
         * report prints it beside the crossings it stands in for.
         */
        shadow: ()=>parts.direct3d.made()?.shadow() ?? null,

        /** The window a full-screen Direct3D 8 or 9 device holds the screen with, or 0. */
        screenHeld: ()=>parts.direct3d.made()?.screenHeld() ?? 0,
        /**
         * The window the last picture a device showed went into, full screen
         * or not: a DXGI swap chain's, or a Direct3D 8 or 9 device's or chain's.
         */
        presentedWindow,
        shownIn,
        windowRepainted,
    };
}
