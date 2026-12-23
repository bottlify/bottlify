/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Programs that run one path of the engine and never end, for a measure of a settled run:
 * the garbage gate's (`tools/checks/garbage-run.mjs`) and the JavaScriptCore heap's
 * (`tools/run/jsc-heap.mjs`).
 */

import { d3d8FramesProgram } from '../fixtures/d3d8-frames-program.mjs';
import { framesProgram } from '../fixtures/d3d9-frames-program.mjs';
import { gdiFramesProgram } from '../fixtures/gdi-frames-program.mjs';
import { glFramesProgram } from '../fixtures/gl-frames-program.mjs';
import { inputProgram } from '../fixtures/input-program.mjs';
import { threadsProgram } from '../fixtures/threads-program.mjs';
import { directSoundTone } from '../fixtures/tone-program.mjs';

/** Frames, or rounds, of a program that ends none. */
const frames = 0x7fffffff;
const draws = 50;

/** Each program, the cores it wants and whether it draws. @type {Record<string,
 *     { program: () => Uint8Array, cores?: number, graphics?: boolean }>} */
export const ENDLESS = {
    // Two threads on executors, each calling into the host, answered on the engine's.
    threads: { program: ()=>threadsProgram({ rounds: frames }), cores: 3 },
    // A game's input, round and round: both devices read, both clocks.
    input: { program: inputProgram },
    // A buffer kept full as it plays, the program asleep between.
    sound: { program: ()=>directSoundTone({ endless: true }) },
    // A 2D game: a whole picture put on its window, and the screen composed of it.
    gdi: { program: gdiFramesProgram, graphics: true },
    gl: { program: ()=>glFramesProgram({ frames, draws, stream: true }), graphics: true },
    d3d8: { program: ()=>d3d8FramesProgram({ frames, draws }), graphics: true },
    d3d9: { program: ()=>framesProgram({ frames, draws, queries: 0, immediate: true }),
        graphics: true },
};
