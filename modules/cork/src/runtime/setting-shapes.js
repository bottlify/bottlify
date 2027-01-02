/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the translator's settings may be, by name (`EngineConfig`), and the check of them.
 * Written by tools/checks/check-option-shapes.mjs --write from the type: change that, not this.
 *
 * cold: once a run
 */

/** @typedef {string | [string, Shape]} Kinds */
/** @typedef {{ [key: string]: Kinds }} Shape */

/** @type {Shape} */
const SHAPE = {
    openAhead: 'function',
    translateFirst: 'boolean',
    interpretedBy: 'boolean|number',
    checkEmitter: 'boolean',
    emitRust: '"alone"|"counted"|"layers"|boolean',
    hotThreshold: 'number',
    moduleBytes: 'number',
    cutStored: 'boolean',
    sharedWholeBytes: 'number',
    sharedModulePart: 'number',
    hotDecay: 'number',
    warmCode: 'boolean',
    knownHeld: 'number',
    maxRegionBlocks: 'number',
    hashSlots: 'number',
    precise: 'boolean',
    pagesAtTouch: 'boolean',
    flatSpace: 'boolean',
    checkReads: 'boolean|null',
    tablesZeroed: 'boolean',
    onLoss: 'function|null',
    atomic: 'boolean',
    blockProfile: 'boolean',
    blockProfileFrom: 'number',
    copyCauses: 'boolean',
    heldDigests: 'boolean',
    madeLog: '"rows"|boolean',
    regionRows: 'boolean',
    firstCallBytes: 'number',
    tableAfter: 'number',
    tableWait: 'number',
    enteredMs: 'number',
    timings: 'boolean',
    cacheVersion: 'number',
    traceStore: 'boolean',
    batchRegions: 'number',
    maxBatchRegions: 'number',
    gatherMs: 'number',
    maxQueued: 'number',
    missThreshold: 'number',
    leaveOut: 'array',
    trapPort: 'number',
    feed: '"frame"|"slice"',
    worker: '"here"|boolean',
    workerUrl: 'string',
    doorbell: ['object', {
        posted: ['object', {
            buffer: 'object',
            index: 'number',
        }],
        bell: ['object', {
            buffer: 'object',
            index: 'number',
        }],
    }],
    run: 'object',
    sharedCode: ['null|object', {
        at: 'number',
        index: 'number',
    }],
    engine: 'string',
    codeByBytes: 'boolean',
    awaited: 'function',
    inFlightMs: 'number',
    formingMarkMs: 'number',
    store: 'null|object',
    bundleId: 'string',
    translate: 'boolean',
    alignedVectors: 'boolean',
    crossTailCalls: 'boolean',
    callDepth: 'number',
    wasmInterpreter: 'boolean',
    volatileAfter: 'number',
    volatileWindowMs: 'number',
    volatileHoldMs: 'number',
    countTransfers: 'boolean',
    checkTransfers: 'boolean',
    watchWrites: 'array',
    checkStale: 'boolean',
    interpretRange: 'array|null',
    relinkAfter: 'number',
    relinkQuiet: 'number',
    relinkWait: 'number',
    relinkRegions: 'number',
    absorb: 'boolean',
    mergeAfter: 'number',
    relinkLive: 'number',
    relinkPauseMs: 'number',
    relinkCold: 'number',
    coldShare: 'number',
    deadShare: 'number',
    relinkUnrun: 'boolean',
    summaries: 'boolean',
    dispatch: 'boolean',
    leafCalls: 'boolean',
    translateOnce: 'boolean',
    switchOnce: 'boolean',
    formsApart: 'boolean',
    helpers: 'boolean',
    helpersAlso: 'array',
    leafBytes: 'number',
    formDepth: 'number',
    coldReach: 'number',
    callTargets: 'boolean',
    reformWait: 'number',
    predictAfter: 'number',
    callWindow: 'number',
    callReturn: 'boolean',
    doorstep: 'boolean',
    wasmRuntime: 'boolean',
    emptyCalls: 'boolean',
    exactNaN: 'boolean',
    wideFirst: 'boolean',
    floatSingles: 'boolean',
    x87Shapes: 'boolean',
    checkedAfter: 'number',
    looseStacks: 'boolean',
    translators: 'number',
    cacheBytes: 'number',
    codeRoom: 'number',
    coldMs: 'number',
    charge: ['null|object', {
        take: 'function',
        overdraw: 'function',
        give: 'function',
    }],
    mapIn: 'function|null',
    codeCount: 'null|object',
    sharedCharge: ['null|object', {
        take: 'function',
        give: 'function',
    }],
    letGo: 'function|null',
    sharedModuleBytes: 'number',
    holdMs: 'number',
    yieldChunk: 'number',
    sliceMs: 'number',
    lowBlock: 'boolean',
    clock: '"host"|"virtual"',
};

/** @param {string} kind @param {unknown} value */
const isOf = (kind, value)=>(kind === 'null' ? value === null : kind === 'array'
    ? Array.isArray(value) : kind === 'object' ? typeof value === 'object' && value !== null
        && !Array.isArray(value) : kind === 'number' ? typeof value === 'number'
        && !Number.isNaN(value) : typeof value === kind || JSON.stringify(value) === kind);

/** @param {string[]} kinds @param {unknown} value */
const isOneOf = (kinds, value)=>kinds.some(kind=>isOf(kind, value));

/** @param {unknown} value */
const shown = value=>(value === null ? 'null' : Array.isArray(value) ? 'an array'
    : typeof value === 'object' ? 'an object' : JSON.stringify(value) ?? typeof value);

/**
 * What is wrong with what was given, a line each: a name nothing reads, a value of another kind.
 *
 * @param {unknown} given @param {string} [at]  where it lies, for the lines
 * @param {Shape} [shape]
 * @returns {string[]}
 */
export function settingProblems(given, at = '', shape = SHAPE){
    /** @type {string[]} */
    const wrong = [];
    for (const key of Object.keys(given ?? {}))
    {
        const value = /** @type {any} */ (given)[key];
        const kinds = Object.hasOwn(shape, key) ? shape[key] : null;
        const said = Array.isArray(kinds) ? kinds[0] : kinds;
        if (value === undefined || said === '*')
        {
            continue;
        }
        if (said === null)
        {
            wrong.push(`${at}${key} is no setting this engine has`);
        }
        else if (!isOneOf(said.split('|'), value))
        {
            wrong.push(`${at}${key} is ${shown(value)}, where it takes ${
                said.replaceAll('|', ' or ')}`);
        }
        else if (Array.isArray(kinds) && isOf('object', value))
        {
            wrong.push(...settingProblems(value, `${at}${key}.`, kinds[1]));
        }
    }
    return wrong;
}
