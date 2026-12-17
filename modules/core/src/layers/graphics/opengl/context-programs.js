/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, Version 2.0
 * See LICENSE for details
 */

/**
 * ARB vertex and fragment programs: the program objects, their parameters,
 * and the generic vertex attributes.
 *
 * The object model is the texture one, which is what the specification
 * resolves it to: glGenProgramsARB marks names used, glBindProgramARB brings
 * an object into existence, and a generated name that was never bound is not
 * a program -- glIsProgramARB says no until it is. Deleting a bound program
 * rebinds the target's default, the way deleting a bound texture does.
 *
 * Three ownership rules run through the state here:
 *
 * - **The binding is per target and per context; the object is shared.** A
 *   program lives in the share group, so two contexts of one group load and
 *   bind the same object; which one is bound is this context's own state.
 * - **Environment parameters are per target, local parameters per object.**
 *   An env parameter set for the vertex target is seen by every vertex
 *   program bound afterwards; a local parameter travels with its object.
 * - **A failed load changes nothing.** The string, the parse and the binding
 *   survive a glProgramStringARB that is refused; only the error position
 *   and the error string move, because those are the report of the failure.
 *
 * The generic vertex attributes are the second front of ARB_vertex_program:
 * sixteen current values any program reads through `vertex.attrib[n]`, and
 * sixteen client arrays that override them per vertex. The arrays are client
 * state and the current values are current state, and the attribute stacks
 * save them under those bits.
 */

import { unpackWord } from './arrays.js';
import { GL } from './constants.js';
import { PROGRAM_LIMITS, canonicalAttribName, parseProgram } from './arb-program.js';
import { createProgramObject } from './objects.js';
import { utf8, windows1252 } from '../../../system/text.js';

/** @param {string} text @param {number} offset @param {Uint8Array} bytes */
const appendProgram = (text, offset, bytes)=>text + windows1252.decode(bytes);

/** How many generic vertex attributes the specification's minimum requires. */
export const GENERIC_ATTRIBS = 16;

/** The program targets, and the program kind each one loads. */
/** @type {Map<number, 'vertex' | 'fragment'>} */
const TARGETS = new Map([
    [GL.VERTEX_PROGRAM_ARB, 'vertex'],
    [GL.FRAGMENT_PROGRAM_ARB, 'fragment'],
]);

/** @type {Set<number>} */
const ATTRIB_TYPES = new Set([
    GL.BYTE, GL.UNSIGNED_BYTE, GL.SHORT, GL.UNSIGNED_SHORT, GL.INT, GL.UNSIGNED_INT, GL.FLOAT,
    GL.DOUBLE, GL.INT_2_10_10_10_REV, GL.UNSIGNED_INT_2_10_10_10_REV, GL.FIXED, GL.HALF_FLOAT,
]);

/**
 * @typedef {Object} GenericAttribArray
 * @property {number} enabled
 * @property {number} size
 * @property {number} type
 * @property {number} normalised
 * @property {number} stride
 * @property {number} pointer
 * @property {number} buffer  the ARRAY_BUFFER bound when the pointer was set
 * @property {number} divisor  zero for an element a vertex, n for one every n instances
 * @property {number} [integer]  1 when glVertexAttribIPointer set it: read as integers
 * @property {number} [literalStride]  a binding point's stride (4.3, `context-attrib-binding.js`)
 */

/** @returns {GenericAttribArray} */
const createAttribArray = ()=>({
    enabled: 0, size: 4, type: GL.FLOAT, normalised: 0, stride: 0, pointer: 0, buffer: 0,
    divisor: 0, integer: 0,
});

/** The types glVertexAttribIPointer takes: the integers (OpenGL 3.0 section 2.8). */
/** @type {Set<number>} */
const INTEGER_ATTRIB_TYPES = new Set([
    GL.BYTE, GL.UNSIGNED_BYTE, GL.SHORT, GL.UNSIGNED_SHORT, GL.INT, GL.UNSIGNED_INT,
]);

/**
 * @param {any} context
 * @param {import('./kernel.js').ContextKernel} kernel
 */
