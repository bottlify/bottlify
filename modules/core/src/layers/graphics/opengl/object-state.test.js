/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a game sets for each object it draws - its lights, its material, a lock of its arrays, how
 * its pixels lie - leaves no garbage in the context: Warcraft 3 left 67 KB a frame of it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { GL_COMMANDS } from './commands.js';
import { createGlContext } from './context.js';
import { glRun } from './run.fixture.js';
import { bytesMadeIn } from './allocation-by-file.fixture.js';
import { roomy } from '../../cache/testing.fixture.js';

/** @param {number[]} values */
const floats = (...values)=>[...new Uint32Array(Float32Array.from(values).buffer)];
/** @param {string} name @param {number[]} args */
const record = (name, ...args)=>[GL_COMMANDS.commandSlot(name), (args.length + 2) * 4, ...args];

/** An object's calls, its fractions its own. @param {number} k */
const object = k=>[
    ...[GL.AMBIENT, GL.DIFFUSE, GL.SPECULAR, GL.POSITION].flatMap(name=>
        record('glLightfv', GL.LIGHT0 + k % 3, name, 1, ...floats(0.1 + k, 0.2, 0.3 * k, 0.7))),
    ...record('glLightfv', GL.LIGHT0, GL.SPOT_DIRECTION, 1, ...floats(0.1 * k, 0.5, -0.5)),
    ...record('glLightf', GL.LIGHT0, GL.SPOT_EXPONENT, ...floats(0.5 + k)),
    ...[GL.CONSTANT_ATTENUATION, GL.LINEAR_ATTENUATION, GL.QUADRATIC_ATTENUATION].flatMap(name=>
        record('glLightf', GL.LIGHT0 + k % 3, name, ...floats(0.3 * k))),
    ...record('glMaterialfv', GL.FRONT_AND_BACK, GL.DIFFUSE, 1, ...floats(0.1 * k, 0.2, 0.3, 1)),
    ...record('glMaterialfv', GL.FRONT, GL.SHININESS, 1, ...floats(0.5 + k)),
    ...record('glPixelStorei', GL.UNPACK_ALIGNMENT, k % 2 === 0 ? 1 : 4),
    ...record('glLockArraysEXT', k, 30), ...record('glUnlockArraysEXT')];
const CALLS = 14;
const OBJECTS = 50;
const ROUNDS = 20;

test('what is set for each object drawn leaves no garbage in the context', async()=>{
    const context = createGlContext({ run: glRun, holds: roomy.api.hold });
    context.attach({ width: 64, height: 32, doubleBuffered: true, depthBits: 24 });
    const run = new Uint8Array(Uint32Array.from(Array.from({ length: OBJECTS }, (unused, k)=>
        object(k)).flat()).buffer);
    const refused = ()=>assert.fail('a record is refused');
    const made = await bytesMadeIn(['opengl/context-lighting.js', 'opengl/context-arrays.js',
        'opengl/context.js', 'opengl/matrix.js', 'opengl/state-values.js'], ()=>{
        for (let round = 0; round < ROUNDS; round++)
        {
            assert.equal(GL_COMMANDS.runCommands(context, run, [], refused), OBJECTS * CALLS);
        }
    }, { windows: 30, interval: 64 });
    assert.equal(context.glGetError(), GL.NO_ERROR);
    assert.ok(made < OBJECTS * ROUNDS * CALLS, `${made / (OBJECTS * ROUNDS)} bytes an object`);
});
