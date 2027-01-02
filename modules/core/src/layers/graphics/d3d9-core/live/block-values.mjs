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
import { constants, packets } from './packets.mjs';

/** The calls that set a value, as a block records them; a light's are kept by its index. */
const VALUES = Object.freeze(['SetRenderState', 'SetTextureStageState', 'SetSamplerState',
    'SetTransform', 'SetMaterial', 'SetClipPlane', 'SetScissorRect', 'SetViewport', 'SetLight',
    'LightEnable', ...constants]);
const SET_LIGHT = commandSlot('SetLight');
const ENABLE = commandSlot('LightEnable');
/** The slots of the records a block keeps as they are. */
export const VALUE_SLOTS = new Set(VALUES.map(commandSlot));
/** What a call may take: every vertex constant of a software device, and what comes before. */
const LONGEST = 20 + 2048 * 16;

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
        const sets = record[0] === SET_LIGHT;
        if (!sets && record[0] !== ENABLE)
        {
            this.words.push(...Array.from(record));
            return;
        }
        // A light set and never enabled is one the block disables.
        const held = this.lights.get(record[2]) ?? { light: null, enabled: 0 };
        this.lights.set(record[2], { light: sets ? Array.from(record) : held.light,
            enabled: sets ? held.enabled : record[3] });
    }

    capture(){}

    apply(){}

    letGo(){}
}

/**
 * @returns {import('../../d3d9/states.js').Values & { take: (record: ArrayLike<number>) => void }}
 *     `take` keeps a record for the block being recorded
 */
export function createBlockValues(){
    let recording = /** @type {RecordedValues | null} */ (null);
    const take = (/** @type {ArrayLike<number>} */ record)=>recording?.take(record);
    /** Writes a call made by itself as the ring has it: none is, in a program's run. */
    const write = (/** @type {string} */ name, /** @type {any[]} */ args)=>{
        // cold: a call recorded by itself.
        const input = new Uint8Array(LONGEST);
        packets({ input, replay: (/** @type {number} */ bytes)=>
            take(new Uint32Array(input.buffer, 0, bytes / 4)) }).single(name, args);
        return 0;
    };
    const methods = Object.fromEntries(VALUES.map(name=>
        [name, (/** @type {any[]} */ ...args)=>write(name, args)]));
    // Nothing is tessellated, and the thread the program runs on answers what was set.
    methods.SetNPatchMode = ()=>0;
    const end = ()=>{
        const made = recording;
        recording = null;
        return made;
    };
    return {
        now: { vertexConstants: constantLengths(CONSTANT_FILE.vertex),
            pixelConstants: constantLengths(CONSTANT_FILE.pixel) },
        take,
        methods: /** @type {any} */ (methods),
        reset(){},
        wholeOf(){},
        begin(){
            recording = new RecordedValues();
        },
        end,
        cancel: end,
        // A kind's values are the core's to list (`kindBlock`).
        create: ()=>new RecordedValues(),
        letGo(){},
    };
}
