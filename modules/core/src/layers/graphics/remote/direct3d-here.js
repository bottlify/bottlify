/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * direct3d-here - Direct3D 7, 8 and 9 played by the graphics thread's own player, in Rust, on the
 * thread that runs the program where there is no graphics thread (`at-once.js`), as OpenGL is
 * (`here.js`): there is no other renderer of theirs.
 */

import { RUST_APIS } from './apis.js';
import { placedHere } from './at-once.js';
import { recordedDirect3D } from './direct3d.js';
import { recordedDirect3D7 } from './d3d7.js';
import { valuesInCrate } from '../d3d9/values-in-crate.js';

/** @type {import('./apis.js').PlayedPart | null} */
let player = null;

/** Loads the Rust before a program calls a library of theirs, which waits for nothing then. */
export const bringPlayer = async()=>{
    // cold: once a thread.
    player ??= await RUST_APIS.d3d9();
};

/**
 * A root of one of the three, its devices' calls each played as it is made.
 *
 * @param {'d3d7' | 'd3d8' | 'd3d9'} api
 * @param {(services: any) => any} factory  `createDirect3D9` or `createDirect3D8`; for Direct3D 7
 *     `services.ddraw` is what it is made over
 * @param {any} services  the root's own, its backend, sampler and frames the player's
 * @param {import('./at-once.js').Process} process
 * @returns {any}
 */
export function direct3dHere(api, factory, services, process){
    if (player === null)
    {
        throw new Error(`${api}: its renderer in Rust was not brought before its root was made`);
    }
    const { run, device, holdPages } = process;
    const here = placedHere(process,
        // cold: once a root.
        detail=>services.divergence?.('Direct3D', detail, 'loss'), services.guest);
    // cold: once a root.
    const played = player.PLAY[api]({ ...services, run, gpuDevice: device, borrower: here.borrower,
        writeBack: here.writeBack });
    // cold: once a root.
    const recorded = { ...services, holdPages,
        direct3dValues: valuesInCrate(run, services.divergence) };
    const transport = here.carrier(played);
    const root = api === 'd3d7' ? recordedDirect3D7(services.ddraw, recorded, transport)
        : recordedDirect3D(factory, recorded, transport);
    // cold: once a root.
    return { root, close(){
        played.root.close?.();
        here.close();
    } };
}
