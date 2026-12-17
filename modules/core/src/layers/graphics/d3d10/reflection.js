/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { GuestSpan, byteOf, putBytes } from '../../../system/byte-source.js';

/** @typedef {import('../../../system/byte-source.js').ByteSource} Source */

/**
 * What a compiled shader says about itself: `D3D10ReflectShader`, the
 * signature-blob exports and `ID3D10Blob`.
 *
 * The device reads three chunks of a DXBC container and skips the rest; the
 * reflection reads two of the skipped ones. `RDEF` is where the compiler
 * recorded the constant buffers and the resources the program binds, and the
 * string naming the compiler; `STAT` is the compiler's own count of what it
 * emitted. Neither is worked out from the program here: a count the compiler
 * wrote is reported as written, and a chunk stripped from the blob reads as
 * zeros, as it does to the runtime. The one exception is a geometry shader's
 * output topology and vertex count, which the program itself declares and are
 * read from its declarations.
 *
 * Every string a reflection hands out is a pointer into the program's memory,
 * so each name is kept as an offset from the start of the container, and the
 * seam, which copies the container into guest memory, adds the copy's address.
 */

import { attachCom } from './com.js';
import { cString, dwordIn as readWord, readDxbc } from './dxbc.js';
import { E_FAIL, E_INVALIDARG, IID, S_OK } from './constants.js';
import { OPCODE, decodeSm4 } from './sm4.js';

/** D3DERR_INVALIDCALL, which the blob functions answer for a missing argument. */
export const D3DERR_INVALIDCALL = 0x8876086c;

/**
 * The profile each stage compiles for on a Direct3D 10.0 device, which is
 * every device made here.
 */
export const SHADER_PROFILE = Object.freeze({
    VERTEX: 'vs_4_0',
    PIXEL: 'ps_4_0',
    GEOMETRY: 'gs_4_0',
});

/**
 * The statistics a `STAT` chunk holds, by position, named after the fields of
 * D3D10_SHADER_DESC they fill. Positions past these hold counts the Direct3D
 * 10 description has no field for.
 */
const STATISTICS = Object.freeze([
    'InstructionCount', 'TempRegisterCount', 'DefCount', 'DclCount', 'FloatInstructionCount',
    'IntInstructionCount', 'UintInstructionCount', 'StaticFlowControlCount',
    'DynamicFlowControlCount', 'MacroInstructionCount', 'TempArrayCount',
    'ArrayInstructionCount', 'CutInstructionCount', 'EmitInstructionCount',
    'TextureNormalInstructions', 'TextureLoadInstructions', 'TextureCompInstructions',
    'TextureBiasInstructions', 'TextureGradientInstructions',
]);

/**
 * D3D10_SHADER_DESC, one dword per field in declaration order. `Creator` is a
 * pointer, and the only field not a count or a code.
 */
export const SHADER_DESC_FIELDS = Object.freeze([
    'Version', 'Creator', 'Flags', 'ConstantBuffers', 'BoundResources', 'InputParameters',
    'OutputParameters', 'InstructionCount', 'TempRegisterCount', 'TempArrayCount', 'DefCount',
    'DclCount', 'TextureNormalInstructions', 'TextureLoadInstructions',
    'TextureCompInstructions', 'TextureBiasInstructions', 'TextureGradientInstructions',
    'FloatInstructionCount', 'IntInstructionCount', 'UintInstructionCount',
    'StaticFlowControlCount', 'DynamicFlowControlCount', 'MacroInstructionCount',
    'ArrayInstructionCount', 'CutInstructionCount', 'EmitInstructionCount', 'GSOutputTopology',
    'GSMaxOutputVertexCount',
]);

/**
 * D3D10_SHADER_BUFFER_DESC, D3D10_SHADER_VARIABLE_DESC and
 * D3D10_SHADER_TYPE_DESC, one dword per field in declaration order. `Name`
 * and `DefaultValue` are pointers, given as offsets from the start of the
 * container, or -1 for none.
 */
export const SHADER_BUFFER_DESC_FIELDS = Object.freeze([
    'Name', 'Type', 'Variables', 'Size', 'uFlags',
]);
export const SHADER_VARIABLE_DESC_FIELDS = Object.freeze([
    'Name', 'StartOffset', 'Size', 'uFlags', 'DefaultValue',
]);
export const SHADER_TYPE_DESC_FIELDS = Object.freeze([
    'Class', 'Type', 'Rows', 'Columns', 'Elements', 'Members', 'Offset',
]);

