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
import { frameCallsProgram } from '../fixtures/frame-calls-program.mjs';
import { d3d11FramesProgram } from '../fixtures/d3d11-frames-program.mjs';
import { d3d8FramesProgram } from '../fixtures/d3d8-frames-program.mjs';
import { framesProgram } from '../fixtures/d3d9-frames-program.mjs';
import { d3d9SceneProgram } from '../fixtures/d3d9-scene-program.mjs';
import { LOAD_CALLS, loadRoundsProgram } from '../fixtures/load-rounds-program.mjs';
import { FILE_CALLS, fileRoundsProgram } from '../fixtures/file-rounds-program.mjs';
import { gdiDepthsProgram, gdiFramesProgram } from '../fixtures/gdi-frames-program.mjs';
import { glFramesProgram } from '../fixtures/gl-frames-program.mjs';
import { HEAP_CALLS, heapBlocksProgram } from '../fixtures/heap-blocks-program.mjs';
import { INPUT_CALLS, inputProgram } from '../fixtures/input-program.mjs';
import { threadsProgram } from '../fixtures/threads-program.mjs';
import { directSoundTone, waveOutTone, wasapiTone } from '../fixtures/tone-program.mjs';

/** Frames, or rounds, of a program that ends none. */
const frames = 0x7fffffff;
const draws = 50;

/** Milliseconds a program runs before it is measured: translated, and its JS compiled. */
const SETTLE_MS = 3500;

/** Each program, the cores it wants, whether it draws and whether its sound is played.
 * `settle`: the milliseconds until it is, where that is longer than the others'. `step`: what a
 * step of it is counted by, a frame where it says none. `high`: its memory and its device's block
 * lie past 1 GiB, or it is not measured.
 * @type {Record<string, { program: () => Uint8Array, cores?: number, graphics?: boolean,
 *     high?: boolean, heard?: boolean, windows?: string, settle?: number,
 *     step?: import('./garbage-scene.mjs').Step }>} */