export function installProgramCalls(context, kernel){
    const { enter, setError, record, setState, diverge } = kernel;

    /** @type {Map<number, number>} target -> the bound program's name */
    const bindings = new Map([[GL.VERTEX_PROGRAM_ARB, 0], [GL.FRAGMENT_PROGRAM_ARB, 0]]);
    /** @type {Map<number, Float32Array>} target -> the environment parameters */
    const env = new Map([
        [GL.VERTEX_PROGRAM_ARB, new Float32Array(PROGRAM_LIMITS.vertex.envParameters * 4)],
        [GL.FRAGMENT_PROGRAM_ARB, new Float32Array(PROGRAM_LIMITS.fragment.envParameters * 4)],
    ]);
    /**
     * target -> how many times its env file actually changed value. A
     * program sets its whole cast of env parameters before most draws
     * whether or not any of them moved -- this is what lets a reader tell
     * the two apart in one comparison instead of rereading every slot.
     * @type {Map<number, number>}
     */
    const envVersions = new Map([[GL.VERTEX_PROGRAM_ARB, 0], [GL.FRAGMENT_PROGRAM_ARB, 0]]);
    /** The default object of each target: what a binding of zero draws with. */
    /** @type {Map<number, import('./objects.js').ProgramObject>} */
    const defaults = new Map([
        [GL.VERTEX_PROGRAM_ARB,
            createProgramObject(0, GL.VERTEX_PROGRAM_ARB, PROGRAM_LIMITS.vertex.localParameters)],
        [GL.FRAGMENT_PROGRAM_ARB,
            createProgramObject(0, GL.FRAGMENT_PROGRAM_ARB,
                PROGRAM_LIMITS.fragment.localParameters)],
    ]);
    /** The error string the last glProgramStringARB left. */
    let errorString = '';

    /** @type {number[][]} the current generic vertex attributes */
    const attribValues = Array.from({ length: GENERIC_ATTRIBS }, ()=>[0, 0, 0, 1]);
    /** @type {GenericAttribArray[]} */
    const attribArrays = Array.from({ length: GENERIC_ATTRIBS }, createAttribArray);

    /**
     * The program object a target draws from: the bound one, or the target's
     * default when the binding is zero.
     *
     * @param {number} target
     * @returns {import('./objects.js').ProgramObject | undefined}
     */
    const boundProgram = target=>{
        const name = bindings.get(target) ?? 0;
        return name === 0
            ? defaults.get(target)
            : kernel.shareGroup().programs.objects.get(name) ?? defaults.get(target);
    };

    Object.assign(kernel.side, {
        programs: {
            bindings,
            boundProgram,
            env,
            attribValues,
            attribArrays,

            /** @param {number} target @returns {number} */
            envVersion(target){
                return envVersions.get(target) ?? 0;
            },

            /**
             * The generic attribute arrays a draw reads, as the named arrays
             * are read: enabled ones only, each under the canonical attribute
             * name its index aliases to.
             *
             * @returns {{ index: number, name: string, normalised: boolean,
             *             pointer: import('./arrays.js').ArrayPointer }[]}
             */
            genericArrays(){
                /** @type {{ index: number, name: string, normalised: boolean,
                 *           pointer: import('./arrays.js').ArrayPointer }[]} */
                const out = [];
                attribArrays.forEach((array, index)=>{
                    // An index the aliasing table gives a conventional array
                    // is that array: the draw reads it through the
                    // conventional name, last pointer write wins.
                    if (array.enabled === 0 || kernel.side.arrayAlias?.record(index))
                    {
                        return;
                    }
                    out.push({
                        index,
                        name: canonicalAttribName(index),
                        normalised: array.normalised !== 0,
                        pointer: {
                            size: array.size, type: array.type, stride: array.stride,
                            pointer: array.pointer, buffer: array.buffer, divisor: array.divisor,
                            literalStride: array.literalStride,
                        },
                    });
                });
                return out;
            },
        },
        programErrorString: ()=>errorString,

        /** @param {number} mask @returns {any} */
        saveServerPrograms(mask){
            return {
                values: (mask & GL.CURRENT_BIT) !== 0
                    ? attribValues.map(value=>[...value])
                    : null,
                bindings: (mask & GL.TRANSFORM_BIT) !== 0 ? new Map(bindings) : null,
            };
        },

        /** @param {any} saved */
        restoreServerPrograms(saved){
            if (saved.values)
            {
                saved.values.forEach((/** @type {number[]} */ value, /** @type {number} */ i)=>{
                    attribValues[i] = value;
                });
            }
            if (saved.bindings)
            {
                for (const [target, name] of saved.bindings)
                {
                    bindings.set(target, name);
                }
            }
        },

        /** @param {number} mask @returns {any} */
        saveClientPrograms(mask){
            return (mask & GL.CLIENT_VERTEX_ARRAY_BIT) === 0
                ? null
                : { arrays: attribArrays.map(array=>({ ...array })),
                    binding: kernel.side.attribBinding?.save() ?? null };
        },

        /** @param {any} saved */
        restoreClientPrograms(saved){
            if (!saved)
            {
                return;
            }
            /** @type {GenericAttribArray[]} */ (saved.arrays).forEach((array, i)=>{
                Object.assign(attribArrays[i], array);
            });
            // After the arrays: the model writes the records it is the source of.
            if (saved.binding)
            {
                kernel.side.attribBinding?.restore(saved.binding);
            }
        },
    });

    /**
     * A parameter setter's shared half: the target and index a four-float
     * write is refused at.
     *
     * @param {string} call
     * @param {any[]} args  the full argument list, which is what a display
     *        list replays
     * @param {number} index
     * @param {Float32Array | undefined} file
     * @returns {boolean}
     */
    const checkIndex = (call, args, index, file)=>{
        if (!enter(call, args))
        {
            return false;
        }
        if (!file)
        {
            setError(GL.INVALID_ENUM);
            return false;
        }
        if (!(index >= 0) || index * 4 >= file.length)
        {
            setError(GL.INVALID_VALUE);
            return false;
        }
        return true;
    };

    /**
     * @param {string} call
     * @param {any[]} args
     * @param {number} index
     * @returns {boolean}
     */
    const checkAttrib = (call, args, index)=>{
        if (!enter(call, args))
        {
            return false;
        }
        if (!(index >= 0) || index >= GENERIC_ATTRIBS)
        {
            setError(GL.INVALID_VALUE);
            return false;
        }
        return true;
    };

    Object.assign(context, {
        // --- the program objects ---

        /** @param {number} count @returns {number[]} */
        glGenProgramsARB(count){
            if (!enter('glGenProgramsARB', [count]))
            {
                return [];
            }
            if (count < 0)
            {
                setError(GL.INVALID_VALUE);
                return [];
            }
            return kernel.shareGroup().programs.reserve(count);
        },

        /** @param {number[]} names */
        glDeleteProgramsARB(names){
            if (!enter('glDeleteProgramsARB', [names]))
            {
                return;
            }
            const group = kernel.shareGroup();
            for (const name of names)
            {
                if (name === 0)
                {
                    continue;
                }
                group.programs.remove(name);
                for (const [target, bound] of bindings)
                {
                    if (bound === name)
                    {
                        bindings.set(target, 0);
                    }
                }
            }
        },

        /** @param {number} name @returns {number} */
        glIsProgramARB(name){
            if (!enter('glIsProgramARB', [name]))
            {
                return GL.FALSE;
            }
            return kernel.shareGroup().programs.objects.has(name) ? GL.TRUE : GL.FALSE;
        },

        /** @param {number} target @param {number} name */
        glBindProgramARB(target, name){
            if (!enter('glBindProgramARB', [target, name]))
            {
                return;
            }
            const kind = TARGETS.get(target);
            if (!kind)
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            const group = kernel.shareGroup();
            const existing = name === 0 ? undefined : group.programs.objects.get(name);
            if (existing && existing.target !== 0 && existing.target !== target)
            {
                setError(GL.INVALID_OPERATION);
                return;
            }
            if (name !== 0 && !existing)
            {
                group.programs.define(name,
                    createProgramObject(name, target, PROGRAM_LIMITS[kind].localParameters));
                group.used = true;
            }
            bindings.set(target, name);
        },

        /**
         * @param {number} target
         * @param {number} format
         * @param {number} length
         * @param {number} address
         */
        glProgramStringARB(target, format, length, address){
            if (!enter('glProgramStringARB', [target, format, length, address]))
            {
                return;
            }
            const kind = TARGETS.get(target);
            if (!kind)
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            if (format !== GL.PROGRAM_FORMAT_ASCII_ARB)
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            if (length < 0)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            const memory = kernel.memory();
            if (!memory)
            {
                kernel.diverge('glProgramStringARB was called with no way to read the program'
                    + ' text, and the program was not loaded');
                setError(GL.INVALID_OPERATION);
                return;
            }
            // Decoded one byte per character so that the error position the
            // parser reports is the byte offset the query promises.
            const text = memory.guest.foldBytes(address, length, appendProgram, '');
            const parsed = parseProgram(text);
            if (!('error' in parsed) && parsed.kind !== kind)
            {
                errorString = `the program is a ${parsed.kind} program and the target takes`
                    + ` ${kind} programs`;
                setState(GL.PROGRAM_ERROR_POSITION_ARB, [0]);
                setError(GL.INVALID_OPERATION);
                return;
            }
            if ('error' in parsed)
            {
                errorString = parsed.error.message;
                setState(GL.PROGRAM_ERROR_POSITION_ARB,
                    [Math.min(parsed.error.position, length)]);
                setError(GL.INVALID_OPERATION);
                return;
            }
            const program = boundProgram(target);
            if (!program)
            {
                return;
            }
            errorString = '';
            setState(GL.PROGRAM_ERROR_POSITION_ARB, [-1]);
            program.text = text;
            program.parsed = parsed;
            program.format = format;
            program.version++;
        },

        // --- the parameters ---

        /**
         * @param {number} target
         * @param {number} index
         * @param {readonly number[]} values
         */
        glProgramEnvParameter4fARB(target, index, values){
            if (checkIndex('glProgramEnvParameter4fARB', [target, index, values], index,
                env.get(target)))
            {
                // `values` is already exactly four wide, whether it came from
                // the four immediate words or the reused vector scratch: the
                // set below is the copy out of it the scratch's reuse relies on.
                const file = /** @type {Float32Array} */ (env.get(target));
                const at = index * 4;
                // A program sets its whole parameter file before most draws
                // whether or not a light's own values moved since the last
                // one; the version below is what tells the uniform cache in
                // gpu.js the two apart, so it must move only on an actual
                // change, never on a call that repeats what is already there.
                if (file[at] !== values[0] || file[at + 1] !== values[1]
                    || file[at + 2] !== values[2] || file[at + 3] !== values[3])
                {
                    file.set(values, at);
                    envVersions.set(target, (envVersions.get(target) ?? 0) + 1);
                }
            }
        },

        /**
         * @param {number} target
         * @param {number} index
         * @param {readonly number[]} values
         */
        glProgramLocalParameter4fARB(target, index, values){
            const program = TARGETS.has(target) ? boundProgram(target) : undefined;
            if (checkIndex('glProgramLocalParameter4fARB', [target, index, values], index,
                program?.local))
            {
                // `values` is already exactly four wide; see the env
                // parameter setter above for why the copy is no longer sliced.
                const object = /** @type {import('./objects.js').ProgramObject} */ (program);
                const at = index * 4;
                if (object.local[at] !== values[0] || object.local[at + 1] !== values[1]
                    || object.local[at + 2] !== values[2] || object.local[at + 3] !== values[3])
                {
                    object.local.set(values, at);
                    object.localVersion++;
                }
            }
        },

        /**
         * @param {number} target
         * @param {number} index
         * @returns {number[] | null}
         */
        glGetProgramEnvParameterfvARB(target, index){
            if (!enter('glGetProgramEnvParameterfvARB', [target, index]))
            {
                return null;
            }
            const file = env.get(target);
            if (!file)
            {
                setError(GL.INVALID_ENUM);
                return null;
            }
            if (!(index >= 0) || index * 4 >= file.length)
            {
                setError(GL.INVALID_VALUE);
                return null;
            }
            return [...file.subarray(index * 4, index * 4 + 4)];
        },

        /**
         * @param {number} target
         * @param {number} index
         * @returns {number[] | null}
         */
        glGetProgramLocalParameterfvARB(target, index){
            if (!enter('glGetProgramLocalParameterfvARB', [target, index]))
            {
                return null;
            }
            const program = TARGETS.has(target) ? boundProgram(target) : null;
            if (!program)
            {
                setError(GL.INVALID_ENUM);
                return null;
            }
            if (!(index >= 0) || index * 4 >= program.local.length)
            {
                setError(GL.INVALID_VALUE);
                return null;
            }
            return [...program.local.subarray(index * 4, index * 4 + 4)];
        },

        /**
         * @param {number} target
         * @param {number} pname
         * @returns {number[] | null}
         */
        glGetProgramivARB(target, pname){
            if (!enter('glGetProgramivARB', [target, pname]))
            {
                return null;
            }
            const kind = TARGETS.get(target);
            if (!kind)
            {
                setError(GL.INVALID_ENUM);
                return null;
            }
            const program = boundProgram(target);
            const counts = program?.parsed?.counts;
            const vertexLimits = PROGRAM_LIMITS.vertex;
            const fragmentLimits = PROGRAM_LIMITS.fragment;
            const limits = kind === 'vertex' ? vertexLimits : fragmentLimits;
            const zero = [0];
            switch (pname)
            {
                case GL.PROGRAM_LENGTH_ARB:
                    return [program?.text.length ?? 0];
                case GL.PROGRAM_FORMAT_ARB:
                    return [program?.format ?? 0];
                case GL.PROGRAM_BINDING_ARB:
                    return [bindings.get(target) ?? 0];
                case GL.PROGRAM_INSTRUCTIONS_ARB:
                case GL.PROGRAM_NATIVE_INSTRUCTIONS_ARB:
                    return counts ? [counts.instructions] : zero;
                case GL.MAX_PROGRAM_INSTRUCTIONS_ARB:
                    return [limits.instructions];
                case GL.MAX_PROGRAM_NATIVE_INSTRUCTIONS_ARB:
                    return [limits.nativeInstructions];
                case GL.PROGRAM_TEMPORARIES_ARB:
                case GL.PROGRAM_NATIVE_TEMPORARIES_ARB:
                    return counts ? [counts.temporaries] : zero;
                case GL.MAX_PROGRAM_TEMPORARIES_ARB:
                    return [limits.temporaries];
                case GL.MAX_PROGRAM_NATIVE_TEMPORARIES_ARB:
                    return [limits.nativeTemporaries];
                case GL.PROGRAM_PARAMETERS_ARB:
                case GL.PROGRAM_NATIVE_PARAMETERS_ARB:
                    return counts ? [counts.parameters] : zero;
                case GL.MAX_PROGRAM_PARAMETERS_ARB:
                    return [limits.parameters];
                case GL.MAX_PROGRAM_NATIVE_PARAMETERS_ARB:
                    return [limits.nativeParameters];
                case GL.PROGRAM_ATTRIBS_ARB:
                case GL.PROGRAM_NATIVE_ATTRIBS_ARB:
                    return counts ? [counts.attribs] : zero;
                case GL.MAX_PROGRAM_ATTRIBS_ARB:
                    return [limits.attribs];
                case GL.MAX_PROGRAM_NATIVE_ATTRIBS_ARB:
                    return [limits.nativeAttribs];
                case GL.PROGRAM_ADDRESS_REGISTERS_ARB:
                case GL.PROGRAM_NATIVE_ADDRESS_REGISTERS_ARB:
                    return counts ? [counts.addressRegisters] : zero;
                case GL.MAX_PROGRAM_ADDRESS_REGISTERS_ARB:
                    return [kind === 'vertex' ? vertexLimits.addressRegisters : 0];
                case GL.MAX_PROGRAM_NATIVE_ADDRESS_REGISTERS_ARB:
                    return [kind === 'vertex' ? vertexLimits.nativeAddressRegisters : 0];
                case GL.PROGRAM_ALU_INSTRUCTIONS_ARB:
                case GL.PROGRAM_NATIVE_ALU_INSTRUCTIONS_ARB:
                    return counts ? [counts.alu] : zero;
                case GL.MAX_PROGRAM_ALU_INSTRUCTIONS_ARB:
                    return [fragmentLimits.aluInstructions];
                case GL.MAX_PROGRAM_NATIVE_ALU_INSTRUCTIONS_ARB:
                    return [fragmentLimits.nativeAluInstructions];
                case GL.PROGRAM_TEX_INSTRUCTIONS_ARB:
                case GL.PROGRAM_NATIVE_TEX_INSTRUCTIONS_ARB:
                    return counts ? [counts.tex] : zero;
                case GL.MAX_PROGRAM_TEX_INSTRUCTIONS_ARB:
                    return [fragmentLimits.texInstructions];
                case GL.MAX_PROGRAM_NATIVE_TEX_INSTRUCTIONS_ARB:
                    return [fragmentLimits.nativeTexInstructions];
                case GL.PROGRAM_TEX_INDIRECTIONS_ARB:
                case GL.PROGRAM_NATIVE_TEX_INDIRECTIONS_ARB:
                    return counts ? [counts.tex] : zero;
                case GL.MAX_PROGRAM_TEX_INDIRECTIONS_ARB:
                    return [fragmentLimits.texIndirections];
                case GL.MAX_PROGRAM_NATIVE_TEX_INDIRECTIONS_ARB:
                    return [fragmentLimits.nativeTexIndirections];
                case GL.MAX_PROGRAM_LOCAL_PARAMETERS_ARB:
                    return [limits.localParameters];
                case GL.MAX_PROGRAM_ENV_PARAMETERS_ARB:
                    return [limits.envParameters];
                case GL.PROGRAM_UNDER_NATIVE_LIMITS_ARB:
                    // A program that loaded is within the native limits by
                    // construction: the parser refuses one that is not.
                    return [1];
                default:
                    setError(GL.INVALID_ENUM);
                    return null;
            }
        },

        /**
         * @param {number} target
         * @param {number} pname
         * @returns {Uint8Array | null} the program string, for the caller to write out
         */
        glGetProgramStringARB(target, pname){
            if (!enter('glGetProgramStringARB', [target, pname]))
            {
                return null;
            }
            if (!TARGETS.has(target))
            {
                setError(GL.INVALID_ENUM);
                return null;
            }
            if (pname !== GL.PROGRAM_STRING_ARB)
            {
                setError(GL.INVALID_ENUM);
                return null;
            }
            return utf8.encode(boundProgram(target)?.text ?? '');
        },

        // --- the generic vertex attributes ---

        /**
         * @param {number} index
         * @param {number} x @param {number} y @param {number} z @param {number} w
         */
        glVertexAttrib4fARB(index, x, y, z, w){
            if (checkAttrib('glVertexAttrib4fARB', [index, x, y, z, w], index))
            {
                attribValues[index] = [x, y, z, w];
            }
        },

        /**
         * @param {number} index
         * @param {number} size
         * @param {number} type
         * @param {number} normalised
         * @param {number} stride
         * @param {number} pointer
         */
        glVertexAttribPointerARB(index, size, type, normalised, stride, pointer){
            if (!enter('glVertexAttribPointerARB',
                [index, size, type, normalised, stride, pointer]))
            {
                return;
            }
            if (!(index >= 0) || index >= GENERIC_ATTRIBS || size < 1 || size > 4 || stride < 0)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            if (!ATTRIB_TYPES.has(type))
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            // A packed word holds four components (3.3), all of which the array takes.
            if ((type === GL.INT_2_10_10_10_REV || type === GL.UNSIGNED_INT_2_10_10_10_REV)
                && size !== 4)
            {
                setError(GL.INVALID_OPERATION);
                return;
            }
            // An aliased index is the conventional array: the generic write
            // is another way of writing the same pointer record.
            const array = /**
             * @type {import('./arrays.js').ArrayPointer | GenericAttribArray}
             */ (kernel.side.arrayAlias?.record(index) ?? attribArrays[index]);
            array.size = size;
            array.type = type;
            array.normalised = normalised ? 1 : 0;
            array.stride = stride;
            array.pointer = pointer;
            array.buffer = record(GL.ARRAY_BUFFER_BINDING).values[0];
            array.integer = 0;
            kernel.side.attribBinding?.fromPointer(index);
        },

        /**
         * glVertexAttribIPointer (OpenGL 3.0): an array of integers a shader's
         * integer input reads as they are.
         *
         * @param {number} index @param {number} size @param {number} type
         * @param {number} stride @param {number} pointer
         */
        glVertexAttribIPointer(index, size, type, stride, pointer){
            if (!enter('glVertexAttribIPointer', [index, size, type, stride, pointer]))
            {
                return;
            }
            if (!(index >= 0) || index >= GENERIC_ATTRIBS || size < 1 || size > 4 || stride < 0)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            if (!INTEGER_ATTRIB_TYPES.has(type))
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            const array = /**
             * @type {import('./arrays.js').ArrayPointer | GenericAttribArray}
             */ (kernel.side.arrayAlias?.record(index) ?? attribArrays[index]);
            array.size = size;
            array.type = type;
            array.normalised = 0;
            array.stride = stride;
            array.pointer = pointer;
            array.buffer = record(GL.ARRAY_BUFFER_BINDING).values[0];
            array.integer = 1;
            kernel.side.attribBinding?.fromPointer(index);
        },

        /**
         * glVertexAttribLPointer (4.1): an array of doubles a shader's double
         * input reads, carried at single precision as the shader carries a
         * double (decision A178).
         *
         * @param {number} index @param {number} size @param {number} type
         * @param {number} stride @param {number} pointer
         */
        glVertexAttribLPointer(index, size, type, stride, pointer){
            if (!enter('glVertexAttribLPointer', [index, size, type, stride, pointer]))
            {
                return;
            }
            if (!(index >= 0) || index >= GENERIC_ATTRIBS || size < 1 || size > 4 || stride < 0)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            if (type !== GL.DOUBLE)
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            diverge('a 64-bit vertex attribute (glVertexAttribLPointer) is read at single'
                + ' precision');
            const array = /**
             * @type {import('./arrays.js').ArrayPointer | GenericAttribArray}
             */ (kernel.side.arrayAlias?.record(index) ?? attribArrays[index]);
            array.size = size;
            array.type = type;
            array.normalised = 0;
            array.stride = stride;
            array.pointer = pointer;
            array.buffer = record(GL.ARRAY_BUFFER_BINDING).values[0];
            array.integer = 0;
            kernel.side.attribBinding?.fromPointer(index);
        },

        /**
         * glVertexAttribI4i and glVertexAttribI4ui, and every shorter and
         * vector form, which `exports-later.js` widens to four with (0, 0, 1):
         * a current value an integer input reads as it was given.
         *
         * @param {number} index @param {'int' | 'uint'} kind
         * @param {number} x @param {number} y @param {number} z @param {number} w
         */
        vertexAttribI(index, kind, x, y, z, w){
            if (checkAttrib('vertexAttribI', [index, kind, x, y, z, w], index))
            {
                attribValues[index] = kind === 'uint' ? [x >>> 0, y >>> 0, z >>> 0, w >>> 0]
                    : [x | 0, y | 0, z | 0, w | 0];
            }
        },

        /**
         * The packed attribute forms (3.3, GL_ARB_vertex_type_2_10_10_10_rev):
         * glVertexAttribP*, glVertexP*, glTexCoordP*, glMultiTexCoordP*,
         * glNormalP3ui, glColorP* and glSecondaryColorP3ui. The word's first
         * `count` components are what the unpacked form takes; the rest are
         * (0, 0, 1) for an attribute or vertex and its texture coordinates.
         *
         * @param {'attrib' | 'vertex' | 'texCoord' | 'normal' | 'color' | 'secondary'} kind
         * @param {number} index  the generic attribute, or the texture unit's enum
         * @param {number} type @param {boolean} normalised
         * @param {number} count @param {number} word
         */
        packedAttribute(kind, index, type, normalised, count, word){
            if (type !== GL.INT_2_10_10_10_REV && type !== GL.UNSIGNED_INT_2_10_10_10_REV)
            {
                // The error is the context's own, as the unpacked call's would be.
                if (enter('packedAttribute', [kind, index, type, normalised, count, word]))
                {
                    setError(GL.INVALID_ENUM);
                }
                return;
            }
            const all = unpackWord(word >>> 0, type, normalised);
            const [x, y, z, w] = [0, 1, 2, 3].map(k=>(k < count ? all[k] : k === 3 ? 1 : 0));
            switch (kind)
            {
                case 'attrib': context.glVertexAttrib4fARB(index, x, y, z, w); break;
                case 'vertex': context.glVertex4f(x, y, z, w); break;
                case 'texCoord': context.glMultiTexCoord4fARB(index, x, y, z, w); break;
                case 'normal': context.glNormal3f(x, y, z); break;
                case 'color': context.glColor4f(x, y, z, w); break;
                default: context.glSecondaryColor3fEXT(x, y, z);
            }
        },

        /**
         * glGetVertexAttribIiv and glGetVertexAttribIuiv: what the float form
         * answers, the current value as the integers it holds.
         *
         * @param {number} index @param {number} pname @param {'int' | 'uint'} kind
         * @returns {number[] | null}
         */
        getVertexAttribI(index, pname, kind){
            const values = context.glGetVertexAttribfvARB(index, pname);
            return values && pname === GL.CURRENT_VERTEX_ATTRIB_ARB
                ? values.map((/** @type {number} */ v)=>(kind === 'uint' ? v >>> 0 : v | 0))
                : values;
        },

        /**
         * glVertexAttribDivisor (OpenGL 3.3, GL_ARB_instanced_arrays): how
         * many instances read each element of a generic array; zero reads one
         * a vertex. An aliased index divides its conventional array.
         *
         * @param {number} index @param {number} divisor
         */
        glVertexAttribDivisor(index, divisor){
            if (!enter('glVertexAttribDivisor', [index, divisor]))
            {
                return;
            }
            if (!(index >= 0) || index >= GENERIC_ATTRIBS)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            const array = /**
             * @type {import('./arrays.js').ArrayPointer | GenericAttribArray}
             */ (kernel.side.arrayAlias?.record(index) ?? attribArrays[index]);
            array.divisor = divisor >>> 0;
            kernel.side.attribBinding?.divisor(index, divisor >>> 0);
        },

        /** @param {number} index */
        glEnableVertexAttribArrayARB(index){
            setAttribEnable('glEnableVertexAttribArrayARB', index, 1);
        },

        /** @param {number} index */
        glDisableVertexAttribArrayARB(index){
            setAttribEnable('glDisableVertexAttribArrayARB', index, 0);
        },

        /**
         * @param {number} index
         * @param {number} pname
         * @returns {number[] | null}
         */
        glGetVertexAttribfvARB(index, pname){
            if (!enter('glGetVertexAttribfvARB', [index, pname]))
            {
                return null;
            }
            if (!(index >= 0) || index >= GENERIC_ATTRIBS)
            {
                setError(GL.INVALID_VALUE);
                return null;
            }
            const alias = kernel.side.arrayAlias?.record(index) ?? null;
            const array = /**
             * @type {import('./arrays.js').ArrayPointer | GenericAttribArray}
             */ (alias ?? attribArrays[index]);
            switch (pname)
            {
                case GL.VERTEX_ATTRIB_ARRAY_ENABLED_ARB:
                    return [alias
                        ? kernel.side.arrayAlias.enabled(index)
                        : attribArrays[index].enabled];
                case GL.VERTEX_ATTRIB_ARRAY_SIZE_ARB:
                    return [array.size];
                case GL.VERTEX_ATTRIB_ARRAY_STRIDE_ARB:
                    return [array.stride];
                case GL.VERTEX_ATTRIB_ARRAY_TYPE_ARB:
                    return [array.type];
                case GL.VERTEX_ATTRIB_ARRAY_NORMALIZED_ARB:
                    return [array.normalised ?? 0];
                case GL.VERTEX_ATTRIB_ARRAY_DIVISOR:
                    return [array.divisor ?? 0];
                case GL.VERTEX_ATTRIB_ARRAY_INTEGER:
                    return [array.integer ?? 0];
                case GL.VERTEX_ATTRIB_ARRAY_LONG:
                    return [kernel.side.attribBinding?.placeOf(index).long ?? 0];
                case GL.VERTEX_ATTRIB_BINDING:
                    return [kernel.side.attribBinding?.placeOf(index).binding ?? index];
                case GL.VERTEX_ATTRIB_RELATIVE_OFFSET:
                    return [kernel.side.attribBinding?.placeOf(index).relative ?? 0];
                case GL.CURRENT_VERTEX_ATTRIB_ARB:
                    return [...attribValues[index]];
                default:
                    setError(GL.INVALID_ENUM);
                    return null;
            }
        },

        /**
         * @param {number} index
         * @param {number} pname
         * @returns {number[] | null} the pointer, as an address
         */
        glGetVertexAttribPointervARB(index, pname){
            if (!enter('glGetVertexAttribPointervARB', [index, pname]))
            {
                return null;
            }
            if (!(index >= 0) || index >= GENERIC_ATTRIBS)
            {
                setError(GL.INVALID_VALUE);
                return null;
            }
            if (pname !== GL.VERTEX_ATTRIB_ARRAY_POINTER_ARB)
            {
                setError(GL.INVALID_ENUM);
                return null;
            }
            const array = /**
             * @type {import('./arrays.js').ArrayPointer | GenericAttribArray}
             */ (kernel.side.arrayAlias?.record(index) ?? attribArrays[index]);
            return [array.pointer];
        },
    });

    /**
     * @param {string} call
     * @param {number} index
     * @param {number} value
     */
    function setAttribEnable(call, index, value){
        if (!enter(call, [index]))
        {
            return;
        }
        if (!(index >= 0) || index >= GENERIC_ATTRIBS)
        {
            setError(GL.INVALID_VALUE);
            return;
        }
        if (kernel.side.arrayAlias?.record(index))
        {
            kernel.side.arrayAlias.setEnable(index, value);
            return;
        }
        attribArrays[index].enabled = value;
    }
}