/**
 * @typedef {Object} ReflectedBinding
 * @property {string} name
 * @property {number} nameAt       From the start of the container.
 * @property {number} type         D3D10_SHADER_INPUT_TYPE.
 * @property {number} returnType   D3D10_RESOURCE_RETURN_TYPE.
 * @property {number} dimension    D3D10_SRV_DIMENSION.
 * @property {number} sampleCount
 * @property {number} bindPoint
 * @property {number} bindCount
 * @property {number} flags
 */

/**
 * @typedef {Object} ReflectedConstantBuffer
 * @property {string} name
 * @property {number} nameAt
 * @property {number} variables
 * @property {number} size
 * @property {number} flags
 * @property {number} type         D3D10_CBUFFER_TYPE.
 * @property {ReflectedVariable[]} variableList  The entries laid out, which a
 *     stripped or damaged chunk may have fewer of than `variables` says.
 */

/**
 * @typedef {Object} ReflectedVariable
 * @property {string} name
 * @property {number} nameAt
 * @property {number} startOffset
 * @property {number} size
 * @property {number} flags        D3D10_SHADER_VARIABLE_FLAGS.
 * @property {number} defaultAt    From the start of the container, or -1 for none.
 * @property {ReflectedType} type
 * @property {number[]} [bindings]   A model 5 entry's StartTexture, TextureSize,
 *     StartSampler and SamplerSize; absent from a model 4 one.
 */

/**
 * @typedef {Object} ReflectedType
 * @property {number} class        D3D10_SHADER_VARIABLE_CLASS.
 * @property {number} type         D3D10_SHADER_VARIABLE_TYPE.
 * @property {number} rows
 * @property {number} columns
 * @property {number} elements
 * @property {ReflectedMember[]} members
 * @property {number} [nameAt]     A model 5 entry's name of the type, from the start of the
 *     container.
 */

/**
 * @typedef {Object} ReflectedMember
 * @property {string} name
 * @property {number} nameAt
 * @property {number} offset       From the start of the structure.
 * @property {ReflectedType} type
 */

/**
 * @typedef {import('./dxbc.js').SignatureElement & { nameAt: number }} ReflectedParameter
 */

/**
 * @typedef {Object} ShaderReflection
 * @property {Record<string, number>} desc  D3D10_SHADER_DESC by field name, with
 *     `Creator` an offset from the start of the container, or -1 for none.
 * @property {boolean} hasDefinitions  Whether the container keeps its RDEF chunk.
 * @property {ReflectedConstantBuffer[]} constantBuffers
 * @property {ReflectedBinding[]} bindings
 * @property {number[]} [statistics]   The STAT chunk's dwords, as written.
 * @property {ReflectedParameter[]} inputs
 * @property {ReflectedParameter[]} outputs
 */

/**
 * A dword of a shader's bytes the host holds, not guest memory.
 *
 * @param {Source} bytes @param {number} at
 */
function dwordIn(bytes, at){
    return at + 4 > bytes.length ? 0 : readWord(bytes, at);
}

/**
 * A word of a shader's bytes the host holds, not guest memory.
 *
 * @param {Source} bytes @param {number} at
 */
function wordIn(bytes, at){
    return at + 2 > bytes.length ? 0 : byteOf(bytes, at) | (byteOf(bytes, at + 1) << 8);
}

/**
 * Where a chunk's data starts in the container it was cut from.
 *
 * @param {Source} container
 * @param {Source} chunk  A view `readDxbc` made of the same bytes.
 */
function offsetIn(container, chunk){
    const at = chunk instanceof GuestSpan ? chunk.address : chunk.byteOffset;
    return at - (container instanceof GuestSpan ? container.address : container.byteOffset);
}

/**
 * A signature's elements with where each name sits in the container.
 *
 * @param {Source} bytes
 * @param {Source | undefined} chunk
 * @param {import('./dxbc.js').SignatureElement[]} elements
 * @returns {ReflectedParameter[]}
 */
function located(bytes, chunk, elements){
    if (!chunk)
    {
        return [];
    }
    const rows = dwordIn(chunk, 4);
    const base = offsetIn(bytes, chunk);
    return elements.map((element, index)=>({
        ...element, nameAt: base + dwordIn(chunk, rows + index * 24),
    }));
}

