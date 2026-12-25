/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A stub message and its RPC message made ready for a call, and the buffer
 * the RPC message was given taken up by the stub message: what every entry
 * point that begins or answers a call does, a proxy's as a program's.
 */

import { read, write } from '../../../system/layout.js';
import * as layouts from './layouts.js';

/** @param {import('../common/guest.js').Guest} guest */
export function createMessages(guest){
    const RPC_MESSAGE = layouts.RPC_MESSAGE.at(guest.pointerSize);
    const STUB_MESSAGE = layouts.STUB_MESSAGE.at(guest.pointerSize);
    const STUB_DESC = layouts.STUB_DESC.at(guest.pointerSize);

    /**
     * Fields of a structure written by name.
     *
     * @param {number} at @param {typeof RPC_MESSAGE} table @param {Record<string, number>} fields
     */
    const fill = (at, table, fields)=>{
        for (const [name, value] of Object.entries(fields))
        {
            write(guest, at, table, name, value);
        }
    };
    const messages = {
        /** @param {number} rpc @param {string} name */
        rpc: (rpc, name)=>Number(read(guest, rpc, RPC_MESSAGE, name)),
        /** @param {number} rpc @param {Record<string, number>} fields */
        setRpc: (rpc, fields)=>fill(rpc, RPC_MESSAGE, fields),
        /** @param {number} message @param {string} name */
        stub: (message, name)=>Number(read(guest, message, STUB_MESSAGE, name)),
        /** @param {number} message @param {Record<string, number>} fields */
        setStub: (message, fields)=>fill(message, STUB_MESSAGE, fields),

        /**
         * A client's RPC message for a procedure of the interface a stub
         * descriptor names.
         *
         * @param {number} rpc @param {number} descriptor @param {number} procedure
         */
        request(rpc, descriptor, procedure){
            guest.fill(rpc, 0, RPC_MESSAGE.SIZE);
            messages.setRpc(rpc, { DATA_REPRESENTATION: layouts.NDR_LOCAL_DATA_REPRESENTATION,
                PROC_NUM: procedure, INTERFACE_INFORMATION:
                    guest.ptr(descriptor + STUB_DESC.INTERFACE_INFORMATION) });
        },

        /**
         * @param {number} message @param {number} rpc @param {number} descriptor
         * @param {boolean} client
         */
        initialize(message, rpc, descriptor, client){
            guest.fill(message, 0, STUB_MESSAGE.SIZE);
            messages.setStub(message, { RPC_MESSAGE: rpc, IS_CLIENT: client ? 1 : 0,
                STUB_DESC: descriptor, ALLOCATE: guest.ptr(descriptor + STUB_DESC.ALLOCATE),
                FREE: guest.ptr(descriptor + STUB_DESC.FREE) });
        },

        /** @param {number} message @returns {number} the buffer */
        takeBuffer(message){
            const rpc = messages.stub(message, 'RPC_MESSAGE');
            const buffer = messages.rpc(rpc, 'BUFFER');
            const length = messages.rpc(rpc, 'BUFFER_LENGTH');
            messages.setStub(message, { BUFFER: buffer, BUFFER_START: buffer,
                BUFFER_END: buffer + length, BUFFER_LENGTH: length });
            return buffer;
        },
    };
    return messages;
}
