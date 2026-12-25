/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The buffers a fake device maps for reading, each held until it is let go: a GPU still at
 * work on what they are to hold.
 *
 * @param {any} gpu  `createFakeDevice`'s
 * @returns {{ held: { go: () => void, fail: () => void }[], all: () => void }}  those held,
 *     in the order asked for, and all of them let go, the ones to come too
 */
export function holdReads(gpu){
    /** @type {{ go: () => void, fail: () => void }[]} */
    const held = [];
    let holding = true;
    const { createBuffer } = gpu.device;
    gpu.device.createBuffer = (/** @type {any} */ descriptor)=>{
        const buffer = createBuffer(descriptor);
        const { mapAsync } = buffer;
        buffer.mapAsync = async(/** @type {any[]} */ ...args)=>{
            if (holding)
            {
                await new Promise((resolve, reject)=>held.push({ go: ()=>resolve(undefined),
                    fail: ()=>reject(new Error('the device is lost')) }));
            }
            return mapAsync.apply(buffer, args);
        };
        return buffer;
    };
    return { held, all: ()=>{
        holding = false;
        held.splice(0).forEach(({ go })=>go());
    } };
}