/** The tag of the header a Shader Model 5 compiler adds, "RD11". */
const RD11 = 0x31314452;

/**
 * How long a variable, a type and a member entry are. A Shader Model 5
 * compiler appends fields to variables and types and says so in a header of
 * its own after the first; the fields read here lead either way. A header
 * claiming entries shorter than those fields is not believed.
 *
 * @param {Source} chunk
 */
function entrySizes(chunk){
    const sizes = { variable: 24, type: 16, member: 12 };
    if (dwordIn(chunk, 28) === RD11)
    {
        sizes.variable = Math.max(dwordIn(chunk, 44), sizes.variable);
        sizes.type = Math.max(dwordIn(chunk, 48), sizes.type);
        sizes.member = Math.max(dwordIn(chunk, 52), sizes.member);
    }
    return sizes;
}

/**
 * How many of `count` entries, `size` bytes apart from `at`, have their
 * leading `used` bytes inside the chunk. An offset of zero is the header's,
 * so it lays out nothing.
 *
 * @param {Source} chunk
 * @param {number} at
 * @param {number} count
 * @param {number} size
 * @param {number} used
 */
function entriesIn(chunk, at, count, size, used){
    if (at === 0 || at + used > chunk.length)
    {
        return 0;
    }
    return Math.min(count, Math.floor((chunk.length - at - used) / size) + 1);
}

/**
 * A constant buffer's variables and the types they name. A type is read
 * once however many entries name it, so a structure that names itself
 * through a damaged chunk ends rather than recursing.
 *
 * @param {Source} chunk
 * @param {number} base        Where the chunk starts in the container.
 * @param {number} at          The first variable, or zero for none laid out.
 * @param {number} count
 */
function readVariables(chunk, base, at, count){
    const sizes = entrySizes(chunk);
    /** @type {Map<number, ReflectedType>} */
    const known = new Map();
    /** @param {number} typeAt @returns {ReflectedType} */
    const readType = typeAt=>{
        const already = known.get(typeAt);
        if (already)
        {
            return already;
        }
        /** @type {ReflectedType} */
        const type = {
            class: wordIn(chunk, typeAt), type: wordIn(chunk, typeAt + 2),
            rows: wordIn(chunk, typeAt + 4), columns: wordIn(chunk, typeAt + 6),
            elements: wordIn(chunk, typeAt + 8), members: [],
            ...(sizes.type >= 36 && dwordIn(chunk, typeAt + 32) > 0
                ? { nameAt: base + dwordIn(chunk, typeAt + 32) } : {}),
        };
        known.set(typeAt, type);
        const membersAt = dwordIn(chunk, typeAt + 12);
        const memberCount = entriesIn(chunk, membersAt, wordIn(chunk, typeAt + 10), sizes.member,
            12);
        for (let index = 0; index < memberCount; index++)
        {
            const entry = membersAt + index * sizes.member;
            type.members.push({
                name: cString(chunk, dwordIn(chunk, entry)),
                nameAt: base + dwordIn(chunk, entry),
                offset: dwordIn(chunk, entry + 8),
                type: readType(dwordIn(chunk, entry + 4)),
            });
        }
        return type;
    };
    /** @type {ReflectedVariable[]} */
    const variables = [];
    const variableCount = entriesIn(chunk, at, count, sizes.variable, 24);
    for (let index = 0; index < variableCount; index++)
    {
        const entry = at + index * sizes.variable;
        const defaultAt = dwordIn(chunk, entry + 20);
        variables.push({
            name: cString(chunk, dwordIn(chunk, entry)),
            nameAt: base + dwordIn(chunk, entry),
            startOffset: dwordIn(chunk, entry + 4),
            size: dwordIn(chunk, entry + 8),
            flags: dwordIn(chunk, entry + 12),
            defaultAt: defaultAt > 0 && defaultAt < chunk.length ? base + defaultAt : -1,
            type: readType(dwordIn(chunk, entry + 16)),
            ...(sizes.variable >= 40 ? { bindings: [24, 28, 32, 36].map(field=>dwordIn(chunk,
                entry + field)) } : {}),
        });
    }
    return variables;
}

