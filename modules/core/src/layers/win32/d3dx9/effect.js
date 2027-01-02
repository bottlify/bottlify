/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The effect framework of D3DX: ID3DXEffect, ID3DXEffectPool and
 * ID3DXEffectCompiler, and the functions that make them.
 *
 * An effect is read from HLSL source (`effect-model.js`): parameters, techniques,
 * passes, and the shaders the passes compile. Here it becomes the objects a
 * program holds. Parameters keep their values host-side, as the DWORDs D3DX keeps;
 * handles are blocks of guest memory holding the parameter's full name, so a
 * handle given back is found by its address and a name given instead finds the
 * same parameter -- D3DX takes either. A handle of one effect given to another
 * names the parameter of the first, as it does in D3DX, whose handles are pointers.
 *
 * Begin, BeginPass and CommitChanges put a pass on the program's device through
 * the device's own methods (or the program's state manager, when it set one): the
 * pass's states in the order written, each shader followed by its constants -- the
 * parameters of the same names, laid out by the shader's constant table -- and the
 * sampler states of the samplers it reads. CommitChanges sets again only what a
 * parameter written since has changed. Begin records what the technique sets in a
 * state block, unless told not to, and End puts it back.
 *
 * Parameters declared `shared` are shared by every effect made with the same pool:
 * the first effect to declare one gives it its value, and a write through any of
 * them is seen by all.
 *
 * What differs from D3DX, and is said where it happens:
 * - A compiled effect (fx_2_0 bytecode) is read by `effect-binary.js`, with the
 *   expressions fxc left to evaluate (a state's FXLC, a shader's preshader). The
 *   effect compiler reads only source, and its CompileEffect hands back this
 *   layer's own container -- the source, its macros and the files it included --
 *   which D3DXCreateEffect takes back.
 * - The effect holds no reference on the textures set into its parameters.
 *   GetTexture and GetValue of a texture do add the one the caller releases.
 */

import { struct, write } from '../../../system/layout.js';
import { guestFields } from '../../../system/port.js';
import { createComObject } from '../ole32/objects.js';
import { DEVICE, UNKNOWN_ADDREF, UNKNOWN_RELEASE, createDeviceCalls } from './device.js';
import { elementOf } from './constant-layout.js';
import { parseConstantTable, registerValues } from './constants.js';
import { TABLE } from './preshader.js';
import { PARAMETER, PC, PT, buildEffect, isSampler, isShader, isTexture } from './effect-model.js';
import { FX_2_0, readCompiledEffect } from './effect-binary.js';
import { NO_ROOM } from '../kernel32/vfs.js';
import { ImageBytes } from '../../media/internal/encoded-image.js';
import { imageInput } from '../common/image-work.js';
import { latin1, latinPart, sourceAt } from './source.js';
import { placeCompiled } from '../../../system/guest-code.js';
import { COMPILED as SETTERS_IN_GUEST } from './effect-setters.calls.js';
import { COMPILED as COMMIT_IN_GUEST } from './effect-commit.calls.js';
import { wholeAddress } from '../common/pointers.js';
import { bitsFloat, floatBits } from '../../../system/floats.js';
import { fnv1aLowBytes } from '../../../system/hash.js';
import { sameValue } from '../../../system/value-key.js';
import { keepBlock } from '../common/kept.js';

/** @typedef {import('../../../system/guest-code.js').CompiledGuestCode} CompiledGuestCode */
/** @typedef {import('../../../system/guest-code.js').GuestFunction} GuestFunction */

/** @typedef {import('./effect-model.js').EffectModel} EffectModel */
/** @typedef {import('./effect-model.js').ParamModel} ParamModel */
/** @typedef {import('./effect-model.js').StateModel} StateModel */
/** @typedef {import('./effect-model.js').PassModel} PassModel */
/** @typedef {import('./effect-model.js').TechniqueModel} TechniqueModel */
/** @typedef {import('./constants.js').Constant} Constant */
/** @typedef {import('../ole32/objects.js').ComMethod} ComMethod */

/** IID_ID3DXEffect: d3dx9_24 and _25, d3dx9_26, and every later version. */
export const IID_ID3DXEFFECT_25 = '{D165CCB1-62B0-4A33-B3FA-A92300305A11}';
export const IID_ID3DXEFFECT_26 = '{C7B17651-5420-490E-8A7F-923675A2D687}';
export const IID_ID3DXEFFECT = '{F6CEB4B3-4E4C-40DD-B883-8D8DE5EA0CD5}';
export const IID_ID3DXEFFECTPOOL = '{9537AB04-3250-412E-8213-FCD2F8677933}';
export const IID_ID3DXEFFECTCOMPILER = '{51B8A949-1A31-47E6-BEA0-4B30DB53F1E0}';

const D3D_OK = 0;
const S_FALSE = 1;
const E_FAIL = 0x80004005;
const E_NOTIMPL = 0x80004001;
const E_OUTOFMEMORY = 0x8007000e;

/**
 * The guest heap had no room for part of an effect: the one failure a maker
 * answers E_OUTOFMEMORY for. Any other error is a defect of this layer and
 * goes up whole, so it is never read as a full heap.
 */
class HeapFull extends RangeError {}
const D3DERR_INVALIDCALL = 0x8876086c;

/** D3DXFX_* flags. */
const FX = Object.freeze({ DONOTSAVESTATE: 1, DONOTSAVESHADERSTATE: 2,
    DONOTSAVESAMPLERSTATE: 4, NOT_CLONEABLE: 1 << 11, LARGEADDRESSAWARE: 1 << 17 });

/**
 * Each record an effect keeps in guest memory is slots as wide as the process's pointers, named
 * here in order: `recordsAt` places them at a width, and the guest code has their numbers.
 */
/**
 * A parameter's handle is a record in guest memory, which the setters that
 * run in the guest (`effect-setters.js`) read: its type, class, rows,
 * columns, elements and bytes, where its data is, and where its store's
 * version is. The records are in one arena, whose bounds the effect's block
 * names, so the guest tells a handle of ours from a name a program passes
 * without reading the name. A record let go of is marked `RETIRED`, a type
 * no setter takes.
 */
const HANDLE_SLOTS = ['TYPE', 'CLASS', 'ROWS', 'COLUMNS', 'ELEMENTS', 'BYTES', 'DATA', 'VERSION'];
const RETIRED = 0xffffffff;
/**
 * What an arena holds, 8 192 records or 4 096 at 64 bits, or more for an effect that needs
 * more: each effect's records are in one arena, whose bounds its block names. One for every
 * effect ran out under the Battlefield 2 demo's 1 394, and every parameter after it was set
 * on the host.
 */
const ARENA_BYTES = 256 << 10;
/**
 * The effect's block, its interface's state word: whether a parameter block
 * is being recorded (when the setters are the host's), the arena's bounds,
 * the clock's address, the table of the pass begun, that pass's number (0
 * for none), the passes of the technique begun (a count, then each pass's
 * table or 0 and its number; 0 when none is begun), where `Walk` is
 * (`effect-commit.js`), whether a technique is begun and the flags it was
 * begun with, the current technique's record (`TECHNIQUE`) and the
 * techniques (a count, then each one's handle and record), the table of the
 * parameters' names (`nameTable`, 0 where a name is no handle) and where
 * `Resolve` is (`effect-setters.js`).
 */
const EFFECT_BLOCK_SLOTS = ['RECORDING', 'ARENA', 'ARENA_BYTES', 'CLOCK', 'COMMIT', 'ACTIVE',
    'PASSES', 'WALK', 'STARTED', 'FLAGS', 'TECHNIQUE', 'TECHNIQUES', 'NAMES', 'RESOLVE'];

/**
 * A technique's record in guest memory: its passes as the block's PASSES
 * lists them for the state manager set, and its state blocks by the two
 * Begin flags that choose one (D3DXFX_DONOTSAVESHADERSTATE and
 * D3DXFX_DONOTSAVESAMPLERSTATE, halved: a number of slots).
 */
const TECHNIQUE_SLOTS = ['PASSES', 'SAVED', 'SAVED_SHADERS', 'SAVED_SAMPLERS', 'SAVED_BOTH'];

/**
 * A pass's commit table, which CommitChanges in the guest walks
 * (`effect-commit.js`): the device (or the state manager the program set),
 * where the pass's date is, how many
 * entries, a scratch block for constants, how many triggers, how many stale
 * pairs, the triggers -- versions whose change sends the commit to the host --
 * the stale pairs -- an expression's input version and its cell's date
 * (`CELL`), the input newer than the cell sending BeginPass and the commit to
 * the host, which works the expression out again -- then the entries, each
 * a kind (`COMMIT_KIND`), the version that says it changed, the device
 * setter's slot, two arguments, the data, a mode and the setter's arity.
 */
const COMMIT_SLOTS = ['DEVICE', 'APPLIED', 'ENTRIES', 'SCRATCH', 'TRIGGERS', 'STALE'];
/**
 * A state expression's cell in guest memory: the word the state was last set
 * to from it, the clock's reading before that evaluation -- every input
 * written since is dated later -- and the expression as a program the guest
 * works out again itself (`EXPRESSION`), zero for one that is the host's.
 */
const CELL_SLOTS = ['VALUE', 'DATE', 'PROGRAM'];
/**
 * A state expression as the guest's Evaluate runs it (`effect-commit.js`): how
 * many inputs and instructions, where its registers are (doubles: literals,
 * then inputs, temporaries and outputs), how many, the first not a literal,
 * the result's register and how it becomes the state's word (`RESULT`). Then
 * each input: the parameter's data, its type (0 float, 1 int, 2 bool), words,
 * first register, and 1 or 4 registers from one word to the next. Then each
 * instruction: opcode, inputs, components, whether the first is a scalar, and
 * the registers of the three inputs and the output.
 */
const EXPRESSION_SLOTS = ['INPUTS', 'INSTRUCTIONS', 'REGISTERS', 'SLOTS', 'FIRST', 'RESULT',
    'MODE'];

/** @template {string} K @param {K[]} names @param {number} width */
const slotsAt = (names, width)=>Object.freeze(/** @type {Record<K | 'SIZE', number>} */ (
    Object.fromEntries([...names, 'SIZE'].map((name, slot)=>[name, slot * width]))));
/** Each record's offsets and size at a pointer's width. @param {number} width */
export const recordsAt = width=>({
    HANDLE: slotsAt(HANDLE_SLOTS, width), EFFECT_BLOCK: slotsAt(EFFECT_BLOCK_SLOTS, width),
    TECHNIQUE: slotsAt(TECHNIQUE_SLOTS, width), COMMIT: slotsAt(COMMIT_SLOTS, width),
    CELL: slotsAt(CELL_SLOTS, width), EXPRESSION: slotsAt(EXPRESSION_SLOTS, width),
});
/**
 * How an expression's first output becomes the state's word, as `valueOf`
 * makes it: a float's bits, a bool's as a float, an int's as a float, a bool,
 * an int, a float truncated into a dword.
 */
const RESULT = Object.freeze({ FLOAT: 0, BOOL_FLOAT: 1, INT_FLOAT: 2, BOOL: 3, INT: 4,
    FLOAT_DWORD: 5 });
/**
 * The preshader operations the guest works out to the bit, by opcode, and
 * how many inputs each takes: no sine or cosine, which the x87 takes only
 * below 2^63, no exponent, arc sine or arc cosine, which it has no one
 * instruction for.
 */
const EVALUATED = new Map([[256, 1], [257, 1], [259, 1], [260, 1], [262, 1], [263, 1], [268, 1],
    [512, 2], [513, 2], [514, 2], [515, 2], [516, 2], [517, 2], [518, 2], [520, 2], [768, 3],
    [1280, 2]]);
/**
 * The kinds of a commit entry: constants as the parameter's words, as bools
 * of an int's or of a float's, as floats of an int's or of a bool's, as ints
 * of a float's; a state the parameter's word; a state an expression copies
 * from an int or bool parameter, or from a float one (mode bit 0 the state a
 * bool, bit 1 the parameter a bool).
 */
const COMMIT_KIND = Object.freeze({ WORDS: 1, BOOLS: 2, FLOAT_BOOLS: 3, INT_FLOATS: 4,
    BOOL_FLOATS: 5, FLOAT_INTS: 6, STATE: 7, COPIED: 8, COPIED_FLOAT: 9,
    OBJECT: 10 });

/** The descriptions ID3DXBaseEffect writes, D3DXEFFECT_DESC to D3DXFUNCTION_DESC (d3dx9effect.h). */
const DESCRIPTIONS = Object.freeze({
    EFFECT: struct([['Creator', 'ptr'], ['Parameters', 'u32'], ['Techniques', 'u32'],
        ['Functions', 'u32']]),
    PARAMETER: struct([['Name', 'ptr'], ['Semantic', 'ptr'], ['Class', 'u32'], ['Type', 'u32'],
        ['Rows', 'u32'], ['Columns', 'u32'], ['Elements', 'u32'], ['Annotations', 'u32'],
        ['StructMembers', 'u32'], ['Flags', 'u32'], ['Bytes', 'u32']]),
    TECHNIQUE: struct([['Name', 'ptr'], ['Passes', 'u32'], ['Annotations', 'u32']]),
    PASS: struct([['Name', 'ptr'], ['Annotations', 'u32'], ['pVertexShaderFunction', 'ptr'],
        ['pPixelShaderFunction', 'ptr']]),
    FUNCTION: struct([['Name', 'ptr'], ['Annotations', 'u32']]),
});

/** The tag of this layer's own compiled effect: 'BTFX'. */
const CONTAINER = 0x58465442;

/** D3DVERTEXTEXTURESAMPLER0: a vertex shader's samplers are numbered from it. */
const VERTEX_SAMPLER_BASE = 257;

/** The creator D3DX names in an effect's description. */
const CREATOR = 'D3DX Effect Compiler';

/** IDirect3DDevice9's slots this file calls beyond `device.js`'s. */
const DEVICE_MORE = Object.freeze({
    SetMaterial: 49, SetLight: 51, LightEnable: 53, BeginStateBlock: 60, EndStateBlock: 61,
    SetNPatchMode: 79, CreateVertexShader: 91, SetVertexShaderConstantF: 94,
    SetVertexShaderConstantI: 96, SetVertexShaderConstantB: 98, CreatePixelShader: 106,
    SetPixelShaderConstantF: 109, SetPixelShaderConstantI: 111, SetPixelShaderConstantB: 113,
});

/** IDirect3DStateBlock9::Capture and Apply; IDirect3DBaseTexture9::GetLevelDesc. */
const STATEBLOCK = Object.freeze({ Capture: 4, Apply: 5 });
const TEXTURE_GETLEVELDESC = 17;

/**
 * Where each setter is, on the device and on ID3DXEffectStateManager (whose
 * methods follow IUnknown's in the order of the device's own).
 *
 * @type {Record<string, [number, number]>}
 */
const SETTERS = {
    SetTransform: [DEVICE.SetTransform, 3], SetMaterial: [DEVICE_MORE.SetMaterial, 4],
    SetLight: [DEVICE_MORE.SetLight, 5], LightEnable: [DEVICE_MORE.LightEnable, 6],
    SetRenderState: [DEVICE.SetRenderState, 7], SetTexture: [DEVICE.SetTexture, 8],
    SetTextureStageState: [DEVICE.SetTextureStageState, 9],
    SetSamplerState: [DEVICE.SetSamplerState, 10], SetNPatchMode: [DEVICE_MORE.SetNPatchMode, 11],
    SetFVF: [DEVICE.SetFVF, 12], SetVertexShader: [DEVICE.SetVertexShader, 13],
    SetVertexShaderConstantF: [DEVICE_MORE.SetVertexShaderConstantF, 14],
    SetVertexShaderConstantI: [DEVICE_MORE.SetVertexShaderConstantI, 15],
    SetVertexShaderConstantB: [DEVICE_MORE.SetVertexShaderConstantB, 16],
    SetPixelShader: [DEVICE.SetPixelShader, 17],
    SetPixelShaderConstantF: [DEVICE_MORE.SetPixelShaderConstantF, 18],
    SetPixelShaderConstantI: [DEVICE_MORE.SetPixelShaderConstantI, 19],
    SetPixelShaderConstantB: [DEVICE_MORE.SetPixelShaderConstantB, 20],
};

/** The constant setters, by register set (D3DXREGISTER_SET) and stage. */
const CONSTANT_SETTERS = [
    ['SetVertexShaderConstantB', 'SetPixelShaderConstantB'],
    ['SetVertexShaderConstantI', 'SetPixelShaderConstantI'],
    ['SetVertexShaderConstantF', 'SetPixelShaderConstantF'],
];

/**
 * The shader-constant states: the setter, and how many values a register takes.
 *
 * @type {Record<string, [string, number]>}
 */
const CONSTANT_STATES = {
    vsconstf: ['SetVertexShaderConstantF', 4], vsconsti: ['SetVertexShaderConstantI', 4],
    vsconstb: ['SetVertexShaderConstantB', 1], psconstf: ['SetPixelShaderConstantF', 4],
    psconsti: ['SetPixelShaderConstantI', 4], psconstb: ['SetPixelShaderConstantB', 1],
};

const D3DXERR_INVALIDDATA = 0x88760b59;

/** The bytes of a pooled scratch block: 256 registers of four floats, a pass's most. */
const SCRATCH_BYTES = 4096;

/** INT_FLOAT_MULTI: how D3DX packs a colour into an int and back. */
const COLOR_SCALE = 255;

/** The NaN the processor makes of an operation with no answer: its sign is set. */
const INDEFINITE = 0xffc00000;

/**
 * @typedef {Object} EffectHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {{ publish: (object: any, interfaceId: string) => number }} [vtables]
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => any,
 *     allocateCode?: (bytes: number) => number }} [heap]
 * @property {(call: import('../../../system/steps.js').GuestCall) => Promise<number>} [callGuest]
 * @property {(steps: Steps) => any} [drive]
 *     Steps run by the bridge in the slice the call came in: what BeginPass and
 *     CommitChanges answer with, so a pass's states reach the program's state
 *     manager without a turn of the run loop for each.
 * @property {() => any} [currentThread]
 * @property {(path: string, use: (bytes: Uint8Array) => number | Promise<number>) =>
 *     Promise<number | typeof NO_ROOM | null>} [withHeldFile]
 *     `use` on a file read into the program's heap for the FromFile functions, held
 *     until `use` is done (`vfs.js` withHeldFile); without it they are refused.
 * @property {import('../common/image-work.js').ResourceReader} [resource]
 *     A module's resource, for the FromResource functions; without it they are refused.
 * @property {(record: { api: string, profile: string, entry: string,
 *     defines: [string, string][], flags: number, source: string,
 *     included: Record<string, string>, messages: string, tokens: Uint32Array | null })
 *     => void} [shaderCompiled]
 */

/** @typedef {import('./device.js').Steps} Steps */

/**
 * What `functions.js` lends: the buffer, the program's include and macros as
 * D3DXCompileShader reads them, and the constant table it hands out.
 *
 * @typedef {Object} EffectHelpers
 * @property {(out: number, bytes: Uint8Array) => number} giveBuffer
 * @property {(include: number, thread: any) =>
 *     (name: string, system: boolean) => Promise<string | null>} includer
 * @property {(at: number) => [string, string][]} macrosAt
 * @property {import('./compile-cache.js').Compile} compile
 * @property {(block: Uint8Array, version: number, out: number) => number} publishConstantTable
 */

/**
 * A store of parameter data: the DWORDs of one top-level parameter, and when they
 * were last written, in guest memory -- a word of the version, then the data on a
 * pointer's boundary --
 * where the setters that run in the guest write them. A shared parameter's
 * store is its pool's.
 *
 * @typedef {Object} Store
 * @property {number} at   The version word; the data follows it.
 */

/**
 * A D3DLIGHT9 or the D3DMATERIAL9 a pass's states build a part at a time, in the heap where the
 * device's setter reads it.
 *
 * @typedef {{ index: number, at: number, changed: boolean }} Built
 */

/**
 * @typedef {Object} Param
 * @property {ParamModel} model
 * @property {string | null} fullName   Null for an annotation of a technique or a pass.
 * @property {number} handle
 * @property {number} nameAt
 * @property {number} semanticAt
 * @property {Param[]} members
 * @property {Param[]} annotations
 * @property {Param | null} top   The top-level parameter it is part of; null for an annotation.
 * @property {Store} store
 * @property {number} offset   Where its data starts in the store.
 * @property {number} flags
 * @property {EffectState} effect
 * @property {Set<string>} [skip]
 */

/**
 * @typedef {Object} Shader
 * @property {number} pointer   The device's shader, or 0.
 * @property {boolean} pixel
 * @property {boolean} ok
 * @property {number} tokensAt   A copy of the bytecode, for GetPassDesc.
 * @property {{ constant: Constant, param: Param }[]} bindings
 * @property {import('./preshader.js').Preshader | null} preshader  Its constants
 *     computed from parameters, set after the bindings.
 */

/**
 * @typedef {Object} Pass
 * @property {PassModel} model
 * @property {number} handle
 * @property {number} nameAt
 * @property {Param[]} annotations
 * @property {number} appliedAt   Where the version of the last time its states were set
 *     is, in guest memory, which CommitChanges in the guest reads and dates.
 * @property {number} id   Its number in its effect, from 1: what the block's ACTIVE holds.
 * @property {Map<number, number>} [commits]   Its tables in guest memory, by the state
 *     manager they call (0 the device), 0 for a pass whose commit is the host's alone;
 *     absent until it is first begun.
 * @property {Map<number, number>} [begins]   The same tables where BeginPass may walk
 *     them too, 0 where a state of the pass is set only by the host's.
 * @property {Map<number, { version: number, date: number, what: string }[]>} [handOvers]
 *     what sends a commit of a table to the host, by state manager: a version that,
 *     newer than its date, does -- said when the host's CommitChanges finds one
 */

/**
 * @typedef {Object} Technique
 * @property {TechniqueModel} model
 * @property {number} handle
 * @property {number} nameAt
 * @property {Param[]} annotations
 * @property {Pass[]} passes
 * @property {Map<number, number>} saved   State blocks by the Begin flags they keep.
 * @property {Map<number, number>} [passList]   Its passes as the block's PASSES lists
 *     them, by the state manager their tables call.
 * @property {number} [record]   Its record (`TECHNIQUE`), where the effect has a block.
 */

/**
 * @typedef {{ at: number, size: number, used: number, retired: number[], effects: number }} Arena
 *     Records for handles: where, how many, how many handed out, those let go of, and how
 *     many live effects name it in their blocks -- none, and it goes back to the heap.
 */
/**
 * @typedef {Object} EffectState
 * @property {'effect' | 'compiler'} kind
 * @property {EffectModel} model
 * @property {{ source: string, defines: [string, string][], files: any[], flags: number }} origin
 * @property {number} device
 * @property {any} pool   The pool's COM object, or null.
 * @property {number} poolPointer
 * @property {number} flags
 * @property {Param[]} params
 * @property {Map<string, Param>} byName   Every parameter by its full name.
 * @property {Technique[]} techniques
 * @property {Technique | null} current
 * @property {Shader[]} shaders
 * @property {Map<number, Shader>} shaderByPointer
 * @property {{ handle: number, nameAt: number, name: string }[]} functions
 * @property {boolean} started
 * @property {number} beginFlags
 * @property {Pass | null} active   The pass begun, where the effect has no block (`activeOf`).
 * @property {Pass[]} passById   Every pass of every technique, by its `id` less one.
 * @property {number} manager
 * @property {Built[]} lights   Each light the states of its passes set a part of, by index.
 * @property {Built | null} material   The material, where one does.
 * @property {{ param: Param, at: number }[] | null} recording  each value as it was set, in
 *     a block of the heap of the value's size
 * @property {Map<number, { param: Param, at: number }[]>} blocks
 * @property {number[]} owned   Heap blocks that go with the effect.
 * @property {Set<string>} skip   Constants Ex was told not to set.
 * @property {number} block   Its block in guest memory (`EFFECT_BLOCK`), or 0.
 * @property {Arena | null} [arena]  Where its handles' records are, the bounds its block names.
 * @property {number} [commitScratch]   The block its commits in the guest gather constants in.
 * @property {Map<StateModel, number>} [cells]  Each state expression's cell (`CELL`) a table
 *     sets the state from.
 * @property {Map<ElementSource, { index: number, moved: number, date: number }>} picks
 *     The element each expression that picks one picked last, and when.
 * @property {number} version   Which ID3DXEffect layout it was handed out as.
 */

