/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * That the walk of a ring (`layers/graphics/remote/ring-walk.js`) passes over draws of a program
 * shaped like a game's scene, which writes some of its buffers and not others. What it does right
 * is its gate's to say; a walk that gave every record to the device would pass that.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInGraphicsThread } from './host/graphics-thread.fixture.js';
import { d3d9SceneProgram } from '../../../tools/fixtures/d3d9-scene-program.mjs';

test('a third of a scene\'s draws and more are passed over', { timeout: 120000 }, async()=>{
    const { code, divergences, graphics } = await runInGraphicsThread(
        d3d9SceneProgram({ frames: 20, draws: 200 }));
    assert.equal(code, 0);
    assert.deepEqual(divergences, []);
    const [taken, passed, ...made] = graphics.ringWalk.match(/\d+/g).map(Number);
    const draws = made.reduce((/** @type {number} */ sum, /** @type {number} */ one)=>sum + one,
        passed);
    assert.ok(draws > 6000, graphics.ringWalk);
    assert.ok(passed > draws / 3 && taken > draws * 8, graphics.ringWalk);
});
