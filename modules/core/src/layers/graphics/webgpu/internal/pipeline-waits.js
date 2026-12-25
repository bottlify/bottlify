/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How long a wait for a frame's pipelines must be to count as one, in ms: built already,
 * they answer within a turn.
 */
const PIPELINE_WAIT_MS = 1;

/**
 * Frames whose replay waited for a pipeline still being built (its shaders compiled by the
 * GPU's driver), the time they waited in all, and the longest: a frame that draws a state
 * for the first time in the run is late by that long.
 */
export function createPipelineWaits(){
    const waits = { frames: 0, ms: 0, worst: 0 };
    return {
        /** @param {number} ms  what a frame waited, however little */
        add(ms){
            if (ms >= PIPELINE_WAIT_MS)
            {
                waits.frames++;
                waits.ms += ms;
                waits.worst = Math.max(waits.worst, ms);
            }
        },
        report: ()=>({ frames: waits.frames, ms: Math.round(waits.ms),
            worst: Math.round(waits.worst) }),
    };
}
