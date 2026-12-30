/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bytecodeHooks } from './rust-d3d9-bytecode.mjs';

/** Only this test server selects the Rust played device. */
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
        if (path.endsWith('/layers/graphics/parts/direct3d.js'))
        {
            change("export { createDirect3D9 } from '../d3d9/device.js';",
                `import { createDirect3D9 as createDevice } from '../d3d9/device.js';
import { withRecordedVertices } from '../d3d9-core/live/record-vertices.mjs';
const binary = await fetch(new URL('../d3d9-core/d3d9-record.wasm', import.meta.url));
if (!binary.ok) throw new Error('D3D9 record module unavailable, HTTP ' + binary.status);
export const createDirect3D9 = withRecordedVertices(createDevice, await binary.arrayBuffer());`);
        }
        if (path.endsWith('/layers/graphics/remote/plays-d3d.js'))
        {
            change("import { createDirect3D9 } from '../d3d9/device.js';",
                "import { play } from '../d3d9-core/live/entry.mjs';");
            change('d3d9: services=>playedDirect3D(createDirect3D9, services),', 'd3d9: play,');
        }
        if (path.endsWith('/layers/graphics/remote/worker.js'))
        {
            change("...api === 'd3d9' ? { sharing } : {},",
                "...api === 'd3d9' ? { sharing, gpuDevice: device } : {},");
            change('            backend.giveBack();',
                '            played.root.closeRust?.();\n            backend.giveBack();');
        }
        if (path.endsWith('/layers/graphics/d3d9/device.js'))
        {
            change('const createQuery = type=>{',
                'const createQuery = type=>{\n        const renderer = device.rustQueries;');
            change('const renderer = services.backend',
                "if (services.backend) throw Error('JS D3D9 renderer disabled');"
                + '\n    const renderer = services.backend');
        }
        return bytecodeHooks.script(path, code);
    },
    /** @param {any} url @param {string | null} body */
    answer(url, body){
        if (url.pathname !== '/rust-d3d9-status' || body === null)
        {
            return bytecodeHooks.answer(url, body);
        }
        console.log('[Rust D3D9]', body.slice(0, 1800).replace(/[\r\n]/g, ' '));
        return { json: true };
    },
};

/** @param {any} automatic */
export function workerHooks(automatic){
    return {
        ...liveHooks,
        /** @param {string} path @param {string} code */
        script(path, code){
            if (path.endsWith('/test/page/game/game.js'))
            {
                return code + automatic();
            }
            return liveHooks.script(path, code);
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