export const ENDLESS = {
    // Two threads on executors, each calling into the host, answered on the engine's.
    threads: { program: ()=>threadsProgram({ rounds: frames }), cores: 3,
        step: { of: 'calls' } },
    // A game's input, round and round: both devices read, both clocks.
    input: { program: inputProgram, step: { of: 'calls', each: INPUT_CALLS } },
    // What a game calls each frame beside its drawing: objects, messages, clocks, text.
    'frame-calls': { step: { of: 'calls' },
        program: ()=>frameCallsProgram({ only: process.env.ONLY }) },
    // A file read by 4 KB and written to another, round and round.
    files: { program: ()=>fileRoundsProgram(), step: { of: 'calls', each: FILE_CALLS } },
    // A game that loads: files opened, there and not there, read, blocks of the heap.
    load: { program: ()=>loadRoundsProgram(), step: { of: 'calls', each: LOAD_CALLS } },
    // Blocks of the heap given back and taken, round and round.
    heap: { program: heapBlocksProgram, step: { of: 'calls', each: HEAP_CALLS } },
    // A buffer kept full as it plays, the program asleep between.
    sound: { program: ()=>directSoundTone({ endless: true }),
        step: { of: 'turns' } },
    // The same with the page's audio thread at the other end, and beside twenty-nine buffers more.
    'sound-heard': { program: ()=>directSoundTone({ endless: true }), heard: true,
        step: { of: 'turns' } },
    'sound-voices': { program: ()=>directSoundTone({ endless: true, voices: 29 }), heard: true,
        step: { of: 'turns' } },
    'sound-waves': { program: ()=>waveOutTone({ endless: true }), heard: true,
        step: { of: 'turns' } },
    // A game in play: a thread that never waits, waveOut kept fed beside it, two views of one
    // section. Its turns are thousands a second, and what each makes keeps V8's room for new
    // objects from being given back.
    play: { program: ()=>waveOutTone({ endless: true, game: true }), heard: true,
        step: { of: 'turns' } },
    'sound-stream': { program: ()=>wasapiTone({ endless: true }), heard: true, windows: 'win10',
        step: { of: 'turns' } },
    // A 2D game: a whole picture put on its window, and the screen composed of it.
    gdi: { program: gdiFramesProgram, graphics: true,
        step: { of: 'pictures' } },
    // The same drawn in a sixteen-bit bitmap: points, a masked sprite, a 32-bit picture.
    'gdi-depths': { program: gdiDepthsProgram, graphics: true,
        step: { of: 'pictures' } },
    // A 2D game of DirectDraw's: a fill, sprites through a key, a lock, the whole on its window.
    ddraw: { program: ddrawFramesProgram, graphics: true,
        step: { of: 'pictures' } },
    // A Direct3D 7 device drawing on such a surface.
    d3d7: { program: d3d7FramesProgram, graphics: true,
        step: { of: 'pictures' } },
    gl: { program: ()=>glFramesProgram({ frames, draws, stream: true }), graphics: true },
    // A game's: its state by many small calls, each draw's indices a new list of its own length.
    'gl-lists': {
        program: ()=>glFramesProgram({ frames, draws: 100, buffered: true, lists: true }),
        graphics: true,
        settle: 9000,
    },
    // A level walked through: a buffer and a texture made for each draw, those of before deleted.
    'gl-makes': { program: ()=>glFramesProgram({ frames, draws: 16, makes: true }),
        graphics: true },
    // A corner of one texture given anew before each draw, while those before it are not sent yet.
    'gl-patches': { program: ()=>glFramesProgram({ frames, draws: 40, patches: true }),
        graphics: true },
    d3d8: { program: ()=>d3d8FramesProgram({ frames, draws }), graphics: true },
    d3d9: { program: ()=>framesProgram({ frames, draws, queries: 0, immediate: true }),
        graphics: true },
    d3d11: { program: ()=>d3d11FramesProgram({ frames, draws, queries: 0, saves: 0 }),
        graphics: true },
    // As gl-makes: a buffer and a texture made for each draw, those of before let go of.
    'd3d8-makes': { program: ()=>d3d8FramesProgram({ frames, draws: 16, makes: true }),
        graphics: true },
    'd3d9-makes': { program: ()=>framesProgram({ frames, draws: 16, queries: 0, immediate: true,
        makes: true }), graphics: true },
    'd3d11-makes': { program: ()=>d3d11FramesProgram({ frames, draws: 16, queries: 0, saves: 0,
        makes: true }), graphics: true },
    // Its draws through a geometry shader: compute passes before each.
    'd3d11-geometry': { program: ()=>d3d11FramesProgram({ frames, draws, queries: 0, saves: 0,
        geometry: true }), graphics: true },
    // The same with their memory where a game's lies, each address a number V8 boxes.
    'gl-high': { program: ()=>glFramesProgram({ frames, draws, stream: true, high: true }),
        graphics: true, high: true },
    // No list has these two yet: the translator leaves their ring routines "held" for seconds,
    // for as long as the machine is busy (`forcedSteps`), so a run is in one of two states.
    'd3d8-high': { program: ()=>d3d8FramesProgram({ frames, draws, high: true }), graphics: true,
        high: true },
    // A game's level: draws by many shaders, each with textures and samplers of its own.
    'd3d9-scene': { program: ()=>d3d9SceneProgram({ draws: 96, kinds: 96, textures: 96,
        materials: 4 }), graphics: true, settle: 9000 },
    // The same where a big game's memory lies: past 1 GiB each address is a number V8 boxes.
    'd3d9-scene-high': { program: ()=>d3d9SceneProgram({ draws: 96, kinds: 96, textures: 96,
        materials: 4, high: true }), graphics: true, settle: 9000, high: true },
    // The same in a level loaded whole, most of it not looked at yet: its memory and the device's
    // block past 1 GiB alike, which `high` has the scene held to.
    'd3d9-level': {
        program: ()=>d3d9SceneProgram({ draws: 96, kinds: 96, textures: 96, materials: 4,
            high: true, dynamics: 16, unseen: 300, streamed: 12, decals: true }),
        graphics: true,
        settle: 9000,
        high: true,
    },
    'd3d9-high': { program: ()=>framesProgram({ frames, draws, queries: 0, immediate: true,
        high: true }), graphics: true, high: true },
};

/**
 * A program as `startScene` takes it, but for what only its place can give.
 *
 * @param {string} name @param {number} rate  the audio device's
 */
export function sceneOf(name, rate){
    const { program, step = { of: 'frames' }, settle = SETTLE_MS, cores, heard, windows,
        graphics, high } = ENDLESS[name];
    return { executable: program(), step, settle, graphics: graphics === true, high: high === true,
        heard: heard === true, options: {
            ...windows ? { windows } : {},
            ...heard ? { audio: { drained: true, sampleRate: rate } } : {},
            // One not needed is closed after some 30 s, which the longest windows live to see. A
            // number, as an infinite one is null by the time it is on a page.
            ...cores ? { cpu: { cores, executorNeed: { closeAfter: Number.MAX_SAFE_INTEGER } } }
                : {} } };
}
