/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A snapshot for comparing a device to a guest routine run separately.
 *
 * @param {{ ringState: (write: import('./shadow.js').RingWriter) => void }} device
 */
export function ringStateOf(device){
    const state = {
        drawable: 0, targetWidth: 0, targetHeight: 0, clipPlanes: 0, cooperative: 1, elsewhere: 0,
        software: 0,
        taken: /** @type {number[]} */ ([]),
        strides: /** @type {readonly [number, number][]} */ ([]),
        targets: /** @type {any[]} */ ([]),
        visitStateBlocks: /** @type {import('./shadow.js').VisitBlocks} */ (()=>{}),
    };
    device.ringState({
        draw(drawable, width, height, planes, cooperative, elsewhere){
            state.drawable = drawable;
            state.targetWidth = width;
            state.targetHeight = height;
            state.clipPlanes = planes;
            state.cooperative = cooperative;
            state.elsewhere = elsewhere;
        },
        validate(table, value){
            state.taken[table] = value;
        },
        strides(pairs){
            state.strides = pairs;
        },
        blocks(visit){
            state.visitStateBlocks = visit;
        },
        targets(target, depth){
            state.targets = [target, depth];
        },
        shaders(){},
        scissor(){},
        rebound: ()=>false,
        bound(){},
        streamPlace(){},
        baseVertex(){},
        vertexFormat(){},
        software(on){
            state.software = on ? 1 : 0;
        },
    });
    return state;
}
