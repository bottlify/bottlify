/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Opt-in test server only. Keep the reference module on disk unchanged.
 *
 * @param {any} code
 */
export function redirectDecoder(code){
    const signature = 'export function parseShader(tokens, room = new ShaderRoom()){';
    const start = code.indexOf(signature);
    const end = code.indexOf('\n}', start);
    if (start < 0 || end < 0 || !code.slice(start, end).includes('const info = OPCODE_INFO'))
    {
        throw new Error('D3D9 shader reader has changed');
    }
    const init = `
import { makeReader } from '../d3d9-core/bytecode-reader.mjs';
const binary = new URL('../d3d9-core/bytecode-probe.wasm', import.meta.url);
const { instance } = await WebAssembly.instantiateStreaming(fetch(binary));
let calls = 0, instructionsRead = 0, rejected = 0;
const readRust = makeReader(instance.exports, versionOf, OPCODE_INFO, count=>{
    calls++;
    instructionsRead += Math.max(count, 0);
    rejected += Number(count < 0);
    if (calls === 1 || calls % 128 === 0 || count < 0)
    {
        fetch('/rust-bytecode-status', { method: 'POST',
            body: JSON.stringify({ calls, instructionsRead, rejected, count,
                worker: location.pathname })
        }).catch(()=>{});
    }
});
`;
    return code.slice(0, start) + init + signature + '\n    return readRust(tokens, room);'
        + code.slice(end);
}

export const bytecodeHooks = {
    /** @param {string} path @param {string} code */
    script(path, code){
        return path.endsWith('/layers/graphics/d3d9/shader.js') ? redirectDecoder(code) : code;
    },
    /** @param {any} url @param {string | null} body */
    answer(url, body){
        if (url.pathname !== '/rust-bytecode-status' || body === null)
        {
            return null;
        }
        console.log('[Rust D3D9 bytecode]', body.slice(0, 360).replace(/[\r\n]/g, ' '));
        return { json: true };
    },
};
