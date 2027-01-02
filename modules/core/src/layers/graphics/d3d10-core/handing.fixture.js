/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** For the tests: geometry shaders that hand on each primitive as it is. */
import { SHADER_KIND, SYSTEM_VALUE } from '../d3d10/dxbc.js';
import {
    assemble, dclGsInputPrimitive, dclGsOutputTopology, dclInput, dclInputSiv,
    dclMaxOutputVertexCount, dclOutput, dclOutputSiv, emit, mov, o, ret, vgs,
} from '../d3d10/shader-fixtures.js';

const BOTH = [{ name: 'SV_POSITION', systemValue: SYSTEM_VALUE.POSITION, register: 0 },
    { name: 'COLOR', register: 1 }];

/** One of primitives of so many vertices, points, lines or triangles. @param {number} taken */
export const handsOn = taken=>assemble({ kind: SHADER_KIND.GEOMETRY, inputs: BOTH, outputs: BOTH,
    instructions: [dclGsInputPrimitive(taken), dclGsOutputTopology([1, 3, 5][taken - 1]),
        dclMaxOutputVertexCount(taken), dclInputSiv(vgs(taken, 0), SYSTEM_VALUE.POSITION),
        dclInput(vgs(taken, 1)), dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(1)),
        ...Array.from({ length: taken }, (_, at)=>[mov(o(0), vgs(at, 0)), mov(o(1), vgs(at, 1)),
            emit()]).flat(), ret()] });
