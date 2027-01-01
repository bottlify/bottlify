/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Seeded random shaders: a vertex and a fragment shader that link, of every kind of type,
 * statement, operator and built-in function their version has; and a shader spoilt, for what a
 * compiler refuses.
 */

import { GLSL_CATALOG } from '../../opengl/glsl-catalog.js';
import { basicTypeAt } from '../../opengl/glsl-types.js';
import { modernOverloads } from '../../opengl/glsl-library.js';
import { BUILTIN_FUNCTIONS } from '../../opengl/glsl-builtins.js';
import { languageOf } from '../../opengl/glsl-versions.js';
import { glslName } from '../../opengl/glsl-types.js';

/** @param {number} seed @returns {(n: number) => number} a whole number below `n` */
export function randomOf(seed){
    let state = seed >>> 0;
    return n=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / 4294967296 * n);
    };
}

const VERSIONS = ['110', '120', '130', '140', '150 compatibility', '330', '330 compatibility',
    '400', '420', '430', '450', '460 compatibility'];
const FLOATS = ['float', 'vec2', 'vec3', 'vec4'];
const NAMES = [...new Set(GLSL_CATALOG.map(row=>row[1]))].filter(name=>
    !/^(image|atomic|Emit|End|memoryBarrier|groupMemory|barrier|interpolate|subpass|shadow)/
        .test(name) && !/^texture(Gather|Query)|Offset|^noise|^Compute/.test(name));

/** @typedef {{ name: string, type: string, writes?: boolean }} Variable */

/** One shader being written. */
class Shader
{
    /** @param {(n: number) => number} random @param {string} version @param {boolean} vertex */
    constructor(random, version, vertex){
        this.random = random;
        const [number, profile] = version.split(' ');
        this.number = Number(number);
        this.language = languageOf(this.number, /** @type {any} */ (profile ?? null));
        this.vertex = vertex;
        /** @type {string[]} */
        this.lines = [`#version ${version}`];
        /** @type {Variable[][]} */
        this.scopes = [[]];
        /** @type {{ name: string, params: { type: string, way: string }[], returns: string }[]} */
        this.functions = [];
        /** @type {{ name: string, fields: [string, string][] }[]} */
        this.structs = [];
        this.names = 0;
        this.types = [...FLOATS, 'int', 'ivec2', 'ivec4', 'bool', 'bvec3', 'mat2', 'mat3', 'mat4',
            'mat2x3', 'mat4x2', ...this.number >= 130 ? ['uint', 'uvec2', 'uvec3'] : [],
            ...this.number >= 400 ? ['double', 'dvec3'] : []]
            .filter(name=>basicTypeAt(name, this.number));
    }

    /** @template T @param {readonly T[]} list @returns {T} */
    pick(list){
        return list[this.random(list.length)];
    }

    /** @param {string} letter */
    name(letter){
        return `${letter}${this.names++}`;
    }

    /** @param {(one: Variable) => boolean} fits */
    variables(fits){
        return this.scopes.flat().filter(fits);
    }

    /** @param {string} type */
    literal(type){
        const n = this.random(9);
        switch (type)
        {
            case 'int':
                return String(n);
            case 'uint':
                return `${n}u`;
            case 'bool':
                return n % 2 ? 'true' : 'false';
            case 'float':
                return this.pick([`${n}.5`, `.${n}`, `${n}.0`, `${n}e-3`]);
            default:
                return null;
        }
    }

    /** @param {string} type @returns {{ base: string, size: number, cols: number }} */
    shape(type){
        const matrix = /^d?mat(\d)(?:x(\d))?$/.exec(type);
        if (matrix)
        {
            const cols = Number(matrix[1]);
            return { base: 'float', cols, size: cols * Number(matrix[2] ?? cols) };
        }
        const vector = /^([iubd]?)vec(\d)$/.exec(type);
        const bases = /** @type {Record<string, string>} */ ({ '': 'float', i: 'int', u: 'uint',
            b: 'bool', d: 'double' });
        return vector ? { base: bases[vector[1]], size: Number(vector[2]), cols: 0 }
            : { base: type, size: 1, cols: 0 };
    }

