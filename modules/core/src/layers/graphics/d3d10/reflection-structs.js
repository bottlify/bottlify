/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The structures a compiler and a reflection hand a program, by their headers' order. Each
 * has a pointer in it, so its offsets are the process's width's (`struct(...).at`).
 */

import { struct } from '../../../system/layout.js';
import {
    SHADER_BUFFER_DESC_FIELDS, SHADER_DESC_FIELDS, SHADER_TYPE_DESC_FIELDS,
    SHADER_VARIABLE_DESC_FIELDS,
} from './reflection.js';

/** @typedef {import('../../../system/layout.js').Declared} Declared */

/** The fields of these that are pointers, all the rest dwords. */
const POINTERS = new Set(['Name', 'Creator', 'DefaultValue', 'SemanticName', 'Definition']);
/** @param {readonly string[]} names */
const described = (...names)=>struct(names.map(name=>/** @type {Declared} */ (
    [name, POINTERS.has(name) ? 'ptr' : 'u32'])));

/** D3D_SHADER_MACRO. */
export const SHADER_MACRO = described('Name', 'Definition');
/** D3D10_SHADER_DESC, and D3D11_SHADER_DESC with the stages' fields Direct3D 11 added. */
export const SHADER_DESC = described(...SHADER_DESC_FIELDS);
export const SHADER_DESC11 = described(...SHADER_DESC_FIELDS, 'InputPrimitive',
    'PatchConstantParameters', 'cGSInstanceCount', 'cControlPoints', 'HSOutputPrimitive',
    'HSPartitioning', 'TessellatorDomain', 'cBarrierInstructions', 'cInterlockedInstructions',
    'cTextureStoreInstructions');
export const SHADER_BUFFER_DESC = described(...SHADER_BUFFER_DESC_FIELDS);
/** D3D10_SHADER_VARIABLE_DESC, and Direct3D 11's with where it binds textures and samplers. */
export const SHADER_VARIABLE_DESC = described(...SHADER_VARIABLE_DESC_FIELDS);
export const SHADER_VARIABLE_DESC11 = described(...SHADER_VARIABLE_DESC_FIELDS, 'StartTexture',
    'TextureSize', 'StartSampler', 'SamplerSize');
/** D3D10_SHADER_TYPE_DESC, and Direct3D 11's with its name. */
export const SHADER_TYPE_DESC = described(...SHADER_TYPE_DESC_FIELDS);
export const SHADER_TYPE_DESC11 = described(...SHADER_TYPE_DESC_FIELDS, 'Name');
/** Dn_SIGNATURE_PARAMETER_DESC, its two masks, a byte each, as one dword. */
const PARAMETER = ['SemanticName', 'SemanticIndex', 'Register', 'SystemValueType',
    'ComponentType', 'Masks'];
export const PARAMETER_DESC = described(...PARAMETER);
export const PARAMETER_DESC11 = described(...PARAMETER, 'Stream', 'MinPrecision');
/** Dn_SHADER_INPUT_BIND_DESC. */
export const BINDING_DESC = described('Name', 'Type', 'BindPoint', 'BindCount', 'uFlags',
    'ReturnType', 'Dimension', 'NumSamples');
/** D3D10_EFFECT_SHADER_DESC. */
export const EFFECT_SHADER_DESC = struct([['InputSignature', 'ptr'], ['IsInline', 'u32'],
    ['Bytecode', 'ptr'], ['BytecodeLength', 'u32'], ['SODecl', 'ptr'],
    ['NumInputSignatureEntries', 'u32'], ['NumOutputSignatureEntries', 'u32']]);
