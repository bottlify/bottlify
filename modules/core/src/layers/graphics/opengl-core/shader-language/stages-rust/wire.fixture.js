/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { utf8 } from '../../../../../system/text.js';
import { compileShader } from '../../../opengl/context-glsl.js';
import { glslName } from '../../../opengl/glsl-types.js';

/** @typedef {import('../../../opengl/glsl-check.js').ShaderUnit} Unit */
/** @typedef {import('../../../opengl/glsl-check.js').VariableQualifiers} Qualifiers */
/** @typedef {import('../../../opengl/glsl-check.js').VariableSymbol} SymbolEntry */
/** @typedef {import('../../../opengl/glsl-types.js').GlslType} Type */
/** @typedef {import('../../../opengl/gpu-layout.js').DrawAttribute} Attribute */
/** @typedef {ReturnType<typeof import('./stages.js').createGlStages>['layout']} Layout */
/** @typedef {Partial<Record<Unit['stage'], string | string[]>>} Sources */

/** @type {readonly Unit['stage'][]} */
export const names = [
    'vertex', 'tessControl', 'tessEvaluation', 'geometry', 'fragment', 'compute',
];

/** @param {Sources} sources */
export function checked(sources){
    /** @param {Unit['stage']} stage */
    const units = stage=>{
        const texts = sources[stage] ?? [];
        return (Array.isArray(texts) ? texts : [texts]).map(text=>{
            const result = compileShader([text], stage);
            assert.ok(result.ok && result.unit, `${stage} ${result.log}\n${text}`);
            return result.unit;
        });
    };
    return {
        vertex: units('vertex'), fragment: units('fragment'), geometry: units('geometry'),
        tessControl: units('tessControl'), tessEvaluation: units('tessEvaluation'),
        compute: units('compute'), attribBindings: new Map(),
    };
}

/** A mechanical projection of the checker, independent of the reference link. */
export class Wire {
    /** @type {number[][]} */
    rows = [[]];
    /** @type {Map<number, Uint8Array>} */
    spans = new Map();
    /** @type {Map<Type, number>} */
    types = new Map();

    /** @param {Layout} layout */
    constructor(layout){
        this.f = layout;
    }

    /** @param {...number} words */
    row(...words){
        assert.ok(words.length <= this.f.ROW && words.every(Number.isInteger));
        return this.rows.push(words) - 1;
    }

    /** @param {string | null | undefined} value */
    text(value){
        if (!value)
        {
            return 0;
        }
        // Separate occurrences deliberately have separate handles.
        const id = this.row(this.f.TEXT);
        this.spans.set(id, utf8.encode(value));
        return id;
    }

    /** @param {Type} type @returns {number} */
    type(type){
        const prev = this.types.get(type);
        if (prev)
        {
            return prev;
        }
        const f = this.f;
        const name = this.text(glslName(type));
        let id;
        if (type.kind === 'struct')
        {
            const members = type.fields.map(m=>[this.text(m.name), this.type(m.type)]);
            const first = this.rows.length;
            for (const [member, child] of members)
            {
                this.row(f.FIELD, 0, member, child);
            }
            id = this.row(f.TYPE, f.RECORD, name, first, members.length);
        }
        else if (type.kind === 'array')
        {
            id = this.row(f.TYPE, f.ARRAY, name, this.type(type.element), type.length);
        }
        else if (type.kind === 'scalar' || type.kind === 'vector' || type.kind === 'matrix')
        {
            const lanes = type.kind === 'matrix' ? type.rows : type.kind === 'vector'
                ? type.size : 1;
            id = this.row(f.TYPE, f[type.base.toUpperCase()], name, lanes,
                type.kind === 'matrix' ? type.cols : 0);
        }
        else
        {
            id = this.row(f.TYPE, f.OPAQUE, name);
        }
        this.types.set(type, id);
        return id;
    }