    /** An expression of a type. @param {string} type @param {number} depth @returns {string} */
    value(type, depth){
        const known = this.variables(one=>one.type === type);
        const struct = this.structs.find(one=>one.name === type);
        if (struct)
        {
            return known.length > 0 && this.random(3) ? this.pick(known).name
                : `${type}(${struct.fields.map(([, field])=>this.value(field, depth - 1))
                    .join(', ')})`;
        }
        const array = /^(\w+)\[(\d+)\]$/.exec(type);
        if (array)
        {
            return known.length > 0 ? this.pick(known).name : `${type}(${Array.from(
                { length: Number(array[2]) }, ()=>this.value(array[1], depth - 1)).join(', ')})`;
        }
        if (depth <= 0 || this.random(6) === 0)
        {
            return known.length > 0 ? this.pick(known).name
                : this.literal(type) ?? this.made(type, 0);
        }
        switch (this.random(10))
        {
            case 0:
                return this.made(type, depth);
            case 1:
                return this.called(type, depth) ?? this.made(type, depth);
            case 2:
            case 3:
                return this.builtin(type, depth) ?? this.made(type, depth);
            case 4:
                return this.part(type, depth) ?? this.made(type, depth);
            case 5:
                return `(${this.value('bool', depth - 1)} ? ${this.value(type, depth - 1)}`
                    + ` : ${this.value(type, depth - 1)})`;
            case 6:
                return this.changed(type) ?? this.made(type, depth);
            default:
                return this.operated(type, depth);
        }
    }

    /** A constructor. @param {string} type @param {number} depth */
    made(type, depth){
        const { base, size, cols } = this.shape(type);
        const one = base === 'double' || base === 'bool' && this.random(2) ? 'float' : base;
        if (size === 1 || this.random(4) === 0)
        {
            return `${type}(${this.value(this.pick([one, 'int', 'float']), depth - 1)})`;
        }
        if (cols && this.random(3) === 0)
        {
            return `${type}(${this.value(this.pick(['mat2', 'mat3', 'mat4']), depth - 1)})`;
        }
        /** @type {string[]} */
        const parts = [];
        for (let left = size; left > 0;)
        {
            const n = Math.min(left, 1 + this.random(4));
            parts.push(this.value(n === 1 ? this.pick(['float', 'int']) : `vec${n}`, depth - 1));
            left -= n;
        }
        return `${type}(${parts.join(', ')})`;
    }

    /** @param {string} type @param {number} depth */
    operated(type, depth){
        const { base, size, cols } = this.shape(type);
        const left = ()=>this.value(type, depth - 1);
        if (type === 'bool')
        {
            const kind = this.pick(['int', 'float', ...this.structs.map(one=>one.name),
                'vec3', 'mat2']);
            const scalar = kind === 'int' || kind === 'float';
            return this.pick([
                ()=>`(${left()} ${this.pick(['&&', '||', '^^'])} ${left()})`,
                ()=>`(!${left()})`,
                ()=>`(${this.value(kind, depth - 1)} ${this.pick(scalar
                    ? ['<', '>', '<=', '>=', '==', '!='] : ['==', '!='])}`
                    + ` ${this.value(kind, depth - 1)})`])();
        }
        if (base === 'bool')
        {
            return this.made(type, depth);
        }
        const integer = base === 'int' || base === 'uint';
        const scalar = base === 'double' ? 'float' : base;
        const op = this.pick(['+', '-', '*', '/',
            ...integer && this.number >= 130 ? ['%', '&', '|', '^', '<<', '>>'] : []]);
        if (this.random(6) === 0)
        {
            return `(-${left()})`;
        }
        if (op === '*' && !cols && size > 1 && base === 'float' && this.random(2))
        {
            return this.random(2) ? `(mat${size}(${this.value('mat4', depth - 1)}) * ${left()})`
                : `(${left()} * mat${size}(${this.value('mat3', depth - 1)}))`;
        }
        const right = size > 1 && this.random(3) === 0 && !/[&|^%]/.test(op)
            ? this.value(scalar, depth - 1) : left();
        return `(${left()} ${op} ${right})`;
    }

