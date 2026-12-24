/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createCacheModule } from './cache/module.js';
import { createFilesystemModule } from './filesystem/module.js';
import { createLogModule } from './log/module.js';

/** @typedef {import('../system/contract.js').BottlifyModule} BottlifyModule */

/** @type {typeof import('./machine.js') | null} */
let machineHere = null;

/**
 * Said by a worker that runs a program from its start, whose own imports have the layers:
 * nothing of them is then waited for.
 *
 * @param {typeof import('./machine.js')} layers
 */
export const haveMachine = layers=>{
    machineHere = layers;
};

/**
 * A layer of a process's machine, its code brought with the rest of them.
 *
 * @param {keyof typeof import('./machine.js')} create
 * @returns {() => Promise<BottlifyModule>}
 */
const machine = create=>async()=>(machineHere ?? await import('./machine.js'))[create]();

/**
 * Every layer of the package, by name, and how it is brought. The three here from the
 * start are what a run's own thread is made of where its programs run in workers
 * (`buildSystemHost`).
 *
 * @type {Readonly<Record<string, () => BottlifyModule | Promise<BottlifyModule>>>}
 */
const LAYERS = Object.freeze({
    log: createLogModule,
    cache: createCacheModule,
    cpu: machine('createCpuModule'),
    memory: machine('createMemoryModule'),
    kernel: machine('createKernelModule'),
    bridge: machine('createBridgeModule'),
    loader: machine('createLoaderModule'),
    filesystem: createFilesystemModule,
    media: machine('createMediaModule'),
    win32: machine('createWin32Module'),
    graphics: machine('createGraphicsModule'),
    audio: machine('createAudioModule'),
    input: machine('createInputModule'),
});

export const LAYER_NAMES = Object.freeze(Object.keys(LAYERS));

/**
 * The modules of these layers, made for one graph.
 *
 * A module keeps the instance it made so its `diagnostics()` and `dispose()` can reach
 * it, and more than one graph lives in a realm: a child started beside its parent is
 * built while the parent stands. Each call makes module objects of its own, so a child's
 * going cannot empty its parent's report or take away what its dispose has to release.
 *
 * @param {readonly string[]} [names]  All of them unless said.
 * @returns {Promise<BottlifyModule[]>}
 */
export const bringLayers = (names = LAYER_NAMES)=>
    Promise.all(names.map(async name=>LAYERS[name]()));
