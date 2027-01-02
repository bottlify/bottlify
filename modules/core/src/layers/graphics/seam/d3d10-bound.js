/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a Direct3D 10 or 11 device has bound, kept in its block in guest memory by the routines that
 * bind it and handed out by the getters beside them (`d3d10-inguest.js`): the host's side. The
 * block has a turn, and every entry the turn it was written in. A call of the host's that may bind
 * anything moves the turn on, which puts all of them out of date at once; the host's own getter
 * then says what it handed out.
 */

/** Byte offsets in the device's block, after the ring's words (`SHADOW`), and the entries' numbers:
 * an entry is a word - a pointer, a count, a topology - and its turn. */
export const BOUND10 = Object.freeze({
    /** The references a getter took and could not hand out, which the host gives back. */
    TURN: 6144, OWED: 6148, ENTRIES: 6160, STREAM_WORDS: 10264, INDEX_WORDS: 10392,
    BLEND_WORDS: 10400, STENCIL_WORD: 10420, VIEWPORT_WORDS: 10424, SCISSOR_WORDS: 10808,
    OWED_LIST: 11064, END: 11064 + 129 * 4,
    STAGES: { VS: 0, PS: 160, GS: 320 }, CONSTANTS: 1, SAMPLERS: 16, RESOURCES: 32,
    LAYOUT: 480, TOPOLOGY: 481, INDICES: 482, RASTERIZER: 483, BLEND: 484, DEPTH_STATE: 485,
    VIEWPORTS: 486, SCISSORS: 487, STREAMS: 488, TARGETS: 504, DEPTH_VIEW: 512, COUNT: 513,
    /** What a shader's view has beside its pointer where only shaders can bind its resource: no
     * target or unordered view of it unbinds this one. */
    PLAIN_VIEW: 1,
});

/**
 * Where a getter's pointers go among the entries: the first, how many places there are, and the
 * arguments that say which of them, how many (-1: the first, or one) and where the program has
 * them written. `words` go with them: an argument, its place in the block and from one to the next.
 *
 * @typedef {{ entry: number, places: number, start: number, count: number, out: number,
 *     words: readonly { arg: number, at: number, step: number, many?: number }[] }} Run
 */
/** Of each getter the host makes, its runs. @type {Map<string, readonly Run[]>} */
const RUNS = new Map();

/** @type {Run['words']} */
const NO_WORDS = Object.freeze([]);
/** @param {number} entry @param {number} [out] @param {Run['words']} [words] @returns {Run[]} */
const single = (entry, out = 0, words = NO_WORDS)=>
    // cold: as the module is read.
    [{ entry, places: 1, start: -1, count: -1, out, words }];
/** @param {number} entry @param {number} places @param {Run['words']} [words] @returns {Run[]} */
const several = (entry, places, words = NO_WORDS)=>
    // cold: as the module is read.
    [{ entry, places, start: 0, count: 1, out: 2, words }];

(()=>{
    for (const stage of /** @type {const} */ (['VS', 'PS', 'GS']))
    {
        const first = BOUND10.STAGES[stage];
        RUNS.set(`${stage}GetShader`, single(first));
        RUNS.set(`${stage}GetConstantBuffers`, several(first + BOUND10.CONSTANTS, 14));
        RUNS.set(`${stage}GetSamplers`, several(first + BOUND10.SAMPLERS, 16));
        RUNS.set(`${stage}GetShaderResources`, several(first + BOUND10.RESOURCES, 128));
    }
    RUNS.set('IAGetInputLayout', single(BOUND10.LAYOUT));
    RUNS.set('RSGetState', single(BOUND10.RASTERIZER));
    RUNS.set('IAGetVertexBuffers', several(BOUND10.STREAMS, 16, [
        { arg: 3, at: BOUND10.STREAM_WORDS, step: 8 },
        { arg: 4, at: BOUND10.STREAM_WORDS + 4, step: 8 }]));
    RUNS.set('IAGetIndexBuffer', single(BOUND10.INDICES, 0, [
        { arg: 1, at: BOUND10.INDEX_WORDS, step: 4 },
        { arg: 2, at: BOUND10.INDEX_WORDS + 4, step: 4 }]));
    RUNS.set('OMGetBlendState', single(BOUND10.BLEND, 0, [
        { arg: 1, at: BOUND10.BLEND_WORDS, step: 4, many: 4 },
        { arg: 2, at: BOUND10.BLEND_WORDS + 16, step: 4 }]));
    RUNS.set('OMGetDepthStencilState', single(BOUND10.DEPTH_STATE, 0, [
        { arg: 1, at: BOUND10.STENCIL_WORD, step: 4 }]));
    RUNS.set('OMGetRenderTargets', Object.freeze([
        { entry: BOUND10.TARGETS, places: 8, start: -1, count: 0, out: 1, words: NO_WORDS },
        single(BOUND10.DEPTH_VIEW, 2)[0]]));
})();

