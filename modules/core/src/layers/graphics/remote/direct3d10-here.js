/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * direct3d10-here - Direct3D 10 and 11 played by the graphics thread's own player, in Rust, on the
 * thread that runs the program where there is no graphics thread (`at-once.js`), as Direct3D 7 to 9
 * are (`direct3d-here.js`). What is bound is answered by the recorded side: the core has no
 * getters.
 */

import { PLAYED_APIS } from './apis.js';
import { placedHere } from './at-once.js';
import { recordedDirect3D10 } from './d3d10.js';

/** @type {import('./apis.js').PlayedPart | null} */
let player = null;

/** Loads the Rust before a program calls a library of theirs, which waits for nothing then. */
export const bringPlayer = async()=>{
    // cold: once a thread.
    player ??= await PLAYED_APIS.d3d10();
};

/**
 * A root, its devices' calls each played as it is made.
 *
 * @param {(services: any) => any} factory  `createDirect3D10`, of devices that draw nothing
 * @param {any} services  the root's own, its backend, sampler and frames the player's
 * @param {import('./at-once.js').Process} process
 * @returns {{ root: any, close: () => void }}
 */
export function direct3d10Here(factory, services, process){
    if (player === null)
    {
        throw new Error('Direct3D 10: its core was not brought before its root was made');
    }
    const here = placedHere(process,
        // cold: once a root.
        detail=>services.divergence?.('Direct3D 10', detail, 'loss'), services.guest?.memory);
    // cold: once a root.
    const played = player.PLAY.d3d10({ ...services, gpuDevice: process.device,
        borrower: here.borrower, writeBack: here.writeBack, pointerSize: process.pointerSize });
    // cold: once a root.
    const root = recordedDirect3D10(factory, { ...services, holdPages: process.holdPages },
        here.carrier(played));
    // cold: once a root.
    return { root, close(){
        // The GPU's device goes with the process, and its waiting frames with it.
        played.root.close(true);
        here.close();
    } };
}