/**
 * The resource definitions: a header of counts and offsets, the constant
 * buffers at 24 bytes each with their variables, the bound resources at 32,
 * and the strings they name, all offsets counted from the start of the
 * chunk.
 *
 * @param {Source} bytes
 * @param {Source} chunk
 */
function readDefinitions(bytes, chunk){
    const base = offsetIn(bytes, chunk);
    const bufferCount = dwordIn(chunk, 0);
    const buffersAt = dwordIn(chunk, 4);
    const bindingCount = dwordIn(chunk, 8);
    const bindingsAt = dwordIn(chunk, 12);
    const creatorAt = dwordIn(chunk, 24);
    /** @type {ReflectedConstantBuffer[]} */
    const constantBuffers = [];
    for (let index = 0; index < bufferCount && buffersAt + (index + 1) * 24 <= chunk.length;
        index++)
    {
        const at = buffersAt + index * 24;
        constantBuffers.push({
            name: cString(chunk, dwordIn(chunk, at)),
            nameAt: base + dwordIn(chunk, at),
            variables: dwordIn(chunk, at + 4),
            size: dwordIn(chunk, at + 12),
            flags: dwordIn(chunk, at + 16),
            type: dwordIn(chunk, at + 20),
            variableList: readVariables(chunk, base, dwordIn(chunk, at + 8),
                dwordIn(chunk, at + 4)),
        });
    }
    /** @type {ReflectedBinding[]} */
    const bindings = [];
    for (let index = 0; index < bindingCount && bindingsAt + (index + 1) * 32 <= chunk.length;
        index++)
    {
        const at = bindingsAt + index * 32;
        bindings.push({
            name: cString(chunk, dwordIn(chunk, at)),
            nameAt: base + dwordIn(chunk, at),
            type: dwordIn(chunk, at + 4),
            returnType: dwordIn(chunk, at + 8),
            dimension: dwordIn(chunk, at + 12),
            sampleCount: dwordIn(chunk, at + 16),
            bindPoint: dwordIn(chunk, at + 20),
            bindCount: dwordIn(chunk, at + 24),
            flags: dwordIn(chunk, at + 28),
        });
    }
    return {
        flags: dwordIn(chunk, 20),
        creator: creatorAt > 0 && creatorAt < chunk.length ? base + creatorAt : -1,
        constantBuffers,
        bindings,
    };
}

/**
 * A geometry shader's declared output topology and vertex count.
 *
 * @param {import('./dxbc.js').ShaderProgram} program
 */
function geometryOutput(program){
    let topology = 0;
    let vertices = 0;
    for (const instruction of decodeSm4(program.tokens))
    {
        if (instruction.opcode === OPCODE.DCL_GS_OUTPUT_PRIMITIVE_TOPOLOGY)
        {
            topology = instruction.control & 0x7f;
        }
        else if (instruction.opcode === OPCODE.DCL_MAX_OUTPUT_VERTEX_COUNT)
        {
            vertices = instruction.extra[0] ?? 0;
        }
    }
    return { topology, vertices };
}

/**
 * @param {Source} bytes  A DXBC container.
 * @returns {ShaderReflection | null} null when the bytes are not a container
 */
export function reflectShader(bytes){
    const container = readDxbc(bytes);
    if (!container)
    {
        return null;
    }
    const definitions = container.chunks.has('RDEF')
        ? readDefinitions(bytes, /** @type {Source} */ (container.chunks.get('RDEF')))
        : { flags: 0, creator: -1, constantBuffers: [], bindings: [] };
    const statistics = container.chunks.get('STAT') ?? new Uint8Array(0);
    const programChunk = container.chunks.get('SHDR') ?? container.chunks.get('SHEX');
    const program = container.shader;
    const geometry = program ? geometryOutput(program) : { topology: 0, vertices: 0 };

    /** @type {Record<string, number>} */
    const desc = {
        Version: programChunk ? dwordIn(programChunk, 0) : 0,
        Creator: definitions.creator,
        Flags: definitions.flags,
        ConstantBuffers: definitions.constantBuffers.length,
        BoundResources: definitions.bindings.length,
        InputParameters: container.inputs.length,
        OutputParameters: container.outputs.length,
        GSOutputTopology: geometry.topology,
        GSMaxOutputVertexCount: geometry.vertices,
    };
    STATISTICS.forEach((field, index)=>{
        desc[field] = dwordIn(statistics, index * 4);
    });
    return {
        desc,
        hasDefinitions: container.chunks.has('RDEF'),
        constantBuffers: definitions.constantBuffers,
        bindings: definitions.bindings,
        statistics: Array.from({ length: statistics.length >> 2 }, (_, i)=>dwordIn(statistics,
            i * 4)),
        inputs: located(bytes, container.chunks.get('ISGN'), container.inputs),
        outputs: located(bytes, container.chunks.get('OSGN'), container.outputs),
    };
}

