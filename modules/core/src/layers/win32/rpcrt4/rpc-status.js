/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The statuses the NDR engine raises, and the exception that carries one. */

export const RPC_STATUS = Object.freeze({
    S_OUT_OF_MEMORY: 14,
    S_INVALID_TAG: 1733,
    X_INVALID_BOUND: 1734,
    S_CANNOT_SUPPORT: 1764,
    S_INTERNAL_ERROR: 1766,
    X_NULL_REF_POINTER: 1780,
    X_ENUM_VALUE_OUT_OF_RANGE: 1781,
    X_BAD_STUB_DATA: 1783,
});

/**
 * What an NDR call raises: the status the generated code's exception block
 * receives as its exception code.
 */
export class RpcException extends Error {
    /** @param {number} code @param {string} [detail] */
    constructor(code, detail){
        super(detail ?? `RPC status ${code}`);
        this.code = code;
    }
}
