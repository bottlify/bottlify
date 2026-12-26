/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The engine the core's cpu layer loads.
 *
 * The contract is the core's, not this package's: `engine.js` in the cpu
 * layer says what an engine factory takes and what the runtime it returns
 * must answer, and this module is its implementation. The core reaches this
 * file through a module URL in its configuration, never through an import.
 *
 * The core's cork host runs over a memory laid out as this package translates
 * against, so it also needs that layout and the arithmetic that sizes the
 * memory. Those are re-exported here for the same reason `createEngine` is:
 * the host reaches them through the module URL, never through an import.
 *
 * @typedef {import('../../core/src/layers/cpu/engine.js').EngineEnv} EngineEnv
 * @typedef {import('../../core/src/layers/cpu/engine.js').Runtime} Runtime
 */

import { createCorkRuntime, translatorWorkerUrl } from './runtime/runtime.js';

/** The version of the core's engine contract (`ENGINE_CONTRACT` in its `engine.js`) this implements. */
export const contract = 2;

/** This package's version, which the core names the processor after. */
export { VERSION as version } from './version.js';
import { replaySlice } from './testing/differential.js';

export {
    ownLayout, executorLayout, executorBytes, sharedLayout, inRun, runReach,
    NULL_RANGE, pageFlagsAt,
    basesOf, pagesFor, layoutId, Tables,
    LOW_SPACE, SPACES, spaceBits, mmuBytes,
    tablesSize, blockFields, writeStackBounds, mmuAt, nullFrameOf,
    LOW_STATE, WRAP_SLACK, WRAP_WORD,
    STATE_BLOCK_SIZE, STATE_BLOCK_SIZE_64, stateBlockSize, PAGE, apicWord,
} from './runtime/layout.js';
export { decode } from './decode/decoder.js';
export { createWriteTrace, storeObserver, writeTraceBytes } from './runtime/write-trace.js';
export { interpret, blockState, forgetRuns } from './interp.js';
export { interpret64, blockState64 } from './interp64.js';
export {
    createWasmInterpreter, loadInterpreter, WasmExit, WASM_INTERPRETER_AREA,
    WASM_INTERPRETER_STATICS, WASM_INTERPRETER_STATICS_AT, HOT_SLOTS,
} from './interp-wasm.js';
export { eflagsOf, setEflags } from './emit/flags.js';
export { sharedCodeBytes } from './runtime/shared-code.js';
export { sharedModulesOf } from './runtime/shared-modules.js';
export { memory64 } from './wasm/features.js';
export { snapshot, restore, compare } from './testing/snapshot.js';
export { readUndoLog, resetUndoLog, spansOf, wrappedAddress } from './emit/memory.js';
export { mapFramesThrough } from './runtime/layout.js';
export { slotOf } from './runtime/entries.js';
export { replaySlice, translatorWorkerUrl };
export { createMachine } from './machine.js';
export { settingProblems } from './runtime/setting-shapes.js';
export { regionModule } from './region-module.js';
/** How a translation's record is kept: compressed, laid and read back. */
export * as recordFrames from './runtime/record-frame.js';

/**
 * Builds a runtime over the memory and layout the core hands in.
 *
 * @param {EngineEnv} env
 * @returns {Runtime}
 */
export function createEngine(env){
    return createCorkRuntime(env);
}