/**
 * A container of the named chunks alone, in the order named: what
 * `D3D10GetInputSignatureBlob` and its two companions answer. The header's
 * checksum is left zero; nothing that reads a container here checks it.
 *
 * @param {Source} bytes
 * @param {string[]} names
 * @returns {Uint8Array | null} null when the bytes are not a container or lack a chunk
 */
export function containerOf(bytes, names){
    const container = readDxbc(bytes, false);
    if (!container || names.some(name=>!container.chunks.has(name)))
    {
        return null;
    }
    const chunks = names.map(name=>/** @type {Source} */ (container.chunks.get(name)));
    let total = 32 + chunks.length * 4;
    /** @type {number[]} */
    const offsets = [];
    for (const chunk of chunks)
    {
        offsets.push(total);
        total += 8 + chunk.length;
    }
    const out = new Uint8Array(total);
    const view = new DataView(out.buffer);
    out.set([0x44, 0x58, 0x42, 0x43], 0);
    view.setUint32(20, 1, true);
    view.setUint32(24, total, true);
    view.setUint32(28, chunks.length, true);
    chunks.forEach((chunk, index)=>{
        const at = offsets[index];
        view.setUint32(32 + index * 4, at, true);
        for (let char = 0; char < 4; char++)
        {
            out[at + char] = names[index].charCodeAt(char);
        }
        view.setUint32(at + 4, chunk.length, true);
        putBytes(out, at + 8, chunk);
    });
    return out;
}

/**
 * The debug information a compiler embedded, as the chunk's own bytes.
 *
 * @param {Source} bytes
 * @returns {Uint8Array | null}
 */
export function debugInfoOf(bytes){
    const chunk = readDxbc(bytes, false)?.chunks.get('SDBG');
    if (!chunk)
    {
        return null;
    }
    const result = new Uint8Array(chunk.length);
    putBytes(result, 0, chunk);
    return result;
}

/**
 * An ID3D10Blob: a block of the program's memory and its length. The block
 * is the caller's to write -- a program fills a blob it created -- so it lives
 * where the program can reach it, and goes when the last reference does.
 *
 * @param {number} address
 * @param {number} size
 * @param {() => void} [onLastRef]
 */
export function createBlob(address, size, onLastRef){
    return attachCom({
        GetBufferPointer: ()=>address,
        GetBufferSize: ()=>size,
    }, { interfaces: [IID.ID3D10Blob], onLastRef });
}

/**
 * @typedef {(out: { desc?: Record<string, number> } | null) => number} Describe
 */

/**
 * A name a reflection hands out: `at` an offset into the container, or
 * `text` one of the runtime's own strings, which lives as long as the
 * process.
 *
 * @typedef {{ at: number } | { text: string }} ReflectionName
 */

/**
 * ID3D10ShaderReflectionType. `owner` is the reflection whose container its
 * names point into, null for the invalid type.
 *
 * @typedef {Object} ReflectionType
 * @property {any} owner
 * @property {Describe} GetDesc
 * @property {ReflectedType} [entry]
 * @property {(index: number) => ReflectionType} GetMemberTypeByIndex
 * @property {(name: string | null) => ReflectionType} GetMemberTypeByName
 * @property {(index: number) => ReflectionName | null} GetMemberTypeName
 */

/**
 * ID3D10ShaderReflectionVariable.
 *
 * @typedef {Object} ReflectionVariable
 * @property {any} owner
 * @property {Describe} GetDesc
 * @property {() => ReflectionType} GetType
 * @property {() => ReflectionConstantBuffer} [GetBuffer]   The buffer it is in (Direct3D 11's
 *     method).
 * @property {ReflectedVariable} [entry]
 */

/**
 * ID3D10ShaderReflectionConstantBuffer.
 *
 * @typedef {Object} ReflectionConstantBuffer
 * @property {any} owner
 * @property {Describe} GetDesc
 * @property {(index: number) => ReflectionVariable} GetVariableByIndex
 * @property {(name: string | null) => ReflectionVariable} GetVariableByName
 */

