/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program of patches, run by the core in Rust on whatever device it is given: a patch over each
 * pixel, in as many parts as there can be. They are more than there is room for at first, so some
 * are lost, which is said, and the frames after have them all; then by counts a buffer has, and
 * through a geometry shader. The gate is `tools/gates/d3d10-core-gate.mjs`.
 */
import { utf8 } from '../../../system/text.js';
import { D3D10_COMMANDS } from '../d3d10/commands.js';
import {
    passThroughVertexShader, quadDomainShader, quadHullShader, solidPixelShader,
} from '../d3d10/shader-fixtures.js';
import { BINDS, HOLDS_COUNTS, OBJECT, STAGE, createDrawing } from './drawing.mjs';
import { handsOn } from './handing.fixture.js';

const SIDE = 8;
const PLACE = 0x10000;
const PATCHES = SIDE * SIDE;
/** DXGI formats, D3D10_BIND_RENDER_TARGET and D3D11_BIND_UNORDERED_ACCESS. */
const RGBA8 = 28, FLOATS = 2, DRAWN = 0x20, WRITTEN = 0x80;
const BLUE = 0xffff0000;

/**
 * @param {WebAssembly.Module} module  the drawing core
 * @param {any} device
 * @returns {Promise<string[]>}  what came out otherwise
 */
export async function divide(module, device){
    const memory = new Uint8Array(PLACE + 4096);
    /** @type {string[]} */
    const said = [];
    const drawing = createDrawing(module, device, {
        guest: /** @type {any} */ ({ memory: {
            setBytes: (/** @type {number} */ at, /** @type {Uint8Array} */ bytes)=>
                memory.set(bytes, at) } }),
        say: detail=>void said.push(detail),
    });
    const [IMAGE, TARGET, STAGED, POINTS, VERTEX, HULL, WHOLE, DOMAIN, PIXEL, LAYOUT, DRAWS,
        THROUGH] = Array.from({ length: 12 }, (_, at)=>at + 1);
    drawing.make(OBJECT.TEXTURE, IMAGE, 3, SIDE, SIDE, 1, 1, 1, RGBA8, 1, DRAWN);
    drawing.make(OBJECT.TEXTURE_TARGET, TARGET, IMAGE, RGBA8, 0, 0, 1, 0);
    // The upper left corner of each pixel, and a patch of its four.
    const points = Float32Array.from(Array.from({ length: PATCHES }, (_, at)=>[
        (at % SIDE) / 4 - 1, 1 - Math.floor(at / SIDE) / 4, 0, 1]).flat());
    drawing.make(OBJECT.BUFFER, POINTS, points.byteLength, 0, 1);
    drawing.update(POINTS, 0, new Uint8Array(points.buffer));
    drawing.make(OBJECT.BUFFER, DRAWS, 16, 0, WRITTEN | HOLDS_COUNTS);
    drawing.update(DRAWS, 0, new Uint8Array(Uint32Array.of(PATCHES, 1, 0, 0).buffer));
    const corners = [[0, 0], [0, -0.25], [0.25, 0], [0.25, -0.25]];
    drawing.make(OBJECT.SHADER, VERTEX, passThroughVertexShader());
    drawing.make(OBJECT.SHADER, HULL, quadHullShader({ factor: 64, output: 3, corners }));
    drawing.make(OBJECT.SHADER, WHOLE, quadHullShader({ factor: 1, output: 3, corners }));
    drawing.make(OBJECT.SHADER, DOMAIN, quadDomainShader());
    drawing.make(OBJECT.SHADER, PIXEL, solidPixelShader([0, 0, 1, 1]));
    drawing.make(OBJECT.SHADER, THROUGH, handsOn(3));
    drawing.make(OBJECT.LAYOUT, LAYOUT, 1, utf8.encode('POSITION'), 0, FLOATS, 0, 0, 0, 0);
    /** @param {[string, ...number[]][]} calls */
    const play = (...calls)=>drawing.play(Uint32Array.from(calls.flatMap(([name, ...of])=>
        [D3D10_COMMANDS.commandSlot(name), (of.length + 2) * 4, ...of])));
    const [ONE] = new Uint32Array(Float32Array.of(1).buffer);
    play(['VSSetShader', VERTEX], ['PSSetShader', PIXEL], ['IASetInputLayout', LAYOUT],
        ['IASetPrimitiveTopology', 33], ['IASetVertexBuffers', 0, 1, POINTS, 16, 0],
        ['RSSetViewports', 1, 0, 0, SIDE, SIDE, 0, ONE], ['OMSetRenderTargets', 1, 0, TARGET]);
    drawing.setStage(STAGE.DOMAIN, BINDS.SHADER, 0, [DOMAIN]);
    /** @type {string[]} */
    const wrong = [];
    /** How many pixels a draw covers. @param {number} hull @param {number} geometry
     * @param {() => void} draw */
    const covered = async(hull, geometry, draw)=>{
        drawing.setStage(STAGE.HULL, BINDS.SHADER, 0, [hull]);
        play(['ClearRenderTargetView', TARGET, 0, 0, 0, 0], ['GSSetShader', geometry]);
        draw();
        drawing.make(OBJECT.STAGED, STAGED, 3, SIDE, SIDE, 1, 1, 1, RGBA8, PLACE, 0);
        drawing.copyAll(STAGED, IMAGE);
        await drawing.landed(STAGED);
        return new Uint32Array(memory.buffer, PLACE, PATCHES).filter(one=>one === BLUE).length;
    };
    const all = ()=>play(['Draw', PATCHES, 0]);
    const first = await covered(HULL, 0, all);
    (first > 0 && first < PATCHES && said.length === 1 && /patches past the room/.test(said[0]))
        || wrong.push(`at first ${first} of ${PATCHES} patches, and said: ${said.join('; ')}`);
    for (const [what, hull, geometry, draw] of /** @type {const} */ ([
        ['the next time', HULL, 0, all],
        ['the next time again', HULL, 0, all],
        ['by counts a buffer has', HULL, 0, ()=>drawing.drawIndirect(false, DRAWS, 0)],
        ['through a geometry shader', WHOLE, THROUGH, all]]))
    {
        const drawn = await covered(hull, geometry, draw);
        drawn === PATCHES || wrong.push(`${what} ${drawn} of ${PATCHES} patches`);
    }
    said.length === 1 || wrong.push(`said: ${said.join('; ')}`);
    return wrong;
}