    /** A component, a column, an element or a member. @param {string} type @param {number} depth */
    part(type, depth){
        /** @type {(() => string)[]} */
        const ways = [];
        for (const one of this.scopes.flat())
        {
            const struct = this.structs.find(known=>known.name === one.type);
            struct?.fields.forEach(([name, field])=>{
                if (field === type)
                {
                    ways.push(()=>`${one.name}.${name}`);
                }
            });
            const array = /^(\w+)\[(\d+)\]$/.exec(one.type);
            if (array?.[1] === type)
            {
                ways.push(()=>`${one.name}[${this.random(Number(array[2]))}]`,
                    ()=>`${one.name}[${this.index(Number(array[2]), depth)}]`);
            }
            const from = this.shape(one.type);
            const to = this.shape(type);
            if (from.size > 1 && !from.cols && !to.cols && from.base === to.base && !array
                && !struct)
            {
                const letters = this.pick(['xyzw', 'rgba', 'stpq']);
                ways.push(()=>`${one.name}.${Array.from({ length: to.size }, ()=>
                    letters[this.random(from.size)]).join('')}`);
            }
            if (from.cols && !/^d/.test(one.type) && type === `vec${from.size / from.cols}`)
            {
                ways.push(()=>`${one.name}[${this.index(from.cols, depth)}]`);
            }
        }
        return ways.length > 0 ? this.pick(ways)() : null;
    }

    /** An index within a length. @param {number} length @param {number} depth */
    index(length, depth){
        return this.random(2) ? String(this.random(length))
            : `int(mod(${this.value('float', Math.min(depth - 1, 1))}, ${length}.0))`;
    }

    /** An increment or an assignment as a value. @param {string} type */
    changed(type){
        const known = this.variables(one=>one.type === type && !!one.writes);
        if (known.length === 0 || /^b|^d/.test(type))
        {
            return null;
        }
        const { name } = this.pick(known);
        return this.pick([`${name}++`, `--${name}`, `(${name} = ${this.value(type, 0)})`,
            `(${name} += ${this.value(type, 0)})`]);
    }

    /** A call of one of its own. @param {string} type @param {number} depth */
    called(type, depth){
        const fits = this.functions.filter(one=>one.returns === type);
        return fits.length > 0 ? this.call(this.pick(fits), depth) : null;
    }

    /** @param {Shader['functions'][number]} one @param {number} depth @returns {string | null} */
    call({ name, params }, depth){
        /** @type {string[]} */
        const args = [];
        for (const { type, way } of params)
        {
            if (way === 'in')
            {
                args.push(this.value(type, depth - 1));
                continue;
            }
            const known = this.variables(one=>one.type === type && !!one.writes);
            if (known.length === 0)
            {
                return null;
            }
            args.push(this.pick(known).name);
        }
        return `${name}(${args.join(', ')})`;
    }

    /** A call of the language's. @param {string} type @param {number} depth */
    builtin(type, depth){
        for (let tries = 0; tries < 8; tries++)
        {
            const name = this.pick(NAMES);
            const all = this.number >= 130 ? modernOverloads(name, this.language)
                : BUILTIN_FUNCTIONS.get(name) ?? [];
            const fits = /** @type {any[]} */ (all).filter(one=>glslName(one.returns) === type
                && (!one.stage || one.stage === (this.vertex ? 'vertex' : 'fragment'))
                && (!one.stages || one.stages.has(this.vertex ? 'vertex' : 'fragment')));
            if (fits.length === 0)
            {
                continue;
            }
            const chosen = this.pick(fits);
            const params = chosen.params.map((/** @type {any} */ one, /** @type {number} */ k)=>({
                type: glslName(one), way: chosen.directions?.[k] ?? 'in' }));
            const known = params.every((/** @type {any} */ one)=>this.types.includes(one.type)
                || /sampler/.test(one.type) && this.variables(v=>v.type === one.type).length > 0);
            const call = known ? this.call({ name, params, returns: type }, depth) : null;
            if (call)
            {
                return call;
            }
        }
        return null;
    }

