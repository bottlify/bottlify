/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What createApp's options may be, by name (`AppOptions`), and the check of them.
 * Written by tools/checks/check-option-shapes.mjs --write from the type: change that, not this.
 *
 * cold: once a run
 */

/** @typedef {string | [string, Shape]} Kinds */
/** @typedef {{ [key: string]: Kinds }} Shape */

/** @type {Shape} */
const SHAPE = {
    executable: 'object',
    cork: ['object', {
        moduleUrl: 'string',
        config: 'object',
        poolPerProcess: 'number',
        poolCapacity: 'number',
    }],
    media: ['object', {
        wasmBytes: 'object',
        wasmUrl: 'string',
        instance: '*',
    }],
    memorySize: 'number',
    residentMemory: 'number',
    machineMemory: 'number',
    tabMemory: 'number',
    memoryBudget: 'object',
    run: 'object',
    onRunMemory: 'function',
    turn: 'function',
    nap: 'function',
    memoryHolder: 'number',
    heapSize: 'number',
    heapBase: '"away"|number',
    traceStrings: 'boolean',
    unattended: ['boolean|object', {
        answer: 'function',
    }],
    driveGuestCalls: 'boolean',
    profileCalls: 'boolean',
    gpuAdapter: '"software"',
    gpuProfile: '"host"|"sm1"|"sm2"|"sm3"|"sm4"|"sm5"',
    sampleJs: 'boolean',
    watchBuffers: 'boolean|number',
    watchFileReads: 'boolean',
    pageHidden: 'function',
    record: 'number',
    watchImport: 'function',
    maxFps: 'number',
    log: ['object', {
        categories: 'object',
        capacity: 'number',
        bytes: 'number',
        sequenceBase: 'number',
        journal: '*',
        now: 'function',
        shaders: 'boolean',
    }],
    input: ['object', {
        deviceRows: 'boolean',
    }],
    audio: ['object', {
        drained: 'boolean',
        sampleRate: 'number',
        mp3: 'boolean',
        soundRows: 'boolean',
        memory: ['object', {
            table: 'object',
        }],
        beside: 'boolean',
        opened: 'function',
    }],
    windows: '"auto"|"win10"|"win2000"|"win7"|"winxp"',
    machine: '"amd64"|"x86"',
    layout: '"amd64"|"x86"',
    concurrency: '1|2|4',
    graphicsApi: '"directx10"|"directx11"|"directx7"|"directx8"|"directx9"|"opengl"',
    win32: ['object', {
        network: '*',
        http: 'function|object',
        trustedRoots: 'array',
        handleWords: 'boolean',
        userWords: 'array|boolean',
        faultWatch: ['object', {
            module: 'string',
            asked: 'object',
        }],
        steam: 'object',
    }],
    onCall: 'function',
    quantum: 'number',
    cpu: ['object', {
        cores: 'number',
        eager: 'boolean',
        placement: '"beside"|"concentrate"|"spread"',
        executorNeed: 'object',
        executorsAfterMs: 'number',
        fillerBeside: 'boolean',
        takeCode: 'boolean',
        posts: 'boolean',
        stretch: 'boolean',
        outlived: ['object', {
            space: 'function',
            thread: 'function',
        }],
        whileOutside: 'function',
        executorTranslators: ['object', {
            add: 'function',
            remove: 'function',
        }],
        executorWorker: 'object|string',
    }],
    sample: 'function',
    pacing: 'object',
    imagePath: 'string',
    commandLine: 'string',
    startDirectory: 'string',
    processId: 'number',
    system: '*',
    cache: ['object', {
        budget: 'number',
        hotMost: 'object',
        reader: '*',
        figures: 'function',
        join: 'function|null',
        serve: 'function|null',
        own: 'function|null',
        room: 'function|null',
        pageFile: 'null|object',
        home: 'object',
        answerAsked: 'function|null',
    }],
    relay: 'function',
    msiAt: 'null|number',
    startup: 'null|object',
    inheritedHandles: 'array',
    inheritedFiles: 'array',
    standardHandles: ['object', {
        input: 'number',
        output: 'number',
        error: 'number',
    }],
    consoleHandles: ['object', {
        input: 'number',
        output: 'number',
        error: 'number',
    }],
    pipeEnds: 'array',
    parentProcessId: 'number',
    startedBeside: 'boolean',
    environment: 'object',
    exitNotice: 'boolean',
    device: '*',
    gpu: 'object',
    graphics: ['object', {
        presenter: '*',
        compressedTextures: 'boolean',
        maxFrameLatency: 'number',
        rust: '"direct3d10"|boolean',
        videoMemory: 'number',
        guestCode: 'boolean',
        guestTraps: 'array',
        worker: '*',
        givenLocks: 'boolean',
        ringReads: '"compare"|"copy"|"draws"|"place"',
        lockTouches: 'boolean',
        driverRules: '"current"|"legacy"',
        display: ['object', {
            send: 'function',
            bytes: 'function',
            figures: 'function',
        }],
        raster: 'boolean',
        ringBytes: 'number',
        pipelines: 'object',
    }],
    screen: ['object', {
        width: 'number',
        height: 'number',
        bitsPerPixel: 'number',
    }],
    desktop: ['object', {
        picture: ['object', {
            width: 'number',
            height: 'number',
            bits: 'object',
        }],
    }],
    storage: '*',
    pageFile: ['"local"|boolean|object', {
        root: '*',
    }],
    sleeps: 'boolean|function',
    watchLeft: 'boolean',
    id: 'string',
    files: 'array',
    discs: 'array',
    bundle: ['object', {
        fetch: 'function',
        local: 'boolean',
        store: '*',
        id: 'string',
        revision: 'number',
        prefix: 'string',
        evictOthers: 'boolean',
        prefetch: 'boolean',
        preload: 'boolean',
        progress: 'function',
        indexSha256: 'string',
        retry: ['object', {
            attempts: 'number',
            baseDelayMs: 'number',
            maxDelayMs: 'number',
            stallMs: 'number',
        }],
        layers: 'array',
    }],
    layers: 'array',
    sidecarHooks: ['object', {
        spec: ['object', {
            hooks: 'array',
        }],
        source: 'string',
    }],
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
export function optionProblems(given, at = '', shape = SHAPE){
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
            wrong.push(...optionProblems(value, `${at}${key}.`, kinds[1]));
        }
    }
    return wrong;
}
