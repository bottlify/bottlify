/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A device's texture uploads between frames, and how many of their bytes may be under way.
 *
 * A browser keeps an upload's bytes until the GPU has done the submit they go with, and a load
 * shows no frame to submit. So uploads are submitted by the piece, and whoever feeds the device
 * waits (`room`) while more than the bound is under way. Nothing is made for one level of a
 * load's thousands: they share staging buffers and one encoder.
 */

import { lossOf } from '../loss.js';

/** The bytes under way past which the next batch waits. */
export const UPLOADS_AT_MOST = 24 << 20;

/** The share of the bound that is submitted together: the GPU has work while the next is made. */
const PIECES = 3;

/** The bytes of the first staging buffer since a submit, and of the largest several share: each is
 * twice the one before, so a lone small upload does not zero a megabyte. */
const FIRST_BYTES = 64 << 10;
const MOST_BYTES = 1 << 20;
/** A copy's rows lie at multiples of this, and so each upload's first byte does. */
const ROW_ALIGNMENT = 256;
/** The blocks of an upload's largest piece of texels, 256 KB (`opengl/gpu.js`), at four to one. */
const BLOCKS_BYTES = 64 << 10;
const LABEL = Object.freeze({ label: 'uploads' });

/** @typedef {{ buffer: any, bytes: Uint8Array, words: Uint32Array, mapped: boolean }} Staging */

/**
 * @param {Object} options
 * @param {any} options.device
 * @param {import('./device-answers.js').Asks} [options.ends]  each end asked for, counted
 * @param {any} options.queue  one without `onSubmittedWorkDone` cannot say what it has done:
 *     its uploads go by the piece, and nothing waits
 * @param {number} [options.atMost]
 * @param {number} [options.usage]  the staging buffers' @param {number} [options.blocksUsage]
 * @param {() => void} [options.onLetGo]  the buffers written since the last submit go
 */
