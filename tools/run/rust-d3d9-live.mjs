/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What a tool that plays a capture has to change for the Rust to play its Direct3D 9: a run asks
 * for it by `graphics.rust`. */
export const liveHooks = {
    /** @param {string} path @param {string} code */
    script(path, code){
        /** @param {string} before @param {string} after */
        function change(before, after){
            if (!code.includes(before))
            {
                throw new Error('D3D9 worker hook has changed in ' + path);
            }
            code = code.replace(before, after);
        }
        if (path.endsWith('/layers/graphics/remote/plays-d3d.js'))
        {
            change("import { createDirect3D9 } from '../d3d9/device.js';",
                "import { PLAY as RUST } from './plays-d3d9-rust.js';");
            change('d3d9: services=>playedDirect3D(createDirect3D9,\n'
                + '        { ...services, direct3dRenderer,'
                + ' direct3dValues: createValuesInScript }),',
            'd3d9: RUST.d3d9,');
        }
        return code;
    },
};

/** Has the game's page start by itself. @param {() => string} automatic */
export function workerHooks(automatic){
    return {
        /** @param {string} path @param {string} code */
        script(path, code){
            return path.endsWith('/test/page/game/game.js') ? code + automatic() : code;
        },
    };
}

/**
 * The local benchmark page also works with a browser the CLI did not launch.
 *
 * @param {any} request
 */
export async function startBenchmark(request){
    const game = /** @type {any} */ (window).__bottlify__;
    document.title = 'Bottlify · Direct3D 9 on Rust/WASM';
    /** @type {any} */
    const label = document.querySelector('h1');
    const update = ()=>{
        label.textContent = game.result?.error || game.result?.stopped
            || 'D3D9 · Rust/WASM · WebGPU   /   ' + (game.presentsNow?.() || 'loading…');
        if (!game.result)
        {
            setTimeout(update, 1000);
        }
    };
    try
    {
        const gpu = await game.gpu;
        if (!gpu.available)
        {
            throw new Error(gpu.reason || 'WebGPU unavailable');
        }
        game.start(request);
        update();
    }
    catch (/** @type {any} */ e){
        label.textContent = e.message;
    }
}
