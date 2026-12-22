/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The layers only a process's machine has, one import for all of them: they are always
 * wanted together, and the bundler cuts what several lazy imports share into as many files.
 */

export { createAudioModule } from './audio/module.js';
export { createBridgeModule } from './bridge/module.js';
export { createCpuModule } from './cpu/module.js';
export { createGraphicsModule } from './graphics/module.js';
export { createInputModule } from './input/module.js';
export { createKernelModule } from './kernel/module.js';
export { createLoaderModule } from './loader/module.js';
export { createMediaModule } from './media/module.js';
export { createMemoryModule } from './memory/module.js';
export { createWin32Module } from './win32/module.js';