export function createUploads({ device, queue, ends, atMost = UPLOADS_AT_MOST, usage = 0,
    blocksUsage = 0, onLetGo = ()=>{} })
{
    const piece = Math.max(1, Math.floor(atMost / PIECES));
    /** What the copies made between frames are encoded into, null with none. @type {any} */
    let encoder = null;
    let copies = 0;
    /** One of them is of texels a write straight to the queue may come over (`direct`). */
    let overtaken = false;
    /** Written since the last submit, the last one open. @type {Staging[]} */
    const stagings = [];
    let used = 0;
    let next = FIRST_BYTES;
    /** Where the texels encoded since the last submit become blocks, each upload's in turn, and
     * those it outgrew. @type {any[]} */
    const encoded = [];
    /** Where an upload's bytes go, filled again by the next. */
    const place = { buffer: /** @type {any} */ (null), offset: 0,
        bytes: /** @type {Uint8Array} */ (new Uint8Array(0)),
        words: /** @type {Uint32Array} */ (new Uint32Array(0)) };
    /** Bytes handed over since the last submit, and those submitted and not done. */
    let loose = 0;
    let flying = 0;
    const figures = { mostLoose: 0, mostFlying: 0, submits: 0, waits: 0 };
    /** Whoever waits for room, and what tells them. @type {Promise<void> | null} */
    let waiting = null;
    /** @type {(() => void) | null} */
    let tell = null;
    let counts = typeof queue?.onSubmittedWorkDone === 'function';
    const roomy = ()=>{
        if (flying <= atMost && tell)
        {
            const told = tell;
            waiting = tell = null;
            told();
        }
    };
    // A lost device may never say it finished, and nothing is to wait for it.
    const leave = lossOf(device).watch(()=>{
        counts = false;
        flying = 0;
        roomy();
    });

    /** What was loose is on the queue: counted until it is done, where it is worth a promise. */
    const counted = ()=>{
        const bytes = loose;
        loose = 0;
        if (!counts || bytes < piece)
        {
            return;
        }
        flying += bytes;
        figures.mostFlying = Math.max(figures.mostFlying, flying);
        const done = landing(bytes);
        ends?.asked();
        queue.onSubmittedWorkDone().then(done, done);
    };
    /** Apart from `counted`, which made a scope for every frame. @param {number} bytes */
    const landing = bytes=>()=>{
        ends?.answered();
        flying = Math.max(0, flying - bytes);
        roomy();
    };

    /** What was written is the GPU's to read: before any submit that copies from it. */
    const seal = ()=>{
        for (let k = 0; k < stagings.length; k++)
        {
            if (stagings[k].mapped)
            {
                stagings[k].mapped = false;
                stagings[k].buffer.unmap();
            }
        }
    };
    const letGo = ()=>{
        for (let k = 0; k < stagings.length; k++)
        {
            stagings[k].buffer.destroy();
        }
        stagings.length = 0;
        for (let k = 0; k < encoded.length; k++)
        {
            encoded[k].destroy();
        }
        encoded.length = 0;
        onLetGo();
        used = 0;
        next = FIRST_BYTES;
    };
    /** After a submit: every copy made before it was in it. */
    const submitted = ()=>{
        letGo();
        counted();
    };
    /** What was uploaded between frames, submitted alone. */
    const send = ()=>{
        const taken = encoder ?? device.createCommandEncoder(LABEL);
        encoder = null;
        copies = 0;
        overtaken = false;
        seal();
        queue.submit([taken.finish()]);
        figures.submits++;
        submitted();
    };

    return {
        /**
         * Room for `bytes` of an upload in a mapped buffer, zero: the caller writes them, and
         * makes the copy before it asks again.
         *
         * @param {number} bytes
         */
        staging(bytes){
            let open = stagings.at(-1);
            if (!open?.mapped || used + bytes > open.bytes.length)
            {
                const size = Math.ceil(Math.max(bytes, next) / 4) * 4;
                next = Math.min(next * 2, MOST_BYTES);
                const buffer = device.createBuffer({ label: 'staging:uploads', size, usage,
                    mappedAtCreation: true });
                const range = buffer.getMappedRange();
                open = { buffer, bytes: new Uint8Array(range), words: new Uint32Array(range),
                    mapped: true };
                stagings.push(open);
                used = 0;
            }
            place.buffer = open.buffer;
            place.bytes = open.bytes;
            place.words = open.words;
            place.offset = used;
            used += Math.ceil(bytes / ROW_ALIGNMENT) * ROW_ALIGNMENT;
            return place;
        },
        /**
         * A copy made between frames.
         *
         * @param {any} source @param {any} destination @param {any} size
         * @param {boolean} direct  such texels may also be written straight to the queue
         */
        copy(source, destination, size, direct){
            encoder ??= device.createCommandEncoder(LABEL);
            encoder.copyBufferToTexture(source, destination, size);
            copies++;
            overtaken ||= direct;
        },
        /**
         * A buffer of the GPU's for `bytes` of blocks, one for all uploads till the next submit:
         * each is copied out of it before the next is written.
         *
         * @param {number} bytes
         */
        blocks(bytes){
            const open = encoded.at(-1);
            if (open !== undefined && open.size >= bytes)
            {
                return open;
            }
            const buffer = device.createBuffer({ label: 'staging:blocks',
                size: Math.max(bytes, BLOCKS_BYTES), usage: blocksUsage });
            encoded.push(buffer);
            return buffer;
        },
        /** What the copies made between frames are encoded into, for a pass before one. */
        commands(){
            encoder ??= device.createCommandEncoder(LABEL);
            return encoder;
        },
        /** Before a write straight to the queue: what was copied before it goes before it. */
        ahead(){
            if (overtaken)
            {
                send();
            }
        },
        /**
         * The copies made between frames, submitted: before a frame, whose draws read them, and
         * before a texture is destroyed, as a submit that names it then is refused whole.
         */
        flush(){
            if (encoder)
            {
                send();
            }
        },
        /** Before a frame's submit, and after it. */
        seal,
        submitted,

        /**
         * `bytes` went to the queue or into a staging buffer. Between frames a piece of them is
         * submitted alone; in a frame they go with its submit, in their place among its draws.
         *
         * @param {number} bytes @param {boolean} inFrame
         */
        handed(bytes, inFrame){
            loose += bytes;
            figures.mostLoose = Math.max(figures.mostLoose, loose);
            if (inFrame || loose < piece)
            {
                return;
            }
            send();
        },

        /** Null where another batch may be played now, or what settles once it may. */
        room(){
            if (flying <= atMost)
            {
                return null;
            }
            if (!waiting)
            {
                figures.waits++;
                waiting = new Promise(resolve=>{
                    tell = ()=>resolve(undefined);
                });
            }
            return waiting;
        },

        /** Copies made and not submitted. */
        waitingCopies: ()=>copies,
        /** Bytes: the most handed over with no submit between, the most submitted and not done;
         * the submits made for uploads alone, and how often a batch waited. */
        figures: ()=>({ ...figures }),

        /** What no frame will take goes, and whoever waits goes on. */
        dispose(){
            leave();
            encoder = null;
            copies = 0;
            letGo();
            counts = false;
            flying = 0;
            roomy();
        },
    };
}
