/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * model - what stands where a context's device does on the engine's thread: the same context is
 * drawn by the graphics thread, so this one keeps its objects and answers the program, and what
 * would reach a GPU goes nowhere. The core ends a draw once it is checked (`encoder::modelled`).
 * It is told nothing of what the GPU can do (`device_can`): only what a texture is kept in hangs
 * on that, and no answer to the program does.
 */

import { verifyGuestRange } from '../../../../system/port.js';
import { FAR, farther } from './far.mjs';

const ROOM = Object.freeze({ name: 'gl' });
const nothing = ()=>{};

/** @param {any} services @param {Uint32Array} s  the context's words @param {any} wasm */
export function createModel({ run, guest }, s, wasm){
    const plan = run.place(wasm.encoder_size(), ROOM);
    wasm.attach_model(s.byteOffset, plan);
    // A fence is passed once the call that set it is over, as the queue of a device has it.
    let fenced = 0;
    let passed = 0;
    const pass = ()=>{ passed = fenced; };
    return {
        /**
         * @param {number} op @param {Uint32Array} w @param {number} i @param {number} length
         */
        issue(op, w, i, length){
            switch (op)
            {
                // The graphics thread has the pixels (`ANSWERED` of remote/opengl.js).
                case 12: wasm.cancel_pixels(plan); return null;
                // Texels of the program's memory, lent for the image of them: a fill (3) has none.
                case 41:
                    w[i+8] !== 3 && !w[i+13] && w[i+7]
                        && verifyGuestRange(guest, farther(s[FAR], w[i+6]), w[i+7]);
                    return 0;
                case 67: verifyGuestRange(guest, farther(w[i+1], w[i]), length); return 0;
                default: return 0;
            }
        },
        /** @param {number} id */
        fence(id){
            fenced === passed && queueMicrotask(pass);
            fenced = id;
        },
        flush: nothing, submitQueries: nothing, selectDrawable: nothing,
        readDrawable: ()=>null,
        replayed: ()=>passed,
        stats: ()=>({ bufferBytes: wasm.buffer_bytes(plan) }),
        close(){
            wasm.release_context(s.byteOffset);
            wasm.release_buffers(plan);
            run.give(plan);
        },
    };
}