/** The host's calls that bind nothing: after any other, what the block has bound is out of date. */
const BINDS_NOTHING = new RegExp('Get|^(Present1?|Draw\\w*|Dispatch\\w*|Map|Unmap|Copy\\w+|Begin'
    + '|End|Update\\w+|Clear(RenderTarget|DepthStencil|Unordered)\\w+|Generate\\w+|Resolve\\w+'
    + '|Flush|SetPrivateData\\w*)$');
/** @param {string} name  a method's of the interface the host makes it for */
export const mayBind = name=>!BINDS_NOTHING.test(name);
/** @param {string} name  whether it is a getter the block answers in the guest */
export const isBoundGetter = name=>RUNS.has(name);

/** D3D10_BIND_VERTEX_BUFFER, _INDEX_BUFFER, _CONSTANT_BUFFER and _SHADER_RESOURCE. */
const BOUND_BY_READERS = 15;
const plain = ()=>BOUND10.PLAIN_VIEW;
/**
 * A view for shaders, marked before it is published where nothing else can bind its resource: the
 * getters in the guest hand out no other.
 *
 * @param {any} view
 */
export const markView = view=>{
    if ((view.resource.desc.BindFlags & ~BOUND_BY_READERS) === 0)
    {
        view.guestState = plain;
    }
    return view;
};

/** Whether the program has room for all of a run: what it did not ask for is not known.
 * @param {readonly number[]} args @param {number} out @param {Run['words']} words */
const givenAll = (args, out, words)=>{
    let all = args[out] !== 0;
    for (let w = 0; w < words.length; w++)
    {
        all &&= args[words[w].arg] !== 0;
    }
    return all;
};

/**
 * @param {import('../../../system/port.js').Port} guest
 * @param {number} block  the device's, all zeros: no entry of it is of any turn
 * @param {(pointer: number) => any} objectAt
 */
export function createBound10(guest, block, objectAt){
    const entriesAt = block + BOUND10.ENTRIES;
    /** Where the entries' words lie, where they lie together. */
    const lie = { words: new Int32Array(0), at: 0 };
    guest.set32(block + BOUND10.TURN, 1);
    return {
        /** A call the host makes binds something, or may: no getter answers of what was before. */
        outOfDate(){
            guest.set32(block + BOUND10.TURN, (guest.u32(block + BOUND10.TURN) + 1 >>> 0) || 1);
        },
        /**
         * An object went with its interfaces: another may have one of its pointers next, and is
         * not what was bound.
         *
         * @param {Iterable<number>} pointers
         */
        forget(pointers){
            const together = guest.placedWords(entriesAt, BOUND10.COUNT * 2, lie);
            // cold: once an object.
            for (const pointer of pointers)
            {
                for (let at = 0; at < BOUND10.COUNT * 2; at += 2)
                {
                    const bound = together ? lie.words[lie.at + at]
                        : guest.u32(entriesAt + at * 4);
                    (bound | 0) === (pointer | 0) && guest.set32(entriesAt + at * 4 + 4, 0);
                }
            }
        },
        /**
         * What a getter of the host's handed out, for the guest's to hand out next.
         *
         * @param {string} name @param {readonly number[]} args  as the program gave them
         */
        note(name, args){
            const runs = /** @type {readonly Run[]} */ (RUNS.get(name));
            const turn = guest.u32(block + BOUND10.TURN);
            for (let k = 0; k < runs.length; k++)
            {
                const { entry, places, start, count, out, words } = runs[k];
                const from = start < 0 ? 0 : args[start] >>> 0;
                const many = Math.min(count < 0 ? 1 : args[count] >>> 0, places - from);
                if (!givenAll(args, out, words))
                {
                    continue;
                }
                for (let w = 0; w < words.length; w++)
                {
                    const { arg, at, step, many: beside = many } = words[w];
                    for (let one = 0; one < beside; one++)
                    {
                        guest.set32(block + at + (from + one) * step,
                            guest.u32(args[arg] + one * 4));
                    }
                }
                for (let one = 0; one < many; one++)
                {
                    const to = entriesAt + (entry + from + one) * 8;
                    guest.set32(to, guest.u32(args[out] + one * guest.pointerSize));
                    guest.set32(to + 4, turn);
                }
            }
        },
        /** References a getter in the guest took for a call that became the host's, given back. */
        payOwed(){
            const count = guest.u32(block + BOUND10.OWED);
            if (count === 0)
            {
                return;
            }
            // cold: an object's last reference went on another thread as it was handed out.
            const owed = Array.from({ length: count }, (_, at)=>
                guest.u32(block + BOUND10.OWED_LIST + at * 4));
            guest.set32(block + BOUND10.OWED, 0);
            for (const pointer of owed)
            {
                pointer !== 0 && objectAt(pointer)?.release();
            }
        },
    };
}