    /** @param {string} indent @param {number} depth @param {string} returns @param {boolean} loop
     * @returns {void} */
    statement(indent, depth, returns, loop){
        const deeper = `${indent}    `;
        const body = ()=>{
            this.scopes.push([]);
            this.statements(1 + this.random(3), deeper, depth - 1, returns, loop);
            this.scopes.pop();
        };
        const simple = depth <= 0;
        switch (this.random(simple ? 5 : 12))
        {
            case 0:
            case 1: {
                const type = this.pick([...this.types, ...this.structs.map(one=>one.name),
                    ...this.number >= 120 ? ['float[3]', 'vec2[2]'] : []]);
                const name = this.name('l');
                const given = this.value(type, 3);
                const array = /^(\w+)(\[\d+\])$/.exec(type);
                const declared = array && this.random(2) ? `${array[1]} ${name}${array[2]}`
                    : `${type} ${name}`;
                this.lines.push(`${indent}${declared} = ${given};`);
                this.scopes[this.scopes.length - 1].push({ name, type, writes: true });
                return;
            }
            case 2:
            case 3:
            case 4:
                this.assignment(indent);
                return;
            case 5:
            case 6:
                this.lines.push(`${indent}if (${this.value('bool', 2)}) {`);
                body();
                if (this.random(2))
                {
                    this.lines.push(`${indent}} else {`);
                    body();
                }
                this.lines.push(`${indent}}`);
                return;
            case 7: {
                const name = this.name('k');
                this.lines.push(`${indent}for (int ${name} = 0; ${name} < ${1 + this.random(4)};`
                    + ` ${this.pick([`${name}++`, `++${name}`, `${name} += 1`])}) {`);
                this.scopes.push([{ name, type: 'int' }]);
                this.statements(1 + this.random(3), deeper, depth - 1, returns, true);
                this.scopes.pop();
                this.lines.push(`${indent}}`);
                return;
            }
            case 8: {
                const name = this.name('w');
                this.lines.push(`${indent}int ${name} = 0;`);
                this.lines.push(this.random(2) ? `${indent}while (${name}++ < 3) {`
                    : `${indent}do {`);
                const begun = /** @type {string} */ (this.lines.at(-1));
                this.scopes.push([]);
                this.statements(1 + this.random(2), deeper, depth - 1, returns, true);
                this.scopes.pop();
                this.lines.push(begun.endsWith('do {') ? `${indent}} while (++${name} < 3);`
                    : `${indent}}`);
                return;
            }
            case 9:
                if (this.number >= 130)
                {
                    this.choice(indent, depth, returns, loop);
                }
                return;
            case 10:
                if (loop)
                {
                    this.lines.push(`${indent}if (${this.value('bool', 1)})`
                        + ` ${this.pick(['break', 'continue'])};`);
                }
                else if (!this.vertex)
                {
                    this.lines.push(`${indent}if (${this.value('bool', 1)}) discard;`);
                }
                return;
            default:
                this.lines.push(`${indent}if (${this.value('bool', 1)}) return`
                    + `${returns === 'void' ? '' : ` ${this.value(returns, 1)}`};`);
        }
    }

    /** @param {string} indent @param {number} depth @param {string} returns @param {boolean} loop */
    choice(indent, depth, returns, loop){
        this.lines.push(`${indent}switch (${this.value('int', 1)}) {`);
        this.scopes.push([]);
        const labels = 1 + this.random(4);
        for (let k = 0; k < labels; k++)
        {
            this.lines.push(`${indent}${k === labels - 1 && this.random(2) ? 'default'
                : `case ${k}`}:`);
            if (this.random(4) || k === labels - 1)
            {
                this.statements(1 + this.random(2), `${indent}    `, Math.min(depth - 1, 1),
                    returns, loop);
                this.assignment(`${indent}    `);
                if (this.random(3))
                {
                    this.lines.push(`${indent}    break;`);
                }
            }
        }
        this.scopes.pop();
        this.lines.push(`${indent}}`);
    }

    /** @param {string} indent */
    assignment(indent){
        const known = this.variables(one=>!!one.writes);
        if (known.length === 0)
        {
            return;
        }
        const { name, type } = this.pick(known);
        const struct = this.structs.find(one=>one.name === type);
        const array = /^(\w+)\[(\d+)\]$/.exec(type);
        const { base, size, cols } = this.shape(type);
        if (struct && this.random(3))
        {
            const [field, of] = this.pick(struct.fields);
            this.lines.push(`${indent}${name}.${field} = ${this.value(of, 2)};`);
        }
        else if (array && this.random(3))
        {
            this.lines.push(`${indent}${name}[${this.index(Number(array[2]), 1)}] =`
                + ` ${this.value(array[1], 2)};`);
        }
        else if (cols && base === 'float' && !/^d/.test(type) && this.random(2))
        {
            this.lines.push(`${indent}${name}[${this.index(cols, 1)}] =`
                + ` ${this.value(`vec${size / cols}`, 2)};`);
        }
        else if (!struct && !array && !cols && size > 1 && base === 'float' && this.random(2))
        {
            const lanes = 'xyzw'.slice(0, size).split('').sort(()=>this.random(2) - 0.5)
                .slice(0, 1 + this.random(size)).join('');
            this.lines.push(`${indent}${name}.${lanes} ${this.pick(['=', '+=', '*='])}`
                + ` ${this.value(lanes.length === 1 ? 'float' : `vec${lanes.length}`, 2)};`);
        }
        else
        {
            const op = struct || array || base === 'bool' ? '=' : this.pick(['=', '=', '+=', '-=']);
            this.lines.push(`${indent}${name} ${op} ${this.value(type, 3)};`);
        }
    }

