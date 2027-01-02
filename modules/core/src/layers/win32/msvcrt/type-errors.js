/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * `typeid` and `dynamic_cast` as one runtime's library exports them, with what they throw: a
 * `bad_typeid` of a null pointer, a `__non_rtti_object` of one with no type information, a
 * `bad_cast` of a reference that is none of what it is cast to. A catch in the program knows
 * the class by its decorated name, which Visual C++ 2005 moved into `std`, and the records of
 * a throw lie in the image that throws: so each library has its own.
 */

import { guestEntry } from './guest-code.js';
import { longName } from './classes.js';
import { __RTDynamicCast } from './inguest-rtti.js';
import { COMPILED } from './inguest-rtti.calls.js';
import { createTypeReader } from './cxx.js';
import { throwData, throwInfoOf, typeData } from './throw-data.js';
import { wholeAddress } from '../common/pointers.js';
import { signed } from '../../../system/signature.js';

/** What is thrown, each with its bases nearest first. */
const THROWN = {
    bad_typeid: ['exception'],
    bad_cast: ['exception'],
    __non_rtti_object: ['bad_typeid', 'exception'],
};
/** Bytes of an exception: a vtable, a message, whether it is the object's. */
const SIZES = { 4: 12, 8: 24 };

/**
 * @typedef {Object} TypeErrorsHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(name: string) => number} [addressOf]  Where the library's own export was placed.
 * @property {(address: number) => number} [imageBaseOf]  The base of the image it lies in, or 0.
 * @property {(address: number) => boolean} [isMapped]
 * @property {'' | '@std'} [namespace]  Where the library's classes are.
 * @property {(api: string, detail: string) => void} [divergence]
 */

/**
 * @param {() => Record<string, any>} crt  The table whose `malloc`, exception classes and
 *     `_CxxThrowException` these are made with, asked for as one is thrown.
 * @param {TypeErrorsHost} host
 * @returns {Record<string, any>}
 */
export function createTypeFunctions(crt, host){
    const { guest, namespace = '' } = host;
    const pointer = guest.pointerSize;
    /** @param {string} name */
    const named = name=>(pointer === 8 ? longName(name) : name);
    /** @param {string} name */
    const copierOf = name=>named(`??0${name}@@QAE@ABV0@@Z`);
    /** @param {string} name */
    const destructorOf = name=>named(`??1${name}@@UAE@XZ`);

    /** Thrown into the program from here. @param {string} name @param {string} message */
    const raise = (name, message)=>{
        const info = host.addressOf?.(throwInfoOf(name + namespace)) ?? 0;
        const table = crt();
        const object = info === 0 ? 0
            : wholeAddress(table.malloc.handler([SIZES[pointer] + message.length + 1]));
        if (object === 0)
        {
            host.divergence?.(name, `not thrown, the library being nowhere: ${message}`);
            return 0;
        }
        guest.writeAnsi(object + SIZES[pointer], message);
        // bad_cast's constructor of a plain text is the later one; all three have it.
        table[`??0${name}@@QAE@PBD@Z`].handler([object, object + SIZES[pointer]]);
        return table._CxxThrowException.handler([object, info]);
    };
    const reader = createTypeReader({ ...host, raise });

    /** @type {Record<string, any>} */
    const data = typeData(pointer, `exception${namespace}`, { size: SIZES[pointer],
        copier: copierOf('exception') });
    for (const [name, bases] of Object.entries(THROWN))
    {
        Object.assign(data,
            typeData(pointer, name + namespace, { size: SIZES[pointer], copier: copierOf(name) }),
            throwData(pointer, [name, ...bases].map(one=>one + namespace), destructorOf(name)));
    }
    return {
        ...data,
        __RTCastToVoid: {
            sig: 'void *__RTCastToVoid(void *object)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([object])=>reader.complete(object),
        },
        __RTtypeid: {
            sig: 'void *__RTtypeid(void *object)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([object])=>reader.typeOf(object),
        },
        // An engine's inner loops cast: in the guest, not a crossing a cast.
        __RTDynamicCast: signed(
            'void *__RTDynamicCast(void *object, LONG delta, void *from, void *to, '
                + 'BOOL isReference)',
            guestEntry(__RTDynamicCast, COMPILED.__RTDynamicCast, host, reader.cast)),
    };
}

/** What the records above name of the library's classes: for one that has not the classes. */
export const typeErrorMembers = (/** @type {Record<string, any>} */ crt,
    /** @type {4 | 8} */ pointer)=>Object.fromEntries(['exception', ...Object.keys(THROWN)]
    .flatMap(name=>[`??0${name}@@QAE@ABV0@@Z`, `??1${name}@@UAE@XZ`])
    .map(name=>(pointer === 8 ? longName(name) : name))
    // cold: as the library is made
    .map(name=>[name, { ...crt[name], noRoom: 0 }]));