    /** @param {Qualifiers | undefined} q */
    flags(q){
        const f = this.f;
        return (q?.patch ? f.PATCH : 0) | (q?.sample ? f.SAMPLE : 0)
            | (q?.centroid ? f.CENTROID : 0) | (q?.interpolation === 'flat' ? f.FLAT
            : q?.interpolation === 'noperspective' ? f.LINEAR
                : q?.interpolation === 'smooth' ? f.SMOOTH : 0);
    }

    /** @param {number} id @param {Set<string>} calls @param {Set<SymbolEntry>} uses */
    edges(id, calls, uses){
        for (const key of calls)
        {
            this.row(this.f.CALL, id, this.text(key));
        }
        for (const symbol of uses)
        {
            this.row(this.f.USE, id, this.text(symbol.name), this.text(symbol.subroutine));
        }
    }

    /** @param {Unit} unit */
    unit(unit){
        const f = this.f;
        const id = this.row(f.UNIT, names.indexOf(unit.stage) + 1, unit.version);
        for (const side of /** @type {const} */ (['input', 'output']))
        {
            for (const [key, value] of Object.entries(unit.layouts[side]))
            {
                const numeric = typeof value === 'number';
                this.row(f.LAYOUT, id, this.text(key), side === 'input' ? f.INPUT : f.OUTPUT,
                    numeric ? value : 0, Number(numeric));
            }
        }
        for (const type of unit.structs)
        {
            this.row(f.STRUCT, id, this.type(type));
        }
        for (const symbol of unit.globals.values())
        {
            const storage = { in: f.INPUT, out: f.OUTPUT, varying: f.VARYING, uniform: f.UNIFORM,
                attribute: f.ATTRIB, buffer: f.BUFFER, shared: f.SHARED, global: f.VARIABLE,
                const: f.CONSTANT, local: 0, param: 0, builtin: 0 }[symbol.storage];
            const block = symbol.block;
            const g = this.row(f.GLOBAL, id, this.text(symbol.name), this.type(symbol.type),
                storage, this.flags(symbol.qualifiers), this.text(block?.name),
                this.text(block?.instance));
            if (block?.instance)
            {
                for (const m of block.members)
                {
                    this.row(f.MEMBER, g, this.text(m.name), this.type(m.type),
                        this.flags(m.qualifiers));
                }
            }
        }
        this.edges(id, unit.initCalls, unit.initUses);
        for (const fn of unit.functions)
        {
            if (!fn.body)
            {
                continue;
            }
            const owner = this.row(f.FUNCTION, id, this.text(fn.key));
            this.edges(owner, fn.calls, fn.uses);
            for (const name of fn.subroutines ?? [])
            {
                this.row(f.IMPLEMENTS, owner, this.text(name));
            }
            for (const stream of fn.streams ?? [])
            {
                this.row(f.STREAM, owner, stream);
            }
        }
    }

    /** @param {Attribute} attribute */
    attribute(attribute){
        const { slot, name, format, scalar, components, offset } = attribute;
        const f = this.f;
        this.row(f.ATTRIBUTE, slot, this.text(name), this.text(format),
            scalar === 'i32' ? f.INT : scalar === 'u32' ? f.UINT : f.FLOAT, components, offset);
    }

    /** @param {number} flags */
    finish(flags){
        const f = this.f;
        let size = this.rows.length * f.ROW * 4;
        for (const [id, span] of this.spans)
        {
            this.rows[id] = [f.TEXT, size, span.length];
            size += span.length;
        }
        this.rows[0] = [f.VERSION, this.rows.length, size, flags];
        const data = new Uint8Array(size);
        const words = new Uint32Array(data.buffer, 0, this.rows.length * f.ROW);
        this.rows.forEach((row, i)=>words.set(row, i * f.ROW));
        for (const [id, span] of this.spans)
        {
            data.set(span, this.rows[id][1]);
        }
        return data;
    }
}
