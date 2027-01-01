/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Lights, materials, fog and the user clip planes: the state the vertex
 * stage reads that is not a matrix.
 *
 * A light's position and a clip plane's equation are transformed into eye
 * space at the call, by the modelview matrix current then, and that is what
 * is stored and what glGet answers with. It is the single most surprising
 * rule in this part of the API and the most often relied on.
 */

import { GL } from './constants.js';
import { createLight, createMaterial } from './lighting.js';
import { transform } from './matrix.js';
import { inverseTransposeOf } from './context-textures.js';

const LIGHTS = 8;
const CLIP_PLANES = 6;

/** @type {Set<number>} */
const FOG_MODES = new Set([GL.LINEAR, GL.EXP, GL.EXP2]);

/** Four values into a list there is: a program lights its frame anew. @param {number[]} into
 * @param {ArrayLike<number>} values */
const intoFour = (into, values)=>{
    into[0] = values[0];
    into[1] = values[1];
    into[2] = values[2];
    into[3] = values[3];
};

/** A plane as glClipPlane was given it, filled again by each. */
const EQUATION = new Float64Array(4);
/** @param {number} value */
const unit = value=>Math.min(1, Math.max(0, value));

/** A light or a material with lists of its own. @template {object} T @param {T} one @returns {T} */
const ownCopy = one=>/** @type {T} */ (Object.fromEntries(Object.entries(one)
    .map(([name, value])=>[name, Array.isArray(value) ? [...value] : value])));

/**
 * How many values each vector-only parameter takes. A scalar form passes one
 * value, and GL refuses such a parameter from it with GL_INVALID_ENUM.
 *
 * @type {Map<number, number>}
 */
const LIGHT_VECTORS = new Map([
    [GL.AMBIENT, 4], [GL.DIFFUSE, 4], [GL.SPECULAR, 4], [GL.POSITION, 4], [GL.SPOT_DIRECTION, 3],
]);
/** @type {Map<number, number>} */
const MATERIAL_VECTORS = new Map([
    [GL.AMBIENT, 4], [GL.DIFFUSE, 4], [GL.SPECULAR, 4], [GL.EMISSION, 4],
    [GL.AMBIENT_AND_DIFFUSE, 4], [GL.COLOR_INDEXES, 3],
]);

/**
 * @param {Map<number, number>} sizes
 * @param {number} parameter
 * @param {ArrayLike<number>} values
 * @returns {boolean}
 */
const tooShort = (sizes, parameter, values)=>values.length < (sizes.get(parameter) ?? 1);

/**
 * @param {any} context
 * @param {import('./kernel.js').ContextKernel} kernel
 */
