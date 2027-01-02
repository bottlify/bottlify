/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The values of a Direct3D 9 device the core draws for: the core keeps them, answers every getter
 * and applies a block by the calls it is made of. So all that is kept here is which calls those
 * are, as the ring's records, while one is recorded and after.
 */

import { commandSlot } from '../../d3d9/commands.js';
import { CONSTANT_FILE, constantLengths } from '../../d3d9/shader.js';
import { D3DSBT, statesOfKind } from '../../d3d9/stateblock.js';
import { packets } from './packets.mjs';

/** The calls that set a value, as a block records them; a light's are kept by its index. */
const VALUES = Object.freeze(['SetRenderState', 'SetTextureStageState', 'SetSamplerState',
    'SetTransform', 'SetMaterial', 'SetClipPlane', 'SetScissorRect', 'SetViewport', 'SetLight',
    'LightEnable']);
const CONSTANTS = Object.freeze(['SetVertexShaderConstantF', 'SetVertexShaderConstantI',
    'SetVertexShaderConstantB', 'SetPixelShaderConstantF', 'SetPixelShaderConstantI',
    'SetPixelShaderConstantB']);
const SET_LIGHT = commandSlot('SetLight');
const ENABLE = commandSlot('LightEnable');
/** The slots of the records a block keeps as they are. */
export const VALUE_SLOTS = new Set([...VALUES, ...CONSTANTS].map(commandSlot));
/** What a call's own words may take: a matrix or a light, and what comes before. */
const LONGEST = 128;

/** The values of one block: the records that set them. */
export class RecordedValues {
    /** @type {number[]} */
    words = [];
    /** By a light's index, the record that sets it, null for none, and whether it is enabled.
     * @type {Map<number, { light: number[] | null, enabled: number }>} */
    lights = new Map();
    /** The seam's, on the thread the program runs on: nothing asks here. */
    holds = /** @type {any} */ (null);

    /** @param {ArrayLike<number>} record  a whole one: its slot, its length, its arguments */
    take(record){
        if (record[0] !== SET_LIGHT && record[0] !== ENABLE)
        {
            for (let k = 0; k < record.length; k++)
            {
                this.words.push(record[k]);
            }
            return;
        }
        // A light set and never enabled is one the block disables.
        const held = this.lights.get(record[2]);
        this.lights.set(record[2], record[0] === SET_LIGHT
            ? { light: Array.from(record), enabled: held?.enabled ?? 0 }
            : { light: held?.light ?? null, enabled: record[3] });
    }

    /** One of nothing but zeros, for the core to fill (`captureBlock`). @param {string} name
     * @param {number[]} args @param {number} [after]  the words copied after them */
    name(name, args, after = 0){
        const length = 2 + args.length + after;
        this.words.push(commandSlot(name), length * 4, ...args);
        for (let k = 0; k < after; k++)
        {
            this.words.push(0);
        }
    }

    capture(){}

    apply(){}

    letGo(){}
}

/**
 * @param {import('../../d3d9/states.js').ValuesOf} of
 * @returns {import('../../d3d9/states.js').Values & { take: (record: ArrayLike<number>) => void }}
 *     `take` keeps a record for the block being recorded
 */
export function createBlockValues(of){
    /** @type {RecordedValues | null} */
    let recording = null;
    const take = (/** @type {ArrayLike<number>} */ record)=>recording?.take(record);
    const input = new Uint8Array(LONGEST);
    /** Writes a call as the ring has it. */
    const replay = (/** @type {number} */ bytes)=>{
        take(new Uint32Array(input.buffer, 0, bytes / 4));
        return 1;
    };
    const writer = packets({ input, replay });
    const methods = Object.fromEntries([
        // Nothing is tessellated, and the thread the program runs on answers what was set.
        ['SetNPatchMode', ()=>0],
        ...VALUES.map(name=>[name, (/** @type {any[]} */ ...args)=>{
            writer.single(name, args);
            return 0;
        }]),
        ...CONSTANTS.map(name=>[name, (/** @type {any[]} */ ...[start, values, count])=>{
            const words = name.endsWith('B') ? count : count * 4;
            take([commandSlot(name), 20 + words * 4, start, 0, count,
                ...new Uint32Array(values.buffer, values.byteOffset, words)]);
            return 0;
        }]),
    ]);
    const vertex = of.extended && of.software ? { ...CONSTANT_FILE.vertex, floats: 2048 }
        : CONSTANT_FILE.vertex;
    return {
        now: { vertexConstants: constantLengths(vertex),
            pixelConstants: constantLengths(CONSTANT_FILE.pixel) },
        take,
        methods: /** @type {any} */ (methods),
        reset(){},
        wholeOf(){},
        begin(){
            recording = new RecordedValues();
        },
        end(){
            const made = recording;
            recording = null;
            return made;
        },
        cancel(){
            recording = null;
        },
        create(type){
            const made = new RecordedValues();
            const { renderStates, stageStates, samplerStates } = statesOfKind(type);
            renderStates.forEach(state=>made.name('SetRenderState', [state, 0]));
            stageStates.forEach(key=>made.name('SetTextureStageState', [key >>> 8, key & 255, 0]));
            samplerStates.forEach(key=>made.name('SetSamplerState', [key >>> 8, key & 255, 0]));
            for (const [stage, sizes] of /** @type {const} */ ([
                [type !== D3DSBT.PIXELSTATE && 'Vertex', vertex],
                [type !== D3DSBT.VERTEXSTATE && 'Pixel', CONSTANT_FILE.pixel]]))
            {
                if (stage)
                {
                    const set = `Set${stage}ShaderConstant`;
                    made.name(`${set}F`, [0, 0, sizes.floats], sizes.floats * 4);
                    made.name(`${set}I`, [0, 0, sizes.ints], sizes.ints * 4);
                    made.name(`${set}B`, [0, 0, sizes.bools], sizes.bools);
                }
            }
            if (type === D3DSBT.ALL)
            {
                made.name('SetMaterial', [0], 17);
                made.name('SetViewport', [0], 6);
                made.name('SetScissorRect', [0], 4);
                for (let plane = 0; plane < of.caps.maxUserClipPlanes; plane++)
                {
                    made.name('SetClipPlane', [plane, 0], 4);
                }
            }
            return made;
        },
        letGo(){},
    };
}
