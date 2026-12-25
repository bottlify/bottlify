/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The interpreter over format strings written by hand: that a string is read
 * for the DLL that has it now, that a refusal is a failed call and never a
 * throw past the caller's promise, and which arguments a failure clears.
 */

import assert from 'node:assert/strict';
import { createInterpreter } from './interpreter.js';
import { createMessages } from './messages.js';
import { FC } from './ndr-format.js';
import { RPC_STATUS, RpcException } from './rpc-status.js';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';

const DESCRIPTOR = 0x100;
const TYPES = 0x200;
const FORMAT = 0x300;
const RPC = 0x400;
const FRAME = 0x500;

const IN = 0x08;
const OUT = 0x10;
const RETURN = 0x20;
const BASE = 0x40;

/** @param {4 | 8} width */
function interpreted(width){
    const memory = new Uint8Array(0x8000);
    const guest = guestOver(memory, width);
    let top = 0x1000;
    /** @type {number[]} */
    const cleared = [];
    const refused = (/** @type {string} */ what)=>
        new RpcException(RPC_STATUS.S_CANNOT_SUPPORT, what);
    const interpreter = createInterpreter(/** @type {any} */ ({
        guest,
        allocate: (/** @type {number} */ bytes)=>{
            const at = top;
            top += (bytes + 15) & ~15;
            return at;
        },
        free: ()=>{},
        messages: createMessages(guest),
        ndr: { unsupported: refused, begin: ()=>{}, end: ()=>{}, bufferSize: async()=>{},
            marshall: async()=>{},
            /** @param {any} _call @param {number} _format @param {number} at */
            clearOut: async(_call, _format, at)=>void cleared.push(at) },
    }));
    /**
     * A second-version procedure of an object interface.
     *
     * @param {number} number @param {[number, number, number][]} parameters  each its
     *     attributes, its slot, and its base type or type format offset
     * @param {number} [flags]
     */
    const procedure = (number, parameters, flags = 0x24)=>{
        const words = [number, (parameters.length + 1) * width, 0, 0];
        const bytes = [0x33, flags, ...words.flatMap(word=>[word & 0xff, word >> 8]), 0,
            parameters.length, ...parameters.flatMap(([attributes, slot, type])=>
                [attributes, slot * width, type].flatMap(word=>[word & 0xff, word >> 8]))];
        memory.fill(0, FORMAT, FORMAT + 0x80);
        memory.set(bytes, FORMAT);
    };
    guest.setPtr(DESCRIPTOR + 8 * width, TYPES);
    return { guest, memory, interpreter, procedure, cleared };
}

testAtWidths('a procedure is read from the DLL that is at its address now', width=>{
    const { interpreter, procedure } = interpreted(width);
    procedure(3, [[IN | BASE, 1, FC.LONG], [RETURN | BASE, 2, FC.LONG]]);
    assert.equal(interpreter.procedureAt(FORMAT, DESCRIPTOR).parameters.length, 1);
    // The first DLL unloaded, another at its base with another interface's strings.
    procedure(5, [[IN | BASE, 1, FC.LONG], [IN | BASE, 2, FC.LONG], [RETURN | BASE, 3, FC.LONG]]);
    const { number, parameters, stackBytes } = interpreter.procedureAt(FORMAT, DESCRIPTOR);
    assert.deepEqual([number, parameters.length, stackBytes], [5, 2, 3 * width]);
});

testAtWidths('a server\'s call of a procedure that is refused fails, and does not throw',
    async width=>{
        const { interpreter, procedure } = interpreted(width);
        procedure(3, [], 0x04);
        const call = interpreter.serverCall({ descriptor: DESCRIPTOR, format: FORMAT, rpc: RPC,
            channel: 0, target: 0, method: 0, thunk: 0, thread: null, getBuffer: async()=>{} });
        await assert.rejects(call, (/** @type {unknown} */ e)=>
            e instanceof RpcException && e.code === RPC_STATUS.S_CANNOT_SUPPORT);
    });

testAtWidths('a failed call clears what only goes out, and leaves [in, out] the caller\'s',
    async width=>{
        const { guest, memory, interpreter, procedure, cleared } = interpreted(width);
        memory[TYPES] = FC.UP;
        procedure(3, [[IN | OUT, 1, 0], [OUT, 2, 0], [RETURN | BASE, 3, FC.LONG]]);
        guest.setPtr(FRAME + width, 0x700);
        guest.setPtr(FRAME + 2 * width, 0x720);
        await assert.rejects(interpreter.clientCall({ descriptor: DESCRIPTOR, format: FORMAT,
            frame: FRAME, thread: null, carrier: ()=>({ getBuffer: async()=>{},
                sendReceive: async()=>{
                    cleared.length = 0;
                    throw new RpcException(RPC_STATUS.S_CANNOT_SUPPORT, 'cut off');
                },
                freeBuffer: async()=>{} }) }), RpcException);
        assert.deepEqual(cleared, [0x720]);
    });
