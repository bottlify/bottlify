/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a core in Rust refuses, and what the GPU's side does of its calls, as losses of one call:
 * told and counted, and everything after it goes on. With no one to tell, each is thrown.
 * cold: made once a device, called where something is refused.
 */

import { D3DERR_INVALIDCALL } from '../d3d9/constants.js';
import { CallRefused } from './lost-rooms.js';

/** By a core's code, from -1 down. */
const REASONS = ['invalid record, resource or state', 'unsupported command or value',
    'batch or resource capacity exceeded', 'unavailable shader'];
const reasonOf = (/** @type {number} */ code)=>REASONS[-code - 1] ?? `error ${code}`;

/**
 * @param {{ refused?: (call: number | string, why: string) => void, refusalAnswer?: number }} told
 *     `refused` takes the slot of a command, or what an operation was; `refusalAnswer` is what a
 *     program that waits for a call outside a packet is answered
 */
export function createRefusals({ refused: tell, refusalAnswer = D3DERR_INVALIDCALL }){
    let count = 0;
    /** One thrown by the GPU's side. A trap of the core itself is none of these.
     * @param {string} what @param {any} e */
    const lost = (what, e)=>{
        if (!tell || e instanceof WebAssembly.RuntimeError)
        {
            throw e;
        }
        count++;
        tell(what, String(e?.message ?? e));
    };
    return {
        lost,
        get count(){ return count; },
        /** A command, by its slot. @param {number} slot @param {number} code */
        refused(slot, code){
            count++;
            tell?.(slot, reasonOf(code));
        },
        /** A call outside a packet. @param {number} result */
        checked(result){
            if (result < 0)
            {
                throw new CallRefused(reasonOf(result), refusalAnswer);
            }
            return result;
        },
        /** An object's number, or no object's: the commands that name it are refused, each alone.
         * @param {(ref: any) => number} identify @param {any} ref */
        identified(identify, ref){
            try
            {
                return identify(ref);
            }
            catch (e){
                lost('the making of an object', e);
                return 0xffffffff;
            }
        },
    };
}

/**
 * What is said of a call that was not carried out.
 *
 * @param {(slot: number) => string} nameOf @param {number | string} call  its slot, or what it was
 * @param {string} why
 */
export const refusedCall = (nameOf, call, why)=>
    `${typeof call === 'number' ? nameOf(call) : call} was not carried out: ${why}`;
