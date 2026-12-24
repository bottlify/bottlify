/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The values a recording Direct3D 8 or 9 device leaves out of its rings
 * (`CommandEntry.knownFrom`), and their way back from the device that draws, once a call needs
 * them on this side (`seam/left-out.js`).
 */

import { copyLight } from './state-values.js';

/**
 * @typedef {{ floats: Float32Array, ints?: Int32Array, bools?: Uint32Array }} Constants
 * @typedef {{ renderStates: Map<number, number>, stageStates: Map<number, Map<number, number>>,
 *     transforms: Map<number, Float32Array>, clipPlanes: Map<number, Float32Array>,
 *     lights: Map<number, { light: any, enabled: boolean }>, material: any,
 *     vertexConstants: Constants, pixelConstants: Constants }} StateValues
 *     the device's own, which `valuesOf` reads and `takeValues` writes
 */

/** @param {Constants} file */
const constantsOf = ({ floats, ints, bools })=>({ floats: floats.slice(), ints: ints?.slice(),
    bools: bools?.slice() });

/** A copy of what the device holds. @param {StateValues} state @returns {StateValues} */
export const valuesOf = state=>({
    renderStates: new Map(state.renderStates),
    stageStates: new Map([...state.stageStates].map(([stage, held])=>[stage, new Map(held)])),
    transforms: new Map([...state.transforms].map(([type, held])=>[type, held.slice()])),
    clipPlanes: new Map([...state.clipPlanes].map(([index, held])=>[index, held.slice()])),
    lights: new Map([...state.lights].map(([index, { light, enabled }])=>
        [index, { light: copyLight(light), enabled }])),
    material: state.material,
    vertexConstants: constantsOf(state.vertexConstants),
    pixelConstants: constantsOf(state.pixelConstants),
});

/** @template V @param {Map<number, V>} into @param {Map<number, V>} from */
const refill = (into, from)=>{
    into.clear();
    from.forEach((value, key)=>void into.set(key, value));
};

/** @param {Constants} into @param {Constants} from */
const refillConstants = (into, from)=>{
    into.floats.set(from.floats);
    from.ints && into.ints?.set(from.ints);
    from.bools && into.bools?.set(from.bools);
};

/** @param {StateValues} state @param {StateValues} values  not kept by anyone else */
export const takeValues = (state, values)=>{
    refill(state.renderStates, values.renderStates);
    refill(state.stageStates, values.stageStates);
    refill(state.transforms, values.transforms);
    refill(state.clipPlanes, values.clipPlanes);
    refill(state.lights, values.lights);
    state.material = values.material;
    refillConstants(state.vertexConstants, values.vertexConstants);
    refillConstants(state.pixelConstants, values.pixelConstants);
};

/**
 * Of a recording device: whether a run leaves the setters out, and the calls that end it.
 *
 * @param {StateValues} state
 */
export function createRingValues(state){
    /** Whether every call is made here from now on, and whether any was left out before. */
    let whole = false;
    let behind = false;
    /** The runs taken, and how many had been as the values were asked. */
    let runs = 0;
    let asked = -1;
    return {
        /** The device was reset: its state is a new device's, on both sides. */
        reset(){
            behind = false;
        },
        /** A run begins: whether it leaves them out. */
        run(){
            runs++;
            behind ||= !whole;
            return !whole;
        },
        calls: {
            /** Whether the device's own values are of before some it left out. */
            valuesBehind: ()=>behind,
            /** Every run whole from now on: how it was before, `behind` if values are to be asked. */
            playWhole(){
                const before = whole ? 'whole' : behind ? 'behind' : 'ready';
                whole = true;
                return before;
            },
            /** Answered by the device that draws, which has them. @returns {StateValues | null} */
            stateValues(){
                asked = runs;
                return null;
            },
            /**
             * @param {StateValues} values
             * @returns {boolean}  false where a run came since they were asked: they are not taken
             */
            takeStateValues(values){
                if (runs !== asked)
                {
                    return false;
                }
                takeValues(state, values);
                behind = false;
                return true;
            },
        },
    };
}
