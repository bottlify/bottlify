/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What an OpenGL context on the engine's side holds, for a gate to hold against a context that
 * made every call: each piece of state a getter tells or an object of its share group keeps.
 * The bytes of stores and texels, and program parameters and uniforms, are the worker's.
 */

import { GL } from './constants.js';
import { GENERIC_ATTRIBS } from './context-programs.js';
import { TEXTURE_COORDS, TEXTURE_UNITS } from './state.js';

/** The queries a context answers, found once: most of the constants are none. */
const QUERIES = /** @type {{ floats: number[], enabled: number[], pointers: number[] }} */ ({
    floats: [], enabled: [], pointers: [] });
/** @param {any} context */
const findQueries = context=>{
    /** @param {(query: number) => unknown} ask */
    const answered = ask=>[...new Set(Object.values(GL).map(value=>value >>> 0))].filter(query=>{
        ask(query);
        return context.glGetError() === GL.NO_ERROR;
    });
    QUERIES.floats = answered(query=>context.glGetFloatv(query));
    QUERIES.enabled = answered(query=>context.glIsEnabled(query));
    QUERIES.pointers = answered(query=>context.glGetPointerv(query));
};
const ENVIRONMENT = [GL.TEXTURE_ENV_MODE, GL.TEXTURE_ENV_COLOR];
const GENERATION = [GL.TEXTURE_GEN_MODE, GL.OBJECT_PLANE, GL.EYE_PLANE];
const COORDINATES = [GL.S, GL.T, GL.R, GL.Q];
const LIGHTING = [GL.AMBIENT, GL.DIFFUSE, GL.SPECULAR, GL.POSITION, GL.SPOT_DIRECTION,
    GL.SPOT_EXPONENT, GL.SPOT_CUTOFF, GL.CONSTANT_ATTENUATION];
/** What a texture coordinate set's state is asked by, the unit chosen. */
const OF_CLIENT_UNIT = [GL.TEXTURE_COORD_ARRAY_SIZE, GL.TEXTURE_COORD_ARRAY_TYPE,
    GL.TEXTURE_COORD_ARRAY_STRIDE, GL.TEXTURE_COORD_ARRAY_BUFFER_BINDING];
const OF_UNIT = [GL.TEXTURE_1D, GL.TEXTURE_2D, GL.TEXTURE_3D, GL.TEXTURE_CUBE_MAP,
    GL.TEXTURE_GEN_S, GL.TEXTURE_GEN_T, GL.TEXTURE_GEN_R, GL.TEXTURE_GEN_Q];
const BINDINGS = [GL.TEXTURE_BINDING_1D, GL.TEXTURE_BINDING_2D, GL.TEXTURE_BINDING_3D,
    GL.TEXTURE_BINDING_CUBE_MAP];

/**
 * The context as it was, but for what a query of its own chooses, which is put back.
 *
 * @param {any} context  the engine's own, with no error, no list open and outside glBegin
 * @returns {Map<string, string>} each piece by its name
 */