    /** @param {number} count @param {string} indent @param {number} depth @param {string} returns
     * @param {boolean} loop */
    statements(count, indent, depth, returns, loop){
        for (let k = 0; k < count; k++)
        {
            this.statement(indent, depth, returns, loop);
        }
    }

    /** @param {string} line @param {Variable} [variable] */
    global(line, variable){
        this.lines.push(line);
        if (variable)
        {
            this.scopes[0].push(variable);
        }
    }

    /** A structure, and uniforms of every kind. @param {{ type: string, name: string }[]} shared */
    declare(shared){
        if (this.random(2))
        {
            const name = this.name('S');
            /** @type {[string, string][]} */
            const fields = Array.from({ length: 1 + this.random(3) }, (_, k)=>[`f${k}`,
                this.pick(this.types)]);
            this.lines.push(`struct ${name} { ${fields.map(([field, type])=>`${type} ${field};`)
                .join(' ')} };`);
            this.structs.push({ name, fields });
        }
        for (const { type, name } of shared)
        {
            this.global(`uniform ${type} ${name};`, { name, type });
        }
        for (const { name } of this.structs)
        {
            const own = this.name('u');
            this.global(`uniform ${name} ${own};`, { name: own, type: name });
            const list = this.name('u');
            this.global(`uniform ${name} ${list}[2];`, { name: list, type: `${name}[2]` });
        }
        const table = this.name('u');
        this.global(`uniform ${this.pick(['vec4', 'float', 'mat3'])} ${table}[4];`);
        const type = /** @type {string} */ (this.lines.at(-1)).split(' ')[1];
        this.scopes[0].push({ name: table, type: `${type}[4]` });
        for (const sampler of ['sampler2D', 'samplerCube', 'sampler1D', 'sampler3D',
            'sampler2DShadow', ...this.number >= 130 ? ['isampler2D', 'sampler2DArray'] : []])
        {
            if (this.random(4) === 0)
            {
                const name = this.name('u');
                this.global(`uniform ${sampler} ${name};`, { name, type: sampler });
            }
        }
        if (this.number >= 140 && this.random(2))
        {
            const names = [this.name('b'), this.name('b'), this.name('b')];
            const kinds = [this.pick(FLOATS), this.pick(['mat3', 'mat4', 'mat2']), 'vec3[3]'];
            this.lines.push(`layout(${this.pick(['std140', 'std140, row_major', 'shared'])})`
                + ` uniform ${this.vertex ? 'V' : 'F'}Block { ${kinds[0]} ${names[0]};`
                + ` ${kinds[1]} ${names[1]}; vec3 ${names[2]}[3]; };`);
            names.forEach((name, k)=>this.scopes[0].push({ name, type: kinds[k] }));
        }
        const count = this.random(3);
        for (let k = 0; k < count; k++)
        {
            const name = this.name('g');
            const kind = this.pick(this.types);
            const given = this.random(2) ? ` = ${this.made(kind, 0)}` : '';
            this.global(`${kind} ${name}${given};`, { name, type: kind, writes: true });
        }
    }

    define(){
        const name = this.name('h');
        const returns = this.pick([...this.types, 'void', ...this.structs.map(one=>one.name)]);
        const params = Array.from({ length: this.random(4) }, ()=>({ type: this.pick([
            ...this.types, ...this.structs.map(one=>one.name)]),
        way: this.pick(['in', 'in', 'out', 'inout']), name: this.name('p') }));
        this.lines.push(`${returns} ${name}(${params.map(one=>`${one.way} ${one.type} ${one.name}`)
            .join(', ')})`, '{');
        this.scopes.push(params.map(one=>({ name: one.name, type: one.type, writes: true })));
        this.statements(1 + this.random(4), '    ', 2, returns, false);
        if (returns !== 'void')
        {
            this.lines.push(`    return ${this.value(returns, 2)};`);
        }
        this.scopes.pop();
        this.lines.push('}');
        this.functions.push({ name, params, returns });
    }
}

