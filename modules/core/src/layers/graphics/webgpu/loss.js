/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

const done = ()=>{};

/** One loss per device. Drop the whole list before notifying even the first listener. */
export function deviceLoss(){
    /** @type {Set<(message: string) => void> | null} */
    let pending = null;
    /** What was said of the loss, null while it stands. @type {string | null} */
    let lost = null;
    return {
        /** @param {(message: string) => void} watcher  told what was said of the loss */
        watch(watcher){
            if (lost !== null)
            {
                watcher(lost);
                return done;
            }
            (pending ??= new Set()).add(watcher);
            return ()=>void pending?.delete(watcher);
        },
        lose(message = ''){
            lost = message;
            const hearing = pending;
            pending = null;
            if (hearing)
            {
                for (const watcher of hearing)
                {
                    watcher(message);
                }
            }
        },
    };
}

/**
 * Who hears that a GPU device went away, by device. The device is the run's
 * and every machine of the run is built on it, but a reaction on its `lost`
 * promise can never be taken back: one made in a machine's own scope held
 * that machine - its memory with it - for as long as the device lived, every
 * process the run had ever started (an installer's, 560 MB each). So each
 * device is listened to once, from here, and a machine joins and leaves.
 *
 * @type {WeakMap<object, ReturnType<typeof deviceLoss>>}
 */
const deviceLosses = new WeakMap();

/** @param {any} gpu  a GPUDevice @returns {ReturnType<typeof deviceLoss>} */
export function lossOf(gpu){
    let loss = deviceLosses.get(gpu);
    if (!loss)
    {
        const made = deviceLoss();
        loss = made;
        deviceLosses.set(gpu, made);
        gpu.lost?.then?.((/** @type {{ reason?: string, message?: string }} */ info)=>{
            // A device the host destroyed is the run ending, not the GPU failing.
            if (info?.reason !== 'destroyed')
            {
                made.lose(info?.message);
            }
        });
    }
    return loss;
}