/** @typedef {Extract<import('./effect-model.js').ValueSource, { kind: 'element' }>} ElementSource */

/**
 * @param {EffectHost} host
 * @param {EffectHelpers} helpers
 * @param {{ version?: number }} [options]   The d3dx9 version whose ID3DXEffect layout is
 *     handed out; the latest layout when absent.
 */
export function createEffects(host, helpers, options = {}){
    const version = options.version ?? 43;
    const { guest } = host;
    /** A 64-bit process, whose setters are their x86-64 (`effect-setters.js`). */
    const long = guest.pointerSize === 8;
    const { HANDLE, EFFECT_BLOCK, TECHNIQUE, COMMIT, CELL, EXPRESSION } = recordsAt(
        guest.pointerSize);
    /** A record's slots, each written where it is. @param {number} at @param {number[]} values */
    const putSlots = (at, values)=>values.forEach((value, slot)=>
        guest.setPtr(at + slot * guest.pointerSize, value));
    /** A function's code at the process's width. @param {GuestFunction} built */
    const codeOf = built=>/** @type {CompiledGuestCode} */ (built.at(long ? 64 : 32));
    /** Every handle any effect of this process handed out, to what it names. @type {Map<number, any>} */
    const handles = new Map();
    const { method, methodStep, answerWith } = createDeviceCalls(host);
    const heap = ()=>/** @type {NonNullable<EffectHost['heap']>} */ (host.heap);
    /**
     * The clock that dates parameter writes and pass applications: a word of
     * guest memory, which the setters in the guest advance too.
     */
    let clockAt = 0;
    /** The arenas of handle records. @type {Arena[]} */
    const arenas = [];
    /** @param {Arena} arena */
    const roomIn = arena=>arena.retired.length + arena.size - arena.used;
    /**
     * An arena with room for `needed` records, one already made or a new one
     * of at least `ARENA_BYTES`; null where there is no memory for one.
     *
     * @param {number} needed @returns {Arena | null}
     */
    const arenaFor = needed=>{
        const found = arenas.find(arena=>roomIn(arena) >= needed);
        if (found)
        {
            return found;
        }
        const size = Math.max(ARENA_BYTES / HANDLE.SIZE, needed);
        const at = host.heap ? heap().allocate(size * HANDLE.SIZE) : 0;
        if (at === 0)
        {
            return null;
        }
        const made = { at, size, used: 0, retired: [], effects: 0 };
        arenas.push(made);
        return made;
    };
    /** A record for one of an effect's handles, from its arena, or 0. @param {EffectState} effect */
    const handleRecord = effect=>{
        const arena = effect.arena;
        if (!arena)
        {
            return 0;
        }
        if (arena.retired.length > 0)
        {
            return /** @type {number} */ (arena.retired.pop());
        }
        return arena.used < arena.size ? arena.at + HANDLE.SIZE * arena.used++ : 0;
    };
    /** @param {number} handle */
    const arenaOf = handle=>arenas.find(arena=>handle >= arena.at
        && handle < arena.at + arena.size * HANDLE.SIZE);
    /** @param {number} handle */
    const inArena = handle=>arenaOf(handle) !== undefined;
    /**
     * How many records an effect's handles take: its parameters, their
     * members and annotations, and its techniques' and passes' annotations.
     *
     * @param {EffectModel} model
     */
    const recordsOf = model=>{
        /** @param {any} p @returns {number} */
        const one = p=>1 + (p.members ?? []).reduce((/** @type {number} */ sum,
            /** @type {any} */ m)=>sum + one(m), 0) + (p.annotations ?? []).reduce(
            (/** @type {number} */ sum, /** @type {any} */ a)=>sum + one(a), 0);
        /** @param {any[]} list */
        const all = list=>(list ?? []).reduce((sum, p)=>sum + one(p), 0);
        return all(model.parameters) + (model.techniques ?? []).reduce((sum, t)=>sum
            + all(t.annotations) + (t.passes ?? []).reduce((within, pass)=>within
                + all(pass.annotations), 0), 0);
    };
    /** A handle's record written from its parameter, as it is now. @param {Param} p */
    const recordHandle = p=>{
        if (inArena(p.handle))
        {
            const m = p.model;
            putSlots(p.handle, [m.type, m.cls, m.rows, m.columns, m.elements, m.bytes,
                dataAt(p), p.store.at]);
        }
    };

    /** The clock's reading, advanced past it. */
    const tick = ()=>{
        if (clockAt === 0)
        {
            clockAt = heap().allocate(4);
            guest.set32(clockAt, 1);
        }
        const now = guest.u32(clockAt);
        guest.set32(clockAt, now + 1);
        return now;
    };
    /** A NUL-ended string, at most 4 KB. @param {number} at */
    const cString = at=>guest.cstr(at, 4096);
    /** @param {number} at */
    const wideString = at=>guest.wstr(at, 512 * 2);
    /** Text as D3DX's strings are: a byte a character, then a NUL. @param {string} text */
    const encode = text=>Uint8Array.from([...text, '\0'], c=>c.charCodeAt(0) & 0xff);
    /** @typedef {Uint8Array | import('../common/image-work.js').ResourceRange} Input */

    /** The creator's name, one copy for every effect. */
    let creatorAt = 0;

    /**
     * A block of the heap holding these strings one after another, each ended by
     * a NUL, owned by `owner`; the address of each.
     *
     * @param {number[]} owner @param {(string | null)[]} texts
     * @returns {number[]}  0 for a null string.
     */
    const strings = (owner, texts)=>{
        const parts = texts.map(s=>(s === null ? null : encode(s)));
        const size = parts.reduce((sum, p)=>sum + (p?.length ?? 0), 0);
        const base = heap().allocate(Math.max(size, 4));
        if (base === 0)
        {
            throw new HeapFull(`no room for ${size} bytes of names`);
        }
        owner.push(base);
        let at = base;
        return parts.map(p=>{
            if (p === null)
            {
                return 0;
            }
            guest.setBytes(at, p);
            at += p.length;
            return at - p.length;
        });
    };

    // ---- parameters ------------------------------------------------------------------

    /**
     * The runtime of a parameter and everything under it, its handles in the heap.
     *
     * @param {EffectState} effect @param {ParamModel} model @param {string | null} fullName
     * @param {Param | null} top @param {Store} store @param {number} offset
     * @returns {Param}
     */
    const makeParam = (effect, model, fullName, top, store, offset)=>{
        const [named, nameAt, semanticAt] = strings(effect.owned,
            [fullName ?? model.name, model.name, model.semantic]);
        const handle = handleRecord(effect) || named;
        /** @type {Param} */
        const param = { model, fullName, handle, nameAt, semanticAt, members: [], annotations: [],
            top, store, offset, flags: model.flags, effect };
        handles.set(handle, { kind: 'param', param });
        if (fullName !== null)
        {
            effect.byName.set(fullName, param);
        }
        let at = offset;
        param.members = model.members.map((member, i)=>{
            const name = fullName === null ? null : model.elements > 0 ? `${fullName}[${i}]`
                : `${fullName}.${member.name}`;
            const child = makeParam(effect, member, name, top ?? param, store, at);
            at += member.bytes;
            return child;
        });
        param.annotations = model.annotations.map(annotation=>annotationOf(effect, annotation,
            fullName === null ? null : `${fullName}@${annotation.name}`));
        recordHandle(param);
        return param;
    };

    /**
     * An annotation: a parameter of its own, with its own store, outside the tree
     * of a technique's or a pass's (whose annotations have no full name).
     *
     * @param {EffectState} effect @param {ParamModel} model @param {string | null} fullName
     */
    const annotationOf = (effect, model, fullName)=>{
        const store = newStore(model.bytes);
        const param = makeParam(effect, model, fullName, null, store, 0);
        param.top = null;
        fillDefaults(param);
        return param;
    };

    /** A store's version, and what puts the data after it on a pointer's boundary. */
    const STORE_HEAD = guest.pointerSize;
    /**
     * A store in guest memory, zeroed, dated now.
     *
     * @param {number} bytes @returns {Store}
     * @throws {HeapFull} when the heap has no room, which a maker answers E_OUTOFMEMORY
     */
    const newStore = bytes=>{
        const size = STORE_HEAD + Math.max(bytes, 4);
        const at = heap().allocate(size);
        if (at === 0)
        {
            throw new HeapFull(`no room for a parameter of ${bytes} bytes`);
        }
        guest.fill(at, 0, size);
        guest.set32(at, tick());
        return { at };
    };

    /**
     * Where the strings of a parameter's data are in it, each slot the owner of its text.
     *
     * @type {WeakMap<ParamModel, number[]>}
     */
    const stringsIn = new WeakMap();
    /** @param {ParamModel} model */
    const stringsOf = model=>{
        let found = stringsIn.get(model);
        if (!found)
        {
            found = [];
            let at = 0;
            for (const slot of model.init)
            {
                if ('string' in slot)
                {
                    found.push(at);
                }
                at += 'word' in slot ? 4 : guest.pointerSize;
            }
            stringsIn.set(model, found);
        }
        return found;
    };

    /** Lets go of data and the strings it owns. @param {ParamModel} model @param {number} data */
    const freeStrings = (model, data)=>{
        for (const at of stringsOf(model))
        {
            const text = guest.ptr(data + at);
            if (text !== 0)
            {
                heap().free(text);
            }
        }
    };

    /**
     * Lets go of a store: its strings and its block.
     *
     * @param {Store} store @param {ParamModel} model
     */
    const freeStore = (store, model)=>{
        freeStrings(model, store.at + STORE_HEAD);
        heap().free(store.at);
    };

    /**
     * A parameter's data copied from memory laid out as it is, each string's text into a copy the
     * data copied to owns; what it owned before is let go of once the copy is made, since the two
     * may be one.
     *
     * @param {ParamModel} model @param {number} data @param {number} from
     */
    const copyData = (model, data, from)=>{
        const owned = stringsOf(model);
        const before = owned.map(at=>guest.ptr(data + at));
        const texts = owned.map(at=>newText(guest.ptr(from + at)));
        guest.copy(data, from, model.bytes);
        owned.forEach((at, i)=>guest.setPtr(data + at, texts[i]));
        before.filter(Boolean).forEach(at=>heap().free(at));
    };

    /** A copy of a string in the heap, of none an empty one; 0 for no room. @param {number} from */
    const newText = from=>textBlock(from === 0 ? '' : cString(from));
    /** @param {string} text */
    const textBlock = text=>{
        const at = heap().allocate(text.length + 1);
        if (at !== 0)
        {
            guest.setBytes(at, encode(text));
        }
        return at;
    };

    /** When a store was last written. @param {Store} store */
    const versionOf = store=>guest.u32(store.at);

    /** When a pass's states were last set. @param {Pass} pass */
    const appliedOf = pass=>guest.u32(pass.appliedAt);

    /**
     * A word for a pass's date, never set: owned by the effect.
     *
     * @param {EffectState} effect
     * @throws {HeapFull} when the heap has no room
     */
    const appliedWord = effect=>{
        const at = heap().allocate(4);
        if (at === 0)
        {
            throw new HeapFull('no room for a pass');
        }
        effect.owned.push(at);
        guest.set32(at, 0);
        return at;
    };

    /** Where a parameter's data is in guest memory. @param {Param} p */
    const dataAt = p=>p.store.at + STORE_HEAD + p.offset;

    /**
     * A parameter's data set to its default: numbers as declared, strings copied
     * into the heap, shaders the effect made.
     *
     * @param {Param} param
     */
    const fillDefaults = param=>{
        let at = param.offset;
        for (const slot of param.model.init)
        {
            if ('word' in slot)
            {
                guest.set32(param.store.at + STORE_HEAD + at, slot.word >>> 0);
                at += 4;
                continue;
            }
            if ('string' in slot)
            {
                guest.setPtr(param.store.at + STORE_HEAD + at, textBlock(slot.string));
            }
            else if ('shader' in slot)
            {
                const shader = slot.shader === null ? null : param.effect.shaders[slot.shader];
                guest.setPtr(param.store.at + STORE_HEAD + at, shader?.pointer ?? 0);
            }
            at += guest.pointerSize;
        }
    };

    /** The words of a parameter's data. @param {Param} p */
    const wordsOf = p=>(p.model.bytes < 4 ? [] : words(dataAt(p), p.model.bytes >>> 2));

    /** An object parameter's data: a texture's, a string's, a shader's pointer each. @param {Param} p */
    const pointersOf = p=>pointersAt(dataAt(p), p.model.bytes / guest.pointerSize);
    /** @param {number} at @param {number} count @returns {number[]} */
    const pointersAt = (at, count)=>Array.from({ length: count }, (_, i)=>
        guest.ptr(at + i * guest.pointerSize));

    /**
     * Writes words into a parameter's data from its start, dating the write and
     * recording it for a parameter block being recorded.
     *
     * @param {Param} p @param {number[]} words @param {number} [from]  The first word.
     */
    const setValueWords = (p, words, from = 0)=>{
        const count = Math.max(0, Math.min(words.length, (p.model.bytes >>> 2) - from));
        if (count > 0)
        {
            guest.set32s(dataAt(p) + from * 4, words.slice(0, count));
        }
        touched(p);
    };

    /** A parameter block's values go back to the heap. @param {{ param: Param, at: number }[]} block */
    const forgetBlock = block=>{
        for (const { param, at } of block)
        {
            freeStrings(param.model, at);
            heap().free(at);
        }
    };

    /** @param {Param} p */
    const touched = p=>{
        guest.set32(p.store.at, tick());
        const recording = p.effect.recording;
        if (recording)
        {
            // The value as it was set, which the block applies later: in the heap,
            // where D3DX keeps it.
            const at = keepBlock(guest, heap(), dataAt(p), p.model.bytes);
            if (at !== 0)
            {
                // Strings of its own: the parameter's are let go of when it is set again.
                for (const slot of stringsOf(p.model))
                {
                    guest.setPtr(at + slot, newText(guest.ptr(at + slot)));
                }
                recording.push({ param: p, at });
            }
        }
    };

    /**
     * A number held in a parameter's data, as another type reads it: D3DX's
     * conversions -- a float read as an int truncated, anything read as a BOOL
     * true when its DWORD is not zero.
     *
     * @param {number} word @param {number} from  D3DXPARAMETER_TYPE.
     * @param {number} to
     * @returns {number}  The word.
     */
    const convert = (word, from, to)=>{
        if (from === to)
        {
            return word >>> 0;
        }
        if (to === PT.BOOL)
        {
            return word !== 0 ? 1 : 0;
        }
        const value = from === PT.FLOAT ? bitsFloat(word) : from === PT.BOOL
            ? (word !== 0 ? 1 : 0) : word | 0;
        if (to === PT.FLOAT)
        {
            return floatBits(value);
        }
        return to === PT.INT ? Math.trunc(value) | 0 : 0;
    };

    /**
     * The parameter a handle names: one any effect handed out, or a name in this
     * effect's tree, unless the effect was made large-address-aware.
     *
     * @param {EffectState} effect @param {number} handle
     * @returns {Param | null}
     */
    const paramOf = (effect, handle)=>{
        if (handle === 0)
        {
            return null;
        }
        const known = handles.get(handle);
        if (known)
        {
            return known.kind === 'param' ? known.param : null;
        }
        if (effect.flags & FX.LARGEADDRESSAWARE)
        {
            return null;
        }
        return effect.byName.get(cString(handle)) ?? null;
    };

    /**
     * A name looked up under a parameter that has no full name -- an annotation of
     * a technique or a pass, or what is under one -- member by member, `.` and
     * `[n]` as D3DX reads them.
     *
     * @param {Param[]} list @param {string} name
     * @returns {Param | null}
     */
    const findIn = (list, name)=>{
        if (name === '')
        {
            return null;
        }
        const length = name.search(/[[.]/);
        for (const one of list)
        {
            if (one.model.name === name)
            {
                return one;
            }
            if (length > 0 && one.model.name === name.slice(0, length))
            {
                const rest = name.slice(length + 1);
                return name[length] === '.' ? findIn(one.members, rest) : elementBy(one, rest);
            }
        }
        return null;
    };

    /** `0]`, `0].x`: an element by the text after its `[`. @param {Param} p @param {string} text */
    const elementBy = (p, text)=>{
        const match = /^(\d+)\](.*)$/.exec(text);
        if (!match || Number(match[1]) >= p.model.elements)
        {
            return null;
        }
        const element = p.members[Number(match[1])];
        if (match[2] === '')
        {
            return element;
        }
        return match[2][0] === '.' ? findUnder(element, match[2].slice(1)) : null;
    };

    /**
     * A name under a parameter: its full name and the name, if it has one, else
     * its members searched.
     *
     * @param {Param} p @param {string} name
     */
    const findUnder = (p, name)=>{
        if (name === '')
        {
            return null;
        }
        if (p.fullName !== null)
        {
            return p.effect.byName.get(`${p.fullName}.${name}`) ?? null;
        }
        return findIn(p.members, name);
    };

    /** @param {EffectState} effect @param {number} handle @returns {Technique | null} */
    const techniqueOf = (effect, handle)=>{
        if (handle === 0)
        {
            return null;
        }
        const own = effect.techniques.find(t=>t.handle === handle);
        if (own)
        {
            return own;
        }
        if (handles.has(handle))
        {
            return null;
        }
        const name = cString(handle);
        return effect.techniques.find(t=>t.model.name === name) ?? null;
    };

    /** @param {EffectState} effect @param {number} handle @returns {Pass | null} */
    const passOf = (effect, handle)=>{
        for (const technique of effect.techniques)
        {
            const pass = technique.passes.find(p=>p.handle === handle);
            if (pass)
            {
                return pass;
            }
        }
        return null;
    };

    /**
     * The annotations of what a handle names: a pass, a technique, or a top-level
     * parameter (an element or a member has none).
     *
     * @param {EffectState} effect @param {number} handle
     * @returns {Param[]}
     */
    const annotationsOf = (effect, handle)=>{
        const pass = passOf(effect, handle);
        if (pass)
        {
            return pass.annotations;
        }
        const technique = techniqueOf(effect, handle);
        if (technique)
        {
            return technique.annotations;
        }
        const param = paramOf(effect, handle);
        return param && param.top === param ? param.annotations : [];
    };

    // ---- what a value set reads and a get writes --------------------------------------

    /** @param {number} at @param {number} count */
    const words = (at, count)=>{
        const view = guestFields(guest, at, count * 4);
        const values = new Array(count);
        for (let i = 0; i < count; i++)
        {
            values[i] = view.getUint32(i * 4, true);
        }
        return values;
    };

    /** Whether its data is pointers. @param {Param} p */
    const isObject = p=>p.model.cls === PC.OBJECT;
    /** @param {Param} p */
    const numeric = p=>p.model.cls === PC.SCALAR || p.model.cls === PC.VECTOR
        || p.model.cls === PC.MATRIX_ROWS || p.model.cls === PC.MATRIX_COLUMNS;

    /**
     * A D3DXMATRIX's floats as a matrix parameter of `p`'s shape holds them,
     * transposed if asked, each converted to its type.
     *
     * @param {Param} p @param {number} at @param {boolean} transpose
     */
    const matrixWords = (p, at, transpose)=>{
        const m = words(at, 16);
        /** @type {number[]} */
        const out = [];
        for (let r = 0; r < p.model.rows; r++)
        {
            for (let c = 0; c < p.model.columns; c++)
            {
                out.push(convert(transpose ? m[c * 4 + r] : m[r * 4 + c], PT.FLOAT, p.model.type));
            }
        }
        return out;
    };

    /**
     * A parameter's numbers as a D3DXMATRIX, zero outside its rows and columns.
     *
     * @param {Param} p @param {number} from  The word its matrix starts at.
     * @param {boolean} transpose
     */
    const matrixBytes = (p, from, transpose)=>{
        const out = new Uint32Array(16);
        const data = wordsOf(p);
        for (let r = 0; r < 4; r++)
        {
            for (let c = 0; c < 4; c++)
            {
                if (r < p.model.rows && c < p.model.columns)
                {
                    out[transpose ? c * 4 + r : r * 4 + c] = convert(
                        data[from + r * p.model.columns + c], p.model.type, PT.FLOAT);
                }
            }
        }
        return new Uint8Array(out.buffer);
    };

    /** A parameter's vector as a D3DXVECTOR4. @param {Param} p @param {number} from */
    const vectorBytes = (p, from)=>{
        const data = wordsOf(p);
        const out = new Uint32Array(4);
        for (let i = 0; i < 4; i++)
        {
            out[i] = i < p.model.columns ? convert(data[from + i], p.model.type, PT.FLOAT) : 0;
        }
        return new Uint8Array(out.buffer);
    };

    /**
     * An int as D3DX reads a colour: its bytes, ARGB, as floats in [0, 1].
     *
     * @param {number} n @returns {number[]}  r, g, b, a.
     */
    const unpackColor = n=>[(n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff, n >>> 24]
        .map(x=>Math.fround(x * Math.fround(1 / COLOR_SCALE)));
    /** @param {number} x */
    const colorByte = x=>Math.trunc(Math.min(Math.max(0, x), 1) * COLOR_SCALE);

    /** @param {Param} p */
    const isColorVector = p=>p.model.type === PT.FLOAT && !p.model.elements
        && ((p.model.cls === PC.VECTOR && p.model.columns !== 2)
        || (p.model.cls === PC.MATRIX_ROWS && p.model.rows !== 2 && p.model.columns === 1));

    /**
     * Gives back a reference on a COM object the caller now holds, once the
     * handler has returned.
     *
     * @param {any} thread @param {number} pointer
     */
    const addRefLater = (thread, pointer)=>Promise.resolve().then(()=>(pointer
        ? method(thread, pointer, 1, []) : 0)).then(()=>D3D_OK);

    /**
     * A texture parameter's pointers set. D3DX holds a reference on each texture it
     * is given (Wine's set_value); this layer does not.
     * ponytail: no reference is held -- an AddRef and a Release are a guest call
     * each, and a scene that sets a texture per draw parked its thread on every
     * one, the frame rate going to zero. Hold them once a reference can be taken
     * on the host.
     *
     * @param {Param} p @param {number[]} given
     */
    const setTextures = (p, given)=>{
        given.forEach((texture, i)=>guest.setPtr(dataAt(p) + i * guest.pointerSize, texture));
        touched(p);
        return D3D_OK;
    };

    /**
     * The value setters and getters of ID3DXBaseEffect, in vtable order, for any
     * object whose state is an effect or a compiler.
     *
     * @returns {ComMethod[]}
     */
    const valueMethods = ()=>{
        /** @param {any} object */
        const of = object=>/** @type {EffectState} */ (object.state);
        return [
            { sig: 'HRESULT SetValue(D3DXHANDLE, LPCVOID pData, UINT Bytes)',
                name: 'SetValue', invoke: (object, [h, data, bytes])=>{
                    const p = paramOf(of(object), h);
                    if (!p)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    if (p.model.cls === PC.OBJECT && isSampler(p.model.type))
                    {
                        return E_FAIL;
                    }
                    if (data === 0 || p.model.bytes > (bytes >>> 0))
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    if (isObject(p) && p.model.type !== PT.STRING)
                    {
                        return setTextures(p,
                            pointersAt(data, p.model.bytes / guest.pointerSize));
                    }
                    copyData(p.model, dataAt(p), data);
                    touched(p);
                    return D3D_OK;
                } },
            { sig: 'HRESULT GetValue(D3DXHANDLE, LPVOID pData, UINT Bytes)',
                name: 'GetValue', invoke: (object, [h, data, bytes])=>{
                    const p = paramOf(of(object), h);
                    if (!p)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    if (p.model.cls === PC.OBJECT && isSampler(p.model.type))
                    {
                        return E_FAIL;
                    }
                    if (data === 0 || p.model.bytes > (bytes >>> 0))
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    guest.set32s(data, wordsOf(p).map(word=>(p.model.type === PT.BOOL
                        ? (word !== 0 ? 1 : 0) : word)));
                    if (isTexture(p.model.type) || isShader(p.model.type))
                    {
                        const thread = host.currentThread?.();
                        return pointersOf(p).reduce((chain, pointer)=>chain.then(()=>
                            addRefLater(thread, pointer)), Promise.resolve(D3D_OK));
                    }
                    return D3D_OK;
                } },
            { sig: 'HRESULT SetBool(D3DXHANDLE, BOOL)',
                name: 'SetBool', invoke: (object, [h, b])=>{
                    const p = paramOf(of(object), h);
                    if (!p || p.model.elements || p.model.rows !== 1 || p.model.columns !== 1)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    setValueWords(p, [convert(b, PT.BOOL, p.model.type)]);
                    return D3D_OK;
                } },
            { sig: 'HRESULT GetBool(D3DXHANDLE, BOOL *pb)',
                name: 'GetBool', invoke: (object, [h, out])=>{
                    const p = paramOf(of(object), h);
                    if (out === 0 || !p || p.model.elements || p.model.rows !== 1
                    || p.model.columns !== 1)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    guest.set32(out, convert(wordsOf(p)[0], p.model.type, PT.BOOL));
                    return D3D_OK;
                } },
            arraySetter('SetBoolArray', PT.INT),
            arrayGetter('GetBoolArray', PT.BOOL),
            { sig: 'HRESULT SetInt(D3DXHANDLE, INT)',
                name: 'SetInt', invoke: (object, [h, n])=>{
                    const p = paramOf(of(object), h);
                    if (!p || p.model.elements)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    if (p.model.rows === 1 && p.model.columns === 1)
                    {
                        setValueWords(p, [convert(n, PT.INT, p.model.type)]);
                        return D3D_OK;
                    }
                    if (isColorVector(p))
                    {
                    // A colour given as an int: ARGB bytes to the vector's r, g, b, a.
                        const [r, g, b, a] = unpackColor(n);
                        const count = Math.min(4, p.model.rows * p.model.columns);
                        setValueWords(p, [r, g, b, a].slice(0, count).map(floatBits));
                        return D3D_OK;
                    }
                    return D3DERR_INVALIDCALL;
                } },
            { sig: 'HRESULT GetInt(D3DXHANDLE, INT *pn)',
                name: 'GetInt', invoke: (object, [h, out])=>{
                    const p = paramOf(of(object), h);
                    if (out === 0 || !p || p.model.elements)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    if (p.model.rows === 1 && p.model.columns === 1)
                    {
                        guest.set32(out, convert(wordsOf(p)[0], p.model.type, PT.INT));
                        return D3D_OK;
                    }
                    if (isColorVector(p))
                    {
                        const [r, g, b, a] = wordsOf(p).map(bitsFloat);
                        let n = colorByte(b) + (colorByte(g) << 8) + (colorByte(r) << 16);
                        if (p.model.rows * p.model.columns > 3)
                        {
                            n += colorByte(a) << 24;
                        }
                        guest.set32(out, n);
                        return D3D_OK;
                    }
                    return D3DERR_INVALIDCALL;
                } },
            arraySetter('SetIntArray', PT.INT),
            arrayGetter('GetIntArray', PT.INT),
            { sig: 'HRESULT SetFloat(D3DXHANDLE, FLOAT)',
                name: 'SetFloat', invoke: (object, [h, f])=>{
                    const p = paramOf(of(object), h);
                    if (!p || p.model.elements || p.model.rows !== 1 || p.model.columns !== 1)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    setValueWords(p, [convert(f, PT.FLOAT, p.model.type)]);
                    return D3D_OK;
                } },
            { sig: 'HRESULT GetFloat(D3DXHANDLE, FLOAT *pf)',
                name: 'GetFloat', invoke: (object, [h, out])=>{
                    const p = paramOf(of(object), h);
                    if (out === 0 || !p || p.model.elements || p.model.rows !== 1
                    || p.model.columns !== 1)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    guest.set32(out, convert(wordsOf(p)[0], p.model.type, PT.FLOAT));
                    return D3D_OK;
                } },
            arraySetter('SetFloatArray', PT.FLOAT),
            arrayGetter('GetFloatArray', PT.FLOAT),
            { sig: 'HRESULT SetVector(D3DXHANDLE, CONST D3DXVECTOR4 *)',
                name: 'SetVector', invoke: (object, [h, at])=>{
                    const p = paramOf(of(object), h);
                    if (!p || p.model.elements || (p.model.cls !== PC.SCALAR
                    && p.model.cls !== PC.VECTOR) || at === 0)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    const v = words(at, 4);
                    if (p.model.type === PT.INT && p.model.bytes === 4)
                    {
                    // A vector given to an int: a colour, packed ARGB.
                        const [r, g, b, a] = v.map(bitsFloat);
                        setValueWords(p, [(colorByte(b) + (colorByte(g) << 8) + (colorByte(r) << 16)
                        + (colorByte(a) << 24)) >>> 0]);
                        return D3D_OK;
                    }
                    setValueWords(p, v.slice(0, p.model.columns).map(word=>convert(word, PT.FLOAT,
                        p.model.type)));
                    return D3D_OK;
                } },
            { sig: 'HRESULT GetVector(D3DXHANDLE, D3DXVECTOR4 *)',
                name: 'GetVector', invoke: (object, [h, out])=>{
                    const p = paramOf(of(object), h);
                    if (out === 0 || !p || p.model.elements || (p.model.cls !== PC.SCALAR
                    && p.model.cls !== PC.VECTOR))
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    if (p.model.type === PT.INT && p.model.bytes === 4)
                    {
                        guest.set32s(out, unpackColor(wordsOf(p)[0]).map(floatBits));
                        return D3D_OK;
                    }
                    guest.setBytes(out, vectorBytes(p, 0));
                    return D3D_OK;
                } },
            { sig: 'HRESULT SetVectorArray(D3DXHANDLE, CONST D3DXVECTOR4 *, UINT Count)',
                name: 'SetVectorArray', invoke: (object, [h, at, count])=>{
                    const p = paramOf(of(object), h);
                    if (!p || !p.model.elements || p.model.elements < (count >>> 0)
                    || p.model.cls !== PC.VECTOR)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    /** @type {number[]} */
                    const out = [];
                    for (let i = 0; i < (count >>> 0); i++)
                    {
                        out.push(...words(at + i * 16, p.model.columns).map(word=>convert(word,
                            PT.FLOAT, p.model.type)));
                    }
                    setValueWords(p, out);
                    return D3D_OK;
                } },
            { sig: 'HRESULT GetVectorArray(D3DXHANDLE, D3DXVECTOR4 *, UINT Count)',
                name: 'GetVectorArray', invoke: (object, [h, out, count])=>{
                    if ((count >>> 0) === 0)
                    {
                        return D3D_OK;
                    }
                    const p = paramOf(of(object), h);
                    if (out === 0 || !p || (count >>> 0) > p.model.elements
                    || p.model.cls !== PC.VECTOR)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    for (let i = 0; i < (count >>> 0); i++)
                    {
                        guest.setBytes(out + i * 16, vectorBytes(p, i * p.model.columns));
                    }
                    return D3D_OK;
                } },
            ...matrixMethods(''),
            ...matrixMethods('Transpose'),
            { sig: 'HRESULT SetString(D3DXHANDLE, LPCSTR)',
                name: 'SetString', invoke: (object, [h, at])=>{
                    const p = paramOf(of(object), h);
                    if (!p || p.model.type !== PT.STRING || at === 0)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    const before = guest.ptr(dataAt(p));
                    guest.setPtr(dataAt(p), newText(at));
                    if (before !== 0)
                    {
                        heap().free(before);
                    }
                    touched(p);
                    return D3D_OK;
                } },
            { sig: 'HRESULT GetString(D3DXHANDLE, LPCSTR *)',
                name: 'GetString', invoke: (object, [h, out])=>{
                    const p = paramOf(of(object), h);
                    if (out === 0 || !p || p.model.elements || p.model.type !== PT.STRING)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    guest.setPtr(out, pointersOf(p)[0]);
                    return D3D_OK;
                } },
            { sig: 'HRESULT SetTexture(D3DXHANDLE, LPDIRECT3DBASETEXTURE9)',
                name: 'SetTexture', invoke: (object, [h, texture])=>{
                    const p = paramOf(of(object), h);
                    if (!p || p.model.elements || !isTexture(p.model.type))
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    return setTextures(p, [texture]);
                } },
            /** HRESULT GetTexture(D3DXHANDLE, LPDIRECT3DBASETEXTURE9 *) */
            objectGetter('GetTexture', isTexture),
            /** HRESULT GetPixelShader(D3DXHANDLE, LPDIRECT3DPIXELSHADER9 *) */
            objectGetter('GetPixelShader', type=>type === PT.PIXELSHADER),
            /** HRESULT GetVertexShader(D3DXHANDLE, LPDIRECT3DVERTEXSHADER9 *) */
            objectGetter('GetVertexShader', type=>type === PT.VERTEXSHADER),
            /**
             * A hint for the range of an array a shader reads, which this layer sets whole
             * anyway.
             */
            { sig: 'HRESULT SetArrayRange(D3DXHANDLE, UINT uStart, UINT uEnd)',
                name: 'SetArrayRange', invoke: ()=>D3D_OK },
        ];
    };

    /**
     * SetBoolArray, SetIntArray, SetFloatArray: as many numbers as the parameter
     * holds, from its start, each converted to its type.
     *
     * @param {string} name @param {number} from  The type the numbers are given in.
     * @returns {ComMethod}
     */
    const arraySetter = (name, from)=>({
        sig: `HRESULT ${name}(D3DXHANDLE, CONST void *, UINT Count)`, name,
        invoke: (object, [h, at, count])=>{
            const p = paramOf(object.state, h);
            if (!p || !numeric(p) || p.model.cls === PC.MATRIX_COLUMNS)
            {
                return D3DERR_INVALIDCALL;
            }
            const size = Math.min(count >>> 0, p.model.bytes >>> 2);
            setValueWords(p, words(at, size).map(word=>convert(word, from, p.model.type)));
            return D3D_OK;
        } });

    /**
     * GetBoolArray, GetIntArray, GetFloatArray.
     *
     * @param {string} name @param {number} to
     * @returns {ComMethod}
     */
    const arrayGetter = (name, to)=>({
        sig: `HRESULT ${name}(D3DXHANDLE, void *, UINT Count)`, name,
        invoke: (object, [h, out, count])=>{
            const p = paramOf(object.state, h);
            if (out === 0 || !p || !numeric(p))
            {
                return D3DERR_INVALIDCALL;
            }
            const size = Math.min(count >>> 0, p.model.bytes >>> 2);
            guest.set32s(out, wordsOf(p).slice(0, size).map(word=>convert(word, p.model.type, to)));
            return D3D_OK;
        } });

    /**
     * GetTexture and the shader getters: the pointer, with a reference added.
     *
     * @param {string} name @param {(type: number) => boolean} accepts
     * @returns {ComMethod}
     */
    const objectGetter = (name, accepts)=>({
        sig: `HRESULT ${name}(D3DXHANDLE, IUnknown **)`, name, invoke: (object, [h, out])=>{
            const p = paramOf(object.state, h);
            if (out === 0 || !p || p.model.elements || !accepts(p.model.type))
            {
                return D3DERR_INVALIDCALL;
            }
            const pointer = pointersOf(p)[0];
            guest.setPtr(out, pointer);
            return addRefLater(host.currentThread?.(), pointer);
        } });

    /**
     * The matrix setters and getters, plain or transposed, in their vtable order.
     *
     * @param {'' | 'Transpose'} kind
     * @returns {ComMethod[]}
     */
    const matrixMethods = kind=>{
        const transpose = kind === 'Transpose';
        /** @param {Param | null} p */
        const isMatrix = p=>p?.model.cls === PC.MATRIX_ROWS;
        /** @param {Param} p */
        const size = p=>p.model.rows * p.model.columns;
        /**
         * @param {Param} p @param {number} count @param {(i: number) => number} matrixAt
         */
        const setMany = (p, count, matrixAt)=>{
            setValueWords(p, Array.from({ length: count }, (_, i)=>matrixWords(p, matrixAt(i),
                transpose)).flat());
            return D3D_OK;
        };
        /**
         * @param {Param} p @param {number} count @param {(i: number) => number} matrixAt
         */
        const getMany = (p, count, matrixAt)=>{
            for (let i = 0; i < count; i++)
            {
                guest.setBytes(matrixAt(i), matrixBytes(p, i * size(p), transpose));
            }
            return D3D_OK;
        };
        return [
            { sig: `HRESULT SetMatrix${kind}(D3DXHANDLE, CONST D3DXMATRIX *)`,
                name: `SetMatrix${kind}`, invoke: (object, [h, at])=>{
                    const p = paramOf(object.state, h);
                    return p && !p.model.elements && isMatrix(p) && at !== 0
                        ? setMany(p, 1, ()=>at) : D3DERR_INVALIDCALL;
                } },
            { sig: `HRESULT GetMatrix${kind}(D3DXHANDLE, D3DXMATRIX *)`,
                name: `GetMatrix${kind}`, invoke: (object, [h, out])=>{
                    const p = paramOf(object.state, h);
                    // A vector or a scalar read through the transposed getter is read
                    // as a matrix of one row, untransposed.
                    if (p && out !== 0 && !p.model.elements && transpose
                    && (p.model.cls === PC.SCALAR || p.model.cls === PC.VECTOR))
                    {
                        guest.setBytes(out, matrixBytes(p, 0, false));
                        return D3D_OK;
                    }
                    return p && out !== 0 && !p.model.elements && isMatrix(p)
                        ? getMany(p, 1, ()=>out) : D3DERR_INVALIDCALL;
                } },
            { sig: `HRESULT SetMatrix${kind}Array(D3DXHANDLE, CONST D3DXMATRIX *, UINT Count)`,
                name: `SetMatrix${kind}Array`, invoke: (object, [h, at, count])=>{
                    const p = paramOf(object.state, h);
                    return p && p.model.elements >= (count >>> 0) && isMatrix(p)
                        ? setMany(p, count >>> 0, i=>at + i * 64) : D3DERR_INVALIDCALL;
                } },
            { sig: `HRESULT GetMatrix${kind}Array(D3DXHANDLE, D3DXMATRIX *, UINT Count)`,
                name: `GetMatrix${kind}Array`, invoke: (object, [h, out, count])=>{
                    if ((count >>> 0) === 0)
                    {
                        return D3D_OK;
                    }
                    const p = paramOf(object.state, h);
                    return p && out !== 0 && (count >>> 0) <= p.model.elements && isMatrix(p)
                        ? getMany(p, count >>> 0, i=>out + i * 64) : D3DERR_INVALIDCALL;
                } },
            { sig: `HRESULT SetMatrix${kind}PointerArray(D3DXHANDLE, `
                + 'CONST D3DXMATRIX **, UINT Count)',
            name: `SetMatrix${kind}PointerArray`,
            invoke: (object, [h, at, count])=>{
                const p = paramOf(object.state, h);
                return p && (count >>> 0) <= p.model.elements && isMatrix(p)
                    ? setMany(p, count >>> 0, i=>guest.ptr(at + i * guest.pointerSize))
                    : D3DERR_INVALIDCALL;
            } },
            { sig: `HRESULT GetMatrix${kind}PointerArray(D3DXHANDLE, `
                + 'D3DXMATRIX **, UINT Count)',
            name: `GetMatrix${kind}PointerArray`,
            invoke: (object, [h, out, count])=>{
                if ((count >>> 0) === 0)
                {
                    return D3D_OK;
                }
                const p = paramOf(object.state, h);
                return p && out !== 0 && (count >>> 0) <= p.model.elements
                        && isMatrix(p) ? getMany(p, count >>> 0,
                        i=>guest.ptr(out + i * guest.pointerSize))
                    : D3DERR_INVALIDCALL;
            } },
        ];
    };

    /**
     * A description written at the process's width.
     *
     * @param {number} at @param {keyof typeof DESCRIPTIONS} name
     * @param {Record<string, number>} values
     */
    const describe = (at, name, values)=>{
        const table = DESCRIPTIONS[name].at(guest.pointerSize);
        for (const [field, value] of Object.entries(values))
        {
            write(guest, at, table, field, value);
        }
    };

    /**
     * ID3DXBaseEffect's methods, in vtable order.
     *
     * @returns {ComMethod[]}
     */
    const baseMethods = ()=>{
        /** @param {any} object @returns {EffectState} */
        const of = object=>object.state;
        /** @param {number} out @param {Param} p */
        const describeParameter = (out, p)=>describe(out, 'PARAMETER', {
            Name: p.nameAt, Semantic: p.semanticAt, Class: p.model.cls, Type: p.model.type,
            Rows: p.model.rows, Columns: p.model.columns, Elements: p.model.elements,
            Annotations: p.top === p ? p.annotations.length : 0,
            StructMembers: p.model.elements ? p.model.members[0]?.members.length ?? 0
                : p.model.members.length,
            Flags: p.flags, Bytes: p.model.bytes });
        return [
            { sig: 'HRESULT GetDesc(D3DXEFFECT_DESC *)',
                name: 'GetDesc', invoke: (object, [out])=>{
                    if (out === 0)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    const effect = of(object);
                    const compiler = effect.kind === 'compiler';
                    describe(out, 'EFFECT', { Creator: compiler ? 0 : creatorAt,
                        Parameters: effect.params.length, Techniques: effect.techniques.length,
                        Functions: compiler ? effect.functions.length : 0 });
                    return D3D_OK;
                } },
            { sig: 'HRESULT GetParameterDesc(D3DXHANDLE, D3DXPARAMETER_DESC *)',
                name: 'GetParameterDesc', invoke: (object, [h, out])=>{
                    const p = paramOf(of(object), h);
                    if (out === 0 || !p)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    describeParameter(out, p);
                    return D3D_OK;
                } },
            { sig: 'HRESULT GetTechniqueDesc(D3DXHANDLE, D3DXTECHNIQUE_DESC *)',
                name: 'GetTechniqueDesc', invoke: (object, [h, out])=>{
                    const effect = of(object);
                    const t = h === 0 ? effect.techniques[0] ?? null : techniqueOf(effect,
                        h);
                    if (out === 0 || !t)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    describe(out, 'TECHNIQUE', { Name: t.nameAt, Passes: t.passes.length,
                        Annotations: t.annotations.length });
                    return D3D_OK;
                } },
            { sig: 'HRESULT GetPassDesc(D3DXHANDLE, D3DXPASS_DESC *)',
                name: 'GetPassDesc', invoke: (object, [h, out])=>{
                    const effect = of(object);
                    const pass = passOf(effect, h);
                    if (out === 0 || !pass)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    const shaders = [0, 0];
                    let answer = D3D_OK;
                    if (!(effect.flags & FX.NOT_CLONEABLE))
                    {
                        for (const state of pass.model.states)
                        {
                            const { source } = state;
                            if (source.kind === 'element'
                                && (state.kind === 'vs' || state.kind === 'ps'))
                            {
                                // As the parameters are now, whatever a pass last picked.
                                const p = effect.byName.get(source.path)
                                    ?.members[indexOf(effect, source)];
                                answer = p ? answer : E_FAIL;
                                shaders[state.kind === 'vs' ? 0 : 1] = p ? effect.shaderByPointer
                                    .get(pointersOf(p)[0])?.tokensAt ?? 0 : 0;
                                continue;
                            }
                            if (state.kind === 'vs' || state.kind === 'ps')
                            {
                                shaders[state.kind === 'vs' ? 0 : 1] = shaderFor(effect, state)
                                    ?.tokensAt ?? 0;
                            }
                        }
                    }
                    describe(out, 'PASS', { Name: pass.nameAt,
                        Annotations: pass.annotations.length, pVertexShaderFunction: shaders[0],
                        pPixelShaderFunction: shaders[1] });
                    return answer;
                } },
            { sig: 'HRESULT GetFunctionDesc(D3DXHANDLE, D3DXFUNCTION_DESC *)',
                name: 'GetFunctionDesc', invoke: (object, [h, out])=>{
                    const fn = functionOf(of(object), h);
                    if (out === 0 || !fn)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    describe(out, 'FUNCTION', { Name: fn.nameAt, Annotations: 0 });
                    return D3D_OK;
                } },
            { sig: 'D3DXHANDLE GetParameter(D3DXHANDLE hParent, UINT Index)',
                name: 'GetParameter', invoke: (object, [h, index])=>{
                    const effect = of(object);
                    if (h === 0)
                    {
                        return effect.params[index >>> 0]?.handle ?? 0;
                    }
                    const p = paramOf(effect, h);
                    return p && !p.model.elements ? p.members[index >>> 0]?.handle ?? 0 : 0;
                } },
            { sig: 'D3DXHANDLE GetParameterByName(D3DXHANDLE hParent, LPCSTR pName)',
                name: 'GetParameterByName', invoke: (object, [h, name])=>{
                    const effect = of(object);
                    const parent = paramOf(effect, h);
                    if (name === 0)
                    {
                        return parent?.handle ?? 0;
                    }
                    const text = cString(name);
                    if (!parent)
                    {
                        return effect.byName.get(text)?.handle ?? 0;
                    }
                    return findUnder(parent, text)?.handle ?? 0;
                } },
            { sig: 'D3DXHANDLE GetParameterBySemantic(D3DXHANDLE hParent, LPCSTR pSemantic)',
                name: 'GetParameterBySemantic', invoke: (object, [h, semantic])=>{
                    const effect = of(object);
                    const parent = h === 0 ? null : paramOf(effect, h);
                    if (h !== 0 && !parent)
                    {
                        return 0;
                    }
                    const wanted = semantic === 0 ? null : cString(semantic).toLowerCase();
                    const list = parent ? parent.members : effect.params;
                    const found = list.find(p=>(p.model.semantic === null ? wanted === null
                        : wanted !== null && p.model.semantic.toLowerCase() === wanted));
                    return found?.handle ?? 0;
                } },
            { sig: 'D3DXHANDLE GetParameterElement(D3DXHANDLE hParent, UINT ElementIndex)',
                name: 'GetParameterElement', invoke: (object, [h, index])=>{
                    const effect = of(object);
                    const p = paramOf(effect, h);
                    if (!p)
                    {
                        return effect.params[index >>> 0]?.handle ?? 0;
                    }
                    return (index >>> 0) < p.model.elements ? p.members[index >>> 0].handle : 0;
                } },
            { sig: 'D3DXHANDLE GetTechnique(UINT Index)',
                name: 'GetTechnique', invoke: (object, [index])=>
                    of(object).techniques[index >>> 0]?.handle ?? 0 },
            { sig: 'D3DXHANDLE GetTechniqueByName(LPCSTR pName)',
                name: 'GetTechniqueByName', invoke: (object, [name])=>{
                    if (name === 0)
                    {
                        return 0;
                    }
                    const text = cString(name);
                    return of(object).techniques.find(t=>t.model.name === text)?.handle ?? 0;
                } },
            { sig: 'D3DXHANDLE GetPass(D3DXHANDLE hTechnique, UINT Index)',
                name: 'GetPass', invoke: (object, [h, index])=>
                    techniqueOf(of(object), h)?.passes[index >>> 0]?.handle ?? 0 },
            { sig: 'D3DXHANDLE GetPassByName(D3DXHANDLE hTechnique, LPCSTR pName)',
                name: 'GetPassByName', invoke: (object, [h, name])=>{
                    const t = techniqueOf(of(object), h);
                    if (!t || name === 0)
                    {
                        return 0;
                    }
                    const text = cString(name);
                    return t.passes.find(p=>p.model.name === text)?.handle ?? 0;
                } },
            { sig: 'D3DXHANDLE GetFunction(UINT Index)',
                name: 'GetFunction', invoke: (object, [index])=>
                    of(object).functions[index >>> 0]?.handle ?? 0 },
            { sig: 'D3DXHANDLE GetFunctionByName(LPCSTR pName)',
                name: 'GetFunctionByName', invoke: (object, [name])=>{
                    if (name === 0)
                    {
                        return 0;
                    }
                    const text = cString(name);
                    return of(object).functions.find(f=>f.name === text)?.handle ?? 0;
                } },
            { sig: 'D3DXHANDLE GetAnnotation(D3DXHANDLE hObject, UINT Index)',
                name: 'GetAnnotation', invoke: (object, [h, index])=>
                    annotationsOf(of(object), h)[index >>> 0]?.handle ?? 0 },
            { sig: 'D3DXHANDLE GetAnnotationByName(D3DXHANDLE hObject, LPCSTR pName)',
                name: 'GetAnnotationByName', invoke: (object, [h, name])=>{
                    if (name === 0)
                    {
                        return 0;
                    }
                    return findIn(annotationsOf(of(object), h), cString(name))?.handle ?? 0;
                } },
            ...valueMethods(),
        ];
    };

    /** @param {EffectState} effect @param {number} h */
    const functionOf = (effect, h)=>{
        if (h === 0)
        {
            return null;
        }
        const own = effect.functions.find(f=>f.handle === h);
        if (own || handles.has(h))
        {
            return own ?? null;
        }
        const name = cString(h);
        return effect.functions.find(f=>f.name === name) ?? null;
    };

    // ---- applying a pass ---------------------------------------------------------------

    /**
     * Sets one thing on the device, or on the program's state manager when it set
     * one: the setter by its device name, its arguments after `this`.
     *
     * @param {EffectState} effect @param {any} thread @param {string} name
     * @param {number[]} args @param {boolean} [direct]  Past the state manager.
     */
    const set = function*(effect, thread, name, args, direct = false){
        const [deviceSlot, managerSlot] = SETTERS[name];
        return yield* methodStep(thread, effect.manager && !direct ? effect.manager
            : effect.device, effect.manager && !direct ? managerSlot : deviceSlot, args);
    };

    /**
     * Bytes in the heap for the length of the steps given them, freed after.
     *
     * @param {Uint8Array} bytes @param {(at: number) => Steps} use
     * @returns {Steps}
     */
    const withBytesStep = function*(bytes, use){
        const pooled = bytes.length <= SCRATCH_BYTES;
        const at = pooled ? scratch.pop() ?? heap().allocate(SCRATCH_BYTES)
            : heap().allocate(Math.max(bytes.length, 4));
        if (at === 0)
        {
            return E_OUTOFMEMORY;
        }
        try
        {
            guest.setBytes(at, bytes);
            return yield* use(at);
        }
        finally
        {
            if (pooled)
            {
                scratch.push(at);
            }
            else
            {
                heap().free(at);
            }
        }
    };
    /**
     * Blocks of SCRATCH_BYTES a step's bytes go in and come back to: a pass's
     * constants are set a call each, and a block taken from the heap and
     * given back for each was most of what CommitChanges spent on the heap.
     * A pool, not a stack: steps that enter the guest may interleave threads.
     *
     * @type {number[]}
     */
    const scratch = [];

    /**
     * Bytes in the heap for the length of one call, freed after it.
     *
     * @template T
     * @param {Uint8Array} bytes @param {(at: number) => Promise<T>} use
     * @returns {Promise<T | number>}
     */
    const withBytes = async(bytes, use)=>{
        const at = heap().allocate(Math.max(bytes.length, 4));
        if (at === 0)
        {
            return E_OUTOFMEMORY;
        }
        try
        {
            guest.setBytes(at, bytes);
            return await use(at);
        }
        finally
        {
            heap().free(at);
        }
    };

    /** @param {number[]} values */
    const u32Bytes = values=>new Uint8Array(Uint32Array.from(values, v=>v >>> 0).buffer);

    /**
     * The parameter an expression's input is read from: the one of its name, or the member
     * of it its path leads to.
     *
     * @param {EffectState} effect @param {Constant & { path?: import('./preshader.js').Step[] }}
     *     constant
     * @returns {Param | undefined}
     */
    const inputOf = (effect, constant)=>(constant.path ?? []).reduce((
        /** @type {Param | undefined} */ p, { element, member })=>(p?.model.elements
        ? p.members[element] : p)?.members.find(m=>m.model.name === member),
    effect.byName.get(constant.name));

    /**
     * The shader a VertexShader or PixelShader state sets: one the pass compiled,
     * or the one a shader parameter holds.
     *
     * @param {EffectState} effect @param {StateModel} state
     * @returns {Shader | null}
     */
    const shaderFor = (effect, state)=>{
        const source = state.source;
        if (source.kind === 'shader')
        {
            return source.shader === null ? null : effect.shaders[source.shader];
        }
        if (source.kind === 'param' || source.kind === 'element')
        {
            const p = source.kind === 'param' ? effect.byName.get(source.path)
                : pick(effect, source).param;
            return p ? effect.shaderByPointer.get(pointersOf(p)[0]) ?? null : null;
        }
        return null;
    };

    /** What the expression that picks an element comes to now. @param {EffectState} effect @param {ElementSource} source */
    const indexOf = (effect, source)=>{
        const [value = 0] = source.program.run(constant=>{
            const p = inputOf(effect, constant);
            return p ? numbersOf(p) : null;
        });
        const index = Math.trunc(value);
        return index === -1 ? 0 : index;
    };

    /**
     * The element of an array an expression picks, worked out again when a parameter it
     * reads was written: -1 is the first, and any other index the array does not have
     * fails once (`refused`) and leaves the element picked before it, as Windows' D3DX
     * answers it. `moved` is when another element was last picked.
     *
     * @param {EffectState} effect @param {ElementSource} source
     * @returns {{ param: Param | null, moved: number, refused: boolean }}
     */
    const pick = (effect, source)=>{
        const array = effect.byName.get(source.path);
        let held = effect.picks.get(source);
        if (held === undefined)
        {
            held = { index: 0, moved: 0, date: -1 };
            effect.picks.set(source, held);
        }
        let refused = false;
        const { date } = held;
        if (date < 0 || source.program.inputs.some(constant=>{
            const p = inputOf(effect, constant);
            return !!p && versionOf(p.store) > date;
        }))
        {
            held.date = clockAt === 0 ? 0 : guest.u32(clockAt) - 1;
            const index = indexOf(effect, source);
            refused = !array?.members[index];
            if (!refused && index !== held.index)
            {
                held.index = index;
                held.moved = held.date;
            }
        }
        return { param: array?.members[held.index] ?? null, moved: held.moved, refused };
    };

    /**
     * A state's value now, and whether it changed since the pass was last applied.
     *
     * @param {EffectState} effect @param {Pass | null} pass @param {StateModel} state
     * @returns {{ words: number[], param: Param | null, dirty: boolean } | null}
     */
    const valueOf = (effect, pass, state, all = true)=>{
        const source = state.source;
        // What applyState sets regardless of a change; for any other state a
        // value nothing changed is not read -- most of a CommitChanges's states.
        const always = all || state.kind === 'vs' || state.kind === 'ps'
            || state.kind === 'setsampler';
        if (source.kind === 'const')
        {
            return { words: source.words, param: null, dirty: false };
        }
        if (source.kind === 'shader')
        {
            const shader = source.shader === null ? null : effect.shaders[source.shader];
            return { words: [shader?.pointer ?? 0], param: null, dirty: false };
        }
        if (source.kind === 'expression')
        {
            // D3DX evaluates in floats and stores the result as the state's own
            // type: an int truncated, a bool any number but zero.
            const dirty = !pass || source.program.inputs.some(constant=>{
                const p = inputOf(effect, constant);
                return !!p && versionOf(p.store) > appliedOf(pass);
            });
            if (!dirty && !always)
            {
                return UNCHANGED;
            }
            let given = false;
            const out = source.program.run(constant=>{
                const p = inputOf(effect, constant);
                const held = p ? numbersOf(p) : null;
                given ||= held?.some(Number.isNaN) ?? false;
                return held;
            });
            const numbers = Array.from({ length: source.count }, (_, i)=>{
                const x = out[i] ?? 0;
                return source.type === PT.FLOAT ? Math.fround(x) : source.type === PT.BOOL
                    ? (x !== 0 ? 1 : 0) : Math.trunc(x) | 0;
            });
            const held = numbers.map(x=>(source.type !== PT.FLOAT ? x >>> 0
                : Number.isNaN(x) && !given ? INDEFINITE : floatBits(x)));
            const value = shaped(state, source.type, held, numbers, null, dirty);
            const cell = effect.cells?.get(state);
            if (cell !== undefined)
            {
                guest.set32(cell + CELL.VALUE, value.words[0] ?? 0);
                guest.set32(cell + CELL.DATE, clockAt === 0 ? 0 : (guest.u32(clockAt) - 1) >>> 0);
            }
            return value;
        }
        const picked = source.kind === 'element' ? pick(effect, source) : null;
        if (picked?.refused)
        {
            return REFUSED;
        }
        const p = picked ? picked.param : effect.byName.get(source.path);
        if (!p)
        {
            return null;
        }
        const dirty = pass ? Math.max(versionOf(p.store), picked?.moved ?? 0) > appliedOf(pass)
            : true;
        if (!dirty && !always)
        {
            return UNCHANGED;
        }
        if (p.model.cls === PC.OBJECT)
        {
            return { words: isSampler(p.model.type) ? [] : pointersOf(p), param: p, dirty };
        }
        const held = wordsOf(p);
        return shaped(state, p.model.type, held, numbersIn(p, held), p, dirty);
    };

    /** Why each state's expression is the host's, as `expressionProgram` said. @type {WeakMap<object, string>} */
    const refusedFor = new WeakMap();
    /** Why `expressionProgram` left the last expression it was given to the host. */
    let programRefused = '';
    /**
     * An instruction as a report says it: opcode and inputs, components, and
     * each operand's table and offset, a register found through another
     * marked so.
     *
     * @param {import('./preshader.js').Instruction} ins
     */
    const describeInstruction = ins=>`${ins.opcode}:${ins.arity}x${ins.count}`
        + `${ins.scalar ? 's' : ''} ${[...ins.inputs, ins.output].map(o=>`${o.index ? '@' : ''}`
            + `t${o.table}[${o.offset}]`).join(',')}`;
    /**
     * A state's expression as a program the guest works out itself
     * (`EXPRESSION`), in the heap the effect owns: or 0 where the guest would
     * not answer what `valueOf` does -- an operation it does not run to the
     * bit, a register found through another, a table but the literals, the
     * inputs, temporaries and outputs, an input not a float scalar or vector
     * of one register, more than one output word, or a state whose word is
     * not a dword, a colour of one or a float.
     *
     * @param {EffectState} effect @param {StateModel} state
     * @returns {number}
     */
    const expressionProgram = (effect, state)=>{
        const source = state.source;
        if (source.kind !== 'expression' || source.count !== 1)
        {
            programRefused = source.kind === 'expression' ? `${source.count} output words`
                : source.kind;
            return 0;
        }
        const { instructions, immediates, inputs } = source.program;
        const type = source.type;
        const mode = state.value === 'float'
            ? (type === PT.FLOAT ? RESULT.FLOAT : type === PT.BOOL ? RESULT.BOOL_FLOAT
                : RESULT.INT_FLOAT)
            : state.value === 'color' || state.value === 'dword'
                ? (type === PT.BOOL ? RESULT.BOOL : type === PT.INT ? RESULT.INT
                    : state.value === 'color' ? RESULT.FLOAT : RESULT.FLOAT_DWORD)
                : -1;
        if (mode < 0 || (type !== PT.FLOAT && type !== PT.BOOL && type !== PT.INT))
        {
            programRefused = `a ${state.value} state of type ${type}`;
            return 0;
        }
        /** How far each table is read or written, in components. @type {Map<number, number>} */
        const reach = new Map([[TABLE.IMMED, immediates.length], [TABLE.CONST, 0],
            [TABLE.TEMP, 0], [TABLE.OCONST, 1]]);
        const reaches = (/** @type {{ table: number, offset: number, index: any }} */ o)=>{
            if (o.index || !reach.has(o.table))
            {
                return false;
            }
            reach.set(o.table, Math.max(/** @type {number} */ (reach.get(o.table)), o.offset + 4));
            return true;
        };
        for (const ins of instructions)
        {
            if (EVALUATED.get(ins.opcode) !== ins.arity
                || !ins.inputs.every(o=>o.table !== TABLE.OCONST && reaches(o))
                || !reaches(ins.output) || (ins.output.table !== TABLE.TEMP
                    && ins.output.table !== TABLE.OCONST))
            {
                programRefused = `the instruction ${describeInstruction(ins)} of `
                    + instructions.map(describeInstruction).join('; ');
                return 0;
            }
        }
        /** @type {[number, number, number, number, number][]} data, type, words, register, step */
        const loads = [];
        for (const constant of inputs)
        {
            // As `registerValues` lays an input out: a scalar a register's first
            // component, an array of them one a register; a vector a register's
            // components, an array of four-component ones one after another.
            const scalar = constant.cls === PC.SCALAR;
            if (constant.set !== 2 || constant.rows > 1 || constant.count < 1
                || (!scalar && constant.cls !== PC.VECTOR)
                || (!scalar && constant.count > 1 && constant.columns !== 4))
            {
                programRefused = `the input ${constant.name}: set ${constant.set}, class `
                    + `${constant.cls}, ${constant.count} registers`;
                return 0;
            }
            reach.set(TABLE.CONST, Math.max(/** @type {number} */ (reach.get(TABLE.CONST)),
                (constant.index + constant.count) * 4));
            const p = inputOf(effect, constant);
            if (!p)
            {
                continue;
            }
            const m = p.model;
            // An array's first words, as `registerValues` fills one register.
            if ((m.cls !== PC.SCALAR && m.cls !== PC.VECTOR) || m.bytes < 4
                || (m.type !== PT.FLOAT && m.type !== PT.INT && m.type !== PT.BOOL))
            {
                programRefused = `the parameter ${constant.name}: class ${m.cls}, type ${m.type}`
                    + `, ${m.elements} elements`;
                return 0;
            }
            loads.push([dataAt(p), m.type === PT.FLOAT ? 0 : m.type === PT.INT ? 1 : 2,
                Math.min(scalar ? constant.count : constant.count * constant.columns,
                    m.bytes >>> 2),
                constant.index * 4, scalar ? 4 : 1]);
        }
        // The tables one after another: literals, inputs, temporaries, outputs.
        const base = new Map();
        let count = 0;
        for (const table of [TABLE.IMMED, TABLE.CONST, TABLE.TEMP, TABLE.OCONST])
        {
            base.set(table, count);
            count += /** @type {number} */ (reach.get(table));
        }
        const slotOf = (/** @type {{ table: number, offset: number }} */ o)=>base.get(o.table)
            + o.offset;
        const header = [loads.length, instructions.length, 0, count,
            /** @type {number} */ (reach.get(TABLE.IMMED)), base.get(TABLE.OCONST), mode];
        const body = [
            ...loads.flatMap(([data, kind, held, register, step])=>[data, kind, held,
                base.get(TABLE.CONST) + register, step]),
            ...instructions.flatMap(ins=>[ins.opcode, ins.arity, ins.count, ins.scalar ? 1 : 0,
                ...[0, 1, 2].map(k=>(ins.inputs[k] ? slotOf(ins.inputs[k]) : 0)),
                slotOf(ins.output)]),
        ];
        const length = EXPRESSION.SIZE + body.length * guest.pointerSize;
        const program = heap().allocate(length + 8 + count * 8);
        if (program === 0)
        {
            programRefused = 'no room';
            return 0;
        }
        effect.owned.push(program);
        const registers = Math.ceil((program + length) / 8) * 8;
        putSlots(program, [...header, ...body]);
        guest.setPtr(program + EXPRESSION.REGISTERS, registers);
        // The literals, once: nothing writes them.
        const literals = new Float64Array(count);
        literals.set(immediates);
        guest.setBytes(registers, new Uint8Array(literals.buffer));
        return program;
    };

    /** The value of an element out of its array: the state fails. */
    const REFUSED = Object.freeze({ words: /** @type {number[]} */ ([]), param: null,
        dirty: false });
    /** A state's value nothing changed, which applyState does not set. */
    const UNCHANGED = Object.freeze({ words: /** @type {number[]} */ ([]), param: null,
        dirty: false });

    /**
     * A parameter's words as numbers in its own type.
     *
     * @param {Param} p @param {number[]} held @returns {number[]}
     */
    const numbersIn = (p, held)=>held.map(word=>(p.model.type === PT.FLOAT ? bitsFloat(word)
        : p.model.type === PT.BOOL ? (word !== 0 ? 1 : 0) : word | 0));

    /** A parameter's numbers in its own type. @param {Param} p @returns {number[]} */
    const numbersOf = p=>numbersIn(p, wordsOf(p));

    /**
     * A value of the given type as the state takes it.
     *
     * @param {StateModel} state @param {number} type
     * @param {number[]} held  Its words. @param {number[]} numbers  Its numbers.
     * @param {Param | null} p @param {boolean} dirty
     * @returns {{ words: number[], param: Param | null, dirty: boolean }}
     */
    const shaped = (state, type, held, numbers, p, dirty)=>{
        switch (state.value)
        {
            case 'float':
                return { words: [type === PT.FLOAT ? held[0] ?? 0 : floatBits(numbers[0] ?? 0)],
                    param: p, dirty };
            case 'vector':
            case 'matrix':
                return { words: type === PT.FLOAT ? held : numbers.map(floatBits), param: p,
                    dirty };
            case 'ints':
                return { words: numbers.map(x=>Math.trunc(x) >>> 0), param: p, dirty };
            case 'color':
                if (type === PT.FLOAT && numbers.length >= 3)
                {
                    const [r, g, b, a = 1] = numbers;
                    const byte = (/** @type {number} */ x)=>Math.max(0, Math.min(255,
                        Math.round(x * 255)));
                    return { words: [((byte(a) << 24) | (byte(r) << 16) | (byte(g) << 8)
                        | byte(b)) >>> 0], param: p, dirty };
                }
                return { words: [held[0] ?? 0], param: p, dirty };
            default:
                return { words: [type === PT.FLOAT ? Math.trunc(numbers[0] ?? 0) >>> 0
                    : (held[0] ?? 0) >>> 0], param: p, dirty };
        }
    };

    /**
     * Sets one state of a pass.
     *
     * @param {EffectState} effect @param {Pass | null} pass @param {StateModel} state
     * @param {number} unit   The sampler a sampler's states go to, or -1 for the state's own.
     * @param {boolean} all   Whether to set what has not changed too.
     * @param {any} thread
     * @param {number} keep   What a recording leaves out: D3DXFX_DONOTSAVE* flags.
     * @returns {Steps}
     */
    const applyState = function*(effect, pass, state, unit, all, thread, keep){
        const value = valueOf(effect, pass, state, all);
        if (!value || value === REFUSED)
        {
            // A commit passes over an element out of its array; only a pass begun fails.
            return value && all ? E_FAIL : D3D_OK;
        }
        const kind = state.kind;
        if (!(all || value.dirty || kind === 'vs' || kind === 'ps' || kind === 'setsampler'))
        {
            return D3D_OK;
        }
        const index = state.index < 0 ? 0 : state.index;
        const first = value.words[0] ?? 0;
        switch (kind)
        {
            case 'render':
                return yield* set(effect, thread, 'SetRenderState', [state.op, first]);
            case 'stage':
                return yield* set(effect, thread, 'SetTextureStageState', [index, state.op, first]);
            case 'sampler':
                if (keep & FX.DONOTSAVESAMPLERSTATE)
                {
                    return D3D_OK;
                }
                return yield* set(effect, thread, 'SetSamplerState', [unit < 0 ? index : unit,
                    state.op, first]);
            case 'texture':
                return yield* set(effect, thread, 'SetTexture', [unit < 0 ? index : unit, first]);
            case 'setsampler': {
                const p = value.param;
                if (!p || !isSampler(p.model.type) || (keep & FX.DONOTSAVESAMPLERSTATE))
                {
                    return D3D_OK;
                }
                return yield* applySampler(effect, pass, p, index, all, thread, keep);
            }
            case 'vs':
            case 'ps': {
                if (keep & FX.DONOTSAVESHADERSTATE)
                {
                    return D3D_OK;
                }
                const shader = shaderFor(effect, state);
                const changed = all || value.dirty;
                if (changed)
                {
                    const answer = yield* set(effect, thread, kind === 'vs' ? 'SetVertexShader'
                        : 'SetPixelShader', [shader?.pointer ?? 0]);
                    if (answer !== D3D_OK)
                    {
                        return answer;
                    }
                }
                return shader?.pointer
                    ? yield* applyConstants(effect, pass, shader, changed, thread, keep) : D3D_OK;
            }
            case 'transform':
                return yield* withBytesStep(u32Bytes(padded(value.words, 16)), at=>set(effect,
                    thread, 'SetTransform', [state.op + (state.index < 0 ? 0 : state.index), at]));
            case 'lightenable':
                return yield* set(effect, thread, 'LightEnable', [index, first ? 1 : 0]);
            case 'light': {
                const light = /** @type {Built} */ (effect.lights.find(one=>one.index === index));
                // Position and direction are three floats; the colours four.
                const count = state.value !== 'vector' ? 1
                    : state.op === 52 || state.op === 64 ? 3 : 4;
                guest.set32s(light.at + state.op, padded(value.words, count));
                light.changed = true;
                return D3D_OK;
            }
            case 'material': {
                const material = /** @type {Built} */ (effect.material);
                guest.set32s(material.at + state.op,
                    padded(value.words, state.value === 'vector' ? 4 : 1));
                material.changed = true;
                return D3D_OK;
            }
            case 'fvf':
                return yield* set(effect, thread, 'SetFVF', [first]);
            case 'npatch':
                return yield* set(effect, thread, 'SetNPatchMode', [first]);
            default: {
                const target = CONSTANT_STATES[kind];
                if (!target)
                {
                    return D3D_OK;
                }
                const [setter, perRegister] = target;
                const count = Math.max(1, Math.ceil(value.words.length / perRegister));
                return yield* withBytesStep(u32Bytes(padded(value.words, count * perRegister)),
                    at=>set(effect, thread, setter, [index, at, count]));
            }
        }
    };

    /** @param {number[]} values @param {number} length */
    const padded = (values, length)=>Array.from({ length }, (_, i)=>values[i] ?? 0);

    /**
     * The states of a sampler parameter, set on a sampler: its texture and its
     * sampler states.
     *
     * @param {EffectState} effect @param {Pass | null} pass @param {Param} p
     * @param {number} unit @param {boolean} all @param {any} thread @param {number} keep
     */
    const applySampler = function*(effect, pass, p, unit, all, thread, keep){
        let answer = D3D_OK;
        for (const state of p.model.samplers[0] ?? [])
        {
            const result = yield* applyState(effect, pass, state, unit, all, thread, keep);
            answer = result !== D3D_OK ? result : answer;
        }
        return answer;
    };

    /**
     * A shader's constants from the parameters of the same names, through the
     * constant setters, and the states of the samplers it reads.
     *
     * @param {EffectState} effect @param {Pass | null} pass @param {Shader} shader
     * @param {boolean} all @param {any} thread @param {number} keep
     */
    const applyConstants = function*(effect, pass, shader, all, thread, keep){
        let answer = D3D_OK;
        for (const { constant, param } of shader.bindings)
        {
            if (effect.skip.has(param.model.name))
            {
                continue;
            }
            const dirty = !pass || versionOf(param.store) > appliedOf(pass);
            if (constant.set === 3)
            {
                if (keep & FX.DONOTSAVESAMPLERSTATE)
                {
                    continue;
                }
                for (let k = 0; k < Math.max(1, constant.count); k++)
                {
                    const element = param.model.elements ? param.members[k] : param;
                    if (!element)
                    {
                        continue;
                    }
                    const unit = constant.index + k + (shader.pixel ? 0 : VERTEX_SAMPLER_BASE);
                    const result = yield* applySampler(effect, pass, element, unit, all || dirty,
                        thread, keep);
                    answer = result !== D3D_OK ? result : answer;
                }
                continue;
            }
            if (!all && !dirty)
            {
                continue;
            }
            const result = yield* storeConstant(effect, shader, constant, param, thread);
            answer = result !== D3D_OK ? result : answer;
        }
        const result = yield* applyPreshader(effect, pass, shader, all, thread);
        return result !== D3D_OK ? result : answer;
    };

    /**
     * The constants a shader's preshader computes from the parameters it
     * reads, run when one of them changed: each register it wrote set, in runs
     * of neighbours, after the constants set from parameters directly. An
     * output register is the shader's constant register of that number, as
     * Wine's d3dx9 sets them (its preshader evaluation informed this; nothing
     * of it is copied).
     *
     * @param {EffectState} effect @param {Pass | null} pass @param {Shader} shader
     * @param {boolean} all @param {any} thread
     * @returns {Steps}
     */
    const applyPreshader = function*(effect, pass, shader, all, thread){
        const program = shader.preshader;
        if (!program || !(all || !pass || program.inputs.some(constant=>{
            const p = inputOf(effect, constant);
            return !!p && versionOf(p.store) > appliedOf(pass);
        })))
        {
            return D3D_OK;
        }
        const out = program.outputs(constant=>{
            const p = inputOf(effect, constant);
            return p ? numbersOf(p) : null;
        });
        let answer = D3D_OK;
        // D3DXREGISTER_SET: bool 0, int 1, float 2; a bool register one unit, the others four.
        for (const [registerSet, table] of /** @type {[number, number[]][]} */ ([[2, out.float],
            [1, out.int], [0, out.bool]]))
        {
            const per = registerSet === 0 ? 1 : 4;
            /** @param {number} r */
            const written = r=>{
                for (let c = 0; c < per; c++)
                {
                    if (table[r * per + c] !== undefined)
                    {
                        return true;
                    }
                }
                return false;
            };
            const registers = Math.ceil(table.length / per);
            for (let r = 0; r < registers;)
            {
                if (!written(r))
                {
                    r++;
                    continue;
                }
                let end = r;
                while (end < registers && written(end))
                {
                    end++;
                }
                const units = new Uint32Array((end - r) * per);
                for (let i = 0; i < units.length; i++)
                {
                    const x = table[r * per + i] ?? 0;
                    units[i] = registerSet === 2 ? floatBits(x) : x | 0;
                }
                const setter = CONSTANT_SETTERS[registerSet][shader.pixel ? 1 : 0];
                const first = r;
                const result = yield* withBytesStep(new Uint8Array(units.buffer), at=>set(effect,
                    thread, setter, [first, at, end - first]));
                answer = result !== D3D_OK ? result : answer;
                r = end;
            }
        }
        return answer;
    };

    /**
     * One constant's registers from its parameter's values.
     *
     * @param {EffectState} effect @param {Shader} shader @param {Constant} constant
     * @param {Param} param @param {any} thread
     * @returns {Steps}
     */
    const storeConstant = function*(effect, shader, constant, param, thread){
        if (constant.cls === PC.STRUCT || constant.members.length > 0)
        {
            let answer = D3D_OK;
            const elements = Math.max(1, constant.elements);
            for (let e = 0; e < elements; e++)
            {
                const holder = param.model.elements ? param.members[e] : param;
                if (!holder)
                {
                    break;
                }
                for (const member of elementOf(constant, e)?.members ?? [])
                {
                    const p = holder.members.find(m=>m.model.name === member.name);
                    if (p)
                    {
                        const result = yield* storeConstant(effect, shader, member, p, thread);
                        answer = result !== D3D_OK ? result : answer;
                    }
                }
            }
            return answer;
        }
        if (!numeric(param))
        {
            return D3D_OK;
        }
        const { count, units, map } = layoutOf(constant, param.model);
        if (count === 0)
        {
            return D3D_OK;
        }
        // The parameter's words, read once; each unit of the registers one of
        // them (`map`) or zero, converted as D3DX converts: a float into a float
        // register as its bits, which D3DX copies.
        const raw = guest.snapshot(dataAt(param), param.model.bytes & ~3);
        const data = (raw.byteOffset & 3) === 0
            ? new Uint32Array(raw.buffer, raw.byteOffset, raw.length >>> 2)
            : new Uint32Array(raw.slice().buffer);
        const type = param.model.type;
        const out = CONSTANT_UNITS;
        for (let i = 0; i < units; i++)
        {
            const from = map[i];
            const word = from < 0 ? 0 : data[from];
            out[i] = from < 0 ? 0 : constant.set === 2
                ? (type === PT.FLOAT ? word : floatBits(type === PT.BOOL ? (word !== 0 ? 1 : 0)
                    : word | 0))
                : constant.set === 1
                    ? (type === PT.FLOAT ? Math.trunc(bitsFloat(word)) | 0 : type === PT.BOOL
                        ? (word !== 0 ? 1 : 0) : word | 0)
                    : ((type === PT.FLOAT ? bitsFloat(word) : word) !== 0 ? 1 : 0);
        }
        const setter = CONSTANT_SETTERS[constant.set][shader.pixel ? 1 : 0];
        return yield* withBytesStep(new Uint8Array(out.buffer, 0, units * 4), at=>set(effect,
            thread, setter, [constant.index, at, count]));
    };

    /**
     * Where each unit of a constant's registers comes from in a parameter of
     * this shape: the index of the word, or -1 for a unit left zero -- what
     * `registerValues` lays out, worked out once for the constant and the
     * shape rather than from the values at every commit.
     *
     * @param {Constant} constant @param {ParamModel} model
     * @returns {{ count: number, units: number, map: Int32Array }}
     */
    const layoutOf = (constant, model)=>{
        let byModel = LAYOUTS.get(constant);
        if (!byModel)
        {
            byModel = new Map();
            LAYOUTS.set(constant, byModel);
        }
        const known = byModel.get(model);
        if (known)
        {
            return known;
        }
        // Laid out over the words' indices, one past each, so a zero is a unit no word fills.
        const { registers, count } = registerValues(constant, Array.from(
            { length: model.bytes >>> 2 }, (_, i)=>i + 1));
        const units = constant.set === 0 ? count : count * 4;
        const map = Int32Array.from({ length: units }, (_, i)=>
            registers[constant.set === 0 ? i * 4 : i] - 1);
        const layout = { count, units, map };
        byModel.set(model, layout);
        return layout;
    };
    /** @type {WeakMap<Constant, Map<ParamModel, { count: number, units: number, map: Int32Array }>>} */
    const LAYOUTS = new WeakMap();
    /** The units a constant is set from, one buffer for every commit: 256 registers' most. */
    const CONSTANT_UNITS = new Uint32Array(1024);

    /** D3DLIGHT9's bytes, and D3DMATERIAL9's. */
    const [LIGHT_BYTES, MATERIAL_BYTES] = [104, 68];
    /**
     * Room for the lights and the material an effect's states build, those alone.
     *
     * @param {EffectState} effect
     * @throws {HeapFull} when the heap has no room
     */
    const makeBuilt = effect=>{
        const states = effect.model.techniques.flatMap(t=>t.passes.flatMap(pass=>pass.states));
        /** @param {number} index @param {number} bytes @returns {Built} */
        const room = (index, bytes)=>{
            const at = heap().allocate(bytes);
            if (at === 0)
            {
                throw new HeapFull('no room for a light or a material');
            }
            effect.owned.push(at);
            guest.fill(at, 0, bytes);
            return { index, at, changed: false };
        };
        const lights = new Set(states.filter(state=>state.kind === 'light')
            .map(state=>Math.max(state.index, 0)));
        effect.lights = [...lights].sort((a, b)=>a - b).map(index=>room(index, LIGHT_BYTES));
        effect.material = states.some(state=>state.kind === 'material')
            ? room(0, MATERIAL_BYTES) : null;
    };
    /** What a pass begun builds starts from zeros. @param {EffectState} effect */
    const clearBuilt = effect=>{
        for (const light of effect.lights)
        {
            guest.fill(light.at, 0, LIGHT_BYTES);
            light.changed = false;
        }
        if (effect.material)
        {
            guest.fill(effect.material.at, 0, MATERIAL_BYTES);
            effect.material.changed = false;
        }
    };

    /**
     * Every state of a pass set, then the lights and the material its states built.
     *
     * @param {EffectState} effect @param {Pass} pass @param {boolean} all @param {any} thread
     * @param {number} [keep]
     */
    const applyPass = function*(effect, pass, all, thread, keep = 0){
        const now = tick();
        let answer = D3D_OK;
        for (const state of pass.model.states)
        {
            const result = yield* applyState(effect, pass, state, -1, all, thread, keep);
            answer = result !== D3D_OK ? result : answer;
        }
        for (const light of effect.lights)
        {
            if (light.changed)
            {
                light.changed = false;
                const result = yield* set(effect, thread, 'SetLight', [light.index, light.at]);
                answer = result !== D3D_OK ? result : answer;
            }
        }
        if (effect.material?.changed)
        {
            effect.material.changed = false;
            const result = yield* set(effect, thread, 'SetMaterial', [effect.material.at]);
            answer = result !== D3D_OK ? result : answer;
        }
        guest.set32(pass.appliedAt, now);
        return answer;
    };

    /**
     * The pass begun, which BeginPass in the guest names in the block.
     *
     * @param {EffectState} effect @returns {Pass | null}
     */
    const activeOf = effect=>{
        if (effect.block === 0)
        {
            return effect.active;
        }
        const id = guest.u32(effect.block + EFFECT_BLOCK.ACTIVE);
        return id === 0 ? null : effect.passById[id - 1] ?? null;
    };
    /** @param {EffectState} effect @param {Pass | null} pass */
    const setActive = (effect, pass)=>{
        effect.active = pass;
        if (effect.block !== 0)
        {
            guest.set32(effect.block + EFFECT_BLOCK.ACTIVE, pass?.id ?? 0);
        }
    };

    /** The technique current, which SetTechnique in the guest names in the block. @param {EffectState} effect */
    const currentOf = effect=>{
        if (effect.block === 0)
        {
            return effect.current;
        }
        const record = guest.ptr(effect.block + EFFECT_BLOCK.TECHNIQUE);
        return effect.techniques.find(t=>t.record === record) ?? null;
    };
    /** @param {EffectState} effect @param {Technique | null} t */
    const setCurrent = (effect, t)=>{
        effect.current = t;
        if (effect.block !== 0)
        {
            guest.setPtr(effect.block + EFFECT_BLOCK.TECHNIQUE, t?.record ?? 0);
        }
    };
    /** Whether a technique is begun, which Begin and End in the guest say. @param {EffectState} effect */
    const startedOf = effect=>(effect.block === 0 ? effect.started
        : guest.u32(effect.block + EFFECT_BLOCK.STARTED) !== 0);
    /** The flags the technique begun was begun with. @param {EffectState} effect */
    const beginFlagsOf = effect=>(effect.block === 0 ? effect.beginFlags
        : guest.u32(effect.block + EFFECT_BLOCK.FLAGS));
    /** @param {EffectState} effect @param {boolean} started @param {number} flags */
    const setStarted = (effect, started, flags)=>{
        effect.started = started;
        effect.beginFlags = flags >>> 0;
        if (effect.block !== 0)
        {
            guest.set32(effect.block + EFFECT_BLOCK.STARTED, started ? 1 : 0);
            guest.set32(effect.block + EFFECT_BLOCK.FLAGS, flags);
        }
    };

    /**
     * A technique's passes as the block's PASSES lists them for the state
     * manager set -- each pass's table where BeginPass in the guest may walk
     * it, so far as the host has begun the pass once and built it -- in its
     * record; and the block's PASSES, that list while the technique current
     * is begun, else 0.
     *
     * @param {EffectState} effect @param {Technique | null} t
     */
    const passesIn = (effect, t)=>{
        if (effect.block === 0)
        {
            return;
        }
        if (t && t.record)
        {
            t.passList ??= new Map();
            let list = t.passList.get(effect.manager) ?? 0;
            if (list === 0)
            {
                list = heap().allocate((1 + 2 * t.passes.length) * guest.pointerSize);
                if (list !== 0)
                {
                    effect.owned.push(list);
                    t.passList.set(effect.manager, list);
                }
            }
            if (list !== 0)
            {
                putSlots(list, [t.passes.length, ...t.passes.flatMap(pass=>
                    [pass.begins?.get(effect.manager) ?? 0, pass.id])]);
            }
            guest.setPtr(t.record + TECHNIQUE.PASSES, list);
        }
        const current = currentOf(effect);
        guest.setPtr(effect.block + EFFECT_BLOCK.PASSES,
            current && current.record && startedOf(effect)
                ? guest.ptr(current.record + TECHNIQUE.PASSES) : 0);
    };

    /** Where `Walk` is in guest memory, placed at the first effect's block; 0 for none. */
    let walkAt = -1;
    const placeWalk = ()=>{
        if (walkAt < 0)
        {
            const code = host.heap ? codeOf(COMMIT_IN_GUEST.Walk).code : undefined;
            walkAt = code ? (heap().allocateCode ?? heap().allocate)(code.length) : 0;
            if (code && walkAt !== 0)
            {
                guest.setBytes(walkAt, code);
            }
        }
        return walkAt;
    };
    /** Where `Resolve` is in guest memory, placed with the first table of names; 0 for none. */
    let resolveAt = -1;
    const placeResolve = ()=>{
        if (resolveAt < 0)
        {
            const code = codeOf(SETTERS_IN_GUEST.Resolve).code;
            resolveAt = host.heap ? (heap().allocateCode ?? heap().allocate)(code.length) : 0;
            if (resolveAt !== 0)
            {
                guest.setBytes(resolveAt, code);
            }
        }
        return resolveAt;
    };

    /**
     * The table of an effect's parameters' names the setters in the guest look a
     * name given for a handle up in (`Resolve`): a mask, then slots of a name's
     * hash, where its copy is and its parameter's record, found by the hash's
     * low bits and the slots after. Each full name a parameter has, as
     * `paramOf` finds it, whose record is in the arena; 0 where a name is no
     * handle (D3DXFX_LARGEADDRESSAWARE) or there is no room.
     *
     * @param {EffectState} effect
     * @returns {number}
     */
    const nameTable = effect=>{
        if (effect.flags & FX.LARGEADDRESSAWARE)
        {
            return 0;
        }
        const named = [...effect.byName].filter(([name, p])=>inArena(p.handle) && name.length > 0
            && name.length < 256);
        let size = 8;
        while (size < named.length * 2)
        {
            size *= 2;
        }
        const table = heap().allocate((1 + 3 * size) * guest.pointerSize);
        if (table === 0)
        {
            return 0;
        }
        effect.owned.push(table);
        const entries = new Array(1 + 3 * size).fill(0);
        entries[0] = size - 1;
        const copies = strings(effect.owned, named.map(([name])=>name));
        named.forEach(([name, p], i)=>{
            const hash = fnv1aLowBytes(name);
            let slot = hash & (size - 1);
            while (entries[1 + 3 * slot + 2] !== 0)
            {
                slot = (slot + 1) & (size - 1);
            }
            entries.splice(1 + 3 * slot, 3, hash, copies[i], p.handle);
        });
        putSlots(table, entries);
        return table;
    };

    /**
     * The table an effect's block names for CommitChanges in the guest: a
     * pass's, or 0 for the host's.
     *
     * @param {EffectState} effect @param {number} table
     */
    const commitIn = (effect, table)=>{
        if (effect.block !== 0)
        {
            guest.setPtr(effect.block + EFFECT_BLOCK.COMMIT, table);
        }
    };

    /**
     * A pass's commit table (`COMMIT`), built at its first BeginPass: what the
     * host's commit (`applyPass` with nothing to set but what changed) would
     * set, entry by entry in its order, for the entries the guest's walk can
     * say -- constants copied or made bools, states from an int's or a bool's
     * word, states an expression copies from a scalar -- or 0 for a pass with
     * any other: a shader a parameter names or one with a preshader, a structure's constants, a
     * conversion through a float, a light or a material, an expression of more.
     *
     * @param {EffectState} effect @param {Pass} pass
     * @returns {number}
     */
    const compileCommit = (effect, pass)=>{
        pass.commits ??= new Map();
        pass.begins ??= new Map();
        const known = pass.commits.get(effect.manager);
        if (known !== undefined)
        {
            return known;
        }
        const built = { begins: true };
        const answer = buildCommit(effect, pass, built);
        if (typeof answer === 'string')
        {
            if (pass.commits.size === 0)
            {
                // Said once a pass: why its commits cross into the host.
                host.divergence?.('ID3DXEffect::CommitChanges', `pass '${pass.model.name ?? ''}' `
                    + `commits on the host: ${answer}`);
            }
            pass.commits.set(effect.manager, 0);
            pass.begins.set(effect.manager, 0);
            return 0;
        }
        pass.commits.set(effect.manager, answer);
        pass.begins.set(effect.manager, built.begins ? answer : 0);
        return answer;
    };

    /**
     * `compileCommit`'s work: the table, or why there is none.
     *
     * Entries BeginPass alone makes -- a constant state, a shader -- carry a
     * version that never changes, a word of the table's own, and their value
     * in words after the entries; a state the table cannot say that only
     * BeginPass sets leaves the table to commits (`built.begins` false).
     *
     * @param {EffectState} effect @param {Pass} pass @param {{ begins: boolean }} built
     * @returns {number | string}
     */
    const buildCommit = (effect, pass, built)=>{
        let why = '';
        /** @type {number[][]} */
        const entries = [];
        /** The words BeginPass's own entries set, after the entries; their data is an index. */
        /** @type {number[]} */
        const fixed = [];
        /** The entries whose version and data are in `fixed`. @type {Set<number[]>} */
        const fixedEntries = new Set();
        /** How an entry sets an object's pointer: a word like any other in a 32-bit process. */
        const objects = long ? COMMIT_KIND.OBJECT : COMMIT_KIND.STATE;
        /** @param {number[]} entry @param {number} value */
        const fixedEntry = (entry, value)=>{
            entry[5] = fixed.length;
            fixed.push(value);
            entries.push(entry);
            fixedEntries.add(entry);
        };
        /** @type {number[]} */
        const triggers = [];
        /** Each expression input's version and its cell's date. @type {number[]} */
        const stale = [];
        /** The triggers and the stale pairs, said. @type {{ version: number, date: number, what: string }[]} */
        const handOvers = [];
        /** @param {string} name */
        const slotOf = name=>SETTERS[name][effect.manager ? 1 : 0];
        /**
         * An entry that sets `count` registers from `first` with units of a
         * parameter's words (`map`, -1 for a zero), dated by the store at
         * `version`; '' when made, else why not.
         *
         * @param {number} kind @param {number} dated @param {string} setter
         * @param {number} first @param {number} count @param {number} data
         * @param {Int32Array} map
         * @returns {string}
         */
        const constantEntry = (kind, dated, setter, first, count, data, map)=>{
            if (map.length * 4 > SCRATCH_BYTES)
            {
                return `${setter}: ${map.length} units, more than a commit's scratch`;
            }
            const head = 2 * guest.pointerSize;
            const layout = heap().allocate(head + 4 * map.length);
            if (layout === 0)
            {
                return 'no room';
            }
            effect.owned.push(layout);
            putSlots(layout, [map.length, data]);
            guest.setBytes(layout + head, u32Bytes([...map]));
            entries.push([kind, dated, slotOf(setter), first, count, layout, 0, 0]);
            return '';
        };
        /**
         * A shader constant's entries from its parameter, as `storeConstant`
         * sets it: a structure member by member, each element's registers
         * after the last's, every one dated by the store at `dated`; ''
         * when made, else why not.
         *
         * @param {Constant} constant @param {Param} param @param {number} dated
         * @param {boolean} pixel
         * @returns {string}
         */
        const constantEntries = (constant, param, dated, pixel)=>{
            if (constant.cls === PC.STRUCT || constant.members.length > 0)
            {
                const elements = Math.max(1, constant.elements);
                for (let e = 0; e < elements; e++)
                {
                    const holder = param.model.elements ? param.members[e] : param;
                    if (!holder)
                    {
                        break;
                    }
                    for (const member of elementOf(constant, e)?.members ?? [])
                    {
                        const p = holder.members.find(m=>m.model.name === member.name);
                        const no = p ? constantEntries(member, p, dated, pixel) : '';
                        if (no)
                        {
                            return no;
                        }
                    }
                }
                return '';
            }
            if (!numeric(param))
            {
                return '';
            }
            const { count, map } = layoutOf(constant, param.model);
            if (count === 0)
            {
                return '';
            }
            const type = param.model.type;
            // How the host converts each unit into the register's type.
            const kind = (constant.set === 2 && type === PT.FLOAT)
                || (constant.set === 1 && type === PT.INT) ? COMMIT_KIND.WORDS
                : constant.set !== 2 && (type === PT.INT || type === PT.BOOL)
                    ? COMMIT_KIND.BOOLS
                    : constant.set === 0 && type === PT.FLOAT ? COMMIT_KIND.FLOAT_BOOLS
                        : constant.set === 2 && type === PT.INT ? COMMIT_KIND.INT_FLOATS
                            : constant.set === 2 && type === PT.BOOL
                                ? COMMIT_KIND.BOOL_FLOATS
                                : constant.set === 1 && type === PT.FLOAT
                                    ? COMMIT_KIND.FLOAT_INTS : 0;
            if (kind === 0)
            {
                return `${constant.name}: register set ${constant.set} of type ${type}`;
            }
            return constantEntry(kind, dated, CONSTANT_SETTERS[constant.set][pixel ? 1 : 0],
                constant.index, count, dataAt(param), map);
        };
        /**
         * A state's entry, set on `unit` for a sampler's; false where the table cannot say it.
         *
         * @param {StateModel} state @param {number} unit
         */
        const stateEntry = (state, unit)=>{
            const source = state.source;
            const index = state.index < 0 ? 0 : state.index;
            /** @type {[number, number, number, number] | null} slot, first, second, arity */
            const call = state.kind === 'render' ? [slotOf('SetRenderState'), state.op, 0, 2]
                : state.kind === 'stage' ? [slotOf('SetTextureStageState'), index, state.op, 3]
                    : state.kind === 'sampler' ? [slotOf('SetSamplerState'), unit < 0 ? index
                        : unit, state.op, 3]
                        : state.kind === 'texture' ? [slotOf('SetTexture'), unit < 0 ? index
                            : unit, 0, 2]
                            : state.kind === 'fvf' ? [slotOf('SetFVF'), 0, 0, 1]
                                : state.kind === 'npatch' ? [slotOf('SetNPatchMode'), 0, 0, 1]
                                    : null;
            if (long && state.kind === 'npatch')
            {
                why = `${state.name}: a FLOAT, which travels in XMM1`;
                return false;
            }
            const constantState = CONSTANT_STATES[state.kind];
            if (constantState && source.kind === 'param')
            {
                // A shader constant set from a parameter, as `applyState`
                // sets it: the parameter's words in registers, zeros after.
                const p = effect.byName.get(source.path);
                if (!p)
                {
                    return true;
                }
                if (!numeric(p))
                {
                    why = `${state.name} from ${source.path}, not a number`;
                    return false;
                }
                const [setter, perRegister] = constantState;
                const held = p.model.bytes < 4 ? 0 : p.model.bytes >>> 2;
                const count = Math.max(1, Math.ceil(held / perRegister));
                const type = p.model.type;
                const kind = state.value === 'vector'
                    ? (type === PT.FLOAT ? COMMIT_KIND.WORDS : type === PT.BOOL
                        ? COMMIT_KIND.BOOL_FLOATS : COMMIT_KIND.INT_FLOATS)
                    : type === PT.FLOAT ? COMMIT_KIND.FLOAT_INTS : type === PT.BOOL
                        ? COMMIT_KIND.BOOLS : COMMIT_KIND.WORDS;
                const no = constantEntry(kind, p.store.at, setter, index, count, dataAt(p),
                    Int32Array.from({ length: count * perRegister }, (_, i)=>(i < held ? i : -1)));
                why = no ? `${state.name}: ${no}` : '';
                return !no;
            }
            if (source.kind === 'const')
            {
                // Never changed, so never a commit's: BeginPass sets it as it is.
                if (!call)
                {
                    built.begins = false;
                    return true;
                }
                fixedEntry([COMMIT_KIND.STATE, 0, call[0], call[1], call[2], 0, 0, call[3]],
                    (source.words[0] ?? 0) >>> 0);
                return true;
            }
            if (!call)
            {
                why = `${state.name}, a ${state.kind} state from a parameter`;
                return false;
            }
            const word = state.value === 'dword' || state.value === 'color';
            if (source.kind === 'param')
            {
                const p = effect.byName.get(source.path);
                if (!p)
                {
                    return true;
                }
                const plain = state.kind === 'texture' ? p.model.cls === PC.OBJECT
                    : word && p.model.cls !== PC.OBJECT && p.model.bytes >= 4
                        && (p.model.type === PT.INT || p.model.type === PT.BOOL);
                if (!plain)
                {
                    why = `${state.name} from ${source.path}, not a word it takes as it is`;
                    return false;
                }
                entries.push([state.kind === 'texture' ? objects : COMMIT_KIND.STATE, p.store.at,
                    call[0], call[1], call[2], dataAt(p), 0, call[3]]);
                return true;
            }
            if (source.kind !== 'expression' || (!word && state.value !== 'float')
                || state.kind === 'texture')
            {
                why = `${state.name} from a ${source.kind}`;
                return false;
            }
            const copies = source.program.copies;
            const input = source.program.inputs.length === 1 ? source.program.inputs[0] : null;
            const p = input ? inputOf(effect, input) : undefined;
            if (!word || !copies || !input || !p || input.set !== 2
                || copies.offset !== input.index * 4 || source.count !== 1
                || (source.type !== PT.INT && source.type !== PT.BOOL
                    // A float result is truncated into a dword as an int is; into a
                    // colour the host keeps its bits.
                    && (source.type !== PT.FLOAT || state.value !== 'dword'))
                || p.model.cls !== PC.SCALAR || p.model.elements !== 0 || p.model.bytes !== 4
                || (p.model.type !== PT.INT && p.model.type !== PT.BOOL
                    && p.model.type !== PT.FLOAT))
            {
                // Any other expression: the host works it out into a cell the
                // entry sets the state from, and an input written since sends
                // the pass to the host, which works it out again.
                effect.cells ??= new Map();
                let cell = effect.cells.get(state);
                if (cell === undefined)
                {
                    cell = heap().allocate(CELL.SIZE);
                    if (cell === 0)
                    {
                        why = 'no room';
                        return false;
                    }
                    effect.owned.push(cell);
                    effect.cells.set(state, cell);
                    programRefused = '';
                    guest.setPtr(cell + CELL.PROGRAM, expressionProgram(effect, state));
                    refusedFor.set(state, programRefused);
                    valueOf(effect, null, state);
                }
                for (const constant of source.program.inputs)
                {
                    const named = inputOf(effect, constant);
                    if (named)
                    {
                        stale.push(named.store.at, cell + CELL.DATE);
                        // An input the guest works the expression out again for sends
                        // nothing here; one it has no program for does.
                        if (refusedFor.get(state))
                        {
                            handOvers.push({ version: named.store.at, date: cell + CELL.DATE,
                                what: `${constant.name}, an input of ${state.name}'s `
                                    + 'expression, was written since it was worked out, and the'
                                    + ` guest has no program for it: ${refusedFor.get(state)}` });
                        }
                    }
                }
                entries.push([COMMIT_KIND.STATE, cell + CELL.DATE, call[0], call[1], call[2],
                    cell + CELL.VALUE, 0, call[3]]);
                return true;
            }
            entries.push([p.model.type === PT.FLOAT ? COMMIT_KIND.COPIED_FLOAT
                : COMMIT_KIND.COPIED, p.store.at, call[0], call[1], call[2], dataAt(p),
            (source.type === PT.BOOL ? 1 : 0) | (p.model.type === PT.BOOL ? 2 : 0), call[3]]);
            return true;
        };
        /** @param {Param} p @param {number} unit */
        const samplerEntries = (p, unit)=>(p.model.samplers[0] ?? []).every(state=>
            stateEntry(state, unit));

        for (const state of pass.model.states)
        {
            if (state.kind === 'vs' || state.kind === 'ps')
            {
                if (state.source.kind !== 'shader')
                {
                    return `${state.name}: a shader a parameter names`;
                }
                const shader = shaderFor(effect, state);
                fixedEntry([objects, 0, slotOf(state.kind === 'vs' ? 'SetVertexShader'
                    : 'SetPixelShader'), 0, 0, 0, 0, 1], shader?.pointer ?? 0);
                if (!shader?.pointer)
                {
                    continue;
                }
                if (shader.preshader)
                {
                    // ponytail: the preshader runs on the host; its commits cross. A guest
                    // run of it (the state expressions' interpreter here) when one is hot.
                    return `${state.name}: a shader with a preshader`;
                }
                for (const { constant, param } of shader.bindings)
                {
                    if (effect.skip.has(param.model.name))
                    {
                        continue;
                    }
                    if (constant.set === 3)
                    {
                        // The sampler set whole sets all its states: the host's.
                        triggers.push(param.store.at);
                        handOvers.push({ version: param.store.at, date: pass.appliedAt,
                            what: `sampler ${param.model.name ?? ''} was set whole` });
                        for (let k = 0; k < Math.max(1, constant.count); k++)
                        {
                            const element = param.model.elements ? param.members[k] : param;
                            if (element && !samplerEntries(element, constant.index + k
                                + (shader.pixel ? 0 : VERTEX_SAMPLER_BASE)))
                            {
                                return why;
                            }
                        }
                        continue;
                    }
                    const no = constantEntries(constant, param, param.store.at, shader.pixel);
                    if (no)
                    {
                        return no;
                    }
                }
                continue;
            }
            if (state.kind === 'setsampler')
            {
                const p = state.source.kind === 'param' ? effect.byName.get(state.source.path)
                    : undefined;
                if (state.source.kind !== 'param')
                {
                    return `${state.name}: a sampler not a parameter`;
                }
                if (p && isSampler(p.model.type)
                    && !samplerEntries(p, state.index < 0 ? 0 : state.index))
                {
                    return why;
                }
                continue;
            }
            if (!stateEntry(state, -1))
            {
                return why;
            }
        }
        effect.commitScratch ||= heap().allocate(SCRATCH_BYTES);
        const width = guest.pointerSize;
        const tail = COMMIT.SIZE + (triggers.length + stale.length + entries.flat().length) * width;
        const table = heap().allocate(tail + (1 + fixed.length) * width);
        if (table === 0 || effect.commitScratch === 0)
        {
            return 'no room';
        }
        effect.owned.push(table);
        // The never-changing version is the slot at `tail`, zero; the values follow it.
        for (const entry of fixedEntries)
        {
            entry[1] = table + tail;
            entry[5] = table + tail + (1 + entry[5]) * width;
        }
        putSlots(table, [effect.manager || effect.device, pass.appliedAt,
            entries.length,
            effect.commitScratch, triggers.length, stale.length / 2, ...triggers, ...stale,
            ...entries.flat(), 0, ...fixed]);
        (pass.handOvers ??= new Map()).set(effect.manager, handOvers);
        return table;
    };

    /** @param {EffectState} effect @param {Technique} t */
    const valid = (effect, t)=>t.passes.every(pass=>pass.model.states.every(state=>{
        if (state.kind !== 'vs' && state.kind !== 'ps')
        {
            return true;
        }
        if (state.source.kind === 'shader')
        {
            return state.source.shader === null || effect.shaders[state.source.shader].ok;
        }
        return shadersOf(effect, state).every(shader=>shader.ok);
    }));

    /**
     * The shaders a state may set: the one it names, or every one of the array an
     * expression picks from.
     *
     * @param {EffectState} effect @param {StateModel} state
     * @returns {Shader[]}
     */
    const shadersOf = (effect, state)=>{
        if (state.source.kind !== 'element')
        {
            const shader = shaderFor(effect, state);
            return shader ? [shader] : [];
        }
        return (effect.byName.get(state.source.path)?.members ?? []).flatMap(p=>
            effect.shaderByPointer.get(pointersOf(p)[0]) ?? []);
    };

    /**
     * Whether a parameter is read by a technique: named by a state, under a
     * sampler a state or a shader uses, or a constant of one of its shaders.
     *
     * @param {EffectState} effect @param {Param} param @param {Technique} t
     */
    const used = (effect, param, t)=>{
        /** @param {import('./preshader.js').Preshader} program */
        const reads = program=>program.inputs.some(c=>inputOf(effect, c)?.top === param);
        /** @param {StateModel[]} states @returns {boolean} */
        const inStates = states=>states.some(state=>{
            const { source } = state;
            if ((source.kind === 'expression' || source.kind === 'element')
                && reads(source.program))
            {
                return true;
            }
            if (source.kind === 'param' || source.kind === 'element')
            {
                const named = effect.byName.get(source.path);
                if (named && named.top === param)
                {
                    return true;
                }
                if (named && isSampler(named.model.type)
                    && named.model.samplers.some(list=>list && inStates(list)))
                {
                    return true;
                }
            }
            return (state.kind === 'vs' || state.kind === 'ps')
                && shadersOf(effect, state).some(shader=>shader.bindings.some(b=>
                    b.param === param || (isSampler(b.param.model.type)
                        && b.param.model.samplers.some(list=>list && inStates(list))))
                    || (shader.preshader && reads(shader.preshader)));
        });
        return t.passes.some(pass=>inStates(pass.model.states));
    };

    // ---- the effect --------------------------------------------------------------------

    /** @param {any} object @returns {EffectState} */
    const stateOf = object=>object.state;

    /** @type {ComMethod[]} */
    const effectMethods = [
        { sig: 'HRESULT GetPool(LPD3DXEFFECTPOOL *)',
            name: 'GetPool', invoke: (object, [out])=>{
                if (out === 0)
                {
                    return D3DERR_INVALIDCALL;
                }
                const effect = stateOf(object);
                guest.setPtr(out, effect.pool ? effect.poolPointer : 0);
                effect.pool?.addRef();
                return D3D_OK;
            } },
        { sig: 'HRESULT SetTechnique(D3DXHANDLE)',
            name: 'SetTechnique', invoke: (object, [h])=>{
                const effect = stateOf(object);
                const t = techniqueOf(effect, h);
                if (!t)
                {
                    return D3DERR_INVALIDCALL;
                }
                setCurrent(effect, t);
                passesIn(effect, t);
                return D3D_OK;
            } },
        { sig: 'D3DXHANDLE GetCurrentTechnique()',
            name: 'GetCurrentTechnique', invoke: object=>
                currentOf(stateOf(object))?.handle ?? 0 },
        { sig: 'HRESULT ValidateTechnique(D3DXHANDLE)',
            name: 'ValidateTechnique', invoke: (object, [h])=>{
                const effect = stateOf(object);
                const t = techniqueOf(effect, h);
                if (!t)
                {
                    return D3DERR_INVALIDCALL;
                }
                return valid(effect, t) ? D3D_OK : E_FAIL;
            } },
        { sig: 'HRESULT FindNextValidTechnique(D3DXHANDLE hTechnique, D3DXHANDLE *pNext)',
            name: 'FindNextValidTechnique', invoke: (object, [h, out])=>{
                const effect = stateOf(object);
                let from = 0;
                if (h !== 0)
                {
                    const t = techniqueOf(effect, h);
                    if (!t)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    from = effect.techniques.indexOf(t) + 1;
                }
                const next = effect.techniques.slice(from).find(t=>valid(effect, t));
                if (out !== 0)
                {
                    guest.setPtr(out, next?.handle ?? 0);
                }
                return next ? D3D_OK : S_FALSE;
            } },
        { sig: 'BOOL IsParameterUsed(D3DXHANDLE hParameter, D3DXHANDLE hTechnique)',
            name: 'IsParameterUsed', invoke: (object, [h, ht])=>{
                const effect = stateOf(object);
                const named = paramOf(effect, h);
                // Another effect's handle is its parameter's name here, and an element
                // or a member is not what a technique is said to use.
                const p = named && named.top === named ? effect.byName.get(named.model.name) : null;
                const t = techniqueOf(effect, ht);
                return p && t && used(effect, p, t) ? 1 : 0;
            } },
        { sig: 'HRESULT Begin(UINT *pPasses, DWORD Flags)',
            name: 'Begin', invoke: (object, [passesOut, flags])=>{
                const effect = stateOf(object);
                const t = currentOf(effect);
                if (!t)
                {
                    return D3DERR_INVALIDCALL;
                }
                if (passesOut !== 0)
                {
                    guest.set32(passesOut, t.passes.length);
                }
                setStarted(effect, true, flags);
                passesIn(effect, t);
                if (flags & FX.DONOTSAVESTATE)
                {
                    return D3D_OK;
                }
                return answerWith(saveState(effect, t, flags & (FX.DONOTSAVESHADERSTATE
                | FX.DONOTSAVESAMPLERSTATE), host.currentThread?.()));
            } },
        { sig: 'HRESULT BeginPass(UINT Pass)',
            name: 'BeginPass', invoke: (object, [index])=>{
                const effect = stateOf(object);
                const t = currentOf(effect);
                if (!startedOf(effect) || !t || (index >>> 0) >= t.passes.length
                    || activeOf(effect))
                {
                    return D3DERR_INVALIDCALL;
                }
                const pass = t.passes[index >>> 0];
                clearBuilt(effect);
                setActive(effect, pass);
                const thread = host.currentThread?.();
                return answerWith(function*(){
                    const answer = yield* applyPass(effect, pass, true, thread);
                    if (answer !== D3D_OK && activeOf(effect) === pass)
                    {
                        setActive(effect, null);
                    }
                    // The commits to come walk its table in the guest, and the
                    // pass's next BeginPass too.
                    commitIn(effect, activeOf(effect) === pass ? compileCommit(effect, pass) : 0);
                    passesIn(effect, t);
                    return answer;
                }());
            } },
        { sig: 'HRESULT CommitChanges()',
            name: 'CommitChanges', invoke: object=>{
                const effect = stateOf(object);
                const pass = activeOf(effect);
                if (!pass)
                {
                    return D3D_OK;
                }
                // Why the guest's commit came here, said once each: the first that holds.
                const table = pass.commits?.get(effect.manager) ?? 0;
                const why = table === 0 ? null : pass.handOvers?.get(effect.manager)?.find(h=>
                    guest.u32(h.version) > guest.u32(h.date));
                const name = pass.model.name ?? '';
                host.divergence?.('ID3DXEffect::CommitChanges', table === 0
                    ? `pass '${name}' commits on the host: it has no table for this manager`
                    : effect.block !== 0 && guest.ptr(effect.block + EFFECT_BLOCK.COMMIT) !== table
                        ? `pass '${name}' commits on the host: the block names another table`
                        : why ? `pass '${name}' commits on the host: ${why.what}`
                            : `pass '${name}' commits on the host with nothing in its table stale:`
                            + ' the guest\'s CommitChanges was not the one called');
                const thread = host.currentThread?.();
                return answerWith(applyPass(effect, pass, false, thread));
            } },
        { sig: 'HRESULT EndPass()',
            name: 'EndPass', invoke: object=>{
                const effect = stateOf(object);
                if (!activeOf(effect))
                {
                    return D3DERR_INVALIDCALL;
                }
                setActive(effect, null);
                commitIn(effect, 0);
                return D3D_OK;
            } },
        { sig: 'HRESULT End()',
            name: 'End', invoke: object=>{
                const effect = stateOf(object);
                if (!startedOf(effect))
                {
                    return D3D_OK;
                }
                const flags = beginFlagsOf(effect);
                setStarted(effect, false, flags);
                commitIn(effect, 0);
                passesIn(effect, null);
                const t = currentOf(effect);
                const block = t?.saved.get(flags & (FX.DONOTSAVESHADERSTATE
                | FX.DONOTSAVESAMPLERSTATE));
                if ((flags & FX.DONOTSAVESTATE) || !block)
                {
                    return D3D_OK;
                }
                const thread = host.currentThread?.();
                return answerWith(function*(){
                    yield* methodStep(thread, block, STATEBLOCK.Apply, []);
                    return D3D_OK;
                }());
            } },
        { sig: 'HRESULT GetDevice(LPDIRECT3DDEVICE9 *)',
            name: 'GetDevice', invoke: (object, [out])=>{
                if (out === 0)
                {
                    return D3DERR_INVALIDCALL;
                }
                const device = stateOf(object).device;
                guest.setPtr(out, device);
                return addRefLater(host.currentThread?.(), device);
            } },
        /**
         * The textures in the default pool let go of, as D3DX lets go of them, and the
         * state blocks it recorded released: a device is reset only once nothing in
         * its default pool and no state block is left.
         */
        { sig: 'HRESULT OnLostDevice()',
            name: 'OnLostDevice', invoke: object=>{
                const effect = stateOf(object);
                const thread = host.currentThread?.();
                return Promise.resolve().then(()=>lose(effect, thread));
            } },
        { sig: 'HRESULT OnResetDevice()', name: 'OnResetDevice', invoke: ()=>D3D_OK },
        { sig: 'HRESULT SetStateManager(LPD3DXEFFECTSTATEMANAGER)',
            name: 'SetStateManager', invoke: (object, [manager])=>{
                const effect = stateOf(object);
                const old = effect.manager;
                effect.manager = manager;
                // A pass begun calls the new manager's methods from its next commit.
                const active = activeOf(effect);
                commitIn(effect, active ? compileCommit(effect, active) : 0);
                for (const t of effect.techniques)
                {
                    passesIn(effect, t);
                }
                const thread = host.currentThread?.();
                return Promise.resolve()
                    .then(()=>(manager ? method(thread, manager, 1, []) : 0))
                    .then(()=>(old ? method(thread, old, UNKNOWN_RELEASE, []) : 0))
                    .then(()=>D3D_OK);
            } },
        { sig: 'HRESULT GetStateManager(LPD3DXEFFECTSTATEMANAGER *)',
            name: 'GetStateManager', invoke: (object, [out])=>{
                if (out === 0)
                {
                    return D3DERR_INVALIDCALL;
                }
                const manager = stateOf(object).manager;
                guest.setPtr(out, manager);
                return addRefLater(host.currentThread?.(), manager);
            } },
        { sig: 'HRESULT BeginParameterBlock()',
            name: 'BeginParameterBlock', invoke: object=>{
                const effect = stateOf(object);
                if (effect.recording)
                {
                    return D3DERR_INVALIDCALL;
                }
                effect.recording = [];
                if (effect.block !== 0)
                {
                    guest.set32(effect.block + EFFECT_BLOCK.RECORDING, 1);
                }
                return D3D_OK;
            } },
        { sig: 'D3DXHANDLE EndParameterBlock()',
            name: 'EndParameterBlock', invoke: object=>{
                const effect = stateOf(object);
                const recorded = effect.recording;
                if (!recorded)
                {
                    return 0;
                }
                effect.recording = null;
                if (effect.block !== 0)
                {
                    guest.set32(effect.block + EFFECT_BLOCK.RECORDING, 0);
                }
                const handle = heap().allocate(4);
                if (handle === 0)
                {
                    return 0;
                }
                effect.owned.push(handle);
                effect.blocks.set(handle, recorded);
                handles.set(handle, { kind: 'block' });
                return handle;
            } },
        { sig: 'HRESULT ApplyParameterBlock(D3DXHANDLE)',
            name: 'ApplyParameterBlock', invoke: (object, [h])=>{
                const block = stateOf(object).blocks.get(h);
                if (!block || block.length === 0)
                {
                    return D3DERR_INVALIDCALL;
                }
                for (const { param, at } of block)
                {
                    copyData(param.model, dataAt(param), at);
                    touched(param);
                }
                return D3D_OK;
            } },
        ...(version >= 26 ? [/** @type {ComMethod} */({
            sig: 'HRESULT DeleteParameterBlock(D3DXHANDLE)',
            name: 'DeleteParameterBlock', invoke: (object, [h])=>{
                const effect = stateOf(object);
                const block = effect.blocks.get(h);
                if (!block)
                {
                    return D3DERR_INVALIDCALL;
                }
                forgetBlock(block);
                effect.blocks.delete(h);
                handles.delete(h);
                return D3D_OK;
            } })] : []),
        { sig: 'HRESULT CloneEffect(LPDIRECT3DDEVICE9, LPD3DXEFFECT *)',
            name: 'CloneEffect', invoke: (object, [device, out])=>{
                const effect = stateOf(object);
                if (out !== 0)
                {
                    guest.setPtr(out, 0);
                }
                if (device === 0 || out === 0 || (effect.flags & FX.NOT_CLONEABLE))
                {
                    return D3DERR_INVALIDCALL;
                }
                const thread = host.currentThread?.();
                return Promise.resolve().then(()=>clone(effect, device, out, thread));
            } },
        ...(version >= 27 ? [/** @type {ComMethod} */({
            sig: 'HRESULT SetRawValue(D3DXHANDLE, LPCVOID pData, UINT ByteOffset, UINT Bytes)',
            name: 'SetRawValue', invoke: (object, [h, data, offset, bytes])=>{
                const p = paramOf(stateOf(object), h);
                if (!p || data === 0 || (offset >>> 0) + (bytes >>> 0) > p.model.bytes
                    || !numeric(p) || (offset & 3) !== 0)
                {
                    return D3DERR_INVALIDCALL;
                }
                setValueWords(p, words(data, (bytes >>> 0) >>> 2), (offset >>> 0) >>> 2);
                return D3D_OK;
            } })] : []),
    ];

    /**
     * What Begin keeps: a state block recording every state of the technique's
     * passes, made the first time and captured each time.
     *
     * @param {EffectState} effect @param {Technique} t @param {number} keep @param {any} thread
     */
    const saveState = function*(effect, t, keep, thread){
        let block = t.saved.get(keep) ?? 0;
        if (!block)
        {
            const manager = effect.manager;
            effect.manager = 0;
            try
            {
                yield* methodStep(thread, effect.device, DEVICE_MORE.BeginStateBlock, []);
                for (const pass of t.passes)
                {
                    yield* applyPass(effect, pass, true, thread, keep);
                }
                const out = new Uint8Array(guest.pointerSize);
                block = Number(yield* withBytesStep(out, function*(at){
                    const answer = yield* methodStep(thread, effect.device,
                        DEVICE_MORE.EndStateBlock, [at]);
                    return answer === D3D_OK ? guest.ptr(at) : 0;
                }));
            }
            finally
            {
                effect.manager = manager;
            }
            if (block)
            {
                t.saved.set(keep, block);
                if (t.record)
                {
                    guest.setPtr(t.record + TECHNIQUE.SAVED + keep / 2 * guest.pointerSize, block);
                }
            }
        }
        if (block)
        {
            yield* methodStep(thread, block, STATEBLOCK.Capture, []);
        }
        return D3D_OK;
    };

    /**
     * OnLostDevice's work.
     *
     * @param {EffectState} effect @param {any} thread
     */
    const lose = async(effect, thread)=>{
        for (const p of effect.params)
        {
            if (!isTexture(p.model.type) || p.model.elements)
            {
                continue;
            }
            const texture = pointersOf(p)[0];
            if (!texture)
            {
                continue;
            }
            // A word that names no object -- its table has no GetLevelDesc --
            // is said and left, not called through.
            let slot = 0;
            try
            {
                slot = guest.method(texture, TEXTURE_GETLEVELDESC);
            }
            catch (e){
                void e;
            }
            if (slot === 0)
            {
                host.divergence?.('ID3DXEffect::OnLostDevice', `parameter ${p.model.name} holds`
                    + ` 0x${(texture >>> 0).toString(16)}, which is no texture: left as it is`);
                continue;
            }
            const pool = await withBytes(new Uint8Array(32), async at=>{
                const answer = await method(thread, texture, TEXTURE_GETLEVELDESC, [0, at]);
                return answer === D3D_OK ? guest.u32(at + 12) : -1;
            });
            if (pool === 0)
            {
                setTextures(p, [0]);
            }
        }
        await dropBlocks(effect, thread);
        return D3D_OK;
    };

    /**
     * The state blocks an effect saved the device's state in released.
     *
     * @param {EffectState} effect @param {any} thread
     */
    const dropBlocks = async(effect, thread)=>{
        for (const t of effect.techniques)
        {
            for (const block of t.saved.values())
            {
                let release = 0;
                try
                {
                    release = guest.method(block, UNKNOWN_RELEASE);
                }
                catch (e){
                    void e;
                }
                if (release === 0)
                {
                    host.divergence?.('ID3DXEffect::OnLostDevice', `technique ${t.model.name}`
                        + ` saved 0x${(block >>> 0).toString(16)}, which is no state block`);
                    continue;
                }
                await method(thread, block, UNKNOWN_RELEASE, []);
            }
            t.saved.clear();
            if (t.record)
            {
                putSlots(t.record + TECHNIQUE.SAVED, [0, 0, 0, 0]);
            }
        }
    };

    /**
     * What an effect holds of the program's device let go as its last reference goes:
     * its state blocks, the shaders it made, its state manager and the device.
     *
     * @param {EffectState} effect @param {any} thread
     */
    const letGo = async(effect, thread)=>{
        await null;
        await dropBlocks(effect, thread);
        for (const held of [...effect.shaders.map(shader=>shader.pointer), effect.manager,
            effect.device])
        {
            if (held !== 0)
            {
                await method(thread, held, UNKNOWN_RELEASE, []);
            }
        }
    };

    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const effectInterface = {
        id: version <= 25 ? IID_ID3DXEFFECT_25 : version === 26 ? IID_ID3DXEFFECT_26
            : IID_ID3DXEFFECT,
        methods: inGuest([...baseMethods(), ...effectMethods]),
    };

    /** The setters and handles already said (`whyHost`), each once. @type {Set<string>} */
    const toldWhy = new Set();
    /**
     * Why the guest's setter left a call to the host, as far as the effect
     * says it: the first that holds of its own cases -- no block, a parameter
     * block being recorded, a handle it cannot read -- or else the parameter's
     * type and shape, which the setter's own checks did not take.
     *
     * @param {EffectState} effect @param {number} h
     */
    const whyHost = (effect, h)=>{
        const block = effect.block ?? 0;
        if (block === 0)
        {
            return 'the effect has no block in guest memory';
        }
        if (guest.u32(block + EFFECT_BLOCK.RECORDING) !== 0)
        {
            return 'a parameter block is being recorded';
        }
        const offset = h - guest.ptr(block + EFFECT_BLOCK.ARENA);
        const recorded = offset >= 0 && offset < guest.u32(block + EFFECT_BLOCK.ARENA_BYTES)
            && offset % HANDLE.SIZE === 0;
        if (!recorded && handles.get(h))
        {
            return 'a handle with no record the guest reads: the arena of records is full';
        }
        const p = paramOf(effect, h);
        if (!p)
        {
            return h === 0 ? 'a null handle' : 'a handle that names no parameter';
        }
        if (!recorded)
        {
            return `the name '${p.model.name}' for a handle, not in the guest's table of names`;
        }
        return `'${p.model.name}', type ${p.model.type}, class ${p.model.cls},`
            + ` ${p.model.rows}x${p.model.columns}, ${p.model.elements} elements`;
    };

    /**
     * The methods with code in the guest given it: each slot holds the
     * compiled one, whose cases it does not take jump to the method's own
     * trap, the host's setter. Placed once per slot. A setter left to the
     * host says why, once each (`whyHost`). A 64-bit process places their
     * x86-64 (`wide`); one the build refused for 64 bits is a trap there.
     *
     * @param {ComMethod[]} methods @returns {ComMethod[]}
     */
    function inGuest(methods){
        return methods.map(given=>{
            const built = /** @type {Record<string, GuestFunction | undefined>} */ (
                { ...SETTERS_IN_GUEST, ...COMMIT_IN_GUEST })[given.name];
            if (!built || (long && !built.wide) || !host.heap)
            {
                return given;
            }
            const invoke = given.invoke;
            const m = given.name in SETTERS_IN_GUEST && invoke
                ? /** @type {ComMethod} */ ({ ...given, invoke: (object, args)=>{
                    const [h] = args;
                    if (!toldWhy.has(`${given.name}:${h}`))
                    {
                        toldWhy.add(`${given.name}:${h}`);
                        host.divergence?.(`ID3DXEffect::${given.name}`,
                            `set on the host: ${whyHost(object.state, h)}`);
                    }
                    return invoke(object, args);
                } })
                : given;
            /** @type {Map<number, number>} */
            const placed = new Map();
            return /** @type {ComMethod} */ (/** @type {unknown} */ ({ ...m,
                guest: Object.assign((/** @type {{ trap: number }} */ { trap })=>{
                    const known = placed.get(trap);
                    if (known !== undefined)
                    {
                        return known;
                    }
                    const at = placeCompiled(codeOf(built), trap,
                        { allocateCode: heap().allocateCode ?? heap().allocate, guest });
                    if (at !== trap)
                    {
                        placed.set(trap, at);
                    }
                    return at;
                }, { wide: true }) }));
        });
    }

    // ---- the effect compiler ----------------------------------------------------------

    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const compilerInterface = {
        id: IID_ID3DXEFFECTCOMPILER,
        methods: [
            ...baseMethods(),
            { sig: 'HRESULT SetLiteral(D3DXHANDLE, BOOL)',
                name: 'SetLiteral', invoke: (object, [h, literal])=>{
                    const p = paramOf(stateOf(object), h);
                    if (!p || p.top !== p)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    p.flags = literal ? p.flags | PARAMETER.LITERAL : p.flags & ~PARAMETER.LITERAL;
                    return D3D_OK;
                } },
            { sig: 'HRESULT GetLiteral(D3DXHANDLE, BOOL *)',
                name: 'GetLiteral', invoke: (object, [h, out])=>{
                    const p = paramOf(stateOf(object), h);
                    if (!p || p.top !== p || out === 0)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    guest.set32(out, p.flags & PARAMETER.LITERAL ? 1 : 0);
                    return D3D_OK;
                } },
            /**
             * The effect as this layer's container rather than fx_2_0: what
             * D3DXCreateEffect needs to read it again.
             */
            { sig: 'HRESULT CompileEffect(DWORD Flags, LPD3DXBUFFER *ppEffect, '
                  + 'LPD3DXBUFFER *ppErrorMsgs)',
            name: 'CompileEffect', invoke: (object, [flags, out, errors])=>{
                if (errors !== 0)
                {
                    guest.setPtr(errors, 0);
                }
                if (out === 0)
                {
                    return D3DERR_INVALIDCALL;
                }
                guest.setPtr(out, 0);
                const origin = stateOf(object).origin;
                host.divergence?.('ID3DXEffectCompiler::CompileEffect', 'the compiled effect is '
                    + 'this layer\'s own container of the source, not fx_2_0 bytecode');
                return helpers.giveBuffer(out, containerOf({ ...origin,
                    flags: origin.flags | (flags >>> 0) }));
            } },
            { sig: 'HRESULT CompileShader(D3DXHANDLE hFunction, LPCSTR pTarget, DWORD Flags, '
                  + 'LPD3DXBUFFER *ppShader, LPD3DXBUFFER *ppErrorMsgs, '
                  + 'LPD3DXCONSTANTTABLE *ppConstantTable)',
            name: 'CompileShader', invoke: (object, [fn, target, flags, shaderOut, errorsOut,
                tableOut])=>
            {
                for (const out of [shaderOut, errorsOut, tableOut])
                {
                    if (out !== 0)
                    {
                        guest.setPtr(out, 0);
                    }
                }
                const effect = stateOf(object);
                const found = functionOf(effect, fn);
                if (!found || target === 0 || shaderOut === 0)
                {
                    return D3DERR_INVALIDCALL;
                }
                const origin = effect.origin;
                return helpers.compile(origin.source, { entry: found.name,
                    profile: cString(target), flags: flags >>> 0, defines: origin.defines,
                    include: replay(origin.files) }).then(result=>{
                    if (errorsOut !== 0 && result.messages !== '')
                    {
                        helpers.giveBuffer(errorsOut, encode(result.messages));
                    }
                    if (!result.ok || !result.tokens)
                    {
                        return E_FAIL;
                    }
                    const answer = helpers.giveBuffer(shaderOut, new Uint8Array(
                        result.tokens.buffer, result.tokens.byteOffset,
                        result.tokens.byteLength));
                    if (answer !== D3D_OK || tableOut === 0 || !result.constantTable)
                    {
                        return answer;
                    }
                    return helpers.publishConstantTable(result.constantTable,
                        result.tokens[0], tableOut);
                });
            } },
        ],
    };

    /** @param {{ name: string, system: boolean, text: string }[]} files */
    const replay = files=>(/** @type {string} */ name, /** @type {boolean} */ system)=>
        files.find(f=>f.name === name && f.system === system)?.text
        ?? files.find(f=>f.name === name)?.text ?? null;

    /**
     * This layer's compiled effect: the tag, then the source, its macros, its
     * included files and its flags as JSON.
     *
     * @param {EffectState['origin']} origin
     */
    const containerOf = origin=>{
        const json = JSON.stringify({ source: origin.source, defines: origin.defines,
            files: origin.files, flags: origin.flags });
        const bytes = new Uint8Array(8 + json.length);
        new DataView(bytes.buffer).setUint32(0, CONTAINER, true);
        new DataView(bytes.buffer).setUint32(4, 1, true);
        for (let i = 0; i < json.length; i++)
        {
            bytes[8 + i] = json.charCodeAt(i) & 0xff;
        }
        return bytes;
    };

    // ---- the pool ----------------------------------------------------------------------

    /**
     * @typedef {Object} SharedEntry
     * @property {ParamModel} model
     * @property {Store} store
     * @property {number} count   How many effects hold it.
     */

    /** Pools by the pointer a program holds. @type {Map<number, any>} */
    const pools = new Map();

    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const poolInterface = { id: IID_ID3DXEFFECTPOOL, methods: [] };

    /**
     * Whether two parameters are the same to a pool: name, class, type, shape and
     * the same of their members.
     *
     * @param {ParamModel} a @param {ParamModel} b
     * @returns {boolean}
     */
    const sameParameter = (a, b)=>a.name === b.name && a.cls === b.cls && a.type === b.type
        && a.rows === b.rows && a.columns === b.columns && a.elements === b.elements
        && a.members.length === b.members.length && a.members.every((m, i)=>sameParameter(m,
        b.members[i]));

    // ---- making an effect ---------------------------------------------------------------

    /**
     * The objects of an effect over its model: parameters with their defaults (or
     * the pool's values for shared ones), techniques, passes, functions, and the
     * shaders made on the device.
     *
     * @param {EffectModel} model @param {EffectState['origin']} origin
     * @param {{ kind: 'effect' | 'compiler', device: number, pool: any, poolPointer: number,
     *     flags: number, skip: Set<string>, thread: any }} how
     * @returns {Promise<EffectState>}
     */
    const instantiate = async(model, origin, how)=>{
        /** @type {EffectState} */
        const effect = { kind: how.kind, model, origin, device: how.device, pool: how.pool,
            poolPointer: how.poolPointer, flags: how.flags, params: [], byName: new Map(),
            techniques: [], current: null, shaders: [], shaderByPointer: new Map(),
            picks: new Map(), functions: [],
            started: false, beginFlags: 0, active: null, passById: [], manager: 0, lights: [],
            material: null,
            recording: null, blocks: new Map(), owned: [], skip: how.skip, version, block: 0 };
        if (!creatorAt)
        {
            [creatorAt] = strings([], [CREATOR]);
        }
        try
        {
            if (how.kind === 'effect')
            {
                for (const shader of model.shaders)
                {
                    effect.shaders.push(await makeShader(effect, shader, how.thread));
                }
            }
            // From here to its techniques' annotations nothing waits: no other
            // effect takes records from this arena between its choice and its use.
            effect.arena = arenaFor(recordsOf(model));
            if (effect.arena)
            {
                effect.arena.effects++;
            }
            for (const p of model.parameters)
            {
                const top = makeParam(effect, p, p.name, null, newStore(p.bytes), 0);
                top.top = top;
                setTop(top, top);
                fillDefaults(top);
                effect.params.push(top);
            }
            joinPool(effect);
            for (const shader of effect.shaders)
            {
                bindShader(effect, shader);
            }
            makeBuilt(effect);
            effect.block = heap().allocate(EFFECT_BLOCK.SIZE);
            if (effect.block !== 0)
            {
                effect.owned.push(effect.block);
                tick();
                const arena = effect.arena;
                putSlots(effect.block, [0, arena?.at ?? 0,
                    arena ? arena.size * HANDLE.SIZE : 0, clockAt, 0, 0, 0, placeWalk(), 0, 0, 0, 0,
                    nameTable(effect), placeResolve()]);
            }
            effect.techniques = model.techniques.map(t=>{
                const [handle] = strings(effect.owned, [t.name ?? '']);
                /** @type {Technique} */
                const technique = { model: t, handle, nameAt: t.name === null ? 0 : handle,
                    annotations: t.annotations.map(a=>annotationOf(effect, a, null)),
                    passes: t.passes.map(pass=>{
                        const [passHandle] = strings(effect.owned, [pass.name ?? '']);
                        handles.set(passHandle, { kind: 'pass' });
                        /** @type {Pass} */
                        const made = { model: pass, handle: passHandle,
                            nameAt: pass.name === null ? 0 : passHandle,
                            annotations: pass.annotations.map(a=>annotationOf(effect, a, null)),
                            appliedAt: appliedWord(effect), id: effect.passById.length + 1 };
                        effect.passById.push(made);
                        return made;
                    }),
                    saved: new Map() };
                handles.set(handle, { kind: 'technique' });
                return technique;
            });
            if (effect.block !== 0)
            {
                // Each technique's record, and the list SetTechnique and
                // GetTechnique in the guest look a handle up in.
                const list = heap().allocate((1 + 2 * effect.techniques.length)
                    * guest.pointerSize);
                if (list !== 0)
                {
                    effect.owned.push(list);
                    for (const t of effect.techniques)
                    {
                        t.record = heap().allocate(TECHNIQUE.SIZE);
                        if (t.record === 0)
                        {
                            throw new HeapFull('no room for a technique');
                        }
                        effect.owned.push(t.record);
                        putSlots(t.record, [0, 0, 0, 0, 0]);
                        passesIn(effect, t);
                    }
                    putSlots(list, [effect.techniques.length,
                        ...effect.techniques.flatMap(t=>[t.handle, t.record ?? 0])]);
                    guest.setPtr(effect.block + EFFECT_BLOCK.TECHNIQUES, list);
                }
            }
            setCurrent(effect, effect.techniques[0] ?? null);
            effect.functions = how.kind === 'compiler' ? model.functions.map(name=>{
                const [handle] = strings(effect.owned, [name]);
                handles.set(handle, { kind: 'function' });
                return { handle, nameAt: handle, name };
            }) : [];
        }
        catch (e){
            destroy(effect);
            throw e;
        }
        return effect;
    };

    /** @param {Param} p @param {Param} top */
    const setTop = (p, top)=>{
        p.top = top;
        p.members.forEach(m=>setTop(m, top));
    };

    /**
     * The shared parameters of an effect take the pool's store when the pool has
     * one like it, and give theirs to the pool when not.
     *
     * @param {EffectState} effect
     */
    const joinPool = effect=>{
        if (!effect.pool)
        {
            return;
        }
        /** @type {SharedEntry[]} */
        const shared = effect.pool.state.shared;
        for (const top of effect.params)
        {
            if (!(top.flags & PARAMETER.SHARED) || isSampler(top.model.type))
            {
                continue;
            }
            const entry = shared.find(one=>one.count > 0 && sameParameter(one.model, top.model));
            if (entry)
            {
                entry.count++;
                freeStore(top.store, top.model);
                retarget(top, entry.store);
            }
            else
            {
                shared.push({ model: top.model, store: top.store, count: 1 });
            }
        }
    };

    /** @param {Param} p @param {Store} store */
    const retarget = (p, store)=>{
        p.store = store;
        recordHandle(p);
        p.members.forEach(m=>retarget(m, store));
    };

    /**
     * A shader of the effect made on the device, with a copy of its bytecode.
     *
     * @param {EffectState} effect @param {import('./effect-model.js').ShaderModel} model
     * @param {any} thread
     * @returns {Promise<Shader>}
     */
    const makeShader = async(effect, model, thread)=>{
        /** @type {Shader} */
        const shader = { pointer: 0, pixel: model.pixel, ok: false, tokensAt: 0, bindings: [],
            preshader: model.preshader ?? null };
        if (!model.tokens)
        {
            // Said with the compiler's own first error: a technique left
            // invalid by it is otherwise only "a shader did not compile".
            const first = model.messages.split('\n').find(line=>/error/i.test(line))
                ?? model.messages.split('\n')[0];
            host.divergence?.('D3DXCreateEffect', `the ${model.profile} shader of`
                + ` '${model.entry}' did not compile: ${first || 'no message'}`);
            return shader;
        }
        const bytes = new Uint8Array(model.tokens.buffer, model.tokens.byteOffset,
            model.tokens.byteLength);
        const at = heap().allocate(bytes.length);
        if (at === 0)
        {
            return shader;
        }
        effect.owned.push(at);
        guest.setBytes(at, bytes);
        shader.tokensAt = at;
        const pointer = await withBytes(new Uint8Array(guest.pointerSize), async out=>{
            const answer = await method(thread, effect.device, model.pixel
                ? DEVICE_MORE.CreatePixelShader : DEVICE_MORE.CreateVertexShader, [at, out]);
            return answer === D3D_OK ? guest.ptr(out) : 0;
        });
        shader.pointer = Number(pointer);
        shader.ok = shader.pointer !== 0;
        if (!shader.ok)
        {
            host.divergence?.('D3DXCreateEffect', `the device refused the ${model.profile} shader `
                + `of '${model.entry}'`);
        }
        else
        {
            effect.shaderByPointer.set(shader.pointer, shader);
        }
        return shader;
    };

    /**
     * Which parameter each constant of a shader is set from: the top-level
     * parameter of the constant's name.
     *
     * @param {EffectState} effect @param {Shader} shader
     */
    const bindShader = (effect, shader)=>{
        const index = effect.shaders.indexOf(shader);
        const block = effect.model.shaders[index]?.constantTable;
        if (!block)
        {
            return;
        }
        const { constants } = parseConstantTable(new DataView(block.buffer, block.byteOffset,
            block.byteLength), 0);
        for (const constant of constants)
        {
            const param = inputOf(effect, constant);
            if (param && param.top === param)
            {
                shader.bindings.push({ constant, param });
            }
        }
    };

    /**
     * Lets go of what an effect holds host-side: its heap blocks, its handles and
     * its share of the pool's parameters.
     *
     * @param {EffectState} effect
     */
    const destroy = effect=>{
        /** @param {Param} p */
        const forget = p=>{
            handles.delete(p.handle);
            const arena = arenaOf(p.handle);
            if (arena)
            {
                guest.set32(p.handle + HANDLE.TYPE, RETIRED);
                arena.retired.push(p.handle);
            }
            p.members.forEach(forget);
            forgetAnnotations(p.annotations);
        };
        /** Annotations have stores of their own. @param {Param[]} list */
        const forgetAnnotations = list=>list.forEach(annotation=>{
            forget(annotation);
            freeStore(annotation.store, annotation.model);
        });
        effect.params.forEach(forget);
        for (const t of effect.techniques)
        {
            handles.delete(t.handle);
            forgetAnnotations(t.annotations);
            for (const pass of t.passes)
            {
                handles.delete(pass.handle);
                forgetAnnotations(pass.annotations);
            }
        }
        effect.functions.forEach(f=>handles.delete(f.handle));
        effect.blocks.forEach((block, h)=>{
            forgetBlock(block);
            handles.delete(h);
        });
        if (effect.recording)
        {
            forgetBlock(effect.recording);
            effect.recording = null;
        }
        /** @type {SharedEntry[]} */
        const shared = effect.pool?.state.shared ?? [];
        for (const top of effect.params)
        {
            const entry = shared.find(one=>one.store === top.store);
            if (entry)
            {
                entry.count--;
                if (entry.count > 0)
                {
                    continue;
                }
                shared.splice(shared.indexOf(entry), 1);
            }
            freeStore(top.store, top.model);
        }
        effect.pool?.release();
        effect.pool = null;
        effect.owned.forEach(at=>heap().free(at));
        effect.owned = [];
        // An arena no live effect names goes back to the heap: one a block
        // still named would let the guest read whatever is made there next.
        const arena = effect.arena;
        effect.arena = null;
        if (arena && --arena.effects === 0)
        {
            arenas.splice(arenas.indexOf(arena), 1);
            heap().free(arena.at);
        }
    };

    /**
     * An effect's COM object, published, its pointer written to `out`.
     *
     * @param {EffectState} effect @param {number} out @param {any} thread
     */
    const publishEffect = async(effect, out, thread)=>{
        const vtables = /** @type {NonNullable<EffectHost['vtables']>} */ (host.vtables);
        const object = createComObject(effectInterface.id, { interfaces: [effectInterface],
            state: effect, lastRelease: ()=>letGo(effect, host.currentThread?.()),
            destroy: ()=>destroy(effect) });
        // The interface's state word, where the setters in the guest find the effect.
        /** @type {any} */ (object).guestState = ()=>effect.block;
        const pointer = vtables.publish(object, effectInterface.id);
        if (pointer === 0)
        {
            object.release();
            return E_OUTOFMEMORY;
        }
        guest.setPtr(out, pointer);
        await method(thread, effect.device, UNKNOWN_ADDREF, []);
        return D3D_OK;
    };

    /**
     * CloneEffect's work: the same effect on another device, its values copied.
     *
     * @param {EffectState} effect @param {number} device @param {number} out @param {any} thread
     */
    const clone = async(effect, device, out, thread)=>{
        effect.pool?.addRef();
        const copy = await instantiate(effect.model, effect.origin, { kind: 'effect', device,
            pool: effect.pool, poolPointer: effect.poolPointer, flags: effect.flags,
            skip: effect.skip, thread });
        effect.params.forEach((p, i)=>{
            const target = copy.params[i];
            if (target.store === p.store || isShader(p.model.type))
            {
                return;
            }
            copyData(p.model, dataAt(target), dataAt(p));
        });
        setCurrent(copy, copy.techniques[effect.techniques.indexOf(
            /** @type {Technique} */ (currentOf(effect)))] ?? copy.techniques[0] ?? null);
        return publishEffect(copy, out, thread);
    };

    /**
     * Built effects, the last BUILT_KEPT, oldest first, each by everything that
     * went into it, compared by content (`sameValue`) as its JSON string was.
     *
     * @type {{ key: unknown[], result: any }[]}
     */
    const built = [];
    const BUILT_KEPT = 64;

    /**
     * An effect's model from its source: built, or the one built before from the
     * same source, macros and flags once its includes are found the same.
     *
     * @param {string} source @param {[string, string][]} defines
     * @param {((name: string, system: boolean) => Promise<string | null> | string | null)
     *     | undefined} include
     * @param {number} flags @param {boolean} compile
     * @returns {Promise<import('./effect-model.js').BuildResult>}
     */
    const buildOnce = async(source, defines, include, flags, compile)=>{
        // The include is a call into the guest, which the bridge takes only once the
        // handler has returned.
        await null;
        const key = [source, defines, flags, compile, !!include];
        const known = built.find(entry=>sameValue(entry.key, key))?.result;
        if (known)
        {
            let same = true;
            for (const file of known.files)
            {
                if ((include ? await include(file.name, file.system) : null) !== file.text)
                {
                    same = false;
                    break;
                }
            }
            if (same)
            {
                return known;
            }
        }
        const result = await buildEffect(source, { defines, include, flags, compile,
            compiler: helpers.compile,
            pointerSize: guest.pointerSize,
            compiled: record=>host.shaderCompiled?.({ api: 'ID3DXEffect', profile: record.profile,
                entry: record.entry, defines, flags, source, included: {},
                messages: record.messages, tokens: record.tokens }) });
        const stale = built.findIndex(entry=>sameValue(entry.key, key));
        if (stale >= 0)
        {
            built.splice(stale, 1);
        }
        built.push({ key, result });
        if (built.length > BUILT_KEPT)
        {
            built.shift();
        }
        return result;
    };

    /**
     * The source an effect is made from, out of what a program handed over: its
     * text, or this layer's container; a compiled fx_2_0 effect is refused.
     *
     * @param {Input} bytes
     * @returns {{ source: string, defines?: [string, string][], files?: any[], flags?: number }
     *     | null}
     */
    const sourceOf = bytes=>{
        const local = bytes instanceof Uint8Array;
        const size = local ? bytes.length : bytes.size;
        const tag = size < 4 ? 0 : local
            ? new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true)
            : guest.u32(bytes.address);
        if (tag === FX_2_0)
        {
            return null;
        }
        if (tag === CONTAINER)
        {
            const json = local ? latin1(bytes.subarray(8)) : size < 8 ? ''
                : guest.foldBytes(bytes.address + 8, size - 8, latinPart, '');
            try
            {
                return JSON.parse(json);
            }
            catch {
                return null;
            }
        }
        if (!local)
        {
            return { source: sourceAt(guest, bytes.address, size) };
        }
        const end = bytes.indexOf(0);
        return { source: latin1(end < 0 ? bytes : bytes.subarray(0, end)) };
    };

    /** Only the binary parser needs a contiguous span. @param {Input} bytes */
    const compiled = bytes=>{
        if (bytes instanceof Uint8Array)
        {
            return readCompiledEffect(bytes, guest.pointerSize);
        }
        const work = new ImageBytes(guest.run);
        try
        {
            const input = imageInput(guest, bytes.address, bytes.size, work);
            return input && readCompiledEffect(input.bytes, guest.pointerSize);
        }
        finally
        {
            work.release();
        }
    };

    /** @param {{ out: number, errors: number }} target */
    const clearOutputs = target=>{
        if (wholeAddress(target.out))
        {
            guest.setPtr(target.out, 0);
        }
        if (wholeAddress(target.errors))
        {
            guest.setPtr(target.errors, 0);
        }
    };

    /**
     * D3DXCreateEffectEx's work, for every function that makes an effect: the source to a model,
     * the model to the objects, the pointer to `out`, the compiler's messages to `errors`.
     *
     * @param {string} api
     * @param {{ device: number, bytes: Input | null, defines: number, include: number,
     *     skip: number, flags: number, pool: number, out: number, errors: number }} a
     * @param {any} [thread]  Whose call it answers, given past an await.
     * @returns {number | Promise<number>}
     */
    const createEffect = (api, a, thread = host.currentThread?.())=>{
        if (a.device === 0 || !a.bytes || !host.heap || !host.vtables || !host.callGuest)
        {
            clearOutputs(a);
            return D3DERR_INVALIDCALL;
        }
        if (('address' in a.bytes ? a.bytes.size : a.bytes.length) === 0)
        {
            clearOutputs(a);
            return E_FAIL;
        }
        if (wholeAddress(a.out) === 0)
        {
            clearOutputs(a);
            return D3D_OK;
        }
        const pool = a.pool === 0 ? null : pools.get(a.pool) ?? null;
        if (a.pool !== 0 && !pool)
        {
            clearOutputs(a);
            return D3DERR_INVALIDCALL;
        }
        // Consume any source that overlaps an output before clearing that slot.
        const given = sourceOf(a.bytes);
        const parsed = given ? null : compiled(a.bytes);
        clearOutputs(a);
        const skip = new Set(a.skip === 0 ? [] : cString(a.skip).split(/[;\s]+/)
            .filter(name=>name !== ''));
        if (!given)
        {
            if (!parsed)
            {
                return E_OUTOFMEMORY;
            }
            const { model, messages } = parsed;
            if (a.errors !== 0 && messages !== '')
            {
                helpers.giveBuffer(a.errors, encode(messages));
            }
            if (!model)
            {
                host.divergence?.(api, `refused: ${messages}`);
                return D3DXERR_INVALIDDATA;
            }
            if (messages !== '')
            {
                host.divergence?.(api, `left out of a compiled effect: ${[...new Set(messages
                    .split('\n').map(line=>line.replace(/^warning: \S* /, '')))].join('; ')}`);
            }
            return makeEffect(api, a, model, { source: '', defines: [], files: [],
                flags: a.flags & 0xffff }, pool, skip, thread);
        }
        const defines = given.defines ?? helpers.macrosAt(a.defines);
        const include = given.files ? replay(given.files) : a.include === 0 ? undefined
            : helpers.includer(a.include, thread);
        const flags = (given.flags ?? 0) | (a.flags >>> 0);
        return buildOnce(given.source, defines, include, flags & 0xffff, true)
            .then(async result=>{
                host.shaderCompiled?.({ api, profile: 'fx', entry: 'effect', defines, flags,
                    source: given.source, included: Object.fromEntries(result.files.map(f=>
                        [f.name, f.text])), messages: result.messages, tokens: null });
                if (a.errors !== 0 && result.messages !== '')
                {
                    helpers.giveBuffer(a.errors, encode(result.messages));
                }
                if (!result.model)
                {
                    const first = result.messages.split('\n').find(line=>/ error /.test(line))
                        ?? result.messages.split('\n')[0];
                    host.divergence?.(api, `refused: ${first}`);
                    return E_FAIL;
                }
                if (result.messages.includes(' warning X4709') || result.messages.includes(
                    ' warning X4708'))
                {
                    host.divergence?.(api, `states left out: ${result.messages.split('\n')
                        .filter(line=>/ X470[89]/.test(line)).join('; ')}`);
                }
                return makeEffect(api, a, result.model, { source: given.source, defines,
                    files: result.files, flags: flags & 0xffff }, pool, skip, thread);
            });
    };

    /**
     * The objects of an effect over its model, handed to the program.
     *
     * @param {string} api @param {{ device: number, pool: number, flags: number, out: number }} a
     * @param {EffectModel} model @param {EffectState['origin']} origin
     * @param {any} pool @param {Set<string>} skip @param {any} thread
     * @returns {Promise<number>}
     */
    const makeEffect = async(api, a, model, origin, pool, skip, thread)=>{
        pool?.addRef();
        let effect;
        try
        {
            effect = await instantiate(model, origin, { kind: 'effect', device: a.device,
                pool, poolPointer: a.pool, flags: (origin.flags | a.flags) >>> 0, skip,
                thread });
        }
        catch (e){
            if (e instanceof HeapFull)
            {
                host.divergence?.(api, `answered E_OUTOFMEMORY: ${e.message}`);
                return E_OUTOFMEMORY;
            }
            throw e;
        }
        for (const t of effect.techniques)
        {
            if (!valid(effect, t))
            {
                host.divergence?.(api, `technique '${t.model.name}' is not valid here: `
                    + 'a shader of it did not compile or was refused');
            }
        }
        return publishEffect(effect, a.out, thread);
    };

    /**
     * D3DXCreateEffectCompiler's work.
     *
     * @param {string} api
     * @param {{ bytes: Input | null, defines: number, include: number, flags: number,
     *     out: number, errors: number }} a
     * @param {any} [thread]  Whose call it answers, given past an await.
     * @returns {number | Promise<number>}
     */
    const createCompiler = (api, a, thread = host.currentThread?.())=>{
        if (!a.bytes || wholeAddress(a.out) === 0 || !host.heap || !host.vtables)
        {
            clearOutputs(a);
            return D3DERR_INVALIDCALL;
        }
        const given = sourceOf(a.bytes);
        clearOutputs(a);
        if (!given)
        {
            host.divergence?.(api, 'answered E_NOTIMPL: a compiled fx_2_0 effect is not read');
            return E_NOTIMPL;
        }
        const defines = given.defines ?? helpers.macrosAt(a.defines);
        const include = given.files ? replay(given.files) : a.include === 0 ? undefined
            : helpers.includer(a.include, thread);
        const flags = (given.flags ?? 0) | (a.flags >>> 0);
        return buildOnce(given.source, defines, include, flags & 0xffff, false)
            .then(async result=>{
                host.shaderCompiled?.({ api, profile: 'fx', entry: 'effect', defines, flags,
                    source: given.source, included: Object.fromEntries(result.files.map(f=>
                        [f.name, f.text])), messages: result.messages, tokens: null });
                if (a.errors !== 0 && result.messages !== '')
                {
                    helpers.giveBuffer(a.errors, encode(result.messages));
                }
                if (!result.model)
                {
                    host.divergence?.(api, `refused: ${result.messages.split('\n')[0]}`);
                    return E_FAIL;
                }
                const effect = await instantiate(result.model, { source: given.source, defines,
                    files: result.files, flags: flags & 0xffff }, { kind: 'compiler', device: 0,
                    pool: null, poolPointer: 0, flags: flags >>> 0, skip: new Set(),
                    thread: undefined });
                const vtables = /** @type {NonNullable<EffectHost['vtables']>} */ (host.vtables);
                const object = createComObject(IID_ID3DXEFFECTCOMPILER, {
                    interfaces: [compilerInterface], state: effect, destroy: ()=>destroy(effect) });
                const pointer = vtables.publish(object, IID_ID3DXEFFECTCOMPILER);
                if (pointer === 0)
                {
                    object.release();
                    return E_OUTOFMEMORY;
                }
                guest.setPtr(a.out, pointer);
                return D3D_OK;
            });
    };

    /**
     * `use` on a file the FromFile functions read into the process, null for
     * none; E_OUTOFMEMORY where the heap has no room for it.
     *
     * @param {string} api @param {string} path
     * @param {(bytes: Uint8Array | null, thread: any) => number | Promise<number>} take
     */
    const fromFile = async(api, path, take)=>{
        const thread = host.currentThread?.();
        const use = (/** @type {Uint8Array | null} */ bytes)=>take(bytes, thread);
        if (!host.withHeldFile)
        {
            host.divergence?.(api, 'answered D3DXERR_INVALIDDATA: no file reader is given to '
                + 'this layer');
            return use(null);
        }
        const answer = await host.withHeldFile(path, use);
        return answer === NO_ROOM ? E_OUTOFMEMORY : answer ?? use(null);
    };

    /**
     * A resource's bytes for the FromResource functions: RT_RCDATA, as D3DX looks
     * an effect up, else the type D3DX also accepts, "RCDATA"-less custom ones not.
     *
     * @param {string} api @param {number} module @param {string | number} name
     * @returns {import('../common/image-work.js').Resource}
     */
    const resourceBytes = (api, module, name)=>{
        if (!host.resource)
        {
            host.divergence?.(api, 'answered D3DXERR_INVALIDDATA: no resource reader is given '
                + 'to this layer');
            return null;
        }
        return host.resource(wholeAddress(module), name, 10);
    };

    /** A resource name: an ordinal or a string. @param {number} at @param {boolean} wide */
    const resourceName = (at, wide)=>(wholeAddress(at) < 0x10000 ? wholeAddress(at)
        : wide ? wideString(at) : cString(at));

    /**
     * The FromFile and FromResource functions: the bytes found, then as
     * D3DXCreateEffectEx; D3DXERR_INVALIDDATA when there are none.
     *
     * @param {string} api @param {import('../common/image-work.js').Resource} found
     * @param {Omit<Parameters<typeof createEffect>[1], 'bytes'>} rest
     * @param {any} [thread]  Whose call it answers, given past an await.
     */
    const effectFrom = async(api, found, rest, thread = host.currentThread?.())=>{
        if (!found || 'then' in found)
        {
            clearOutputs(rest);
        }
        const bytes = found && 'then' in found ? await found : found;
        return bytes ? createEffect(api, { ...rest, bytes }, thread) : D3DXERR_INVALIDDATA;
    };

    /** @param {number} at @param {number} size */
    const bytesAt = (at, size)=>wholeAddress(at) === 0 ? null
        : { address: wholeAddress(at), size: size >>> 0 };

    const exports = {
        D3DXCreateEffect: { sig: 'HRESULT D3DXCreateEffect(LPDIRECT3DDEVICE9, LPCVOID pSrcData, '
                                + 'UINT SrcDataLen, CONST D3DXMACRO *, LPD3DXINCLUDE, '
                                + 'DWORD Flags, LPD3DXEFFECTPOOL, LPD3DXEFFECT *ppEffect, '
                                + 'LPD3DXBUFFER *ppCompilationErrors)',
        handler: (/** @type {number[]} */ [device, data, size,
            defines, include, flags, pool, out, errors])=>createEffect('D3DXCreateEffect', {
            device, bytes: bytesAt(data, size), defines, include, skip: 0, flags, pool, out,
            errors }) },
        /** The same, with the names of constants the effect does not set (LPCSTR, after the include). */
        D3DXCreateEffectEx: { sig: 'HRESULT D3DXCreateEffectEx(LPDIRECT3DDEVICE9, LPCVOID '
                        + 'pSrcData, UINT SrcDataLen, CONST D3DXMACRO *, LPD3DXINCLUDE, '
                        + 'LPCSTR pSkipConstants, DWORD Flags, LPD3DXEFFECTPOOL, '
                        + 'LPD3DXEFFECT *ppEffect, LPD3DXBUFFER *)', handler: (/** @type {number[]} */ [device, data, size,
            defines, include, skip, flags, pool, out, errors])=>createEffect('D3DXCreateEffectEx', {
            device, bytes: bytesAt(data, size), defines, include, skip, flags, pool, out,
            errors }) },
        ...Object.fromEntries(['A', 'W'].flatMap(suffix=>{
            const wide = suffix === 'W';
            /** @param {number} at */
            const path = at=>(wide ? wideString(at) : cString(at));
            return [
                [`D3DXCreateEffectFromFile${suffix}`, {
                    sig: `HRESULT D3DXCreateEffectFromFile${suffix}(LPDIRECT3DDEVICE9, `
                        + `LPCTSTR pSrcFile, CONST D3DXMACRO *, LPD3DXINCLUDE, DWORD `
                        + `Flags, LPD3DXEFFECTPOOL, LPD3DXEFFECT *ppEffect, LPD3DXBUFFER `
                        + `*)`,
                    handler: (/** @type {number[]} */ [device, file, defines, include, flags, pool,
                        out, errors])=>(device === 0 || file === 0
                        ? D3DERR_INVALIDCALL : fromFile(`D3DXCreateEffectFromFile${suffix}`,
                            path(file), (bytes, thread)=>effectFrom(
                                `D3DXCreateEffectFromFile${suffix}`,
                                Promise.resolve(bytes), { device, defines, include, skip: 0,
                                    flags, pool, out, errors }, thread))) }],
                [`D3DXCreateEffectFromFileEx${suffix}`, {
                    sig: `HRESULT `
                        + `D3DXCreateEffectFromFileEx${suffix}(LPDIRECT3DDEVICE9, `
                        + `LPCTSTR pSrcFile, CONST D3DXMACRO *, LPD3DXINCLUDE, LPCSTR `
                        + `pSkipConstants, DWORD Flags, LPD3DXEFFECTPOOL, LPD3DXEFFECT `
                        + `*ppEffect, LPD3DXBUFFER *)`,
                    handler: (/** @type {number[]} */ [device, file, defines, include, skip, flags,
                        pool, out, errors])=>(device === 0 || file === 0
                        ? D3DERR_INVALIDCALL : fromFile(`D3DXCreateEffectFromFileEx${suffix}`,
                            path(file), (bytes, thread)=>effectFrom(
                                `D3DXCreateEffectFromFileEx${suffix}`,
                                Promise.resolve(bytes), { device, defines, include, skip, flags,
                                    pool, out, errors }, thread))) }],
                [`D3DXCreateEffectFromResource${suffix}`, {
                    sig: `HRESULT `
                        + `D3DXCreateEffectFromResource${suffix}(LPDIRECT3DDEVICE9, `
                        + `HMODULE hSrcModule, LPCTSTR pSrcResource, CONST D3DXMACRO *, `
                        + `LPD3DXINCLUDE, DWORD Flags, LPD3DXEFFECTPOOL, LPD3DXEFFECT `
                        + `*ppEffect, LPD3DXBUFFER *)`,
                    handler: (/** @type {number[]} */ [device, module, name, defines, include,
                        flags, pool, out, errors])=>(device === 0 ? D3DERR_INVALIDCALL
                        : effectFrom(`D3DXCreateEffectFromResource${suffix}`, resourceBytes(
                            `D3DXCreateEffectFromResource${suffix}`, module, resourceName(name,
                                wide)), { device, defines, include, skip: 0, flags, pool, out,
                            errors })) }],
                [`D3DXCreateEffectFromResourceEx${suffix}`, {
                    sig: `HRESULT `
                        + `D3DXCreateEffectFromResourceEx${suffix}(LPDIRECT3DDEVICE9, `
                        + `HMODULE hSrcModule, LPCTSTR pSrcResource, CONST D3DXMACRO *, `
                        + `LPD3DXINCLUDE, LPCSTR pSkipConstants, DWORD Flags, `
                        + `LPD3DXEFFECTPOOL, LPD3DXEFFECT *ppEffect, LPD3DXBUFFER *)`,
                    handler: (/** @type {number[]} */ [device, module, name, defines, include,
                        skip, flags, pool, out, errors])=>(device === 0
                        ? D3DERR_INVALIDCALL : effectFrom(`D3DXCreateEffectFromResourceEx${suffix}`,
                            resourceBytes(`D3DXCreateEffectFromResourceEx${suffix}`, module,
                                resourceName(name, wide)), { device, defines, include, skip,
                                flags, pool, out, errors })) }],
                [`D3DXCreateEffectCompilerFromFile${suffix}`, {
                    sig: `HRESULT D3DXCreateEffectCompilerFromFile${suffix}(LPCTSTR `
                        + `pSrcFile, CONST D3DXMACRO *, LPD3DXINCLUDE, DWORD Flags, `
                        + `LPD3DXEFFECTCOMPILER *ppCompiler, LPD3DXBUFFER *)`,
                    handler: (/** @type {number[]} */ [file, defines, include, flags, out,
                        errors])=>{
                        const api = `D3DXCreateEffectCompilerFromFile${suffix}`;
                        if (file === 0 || out === 0)
                        {
                            return D3DERR_INVALIDCALL;
                        }
                        guest.setPtr(out, 0);
                        return fromFile(api, path(file), (bytes, thread)=>(bytes
                            ? createCompiler(api,
                                { bytes, defines, include, flags, out, errors }, thread)
                            : D3DXERR_INVALIDDATA));
                    } }],
                [`D3DXCreateEffectCompilerFromResource${suffix}`, {
                    sig: `HRESULT D3DXCreateEffectCompilerFromResource${suffix}(HMODULE `
                        + `hSrcModule, LPCTSTR pSrcResource, CONST D3DXMACRO *, `
                        + `LPD3DXINCLUDE, DWORD Flags, LPD3DXEFFECTCOMPILER *ppCompiler, `
                        + `LPD3DXBUFFER *)`,
                    handler: async(/** @type {number[]} */ [module, name, defines, include,
                        flags, out, errors])=>{
                        const api = `D3DXCreateEffectCompilerFromResource${suffix}`;
                        if (out === 0)
                        {
                            return D3DERR_INVALIDCALL;
                        }
                        const found = resourceBytes(api, module, resourceName(name, wide));
                        if (!found || 'then' in found)
                        {
                            guest.setPtr(out, 0);
                        }
                        const thread = host.currentThread?.();
                        const bytes = found && 'then' in found ? await found : found;
                        return bytes ? createCompiler(api, { bytes, defines, include, flags, out,
                            errors }, thread) : D3DXERR_INVALIDDATA;
                    } }],
            ];
        })),
        D3DXCreateEffectPool: { sig: 'HRESULT D3DXCreateEffectPool(LPD3DXEFFECTPOOL *ppPool)',
            handler: (/** @type {number[]} */ [out])=>{
                if (wholeAddress(out) === 0 || !host.vtables)
                {
                    return D3DERR_INVALIDCALL;
                }
                /** @type {{ pointer: number }} */
                const holder = { pointer: 0 };
                const object = createComObject(IID_ID3DXEFFECTPOOL, { interfaces: [poolInterface],
                    state: { shared: [] }, destroy: ()=>pools.delete(holder.pointer) });
                holder.pointer = host.vtables.publish(object, IID_ID3DXEFFECTPOOL);
                if (holder.pointer === 0)
                {
                    object.release();
                    return E_OUTOFMEMORY;
                }
                pools.set(holder.pointer, object);
                guest.setPtr(out, holder.pointer);
                return D3D_OK;
            } },
        D3DXCreateEffectCompiler: { sig: 'HRESULT D3DXCreateEffectCompiler(LPCSTR pSrcData, '
                                        + 'UINT SrcDataLen, CONST D3DXMACRO *, LPD3DXINCLUDE, '
                                        + 'DWORD Flags, LPD3DXEFFECTCOMPILER *ppCompiler, '
                                        + 'LPD3DXBUFFER *ppParseErrors)',
        handler: (/** @type {number[]} */ [data, size,
            defines, include, flags, out, errors])=>createCompiler('D3DXCreateEffectCompiler', {
            bytes: bytesAt(data, size), defines, include, flags, out, errors }) },
        D3DXDisassembleEffect: { sig: 'HRESULT D3DXDisassembleEffect(LPD3DXEFFECT, '
                                     + 'BOOL EnableColorCode, LPD3DXBUFFER *)',
        handler: (/** @type {number[]} */ [, , out])=>{
            if (wholeAddress(out) !== 0)
            {
                guest.setPtr(out, 0);
            }
            host.divergence?.('D3DXDisassembleEffect', 'answered E_NOTIMPL: there is no fx_2_0 '
                + 'listing of an effect read from source');
            return E_NOTIMPL;
        } },
    };

    return { exports, effectInterface, compilerInterface, poolInterface };
}