/*
 * What a lookup that finds nothing answers. These getters never answer null:
 * each kind has one object whose description fails, whose lookups lead to
 * its own kind's, and whose member name is "$Invalid" (Wine's d3dcompiler
 * test_reflection_constant_buffer). A program that chains lookups without
 * checking is told E_FAIL at the end instead of following a null.
 */

/** @type {ReflectionType} */
const INVALID_TYPE = Object.freeze({
    owner: null,
    GetDesc: ()=>E_FAIL,
    GetMemberTypeByIndex: ()=>INVALID_TYPE,
    GetMemberTypeByName: ()=>INVALID_TYPE,
    GetMemberTypeName: ()=>({ text: '$Invalid' }),
});

/** @type {ReflectionVariable} */
const INVALID_VARIABLE = Object.freeze({
    owner: null,
    GetDesc: ()=>E_FAIL,
    GetType: ()=>INVALID_TYPE,
});

/** @type {ReflectionConstantBuffer} */
const INVALID_CONSTANT_BUFFER = Object.freeze({
    owner: null,
    GetDesc: ()=>E_FAIL,
    GetVariableByIndex: ()=>INVALID_VARIABLE,
    GetVariableByName: ()=>INVALID_VARIABLE,
});

/**
 * Where an entry of this name sits in the list, or -1. A null name finds
 * nothing; names compare as the runtime compares them, exactly.
 *
 * @param {{ name: string }[]} list
 * @param {string | null} name
 */
const indexByName = (list, name)=>(name === null
    ? -1
    : list.findIndex(entry=>entry.name === name));

/**
 * One object per entry, made when first asked for and the same object ever
 * after, since a program compares the pointers; anything out of range is the
 * invalid object.
 *
 * @template E, T
 * @param {E[]} list
 * @param {(entry: E) => T} make
 * @param {T} invalid
 * @returns {(index: number) => T}
 */
function objectsOf(list, make, invalid){
    /** @type {T[]} */
    const made = [];
    return index=>{
        if (!(index >= 0 && index < list.length))
        {
            return invalid;
        }
        made[index] ??= make(list[index]);
        return made[index];
    };
}

/**
 * @param {Record<string, number>} desc
 * @returns {Describe}
 */
const describing = desc=>out=>{
    if (!out)
    {
        return E_FAIL;
    }
    out.desc = { ...desc };
    return S_OK;
};

/**
 * An ID3D10ShaderReflection over a parsed container. Out-of-range indices and
 * missing structures are the caller's error, answered as the runtime answers
 * them; a description with nowhere to go is E_FAIL, the others E_INVALIDARG.
 *
 * The constant buffers, their variables and their types are objects of their
 * own, made as they are asked for and kept for the reflection's life. They
 * do not count references: the runtime frees them with the reflection, and
 * `children()` names them for whoever published them to give back then.
 *
 * The same object answers Direct3D 11's ID3D11ShaderReflection (D3DReflect) when made with
 * that interface's identifier: its additions - a variable's buffer, lookups by name across
 * the buffers - are here, the wider structures are written by the seam.
 *
 * @param {ShaderReflection} reflection
 * @param {() => void} [onLastRef]
 * @param {string[]} [interfaces]
 */