export function installLightingCalls(context, kernel){
    const { enter, setError, record, scalar, setValue } = kernel;

    const lights = Array.from({ length: LIGHTS }, (unused, index)=>createLight(index));
    const materials = { front: createMaterial(), back: createMaterial() };
    /** @type {number[][]} eye-space plane equations */
    const clipPlanes = Array.from({ length: CLIP_PLANES }, ()=>[0, 0, 0, 0]);

    Object.assign(kernel.side, {
        lights,
        materials,
        clipPlanes,

        // A setter writes a light's, a material's or a plane's list in place, so a snapshot
        // has lists of its own, and is put back once.
        /** @param {number} mask @returns {any} */
        saveServerLighting(mask){
            const lit = mask & GL.LIGHTING_BIT;
            return {
                lights: lit ? lights.map(ownCopy) : null,
                materials: lit ? { front: ownCopy(materials.front), back: ownCopy(materials.back) }
                    : null,
                clipPlanes: mask & GL.TRANSFORM_BIT ? clipPlanes.map(plane=>[...plane]) : null,
            };
        },

        /** @param {any} saved */
        restoreServerLighting(saved){
            if (saved.lights)
            {
                saved.lights.forEach((/** @type {any} */ light, /** @type {number} */ i)=>{
                    Object.assign(lights[i], light);
                });
                Object.assign(materials.front, saved.materials.front);
                Object.assign(materials.back, saved.materials.back);
            }
            if (saved.clipPlanes)
            {
                clipPlanes.splice(0, CLIP_PLANES, ...saved.clipPlanes);
            }
        },
    });

    /**
     * @param {string} name
     * @param {number} light
     * @param {number} parameter
     * @param {number[]} values
     */
    function setLight(name, light, parameter, values){
        if (!enter(name, light, parameter, values))
        {
            return;
        }
        const index = light - GL.LIGHT0;
        if (index < 0 || index >= LIGHTS)
        {
            setError(GL.INVALID_ENUM);
            return;
        }
        if (tooShort(LIGHT_VECTORS, parameter, values))
        {
            setError(GL.INVALID_ENUM);
            return;
        }
        const target = lights[index];
        switch (parameter)
        {
            case GL.AMBIENT:
                intoFour(target.ambient, values);
                return;
            case GL.DIFFUSE:
                intoFour(target.diffuse, values);
                return;
            case GL.SPECULAR:
                intoFour(target.specular, values);
                return;
            case GL.POSITION:
                transform(kernel.matrices.modelview.current, values, target.position);
                return;
            case GL.SPOT_DIRECTION:
            {
                const m = kernel.matrices.modelview.current;
                const x = values[0];
                const y = values[1];
                const z = values[2];
                const to = target.spotDirection;
                // A direction goes through the upper 3x3 only: it has no
                // position to translate.
                to[0] = m[0] * x + m[4] * y + m[8] * z;
                to[1] = m[1] * x + m[5] * y + m[9] * z;
                to[2] = m[2] * x + m[6] * y + m[10] * z;
                return;
            }
            case GL.SPOT_EXPONENT:
                if (values[0] < 0 || values[0] > 128)
                {
                    setError(GL.INVALID_VALUE);
                    return;
                }
                target.spotExponent = values[0];
                return;
            case GL.SPOT_CUTOFF:
                if (values[0] !== 180 && (values[0] < 0 || values[0] > 90))
                {
                    setError(GL.INVALID_VALUE);
                    return;
                }
                target.spotCutoff = values[0];
                return;
            case GL.CONSTANT_ATTENUATION:
            case GL.LINEAR_ATTENUATION:
            case GL.QUADRATIC_ATTENUATION:
                if (values[0] < 0)
                {
                    setError(GL.INVALID_VALUE);
                    return;
                }
                // Each by its name: a field named by a value is a number made for each.
                if (parameter === GL.CONSTANT_ATTENUATION)
                {
                    target.constantAttenuation = values[0];
                }
                else if (parameter === GL.LINEAR_ATTENUATION)
                {
                    target.linearAttenuation = values[0];
                }
                else
                {
                    target.quadraticAttenuation = values[0];
                }
                return;
            default:
                setError(GL.INVALID_ENUM);
        }
    }

    /**
     * @param {string} name
     * @param {number} face
     * @param {number} parameter
     * @param {number[]} values
     */
    function setMaterial(name, face, parameter, values){
        if (!enter(name, face, parameter, values))
        {
            return;
        }
        if (face !== GL.FRONT && face !== GL.BACK && face !== GL.FRONT_AND_BACK)
        {
            setError(GL.INVALID_ENUM);
            return;
        }
        if (tooShort(MATERIAL_VECTORS, parameter, values))
        {
            setError(GL.INVALID_ENUM);
            return;
        }
        // An error is of both faces or of neither, and is raised once.
        if (face === GL.BACK || setFace(materials.front, parameter, values))
        {
            face !== GL.FRONT && setFace(materials.back, parameter, values);
        }
    }

    /**
     * @param {import('./lighting.js').Material} material @param {number} parameter
     * @param {ArrayLike<number>} values @returns {boolean} whether it was no error
     */
    function setFace(material, parameter, values){
        switch (parameter)
        {
            case GL.AMBIENT:
                intoFour(material.ambient, values);
                break;
            case GL.DIFFUSE:
                intoFour(material.diffuse, values);
                break;
            case GL.AMBIENT_AND_DIFFUSE:
                intoFour(material.ambient, values);
                intoFour(material.diffuse, values);
                break;
            case GL.SPECULAR:
                intoFour(material.specular, values);
                break;
            case GL.EMISSION:
                intoFour(material.emission, values);
                break;
            case GL.SHININESS:
                if (values[0] < 0 || values[0] > 128)
                {
                    setError(GL.INVALID_VALUE);
                    return false;
                }
                material.shininess = values[0];
                break;
            case GL.COLOR_INDEXES:
                break;
            default:
                setError(GL.INVALID_ENUM);
                return false;
        }
        return true;
    }

    /**
     * @param {string} name
     * @param {number} parameter
     * @param {number[]} values
     */
    function setFog(name, parameter, values){
        if (!enter(name, parameter, values))
        {
            return;
        }
        const value = values[0];
        switch (parameter)
        {
            case GL.FOG_MODE:
                if (!FOG_MODES.has(value))
                {
                    setError(GL.INVALID_ENUM);
                    return;
                }
                setValue(GL.FOG_MODE, value);
                return;
            case GL.FOG_DENSITY:
                if (value < 0)
                {
                    setError(GL.INVALID_VALUE);
                    return;
                }
                setValue(GL.FOG_DENSITY, value);
                return;
            case GL.FOG_START:
            case GL.FOG_END:
            case GL.FOG_INDEX:
                setValue(parameter, value);
                return;
            case GL.FOG_COLOR:
                if (values.length < 4)
                {
                    setError(GL.INVALID_ENUM);
                    return;
                }
                kernel.setNumbers(GL.FOG_COLOR, 4, unit(values[0]), unit(values[1]),
                    unit(values[2]), unit(values[3]));
                return;
            case GL.FOG_COORDINATE_SOURCE:
                if (value !== GL.FOG_COORDINATE && value !== GL.FRAGMENT_DEPTH)
                {
                    setError(GL.INVALID_ENUM);
                    return;
                }
                setValue(GL.FOG_COORDINATE_SOURCE, value);
                return;
            default:
                setError(GL.INVALID_ENUM);
        }
    }

    Object.assign(context, {
        /** @param {number} light @param {number} parameter @param {number} value */
        glLightf(light, parameter, value){
            setLight('glLightfv', light, parameter, scalar(value));
        },

        /** @param {number} light @param {number} parameter @param {number[]} values */
        glLightfv(light, parameter, values){
            setLight('glLightfv', light, parameter, values);
        },

        /**
         * @param {number} light
         * @param {number} parameter
         * @returns {number[] | null}
         */
        glGetLightfv(light, parameter){
            if (!enter('glGetLightfv', light, parameter))
            {
                return null;
            }
            const index = light - GL.LIGHT0;
            if (index < 0 || index >= LIGHTS)
            {
                setError(GL.INVALID_ENUM);
                return null;
            }
            const source = lights[index];
            /** @type {Record<number, number[]>} */
            const answers = {
                [GL.AMBIENT]: source.ambient,
                [GL.DIFFUSE]: source.diffuse,
                [GL.SPECULAR]: source.specular,
                [GL.POSITION]: source.position,
                [GL.SPOT_DIRECTION]: source.spotDirection,
                [GL.SPOT_EXPONENT]: [source.spotExponent],
                [GL.SPOT_CUTOFF]: [source.spotCutoff],
                [GL.CONSTANT_ATTENUATION]: [source.constantAttenuation],
                [GL.LINEAR_ATTENUATION]: [source.linearAttenuation],
                [GL.QUADRATIC_ATTENUATION]: [source.quadraticAttenuation],
            };
            const answer = answers[parameter];
            if (!answer)
            {
                setError(GL.INVALID_ENUM);
                return null;
            }
            return [...answer];
        },

        /** @param {number} parameter @param {number} value */
        glLightModelf(parameter, value){
            context.glLightModelfv(parameter, scalar(value));
        },

        /** @param {number} parameter @param {number[]} values */
        glLightModelfv(parameter, values){
            if (!enter('glLightModelfv', parameter, values))
            {
                return;
            }
            switch (parameter)
            {
                case GL.LIGHT_MODEL_AMBIENT:
                    if (values.length < 4)
                    {
                        setError(GL.INVALID_ENUM);
                        return;
                    }
                    kernel.setNumbers(GL.LIGHT_MODEL_AMBIENT, 4, values[0], values[1], values[2],
                        values[3]);
                    return;
                case GL.LIGHT_MODEL_LOCAL_VIEWER:
                case GL.LIGHT_MODEL_TWO_SIDE:
                    setValue(parameter, values[0] ? 1 : 0);
                    return;
                case GL.LIGHT_MODEL_COLOR_CONTROL:
                    if (values[0] !== GL.SINGLE_COLOR && values[0] !== GL.SEPARATE_SPECULAR_COLOR)
                    {
                        setError(GL.INVALID_ENUM);
                        return;
                    }
                    setValue(parameter, values[0]);
                    return;
                default:
                    setError(GL.INVALID_ENUM);
            }
        },

        /** @param {number} face @param {number} parameter @param {number} value */
        glMaterialf(face, parameter, value){
            setMaterial('glMaterialfv', face, parameter, scalar(value));
        },

        /** @param {number} face @param {number} parameter @param {number[]} values */
        glMaterialfv(face, parameter, values){
            setMaterial('glMaterialfv', face, parameter, values);
        },

        /**
         * @param {number} face
         * @param {number} parameter
         * @returns {number[] | null}
         */
        glGetMaterialfv(face, parameter){
            if (!enter('glGetMaterialfv', face, parameter))
            {
                return null;
            }
            if (face !== GL.FRONT && face !== GL.BACK)
            {
                setError(GL.INVALID_ENUM);
                return null;
            }
            const material = face === GL.FRONT ? materials.front : materials.back;
            /** @type {Record<number, number[]>} */
            const answers = {
                [GL.AMBIENT]: material.ambient,
                [GL.DIFFUSE]: material.diffuse,
                [GL.SPECULAR]: material.specular,
                [GL.EMISSION]: material.emission,
                [GL.SHININESS]: [material.shininess],
                [GL.COLOR_INDEXES]: [0, 1, 1],
            };
            const answer = answers[parameter];
            if (!answer)
            {
                setError(GL.INVALID_ENUM);
                return null;
            }
            return [...answer];
        },

        /** @param {number} face @param {number} mode */
        glColorMaterial(face, mode){
            if (!enter('glColorMaterial', face, mode))
            {
                return;
            }
            const faces = [GL.FRONT, GL.BACK, GL.FRONT_AND_BACK];
            const modes = [GL.AMBIENT, GL.DIFFUSE, GL.SPECULAR, GL.EMISSION,
                GL.AMBIENT_AND_DIFFUSE];
            if (!faces.some(f=>f === face) || !modes.some(m=>m === mode))
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            setValue(GL.COLOR_MATERIAL_FACE, face);
            setValue(GL.COLOR_MATERIAL_PARAMETER, mode);
        },

        /** @param {number} parameter @param {number} value */
        glFogf(parameter, value){
            setFog('glFogfv', parameter, scalar(value));
        },

        /** @param {number} parameter @param {number[]} values */
        glFogfv(parameter, values){
            setFog('glFogfv', parameter, values);
        },

        /** @param {number} plane @param {number[]} equation */
        glClipPlane(plane, equation){
            if (!enter('glClipPlane', plane, equation))
            {
                return;
            }
            const index = plane - GL.CLIP_PLANE0;
            if (index < 0 || index >= CLIP_PLANES)
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            const inverse = inverseTransposeOf(kernel.matrices.modelview.current);
            for (let k = 0; k < 4; k++)
            {
                EQUATION[k] = equation[k] ?? 0;
            }
            transform(inverse, EQUATION, clipPlanes[index]);
        },

        /** @param {number} plane @returns {number[] | null} */
        glGetClipPlane(plane){
            if (!enter('glGetClipPlane', plane))
            {
                return null;
            }
            const index = plane - GL.CLIP_PLANE0;
            if (index < 0 || index >= CLIP_PLANES)
            {
                setError(GL.INVALID_ENUM);
                return null;
            }
            return [...clipPlanes[index]];
        },

        // --- GL_EXT_secondary_color and GL_EXT_fog_coord ---

        /** @param {number} red @param {number} green @param {number} blue */
        glSecondaryColor3fEXT(red, green, blue){
            if (enter('glSecondaryColor3fEXT', red, green, blue))
            {
                kernel.setNumbers(GL.CURRENT_SECONDARY_COLOR, 4, red, green, blue, 1);
            }
        },

        /** @param {number} coord */
        glFogCoordfEXT(coord){
            if (enter('glFogCoordfEXT', coord))
            {
                setValue(GL.CURRENT_FOG_COORDINATE, coord);
            }
        },
    });

    /** The one list of the enabled lights, filled again by each `enabledLights`. @type {any[]} */
    const enabled = [];
    /** Whether lighting is on, and with which material. */
    Object.assign(kernel.side, {
        /**
         * The lights enabled now, in a list the next call fills again: a draw reads it.
         * @returns {readonly import('./lighting.js').Light[]}
         */
        enabledLights: ()=>{
            let count = 0;
            for (let i = 0; i < lights.length; i++)
            {
                if (record(GL.LIGHT0 + i).values[0] !== 0)
                {
                    enabled[count++] = lights[i];
                }
            }
            // Cut after, and only where it is longer: emptied first, a list grows anew.
            if (enabled.length !== count)
            {
                enabled.length = count;
            }
            return enabled;
        },
    });
}
