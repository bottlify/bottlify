/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the GPU counts for a program - an occlusion query's samples - told from the side that
 * draws to the side the program calls, one way for every API: each count is sent once the GPU
 * has it (`{ type: 'counts' }`), and a poll is answered where it is made, not once everything
 * before it is played. A count is known by its object and by which measurement of it: the
 * object numbers those itself, the same on both sides, a command list's END too.
 */

// Numbers of the APIs' own, not their modules': a root loads no other's.
/** D3DQUERYTYPE_OCCLUSION. */
const D3DQUERYTYPE_OCCLUSION = 9;
/** D3DISSUE_END: the flag that closes a measurement. */
const D3DISSUE_END = 1;
/** D3D10_QUERY_OCCLUSION and _OCCLUSION_PREDICATE: the GPU's counts. */
const QUERY_OCCLUSION = 1;
const QUERY_OCCLUSION_PREDICATE = 5;
/** D3D10_ASYNC_GETDATA_DONOTFLUSH. */
const DO_NOT_FLUSH = 1;
/** GL_QUERY_RESULT, the one form that waits. */
const GL_QUERY_RESULT = 0x8866;

/**
 * How an API's queries are counted.
 *
 * @typedef {CountedObjects & CountsKept} Counting
 */

/**
 * @typedef {Object} CountedObjects
 * @property {string} poll  the method a program asks for a count by
 * @property {ReadonlySet<string>} [hears]  others that tell of one, played on both sides
 * @property {ReadonlySet<string>} renews  the methods that begin or close a measurement
 * @property {(target: any) => boolean} counts  whether the object's counts are the GPU's
 * @property {(name: string, args: any[], answer: any) => boolean} ends  whether it closed one
 * @property {(target: any) => number} measurement  the one it is on
 * @property {(target: any, sent: number | undefined) => Count[]} held  counted since `sent`
 */

/**
 * A measurement and its count, null where the device answers with none.
 *
 * @typedef {[measurement: number, value: number | null]} Count
 */
/** @type {Count[]} */
const NONE = [];

/**
 * A poll's count: the recording's (`say`, `refused`) or the object's (`told`, `waits`).
 * @typedef {Object} CountsKept
 * @property {(target: any) => boolean} [never]  whether an object has measured nothing yet
 * @property {(args: any[], value: number | null) => void} [say]  a count put there
 * @property {(target: any, args: any[]) => number | undefined} [refused]  a poll's error
 * @property {(target: any, ended: number, value: number) => void} [told]
 * @property {(target: any, args: any[]) => { counted: object | null, blocks: boolean }}
 *     [waits]  the measurement a poll finds not told yet, and whether the program waits
 */

/** Direct3D 8 and 9: a query object, its count a number. @type {Counting} */
export const D3D_COUNTS = {
    poll: 'GetData',
    renews: new Set(['Issue']),
    counts: target=>target?.type === D3DQUERYTYPE_OCCLUSION,
    ends: (_name, args, answer)=>(args[0] & D3DISSUE_END) !== 0 && answer === 0,
    measurement: target=>target.measurement,
    never: target=>target.measurement === 0,
    held(target, sent){
        const { measurement } = target;
        if (measurement === 0 || measurement === sent)
        {
            return NONE;
        }
        /** @type {{ value?: number }} */
        const count = {};
        return target.GetData(count, 4, 0) === 0 ? [[measurement, count.value ?? null]] : NONE;
    },
    say(args, value){
        if (args[0] && value !== null)
        {
            args[0].value = value;
        }
    },
};

/** Neither S_OK nor S_FALSE: an error, its number kept without a sign. @param {number} answer */
export const failed = answer=>answer !== 0 && answer !== 1;

/** @param {any} target @returns {number | undefined} */
const queryKind = target=>target?.desc?.Query;

/** Direct3D 10 and 11: a query object, its count the bytes of its answer. @type {Counting} */
export const D3D10_COUNTS = {
    poll: 'GetData',
    renews: new Set(['Begin', 'End']),
    counts: target=>queryKind(target) === QUERY_OCCLUSION
        || queryKind(target) === QUERY_OCCLUSION_PREDICATE,
    ends: name=>name === 'End',
    measurement: target=>target.measurement,
    held(target, sent){
        const { measurement } = target;
        if (measurement === 0 || measurement === sent)
        {
            return NONE;
        }
        /** @type {{ data?: Uint8Array | null }} */
        const out = {};
        const size = target.GetDataSize();
        if (target.GetData(true, size, DO_NOT_FLUSH, out) !== 0 || !out.data)
        {
            return NONE;
        }
        const view = new DataView(out.data.buffer, out.data.byteOffset, size);
        return [[measurement,
            size === 8 ? Number(view.getBigUint64(0, true)) : view.getUint32(0, true)]];
    },
    say(args, value){
        const [hasData, size, , out] = args;
        out.data = null;
        if (hasData && size !== 0 && value !== null)
        {
            out.data = new Uint8Array(size);
            const view = new DataView(out.data.buffer);
            if (size === 8)
            {
                view.setBigUint64(0, BigInt(value), true);
            }
            else
            {
                view.setUint32(0, value, true);
            }
        }
    },
    refused(target, args){
        // The recording device knows its query's moment, and counts nothing.
        const answer = target.GetData(args[0], args[1], args[2], {});
        return failed(answer) ? answer : undefined;
    },
};

/** OpenGL: a context, its queries by name, each a measurement of its own. @type {Counting} */
export const GL_COUNTS = {
    poll: 'glGetQueryObject',
    hears: new Set(['queryIntoBuffer']),
    renews: new Set(['glEndQuery', 'glEndQueryIndexed', 'glQueryCounter', 'glDeleteQueries']),
    counts: target=>typeof target?.countsKnown === 'function',
    ends: ()=>true,
    // Each query of the context's is a measurement of its own, told once (`countsKnown`).
    measurement: ()=>0,
    held: target=>target.countsKnown(),
    told: (target, ended, value)=>target.countTold(ended, value),
    waits: (target, args)=>({ counted: target.countWaited(args[0]),
        blocks: args[1] === GL_QUERY_RESULT }),
};
