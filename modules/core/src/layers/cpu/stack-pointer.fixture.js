/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where a test's cpu says a thread's stack is, from the ESP it has: `...stackByEsp` beside
 * its `readReg32`, and what overrides those is asked in place of them.
 */
export const stackByEsp = {
    /** @this {any} */
    stackPointer(){
        return this.readReg32('esp') >>> 0;
    },
    /** @this {any} @param {number} address */
    setStackPointer(address){
        this.writeReg32('esp', address);
    },
    /** @param {any} context */
    stackOf: context=>(context.reg32?.[4] ?? 0) >>> 0,
};
