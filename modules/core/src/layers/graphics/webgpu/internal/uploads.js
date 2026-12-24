/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A device's texture uploads between frames, and how many of their bytes may be under way.
 *
 * A browser keeps a queue write's bytes, and a staging buffer, until the GPU has done the submit
 * they go with. A program that loads shows no frame, so nothing submitted: a level's textures,
 * hundreds of megabytes, stood in memory at once. So the uploads are submitted by the piece, and
 * whoever feeds the device waits (`room`) while more than the bound is under way.
 */

/** The bytes under way past which the next batch waits. */
export const UPLOADS_AT_MOST = 24 << 20;

/** The share of the bound that is submitted together: the GPU has work while the next is made. */
const PIECES = 3;

/**
 * @param {Object} options
 * @param {any} options.device
 * @param {any} options.queue  one without `onSubmittedWorkDone` cannot say what it has done:
 *     its uploads go by the piece, and nothing waits
 * @param {number} [options.atMost]
 */
export function createUploads({ device, queue, atMost = UPLOADS_AT_MOST }){
    const piece = Math.max(1, Math.floor(atMost / PIECES));
    /** The copies out of staging buffers no encoder has yet.
     * @type {{ source: any, destination: any, size: any }[]} */
    const copies = [];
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
    device.lost?.then(()=>{
        counts = false;
        flying = 0;
        roomy();
    });

    /** What was loose is on the queue: counted until it is done, where it is worth a promise. */
    const submitted = ()=>{
        const bytes = loose;
        loose = 0;
        if (!counts || bytes < piece)
        {
            return;
        }
        flying += bytes;
        figures.mostFlying = Math.max(figures.mostFlying, flying);
        const done = ()=>{
            flying = Math.max(0, flying - bytes);
            roomy();
        };
        queue.onSubmittedWorkDone().then(done, done);
    };

    /** @param {any} encoder @param {any[]} spent  the staging buffers to destroy once submitted */
    const encode = (encoder, spent)=>{
        for (const { source, destination, size } of copies)
        {
            encoder.copyBufferToTexture(source, destination, size);
            spent.push(source.buffer);
        }
        copies.length = 0;
    };

    return {
        /** A copy for the next encoder. @param {any} source @param {any} destination @param {any} size */
        copy(source, destination, size){
            copies.push({ source, destination, size });
        },
        encode,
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
            const encoder = device.createCommandEncoder({ label: 'uploads' });
            /** @type {any[]} */
            const spent = [];
            encode(encoder, spent);
            queue.submit([encoder.finish()]);
            figures.submits++;
            submitted();
            spent.forEach(buffer=>buffer.destroy());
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

        /** The copies into a texture that is let go of are not made. @param {any} texture */
        forget(texture){
            for (let at = copies.length - 1; at >= 0; at--)
            {
                if (copies[at].destination.texture === texture)
                {
                    copies.splice(at, 1)[0].source.buffer.destroy();
                }
            }
        },

        /** Copies no encoder has yet. */
        waitingCopies: ()=>copies.length,
        /** Bytes: the most handed over with no submit between, the most submitted and not done;
         * the submits made for uploads alone, and how often a batch waited. */
        figures: ()=>({ ...figures }),

        /** What no frame will take goes, and whoever waits goes on. */
        dispose(){
            copies.forEach(({ source })=>source.buffer.destroy());
            copies.length = 0;
            counts = false;
            flying = 0;
            roomy();
        },
    };
}