/**
 * A vertex and a fragment shader that compile and link.
 *
 * @param {number} seed @returns {{ version: string, vertex: string, fragment: string }}
 */
export function randomProgram(seed){
    const random = randomOf(seed);
    const version = VERSIONS[random(VERSIONS.length)];
    const modern = Number(version.slice(0, 3)) >= 130;
    const vertex = new Shader(random, version, true);
    const fragment = new Shader(random, version, false);
    const shared = [{ type: 'mat4', name: 'mvp' }, { type: 'vec4', name: 'tint' }];
    const varyings = Array.from({ length: 1 + random(4) }, (_, k)=>({ name: `y${k}`,
        type: ['float', 'vec2', 'vec3', 'vec4', 'mat3', 'vec2[2]'][random(6)],
        flat: modern && random(4) === 0 }));
    const declared = (/** @type {string} */ word)=>varyings.map(one=>{
        const [, type, dims] = /** @type {RegExpExecArray} */ (/^(\w+)(.*)$/.exec(one.type));
        return `${one.flat ? 'flat ' : ''}${word} ${type} ${one.name}${dims};`;
    });
    const fields = (/** @type {boolean} */ writes)=>varyings.map(({ name, type })=>({ name, type,
        writes }));

    vertex.declare(shared);
    vertex.global(`${modern ? 'in' : 'attribute'} vec4 position;`, { name: 'position',
        type: 'vec4' });
    vertex.global(`${modern ? 'in' : 'attribute'} vec2 corner;`, { name: 'corner', type: 'vec2' });
    vertex.lines.push(...declared(modern ? 'out' : 'varying'));
    vertex.scopes[0].push(...fields(true));
    fragment.declare(shared);
    fragment.lines.push(...declared(modern ? 'in' : 'varying'));
    fragment.scopes[0].push(...fields(false));
    const colour = modern ? 'colour' : 'gl_FragColor';
    if (modern)
    {
        fragment.lines.push('out vec4 colour;');
    }
    for (const one of [vertex, fragment])
    {
        const functions = random(4);
        for (let k = 0; k < functions; k++)
        {
            one.define();
        }
        one.lines.push('void main()', '{');
        one.scopes.push([]);
        one.statements(2 + random(6), '    ', 3, 'void', false);
    }
    for (const { name, type } of fields(true))
    {
        vertex.lines.push(`    ${name} = ${vertex.value(type, type.includes('[') ? 0 : 2)};`);
    }
    vertex.lines.push(`    gl_Position = mvp * position + ${vertex.value('vec4', 2)};`, '}', '');
    fragment.lines.push(`    ${colour} = tint * ${fragment.value('vec4', 3)};`, '}', '');
    return { version, vertex: vertex.lines.join('\n'), fragment: fragment.lines.join('\n') };
}

/**
 * A shader with a word or two of it gone, doubled, moved or made another's.
 *
 * @param {string} source @param {readonly string[]} words @param {(n: number) => number} random
 */
export function spoilt(source, words, random){
    const parts = source.split(/(\b|(?=[^\w\s]))/);
    for (let k = random(3); k >= 0; k--)
    {
        const at = random(parts.length);
        const other = random(parts.length);
        switch (random(5))
        {
            case 0:
                parts.splice(at, 1);
                break;
            case 1:
                parts.splice(at, 0, ` ${words[random(words.length)]} `);
                break;
            case 2:
                parts[at] = words[random(words.length)];
                break;
            case 3:
                [parts[at], parts[other]] = [parts[other], parts[at]];
                break;
            default:
                parts.splice(at, 0, ...parts.slice(at, at + random(12)));
        }
    }
    return parts.join('');
}

/**
 * A program of every stage its seed has between the vertex and the fragment one, their values
 * passed from each to the next; in some a name, a type or a layout is not as the next has it.
 *
 * @param {number} seed
 * @returns {{ stage: 'vertex' | 'tessControl' | 'tessEvaluation' | 'geometry' | 'fragment',
 *     sources: string[] }[]}
 */