export function heldState(context){
    if (QUERIES.floats.length === 0)
    {
        findQueries(context);
    }
    /** @type {Map<string, string>} */
    const held = new Map();
    /** @param {string} what @param {any} value */
    const keep = (what, value)=>void held.set(what, ArrayBuffer.isView(value)
        || Array.isArray(value) ? /** @type {any} */ (value).join() : String(value));
    for (const query of QUERIES.floats)
    {
        keep(`value 0x${query.toString(16)}`, context.glGetFloatv(query));
    }
    for (const query of QUERIES.enabled)
    {
        keep(`enabled 0x${query.toString(16)}`, context.glIsEnabled(query));
    }
    for (const query of QUERIES.pointers)
    {
        keep(`pointer 0x${query.toString(16)}`, context.glGetPointerv(query));
    }
    const unit = context.glGetFloatv(GL.ACTIVE_TEXTURE)[0];
    const client = context.glGetFloatv(GL.CLIENT_ACTIVE_TEXTURE)[0];
    for (let k = 0; k < TEXTURE_UNITS; k++)
    {
        context.glActiveTextureARB(GL.TEXTURE0 + k);
        BINDINGS.forEach(query=>keep(`unit ${k} 0x${query.toString(16)}`,
            context.glGetFloatv(query)));
        if (k >= TEXTURE_COORDS)
        {
            continue;
        }
        OF_UNIT.forEach(cap=>keep(`unit ${k} enabled 0x${cap.toString(16)}`,
            context.glIsEnabled(cap)));
        ENVIRONMENT.forEach(query=>keep(`unit ${k} environment 0x${query.toString(16)}`,
            context.glGetTexEnvfv(GL.TEXTURE_ENV, query)));
        COORDINATES.forEach(coordinate=>GENERATION.forEach(query=>keep(
            `unit ${k} generation 0x${coordinate.toString(16)} 0x${query.toString(16)}`,
            context.glGetTexGenfv(coordinate, query))));
        keep(`unit ${k} matrix`, context.glGetFloatv(GL.TEXTURE_MATRIX));
        keep(`unit ${k} depth`, context.glGetFloatv(GL.TEXTURE_STACK_DEPTH));
        keep(`unit ${k} coordinates`, context.glGetFloatv(GL.CURRENT_TEXTURE_COORDS));
        context.glClientActiveTextureARB(GL.TEXTURE0 + k);
        OF_CLIENT_UNIT.forEach(query=>keep(`unit ${k} array 0x${query.toString(16)}`,
            context.glGetFloatv(query)));
        keep(`unit ${k} array enabled`, context.glIsEnabled(GL.TEXTURE_COORD_ARRAY));
        keep(`unit ${k} pointer`, context.glGetPointerv(GL.TEXTURE_COORD_ARRAY_POINTER));
    }
    context.glActiveTextureARB(unit);
    context.glClientActiveTextureARB(client);
    for (let index = 0; index < GENERIC_ATTRIBS; index++)
    {
        for (const query of [GL.VERTEX_ATTRIB_ARRAY_ENABLED_ARB, GL.VERTEX_ATTRIB_ARRAY_SIZE_ARB,
            GL.VERTEX_ATTRIB_ARRAY_STRIDE_ARB, GL.VERTEX_ATTRIB_ARRAY_TYPE_ARB,
            GL.VERTEX_ATTRIB_ARRAY_NORMALIZED_ARB, GL.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING])
        {
            keep(`attribute ${index} 0x${query.toString(16)}`,
                context.glGetVertexAttribfvARB(index, query));
        }
        keep(`attribute ${index} pointer`, context.glGetVertexAttribPointervARB(index,
            GL.VERTEX_ATTRIB_ARRAY_POINTER_ARB));
    }
    for (const target of [GL.VERTEX_PROGRAM_ARB, GL.FRAGMENT_PROGRAM_ARB])
    {
        keep(`program 0x${target.toString(16)}`,
            context.glGetProgramivARB(target, GL.PROGRAM_BINDING_ARB));
    }
    LIGHTING.forEach(query=>keep(`light 0x${query.toString(16)}`,
        context.glGetLightfv(GL.LIGHT0, query)));
    const { textures, buffers, programs } = context.shareGroup;
    for (const [name, texture] of textures.objects)
    {
        keep(`texture ${name}`, [texture.target, [...texture.parameters].join(' '),
            texture.borderColour.join(' '), texture.levels.size]);
    }
    for (const [name, buffer] of buffers.objects)
    {
        keep(`buffer ${name}`, [buffer.size, buffer.usage]);
    }
    for (const [name, program] of programs.objects)
    {
        keep(`program ${name}`, program.target);
    }
    // A query of a wrong kind here would hide the state it names.
    const error = context.glGetError();
    if (error !== GL.NO_ERROR)
    {
        throw new Error(`the state is read with the error 0x${error.toString(16)}`);
    }
    return held;
}

/**
 * What two contexts hold otherwise, the first few of it.
 *
 * @param {any} made  the context that made every call @param {any} played
 * @returns {string[]}
 */
export function heldOtherwise(made, played){
    const [a, b] = [made, played].map(heldState);
    return [...new Set([...a.keys(), ...b.keys()])].filter(what=>a.get(what) !== b.get(what))
        .slice(0, 4).map(what=>`${what}: ${a.get(what)} made, ${b.get(what)} kept`);
}
