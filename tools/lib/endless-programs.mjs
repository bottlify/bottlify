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

import { d3d7FramesProgram, ddrawFramesProgram } from '../fixtures/ddraw-frames-program.mjs';
import { d3d11FramesProgram } from '../fixtures/d3d11-frames-program.mjs';
import { d3d8FramesProgram } from '../fixtures/d3d8-frames-program.mjs';
import { framesProgram } from '../fixtures/d3d9-frames-program.mjs';
import { loadRoundsProgram } from '../fixtures/load-rounds-program.mjs';
import { fileRoundsProgram } from '../fixtures/file-rounds-program.mjs';
import { gdiDepthsProgram, gdiFramesProgram } from '../fixtures/gdi-frames-program.mjs';
import { glFramesProgram } from '../fixtures/gl-frames-program.mjs';
import { inputProgram } from '../fixtures/input-program.mjs';
import { threadsProgram } from '../fixtures/threads-program.mjs';
import { directSoundTone, waveOutTone, wasapiTone } from '../fixtures/tone-program.mjs';

/** Frames, or rounds, of a program that ends none. */
const frames = 0x7fffffff;
const draws = 50;

/** Each program, the cores it wants, whether it draws and whether its sound is played.
 * `settle`: the milliseconds until it is, where that is longer than the others'.
 * @type {Record<string, { program: () => Uint8Array, cores?: number, graphics?: boolean,
 *     heard?: boolean, windows?: string, settle?: number }>} */
export const ENDLESS = {
    // Two threads on executors, each calling into the host, answered on the engine's.
    threads: { program: ()=>threadsProgram({ rounds: frames }), cores: 3 },
    // A game's input, round and round: both devices read, both clocks.
    input: { program: inputProgram },
    // A file read by 4 KB and written to another, round and round.
    files: { program: ()=>fileRoundsProgram() },
    // A game that loads: files opened, there and not there, read, blocks of the heap.
    load: { program: ()=>loadRoundsProgram() },
    // A buffer kept full as it plays, the program asleep between.
    sound: { program: ()=>directSoundTone({ endless: true }) },
    // The same with the page's audio thread at the other end, and beside twenty-nine buffers more.
    'sound-heard': { program: ()=>directSoundTone({ endless: true }), heard: true },
    'sound-voices': { program: ()=>directSoundTone({ endless: true, voices: 29 }), heard: true },
    'sound-waves': { program: ()=>waveOutTone({ endless: true }), heard: true },
    // A game in play: a thread that never waits, waveOut kept fed beside it, two views of one
    // section. Its turns are thousands a second, and what each makes keeps V8's room for new
    // objects from being given back.
    play: { program: ()=>waveOutTone({ endless: true, game: true }), heard: true },
    'sound-stream': { program: ()=>wasapiTone({ endless: true }), heard: true, windows: 'win10' },
    // A 2D game: a whole picture put on its window, and the screen composed of it.
    gdi: { program: gdiFramesProgram, graphics: true },
    // The same drawn in a sixteen-bit bitmap: points, a masked sprite, a 32-bit picture.
    'gdi-depths': { program: gdiDepthsProgram, graphics: true },
    // A 2D game of DirectDraw's: a fill, sprites through a key, a lock, the whole on its window.
    ddraw: { program: ddrawFramesProgram, graphics: true },
    // A Direct3D 7 device drawing on such a surface.
    d3d7: { program: d3d7FramesProgram, graphics: true },
    gl: { program: ()=>glFramesProgram({ frames, draws, stream: true }), graphics: true },
    // A game's: its state by many small calls, each draw's indices a new list of its own length.
    'gl-lists': {
        program: ()=>glFramesProgram({ frames, draws: 100, buffered: true, lists: true }),
        graphics: true,
        settle: 9000,
    },
    d3d8: { program: ()=>d3d8FramesProgram({ frames, draws }), graphics: true },
    d3d9: { program: ()=>framesProgram({ frames, draws, queries: 0, immediate: true }),
        graphics: true },
    d3d11: { program: ()=>d3d11FramesProgram({ frames, draws, queries: 0, saves: 0 }),
        graphics: true },
    // The same with their memory where a game's lies, each address a number V8 boxes.
    'gl-high': { program: ()=>glFramesProgram({ frames, draws, stream: true, high: true }),
        graphics: true },
    // No list has these two yet: the translator leaves their ring routines "held" for seconds,
    // for as long as the machine is busy (`forcedSteps`), so a run is in one of two states.
    'd3d8-high': { program: ()=>d3d8FramesProgram({ frames, draws, high: true }), graphics: true },
    'd3d9-high': { program: ()=>framesProgram({ frames, draws, queries: 0, immediate: true,
        high: true }), graphics: true },
};