export function randomStages(seed){
    const random = randomOf(seed);
    const pick = (/** @type {readonly string[]} */ all)=>all[random(all.length)];
    const kind = random(5);
    const [control, evaluation, geometry] = [kind < 3 && random(3) > 0, kind < 3, kind > 1];
    const types = ['float', 'vec2', 'vec3', 'vec4', 'ivec2', 'mat2', 'float[2]'];
    const passed = Array.from({ length: 1 + random(3) }, (_, k)=>({ name: `p${k}`,
        type: pick(types), block: random(3) === 0 }));
    const wrong = random(3) ? -1 : random(8);
    const head = `#version ${pick(['400', '410', '430', '450'])} compatibility\n`;
    let stages = 0;
    /**
     * One side of a stage: its variables, a block for some.
     * @param {string} way @param {string} each  `[]` where it has one a vertex
     * @param {string} prefix
     */
    const side = (way, each, prefix)=>{
        const spoils = stages++ === wrong;
        return passed.map(({ name, type, block }, k)=>{
            const own = spoils && k === 0;
            const [ty, called] = [own && random(2) ? pick(types) : type,
                own && random(2) ? `${name}x` : name];
            const [base, size = ''] = ty.split(/(?=\[)/);
            const flat = way === 'in' && !each && base === 'ivec2' || way === 'out'
                && base === 'ivec2' ? 'flat ' : '';
            return block ? `${way} B${called} { ${flat}${base} v${size}; } ${prefix}${name}${each};`
                : `${flat}${way} ${base} ${called}${each}${size};`;
        }).join('\n');
    };
    const read = (/** @type {string} */ prefix, each = '')=>passed.map(({ name, block })=>
        (block ? `${prefix}${name}${each}.v;` : `${name}${each};`)).filter(()=>random(6)).join(' ');
    const main = (/** @type {string} */ body)=>`void main() { ${body} }`;
    const sources = (/** @type {string[]} */ ...parts)=>[head + parts.join('\n')];
    const missing = (/** @type {string} */ text)=>(random(25) ? text : '');
    /** @type {ReturnType<typeof randomStages>} */
    const all = [{ stage: 'vertex', sources: sources(side('out', '', 'o'),
        main('gl_Position = gl_Vertex;')) }];
    const patch = control && random(2) === 0;
    if (control)
    {
        all.push({ stage: 'tessControl', sources: sources(
            missing(`layout(vertices = ${1 + random(34)}) out;`), side('in', '[]', 'i'),
            // A name of both sides is its output's: the two are told apart by the block alone.
            patch ? 'patch out vec2 scale;' : '', passed.map(({ type }, k)=>
                `out ${type.split('[')[0]} q${k}[];`).join('\n'),
            main(`${read('i', '[0]')} gl_TessLevelOuter[0] = 1.0;`)) });
    }
    if (evaluation)
    {
        all.push({ stage: 'tessEvaluation', sources: sources(
            missing(`layout(${pick(['triangles', 'quads', 'isolines'])}) in;`),
            random(2) ? `layout(${pick(['cw', 'ccw'])}, ${pick(['equal_spacing',
                'fractional_odd_spacing', 'fractional_even_spacing'])}) in;` : '',
            random(4) ? '' : 'layout(point_mode) in;',
            patch || !random(9) ? `patch in ${random(6) ? 'vec2' : 'vec3'} scale;` : '',
            control ? passed.map(({ type }, k)=>`in ${type.split('[')[0]} q${k}[];`).join('\n')
                : side('in', '[]', 'i'),
            'out vec3 made;', main(`${control ? passed.map((_, k)=>`q${k}[1];`).join(' ')
                : read('i', '[1]')} ${patch ? 'scale;' : ''} made = gl_TessCoord;`)) });
    }
    if (geometry)
    {
        const inputs = evaluation ? 'in vec3 made[];' : side('in', '[]', 'i');
        all.push({ stage: 'geometry', sources: sources(
            missing(`layout(${pick(['points', 'lines', 'triangles', 'lines_adjacency',
                'triangles_adjacency'])}) in;`),
            random(3) ? '' : `layout(invocations = ${random(36)}) in;`,
            missing(`layout(${pick(['points', 'line_strip', 'triangle_strip'])}) out;`),
            missing(`layout(max_vertices = ${1 + random(9)}) out;`), inputs,
            `out vec3 ${random(9) ? 'shown' : 'other'};`,
            main(`${evaluation ? 'made[0];' : read('i', '[0]')} ${random(9) ? 'EmitVertex();'
                : 'EmitStreamVertex(1);'} EndPrimitive();`)) });
    }
    all.push({ stage: 'fragment', sources: sources(`in vec3 ${geometry ? 'shown' : 'made'};`,
        'out vec4 colour;', main(`colour = vec4(${geometry ? 'shown' : 'made'}, 1.0);`)) });
    return all;
}