export function createShaderReflection(reflection, onLastRef,
    interfaces = [IID.ID3D10ShaderReflection])
{
    /** @type {object[]} */
    const made = [];
    /**
     * @template {object} T
     * @param {T} object
     * @returns {T}
     */
    const kept = object=>{
        made.push(object);
        return object;
    };

    /**
     * @param {ReflectedType} type
     * @param {number} offset  From the start of the structure it is a member
     *     of: a member's own, so one type laid out once for two members is
     *     two objects.
     * @returns {ReflectionType}
     */
    const typeObject = (type, offset)=>{
        const memberAt = objectsOf(type.members, member=>typeObject(member.type, member.offset),
            INVALID_TYPE);
        return kept({
            owner: self,
            entry: type,
            GetDesc: describing({
                Class: type.class, Type: type.type, Rows: type.rows, Columns: type.columns,
                Elements: type.elements, Members: type.members.length, Offset: offset,
            }),
            GetMemberTypeByIndex: memberAt,
            GetMemberTypeByName: name=>memberAt(indexByName(type.members, name)),
            GetMemberTypeName: index=>(index >= 0 && index < type.members.length
                ? { at: type.members[index].nameAt }
                : null),
        });
    };

    /**
     * @param {ReflectedVariable} variable @param {() => ReflectionConstantBuffer} buffer
     * @returns {ReflectionVariable}
     */
    const variableObject = (variable, buffer)=>{
        /** @type {ReflectionType | null} */
        let type = null;
        return kept({
            owner: self,
            entry: variable,
            GetBuffer: buffer,
            GetDesc: describing({
                Name: variable.nameAt, StartOffset: variable.startOffset, Size: variable.size,
                uFlags: variable.flags, DefaultValue: variable.defaultAt,
            }),
            GetType: ()=>(type ??= typeObject(variable.type, 0)),
        });
    };

    /** @param {ReflectedConstantBuffer} buffer @returns {ReflectionConstantBuffer} */
    const bufferObject = buffer=>{
        /** @type {ReflectionConstantBuffer} */
        let madeBuffer = INVALID_CONSTANT_BUFFER;
        /** @type {(index: number) => ReflectionVariable} */
        const variableAt = objectsOf(buffer.variableList, variable=>variableObject(variable,
            ()=>madeBuffer), INVALID_VARIABLE);
        madeBuffer = kept({
            owner: self,
            GetDesc: describing({
                Name: buffer.nameAt, Type: buffer.type, Variables: buffer.variables,
                Size: buffer.size, uFlags: buffer.flags,
            }),
            GetVariableByIndex: variableAt,
            GetVariableByName: name=>variableAt(indexByName(buffer.variableList, name)),
        });
        return madeBuffer;
    };

    const bufferAt = objectsOf(reflection.constantBuffers, bufferObject,
        INVALID_CONSTANT_BUFFER);

    /**
     * @template T
     * @param {T[]} list
     * @param {number} index
     * @param {{ entry?: T } | null} out
     */
    const entryOf = (list, index, out)=>{
        if (!out || index >= list.length)
        {
            return E_INVALIDARG;
        }
        out.entry = list[index];
        return S_OK;
    };
    const self = attachCom({
        reflection,
        /** Every constant buffer, variable and type made so far. */
        children: ()=>[...made],
        /** @param {{ desc?: Record<string, number> } | null} out */
        GetDesc(out){
            if (!out)
            {
                return E_FAIL;
            }
            out.desc = { ...reflection.desc };
            return S_OK;
        },
        /** @param {number} index @returns {ReflectionConstantBuffer} */
        GetConstantBufferByIndex: index=>bufferAt(index),
        /** @param {string | null} name @returns {ReflectionConstantBuffer} */
        GetConstantBufferByName: name=>bufferAt(indexByName(reflection.constantBuffers, name)),
        /** @param {number} index @param {{ entry?: ReflectedBinding } | null} out */
        GetResourceBindingDesc: (index, out)=>entryOf(reflection.bindings, index, out ?? null),
        /** @param {number} index @param {{ entry?: ReflectedParameter } | null} out */
        GetInputParameterDesc: (index, out)=>entryOf(reflection.inputs, index, out ?? null),
        /** @param {number} index @param {{ entry?: ReflectedParameter } | null} out */
        GetOutputParameterDesc: (index, out)=>entryOf(reflection.outputs, index, out ?? null),
        /**
         * The first variable of the name in any buffer, or the invalid one.
         * @param {string | null} name @returns {ReflectionVariable}
         */
        GetVariableByName: name=>{
            for (let i = 0; i < reflection.constantBuffers.length; i++)
            {
                const at = indexByName(reflection.constantBuffers[i].variableList, name);
                if (at >= 0)
                {
                    return bufferAt(i).GetVariableByIndex(at);
                }
            }
            return INVALID_VARIABLE;
        },
        /** @param {string | null} name @param {{ entry?: ReflectedBinding } | null} out */
        GetResourceBindingDescByName: (name, out)=>entryOf(reflection.bindings,
            name === null ? reflection.bindings.length : (()=>{
                const at = indexByName(reflection.bindings, name);
                return at < 0 ? reflection.bindings.length : at;
            })(), out ?? null),
    }, { interfaces, onLastRef });
    return self;
}
