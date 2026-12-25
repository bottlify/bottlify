/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A command reader outlives memory operations, including calls it re-enters.
 * A run contiguous now can move between those calls. Only keep a physical
 * address in flat RAM. Framed readers follow guest addresses through Port.
 * @param {{ framesAt: () => number,
 *     placedRun: (address: number, length: number) => number }} memory
 * @param {number} address @param {number} length
 */
export function commandPlacement(memory, address, length){
    return memory.framesAt() === -1 ? memory.placedRun(address, length) : -1;
}
