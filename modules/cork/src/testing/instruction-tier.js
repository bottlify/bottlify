/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The interpreter over a memory of its own that nothing runs in: for what asks it to read an
 * instruction.
 */

import { WASM_INTERPRETER_AREA, createWasmInterpreter, loadInterpreter } from '../interp-wasm.js';
import { ownLayout, tablesSize } from '../runtime/layout.js';
import { memory64 } from '../wasm/features.js';

const PAGE = 65536;

/**
 * @param {32 | 64} bits @param {'i32' | 'i64'} [address]  a memory64's lies past 4 GiB, as a run's
 *     does once its RAM is as large
 */
export async function instructionTier(bits, address = 'i32'){
    const space = bits === 64 ? 2 ** 33 : undefined;
    const layout = ownLayout({ ramSize: PAGE, hashSlots: 1 << 10, bits,
        ...address === 'i64' ? { ramBase: 0, address, entryBytes: 8, space,
            stateAt: 2 ** 32 + PAGE } : {} });
    await loadInterpreter(layout);
    const area = layout.tables + tablesSize(layout), end = area + WASM_INTERPRETER_AREA;
    const pages = Math.ceil(end / PAGE) + 1;
    const memory = address === 'i64' ? memory64(pages * PAGE, true)
        : new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    const tier = createWasmInterpreter({ memory, layout, area, hotThreshold: 64, parkBase: 0 });
    if (tier === null)
    {
        throw new Error('the interpreter is not to be had here');
    }
    return { tier, memory, area, end };
}
