/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An instrument of the tools on a screen that shows on this thread (`screen-here.js`), loaded
 * where one asks for it: each picture put on the screen is told, and what is seen is read back as
 * bytes when it is asked for. A player's run has neither.
 */

/** GPUBufferUsage and GPUMapMode, here without the browser's globals. */
const COPY_DST_MAP_READ = 0x9;
const MAP_READ = 1;

/**
 * @param {Object} deps
 * @param {(presented: number, frameIndex: number) => void} deps.presented
 * @param {(picture: any, moved: ArrayBuffer[]) => void} deps.post
 */
export function createScreenWatch({ presented, post }){
    let count = 0;
    /** Pictures still to be read as they are shown, and for which ask. */
    let left = 0;
    let series = 0;
    /**
     * @param {any} device @param {number} id
     * @param {{ surface: any, frameIndex: number } | null} seen
     */
    const read = (device, id, seen)=>{
        const at = count;
        /** @param {string} reason */
        const none = reason=>post({ type: 'seen', id, reason }, []);
        if (!device || !seen)
        {
            none('nothing is on the screen');
            return;
        }
        const { surface: { texture, width, height, format }, frameIndex } = seen;
        const bytesPerRow = Math.ceil(width * 4 / 256) * 256;
        const buffer = device.createBuffer({ label: 'screen read', size: bytesPerRow * height,
            usage: COPY_DST_MAP_READ });
        const encoder = device.createCommandEncoder({ label: 'screen read' });
        encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [width, height]);
        device.queue.submit([encoder.finish()]);
        buffer.mapAsync(MAP_READ).then(()=>{
            const pixels = new Uint8Array(buffer.getMappedRange().slice(0));
            buffer.destroy();
            post({ type: 'seen', id, pixels, bytesPerRow, width, height, format, frameIndex,
                presents: at }, [pixels.buffer]);
        }).catch((/** @type {any} */ e)=>none(`the read failed: ${e?.message ?? e}`));
    };
    return {
        read,
        /** The next `most` pictures shown, each as it is. @param {number} most @param {number} id */
        next(most, id){
            left = most;
            series = id;
        },
        /** @param {number} frameIndex */
        presented: frameIndex=>presented(++count, frameIndex),
        /**
         * A picture was shown: `seen` answers it, asked only while one is wanted.
         *
         * @param {any} device @param {() => { surface: any, frameIndex: number }} seen
         */
        shown(device, seen){
            if (left > 0)
            {
                left--;
                read(device, series, seen());
            }
        },
    };
}
