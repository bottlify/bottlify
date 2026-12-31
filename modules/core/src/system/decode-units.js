/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { decode32, decode64 } from './decode-units.bytes.js';

/** @typedef {(at: number, count: number) => string} Decode */
/** @type {WeakMap<WebAssembly.Memory, Decode>} */
const decoders = new WeakMap();
/** @type {WeakMap<Uint8Array, Decode>} */
const views = new WeakMap();
/** @type {Map<boolean, WebAssembly.Module | null>} */
const modules = new Map();

/**
 * Engines predating string builtins can accept the options but leave
 * wasm:js-string as unresolved imports. Keep the portable reader there.
 * @param {boolean} wide
 */
function decoderModule(wide){
    if (!modules.has(wide))
    {
        try
        {
            const options = { builtins: ['js-string'] };
            const mod = /** @type {WebAssembly.Module} */ (Reflect.construct(WebAssembly.Module,
                [wide ? decode64 : decode32, options]));
            modules.set(wide, WebAssembly.Module.imports(mod).length === 1 ? mod : null);
        }
        catch (e){
            if (!(e instanceof WebAssembly.CompileError))
            {
                throw e;
            }
            modules.set(wide, null);
        }
    }
    return modules.get(wide);
}

/**
 * Bind only the CPU's own view. A new view after growth shares its original
 * instance. No guest buffer or decoded result is kept by a global strong key.
 * @param {WebAssembly.Memory} memory @param {Uint8Array} ram @param {boolean} memory64
 */
export function bindDecoder(memory, ram, memory64){
    const module = decoderModule(memory64);
    if (!module)
    {
        return;
    }
    let decode = decoders.get(memory);
    if (!decode)
    {
        const { exports } = new WebAssembly.Instance(module, { run: { memory } });
        decode = /** @type {Decode} */ (exports.decode);
        decoders.set(memory, decode);
    }
    views.set(ram, decode);
}

/** @param {Uint8Array} bytes */
export const decoderOf = bytes=>views.get(bytes);
