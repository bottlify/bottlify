/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * OpenGL's libraries, OPENGL32 and GLU32: one part of the drawing APIs' code
 * (`api-code.js`). OpenGL has no COM at all - its entry points are flat C functions,
 * several hundred of them - so its table is built from the argument-size list that
 * `opengl/exports.js` keeps rather than written out here.
 */

import { ARGUMENT_WORDS, declarationOf } from '../opengl/exports.js';
import { createGlu } from '../glu/exports.js';
import { GL_COMMANDS } from '../opengl/commands.js';
import { glCommandCode, trapJump } from './routines/gl-command.js';
import { COMPILED } from './gl-inguest.calls.js';

/** @typedef {import('../../win32/msvcrt/guest-code.js').CodeBuilder} CodeBuilder */
/** @typedef {import('../../win32/msvcrt/guest-code.js').CompiledGuestCode} CompiledGuestCode */
/** @typedef {import('../opengl/pixelformat.js').PixelFormatInput} PixelFormatInput */

/** @param {import('./library-services.js').LibraryServices} services */
export function createOpenglLibraries(services){
    const { graphics, memory, scratch, present, exportAddress, divergence, allocate, free,
        callGuest, currentThread, pointerSize, created } = services;
    /**
     * OPENGL32's table, forwarding into a runtime that is not built until a
     * program calls one of these.
     *
     * Every export is bound, including the ones nothing implements yet: these
     * are stdcall, so an unbound name gets a stub that cleans the wrong number
     * of bytes off the caller's stack and the program dies far from the call.
     * `ARGUMENT_WORDS` is the list of them.
     */
    /** @type {any} */
    let opengl = null;
    const openglRuntime = ()=>{
        if (!opengl)
        {
            opengl = graphics.create('opengl', { scratch, present, exportAddress, divergence });
            created.push('opengl');
        }
        return opengl;
    };

    const openglTable = ()=>{
    /** @type {Record<string, any>} */
        const openglEntries = {};
        for (const names of Object.values(ARGUMENT_WORDS))
        {
            for (const name of names)
            {
            // Resolved at the first call, not looked up by name on every one:
            // the runtime's table is fixed once it is built.
            /** @type {((args: number[]) => number) | null} */
                let resolved = null;
                openglEntries[name] = {
                    sig: declarationOf(name),
                    // The device holds the frame, not a promise of this thread's.
                    answeredElsewhere: name === 'wglSwapBuffers' || name === 'wglSwapLayerBuffers',
                    // GL reports through glGetError and touches nothing of
                    // Win32's; only the wgl half of this library is a Windows
                    // API and may set the thread's last error.
                    ...(name.startsWith('gl') ? { lastError: false } : {}),
                    /** @param {number[]} args */
                    handler: args=>(resolved ??= openglRuntime().table[name].handler)(args),
                };
            }
        }
        // The calls the command ring carries are routines that write them into
        // the ring of the calling thread's context (`opengl/commands.js`),
        // falling back on the same handler when it has none or no room. They run
        // unbroken: another thread's entry into the host may read what they write.
        for (const name of Object.keys(GL_COMMANDS.COMMANDS))
        {
            const entry = openglEntries[name];
            /** @param {32 | 64} bits */
            const placed = bits=>
                /** @param {import('../../win32/msvcrt/guest-code.js').CodeBuilder} builder */
                builder=>{
                    // cold: as the library is placed
                    const trap = builder.register({ ...entry, code: undefined, long: undefined,
                        convention: 'stdcall', lastError: false });
                    const code = glCommandCode(0, 0, name, bits);
                    builder.jump(trapJump(name, bits, code), trap);
                    return code;
                };
            Object.assign(entry, { unbroken: true, code: placed(32), long: placed(64) });
        }
        // And what the guest answers of itself where the host has said it may.
        const { glGetError } = openglEntries;
        /** @param {32 | 64} bits */
        const answered = bits=>
            /** @param {CodeBuilder} builder */
            builder=>{
                // cold: as the library is placed
                const trap = builder.register({ ...glGetError, code: undefined, long: undefined,
                    convention: 'stdcall', lastError: false });
                const { code, host } = /** @type {CompiledGuestCode} */ (
                    COMPILED.glGetError.at(bits));
                builder.jump(/** @type {number} */ (host), trap);
                return code;
            };
        Object.assign(glGetError, { code: answered(32), long: answered(64) });
        return openglEntries;
    };

    return {
        /** @type {Record<string, () => Record<string, any>>} */
        libraries: {
            'OPENGL32.dll': openglTable,

            // After OPENGL32, so that where its exports are placed is known when
            // GLU32's code, which calls them, is placed.
            'GLU32.dll': ()=>createGlu({
                memory,
                exportAddress,
                withContext: body=>openglRuntime().withContext(body),
                allocate,
                free,
                callGuest,
                currentThread,
                divergence,
                pointerSize,
            }),
        },

        /**
         * The half of OpenGL that gdi32 owns the entry points for, through the same
         * runtime the OPENGL32 table uses: choosing a format through GDI and creating a
         * context through WGL is one negotiation.
         */
        gdi: {
            pixelFormat: {
                size: ()=>openglRuntime().pixelFormat.size(),
                count: ()=>openglRuntime().pixelFormat.count(),
                /** @param {PixelFormatInput} bytes */
                choose: bytes=>openglRuntime().pixelFormat.choose(bytes),
                /** @param {number} index @param {number} bytes */
                describe: (index, bytes)=>openglRuntime().pixelFormat.describe(index, bytes),
                /** @param {number} hdc @param {number} index */
                set: (hdc, index)=>openglRuntime().pixelFormat.set(hdc, index),
                /** @param {number} hdc */
                get: hdc=>openglRuntime().pixelFormat.get(hdc),
            },
            /** @param {number} hdc */
            swapBuffers: hdc=>openglRuntime().swapBuffers(hdc),
            /**
             * A named entry point for a caller already on this side of the
             * boundary (a bundle's site kernel): the handler the trap table
             * binds, on the one runtime, so a kernel's calls land in the
             * same context the program's own do.
             *
             * @param {string} name
             * @returns {((args: number[]) => number) | null}
             */
            entry: name=>openglRuntime().entry(name),
        },
        diagnostics: ()=>opengl?.diagnostics(),
        /** @param {number} least */
        drainRings: least=>opengl?.drainRings(least) ?? 0,
    };
}
