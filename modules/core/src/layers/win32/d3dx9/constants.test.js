/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import '../../../../scripts/guest-code/loaded.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createConstantTables, registerValues } from './constants.js';
import { COMPILED as SETTERS_LONG } from './constants-setters.x64.js';
import { COMPILED as SETTERS_32 } from './constants-setters.x86.js';
import { guestOver } from '../common/guest.fixture.js';
import { argBytesOf } from '../../../system/signature.js';

/**
 * A vertex shader's bytecode as a compiler writes it: the version token, then
 * the CTAB comment -- a matrix packed by column at c0, a colour at c4, an array
 * of two vectors at c5 with a default, a sampler at s0, unless told other
 * constants -- then the end token.
 *
 * @param {(string | number)[][]} [constants]   name, set, index, count, type record, default.
 * @param {[number, number, number, number, number, [string, number][]?][]} [types]  class, type,
 *     rows, columns, elements, members
 */
function shader(constants, types){
    /** @type {number[]} */
    const block = [];
    const strings = new Map();
    // A default of 1 is the block of eight floats after the names.
    const listed = constants ?? [['WorldViewProj', 2, 0, 4, 0, 0], ['Color', 2, 4, 1, 1, 0],
        ['Lights', 2, 5, 2, 2, 1], ['Diffuse', 3, 0, 1, 3, 0]];
    /** @type {NonNullable<typeof types>} */
    const records = types ?? [[3, 3, 4, 4, 1], [1, 3, 1, 4, 1], [1, 3, 1, 4, 2], [4, 12, 1, 1, 1]];
    // D3DXSHADER_CONSTANTTABLE, then the CONSTANTINFO, the TYPEINFO, the names and the
    // default; offsets from the block's start.
    const infos = 28;
    const typesAt = infos + listed.length * 20;
    // A structure's members, a name and a type each, after the types.
    const inside = records.flatMap(one=>one[5] ?? []);
    const insideAt = typesAt + records.length * 16;
    const names = insideAt + inside.length * 8;
    const text = [...new Set([...listed, ...inside].map(one=>String(one[0]))), 'test compiler',
        'vs_3_0'];
    let at = names;
    for (const name of text)
    {
        strings.set(name, at);
        at += name.length + 1;
    }
    at = (at + 3) & ~3;
    const defaults = at;
    const word = (/** @type {number} */ value)=>block.push(value >>> 0);
    word(28); word(strings.get('test compiler')); word(0xfffe0300); word(listed.length);
    word(infos); word(0); word(strings.get('vs_3_0'));
    for (const [name, set, index, count, type, fallback] of listed)
    {
        word(strings.get(name));
        word(Number(set) | Number(index) << 16);
        word(Number(count));
        word(typesAt + Number(type) * 16);
        word(fallback ? defaults : 0);
    }
    /** class, type, rows, columns, elements, members */
    let member = 0;
    for (const [cls, type, rows, columns, elements, members = []] of records)
    {
        word(cls | type << 16);
        word(rows | columns << 16);
        word(elements | members.length << 16);
        word(members.length > 0 ? insideAt + member * 8 : 0);
        member += members.length;
    }
    for (const [name, type] of inside)
    {
        word(strings.get(name));
        word(typesAt + type * 16);
    }
    const bytes = new Uint8Array(defaults + 32);
    const view = new DataView(bytes.buffer);
    block.forEach((value, i)=>view.setUint32(i * 4, value, true));
    for (const [name, offset] of strings)
    {
        bytes.set(new TextEncoder().encode(name), offset);
    }
    [1, 2, 3, 4, 5, 6, 7, 8].forEach((value, i)=>view.setFloat32(defaults + i * 4, value, true));
    const length = 1 + bytes.length / 4;
    const head = new Uint8Array(Uint32Array.of(0xfffe0300, 0xfffe | length << 16, 0x42415443)
        .buffer);
    const end = new Uint8Array(Uint32Array.of(0x0000ffff).buffer);
    return new Uint8Array([...head, ...bytes, ...end]);
}

/** @param {Uint8Array} [code] @param {{ drive?: boolean, pointerSize?: 4 | 8 }} [options] */
function machine(code = shader(), options = {}){
    const memory = new Uint8Array(0x10000);
    const view = new DataView(memory.buffer);
    let free = 0x4000;
    /** @type {any[]} */
    const published = [];
    /** @type {{ slot: number, args: number[], data: number[] }[]} */
    const calls = [];
    // A device whose vtable's slot n holds n, so a call names its method.
    const DEVICE = 0x100;
    view.setUint32(DEVICE, 0x200, true);
    const pointer = options.pointerSize ?? 4;
    for (let slot = 0; slot < 120; slot++)
    {
        view.setUint32(0x200 + slot * pointer, slot, true);
    }
    const tables = createConstantTables({
        guest: guestOver(memory, options.pointerSize),
        heap: { allocate: bytes=>{
            const at = free;
            free += bytes + 15 & ~15;
            return at;
        }, free: ()=>{} },
        vtables: { publish: object=>{
            published.push(object);
            return 0x300;
        } },
        callGuest: call=>{
            record(call);
            return Promise.resolve(0);
        },
        // The bridge's steps, run at once as the bridge runs them in the slice.
        ...options.drive ? { drive: (/** @type {any} */ steps)=>{
            let next = steps.next();
            while (!next.done)
            {
                record(next.value);
                next = steps.next(0);
            }
            return next.value;
        } } : {},
    });
    /** @param {{ entry: number, args: number[] }} call */
    function record({ entry, args }){
        const [, , data, count] = args;
        const integer = entry === 96 || entry === 98 || entry === 111 || entry === 113;
        calls.push({ slot: entry, args, data: Array.from({ length: count * 4 }, (_, i)=>
            (integer ? view.getInt32(data + i * 4, true)
                : view.getFloat32(data + i * 4, true))) });
    }
    memory.set(code, 0x1000);
    /** @param {string} text */
    const put = (text, at = 0x3000)=>{
        memory.set([...new TextEncoder().encode(text), 0], at);
        return at;
    };
    return { memory, view, tables, published, calls, DEVICE, put, record };
}

test('a shader\'s constants come out of its CTAB comment, by name and by register', ()=>{
    const m = machine();
    assert.equal(argBytesOf(m.tables.D3DXGetShaderConstantTable), 8);
    assert.equal(m.tables.D3DXGetShaderConstantTable.handler([0x1000, 0x50]), 0);
    assert.equal(m.view.getUint32(0x50, true), 0x300, 'the interface pointer');
    const [table] = m.published;
    const methods = table.interfaceFor('{AB3C758F-093E-4356-B762-4DB18F1B3A01}').methods;
    /** @param {string} name @param {number[]} args */
    const call = (name, ...args)=>methods.find((/** @type {any} */ one)=>one.name === name)
        .invoke(table, args);

    assert.equal(call('GetDesc', 0x60), 0);
    assert.deepEqual([4, 8].map(at=>m.view.getUint32(0x60 + at, true)), [0xfffe0300, 4]);
    const creator = m.view.getUint32(0x60, true);
    assert.equal(new TextDecoder().decode(m.memory.subarray(creator, creator + 13)),
        'test compiler');

    const color = call('GetConstantByName', 0, m.put('Color'));
    assert.notEqual(color, 0);
    assert.equal(call('GetConstant', 0, 1), color, 'the second constant is that one');
    assert.equal(call('GetConstantDesc', color, 0x80, 0x70), 0);
    const desc = Array.from({ length: 12 }, (_, i)=>m.view.getUint32(0x80 + i * 4, true));
    assert.deepEqual(desc.slice(1, 11), [2, 4, 1, 1, 3, 1, 4, 1, 0, 16],
        'FLOAT4 c4, one register, a vector of four floats, sixteen bytes');
    assert.equal(new TextDecoder().decode(m.memory.subarray(desc[0], desc[0] + 5)), 'Color');
    assert.equal(m.view.getUint32(0x70, true), 1);

    assert.equal(call('GetSamplerIndex', call('GetConstantByName', 0, m.put('Diffuse'))), 0);
    assert.equal(call('GetSamplerIndex', color), 0xffffffff, 'not a sampler');
    assert.equal(call('GetConstantByName', 0, m.put('Missing')), 0);
    const second = call('GetConstantElement', call('GetConstantByName', 0, m.put('Lights')), 1);
    call('GetConstantDesc', second, 0x80, 0);
    assert.deepEqual([2, 3, 8].map(i=>m.view.getUint32(0x80 + i * 4, true)), [6, 1, 1],
        'the second light is c6');
    assert.equal(call('GetConstantDesc', m.put('Lights[1]'), 0x80, 0), 0, 'a name is a handle too');
    assert.equal(m.view.getUint32(0x88, true), 6);
});

test('the setters lay the values over the registers the table names, through the device', async()=>{
    const m = machine();
    m.tables.D3DXGetShaderConstantTable.handler([0x1000, 0x50]);
    const [table] = m.published;
    const methods = table.interfaceFor('{AB3C758F-093E-4356-B762-4DB18F1B3A01}').methods;
    /** @param {string} name @param {number[]} args */
    const call = (name, ...args)=>methods.find((/** @type {any} */ one)=>one.name === name)
        .invoke(table, args);
    const matrix = Array.from({ length: 16 }, (_, i)=>i + 1);
    new Float32Array(m.memory.buffer, 0x2000, 16).set(matrix);

    // Packed by column: each register is a column of the matrix.
    assert.equal(await call('SetMatrix', m.DEVICE, m.put('WorldViewProj'), 0x2000), 0);
    assert.deepEqual(m.calls[0].slot, 94, 'SetVertexShaderConstantF');
    assert.deepEqual(m.calls[0].args.slice(0, 2), [m.DEVICE, 0]);
    assert.deepEqual(m.calls[0].args[3], 4);
    assert.deepEqual(m.calls[0].data, [1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15, 4, 8, 12, 16]);
    await call('SetMatrixTranspose', m.DEVICE, m.put('WorldViewProj'), 0x2000);
    assert.deepEqual(m.calls[1].data, matrix, 'and transposed first, the rows');

    await call('SetVector', m.DEVICE, m.put('Color'), 0x2000);
    assert.deepEqual([m.calls[2].args[1], m.calls[2].data], [4, [1, 2, 3, 4]]);
    await call('SetVectorArray', m.DEVICE, m.put('Lights'), 0x2000, 2);
    assert.deepEqual([m.calls[3].args[1], m.calls[3].args[3], m.calls[3].data],
        [5, 2, [1, 2, 3, 4, 5, 6, 7, 8]]);
    assert.equal(await call('SetFloat', m.DEVICE, m.put('Color'), 0x3f000000), 0);
    assert.equal(m.calls.length, 4, 'one number is no vector: it is left as it was');
    await call('SetDefaults', m.DEVICE);
    assert.deepEqual([m.calls[4].args[1], m.calls[4].data], [5, [1, 2, 3, 4, 5, 6, 7, 8]]);
    assert.equal(call('SetFloat', m.DEVICE, m.put('Missing'), 0) >>> 0, 0x8876086c);
});

test('values take the shape of the constant: scalars, vectors, matrices by row and by column', ()=>{
    const base = { name: '', nameAt: 0, set: 2, index: 0, type: 3, members: [], defaultAt: 0 };
    assert.deepEqual(registerValues({ ...base, cls: 0, rows: 1, columns: 1, elements: 3,
        count: 3 }, [7, 8, 9]).registers, [7, 0, 0, 0, 8, 0, 0, 0, 9, 0, 0, 0]);
    assert.deepEqual(registerValues({ ...base, cls: 2, rows: 2, columns: 3, elements: 1,
        count: 2 }, [1, 2, 3, 4, 5, 6]).registers, [1, 2, 3, 0, 4, 5, 6, 0]);
    assert.deepEqual(registerValues({ ...base, cls: 3, rows: 2, columns: 3, elements: 1,
        count: 3 }, [1, 2, 3, 4, 5, 6]).registers, [1, 4, 0, 0, 2, 5, 0, 0, 3, 6, 0, 0]);
    assert.equal(registerValues({ ...base, cls: 1, rows: 1, columns: 4, elements: 2,
        count: 2 }, [1, 2, 3, 4]).count, 1, 'only the registers the values fill');
    // A boolean register holds one number: a matrix takes one each, in its class's order.
    const bools = (/** @type {number} */ cls, /** @type {number} */ count)=>registerValues({
        ...base, set: 0, cls, rows: 2, columns: 3, elements: 1, count }, [1, 2, 3, 4, 5, 6])
        .registers.filter((_, i)=>i % 4 === 0);
    assert.deepEqual(bools(2, 6), [1, 2, 3, 4, 5, 6]);
    assert.deepEqual(bools(3, 6), [1, 4, 2, 5, 3, 6]);
    assert.deepEqual(bools(2, 4), [1, 2, 3, 4]);
});

test('a name in two register sets is set in both, as a model 3 loop count needs it', async()=>{
    // fxc puts `int limit` that a loop counts by in c0, for arithmetic, and in i0, for rep.
    const m = machine(shader([['limit', 2, 0, 1, 0, 0], ['limit', 1, 0, 1, 0, 0]],
        [[0, 2, 1, 1, 1]]));
    m.tables.D3DXGetShaderConstantTable.handler([0x1000, 0x50]);
    const [table] = m.published;
    const methods = table.interfaceFor('{AB3C758F-093E-4356-B762-4DB18F1B3A01}').methods;
    const setInt = methods.find((/** @type {any} */ one)=>one.name === 'SetInt');
    assert.equal(await setInt.invoke(table, [m.DEVICE, m.put('limit'), 7]), 0);
    assert.deepEqual(m.calls.map(c=>[c.slot, c.args[1], c.data[0]]), [[94, 0, 7], [96, 0, 7]],
        'SetVertexShaderConstantF and SetVertexShaderConstantI');
});

test('the gate: a setter driven in the slice makes the calls and answers promises make',
    async()=>{
    // Seeded random setters, down both paths: the device must be told the same.
        let seed = 1234567;
        const random = ()=>{
            seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
            return seed / 2 ** 32;
        };
        const plan = Array.from({ length: 60 }, ()=>({
            method: ['SetMatrix', 'SetMatrixTranspose', 'SetVector', 'SetFloat', 'SetDefaults',
                'SetVectorArray'][Math.floor(random() * 6)],
            name: ['WorldViewProj', 'Color', 'Lights', 'Missing'][Math.floor(random() * 4)],
            values: Array.from({ length: 16 }, ()=>Math.round(random() * 2000 - 1000) / 8),
        }));
        /** @param {boolean} drive */
        const run = async drive=>{
            const m = machine(shader(), { drive });
            m.tables.D3DXGetShaderConstantTable.handler([0x1000, 0x50]);
            const [table] = m.published;
            const methods = table.interfaceFor('{AB3C758F-093E-4356-B762-4DB18F1B3A01}').methods;
            const answers = [];
            for (const step of plan)
            {
                new Float32Array(m.memory.buffer, 0x2000, 16).set(step.values);
                const method = methods.find((/** @type {any} */ one)=>one.name === step.method);
                const bits = new Uint32Array(Float32Array.of(step.values[0]).buffer)[0];
                const named = m.put(step.name);
                const args = step.method === 'SetDefaults' ? [m.DEVICE]
                    : step.method === 'SetFloat' ? [m.DEVICE, named, bits]
                        : step.method === 'SetVectorArray' ? [m.DEVICE, named, 0x2000, 2]
                            : [m.DEVICE, named, 0x2000];
                answers.push((await method.invoke(table, args)) >>> 0);
            }
            return { answers, calls: m.calls.map(c=>[c.slot, c.args[1], c.args[3], c.data]) };
        };
        const driven = await run(true);
        const promised = await run(false);
        assert.ok(driven.calls.length > 20, 'the plan reached the device');
        assert.deepEqual(driven, promised);
    });

test('the gate: the table\'s methods in the guest answer and call the device as the host\'s',
    async()=>{
    // A matrix by columns and one given three registers of four, by rows in an
    // array, a scalar, a vector array, a sampler, and a loop count with its twin.
        const constants = [['WorldViewProj', 2, 0, 4, 0, 0], ['Color', 2, 4, 1, 1, 0],
            ['Lights', 2, 5, 2, 2, 1], ['Diffuse', 3, 0, 1, 3, 0], ['Bones', 2, 7, 9, 4, 0],
            ['Scale', 2, 16, 1, 5, 0], ['Short', 2, 17, 3, 0, 0], ['limit', 2, 20, 1, 6, 1],
            ['limit', 1, 0, 1, 6, 0], ['Lamp', 2, 24, 2, 7, 0]];
        /** @type {Parameters<typeof shader>[1]} */
        const types = [[3, 3, 4, 4, 1], [1, 3, 1, 4, 1], [1, 3, 1, 4, 2], [4, 12, 1, 1, 1],
            [2, 3, 3, 4, 3], [0, 3, 1, 1, 1], [0, 2, 1, 1, 1],
            // A structure of a vector and a scalar.
            [5, 0, 1, 5, 1, [['Colour', 1], ['Range', 5]]]];
        const names = ['WorldViewProj', 'Color', 'Lights', 'Diffuse', 'Bones', 'Scale', 'Short',
            'limit', 'Lights[1]', 'Lamp', 'Missing'];
        let seed = 7654321;
        const random = ()=>{
            seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
            return seed / 2 ** 32;
        };
        const plan = Array.from({ length: 600 }, ()=>({
            method: ['SetMatrix', 'SetMatrixTranspose', 'SetVector', 'SetFloat', 'GetConstantDesc',
                'GetConstantElement', 'SetDefaults', 'GetConstant'][Math.floor(random() * 8)],
            name: names[Math.floor(random() * names.length)],
            how: Math.floor(random() * 6),
            index: Math.floor(random() * 4),
            values: Array.from({ length: 16 }, ()=>Math.round(random() * 2000 - 1000) / 8),
        }));
        const sources = await import('./constants-setters.js');
        /** @param {boolean} guest */
        const run = async guest=>{
            const m = machine(shader(constants, types), { drive: true });
            m.tables.D3DXGetShaderConstantTable.handler([0x1000, 0x50]);
            const [table] = m.published;
            m.view.setUint32(0x304, table.guestState(), true);
            const methods = table.interfaceFor('{AB3C758F-093E-4356-B762-4DB18F1B3A01}').methods;
            const method = (/** @type {string} */ name)=>methods.find((/** @type {any} */ one)=>
                one.name === name);
            const answers = [];
            let handed = 0;
            for (const step of plan)
            {
                new Float32Array(m.memory.buffer, 0x2000, 16).set(step.values);
                const named = m.put(step.name);
                // A handle the host handed out, an element's, a name, or none.
                const handle = step.how < 2 ? method('GetConstantByName').invoke(table, [0, named])
                    : step.how === 2 ? method('GetConstantElement').invoke(table,
                        [method('GetConstantByName').invoke(table, [0, named]), step.index])
                        : step.how === 3 ? 0 : named;
                const bits = new Uint32Array(Float32Array.of(step.values[0]).buffer)[0];
                const args = step.method === 'SetDefaults' ? [step.how === 3 ? 0 : m.DEVICE]
                    : step.method === 'GetConstantDesc' ? [handle, 0x2800, 0x2840]
                        : /^GetConstant(Element)?$/.test(step.method) ? [handle, step.index]
                            : step.method === 'SetFloat' ? [m.DEVICE, handle, bits]
                                : [m.DEVICE, handle, 0x2000];
                m.memory.fill(0, 0x2800, 0x2850);
                const host = ()=>{
                    handed++;
                    return method(step.method).invoke(table, args);
                };
                const answer = guest ? /** @type {any} */ (sources)[step.method]({
                    u32: (/** @type {number} */ at)=>m.view.getUint32(at, true),
                    setU32: (/** @type {number} */ at, /** @type {number} */ value)=>
                        m.view.setUint32(at, value >>> 0, true),
                    callStd: (/** @type {number} */ entry, /** @type {number[]} */ ...rest)=>{
                        m.record({ entry, args: rest });
                        return 0;
                    },
                    host,
                    pointerBytes: 4,
                }, 0x300, ...args) : host();
                let said = (await answer) >>> 0;
                if (/^GetConstant(Element)?$/.test(step.method) && said !== 0)
                {
                    // Where a handle is differs as the host's setters take blocks
                    // off the heap; what it names is what is compared.
                    method('GetConstantDesc').invoke(table, [said, 0x2800, 0]);
                    said = 1;
                }
                answers.push([said, [...m.memory.subarray(0x2800, 0x2850)]]);
            }
            return { answers, calls: m.calls.map(c=>[c.slot, c.args[1], c.args[3], c.data]),
                handed };
        };
        const guest = await run(true);
        const host = await run(false);
        assert.ok(host.calls.length > 100, 'the plan reached the device');
        // Names, twins, samplers and shapes a setter does not take go to the host.
        assert.ok(plan.length - guest.handed > 40,
            `the guest answered its own: ${plan.length - guest.handed}`);
        assert.deepEqual({ ...guest, handed: 0 }, { ...host, handed: 0 });
    });

test('a 64-bit process gets its table, the table\'s description and a constant\'s in quadword'
    + ' pointers, and the device\'s methods from quadword slots', async()=>{
    // D3DXCONSTANTTABLE_DESC: LPCSTR Creator at 0, Version at 8, Constants at 12.
    // D3DXCONSTANT_DESC: LPCSTR Name at 0, ten counts from 8, LPCVOID DefaultValue at 48.
    const m = machine(shader(), { pointerSize: 8 });
    m.memory.fill(0xcc, 0x50, 0x100);
    assert.equal(m.tables.D3DXGetShaderConstantTable.handler([0x1000, 0x50]), 0);
    assert.deepEqual([m.view.getUint32(0x50, true), m.view.getUint32(0x54, true)], [0x300, 0],
        'the interface pointer, whole');
    assert.equal(m.view.getUint32(0x58, true), 0xcccccccc, 'and nothing after it');
    const [table] = m.published;
    const methods = table.interfaceFor('{AB3C758F-093E-4356-B762-4DB18F1B3A01}').methods;
    /** @param {string} name @param {number[]} args */
    const call = (name, ...args)=>methods.find((/** @type {any} */ one)=>one.name === name)
        .invoke(table, args);

    assert.equal(call('GetDesc', 0x60), 0);
    const creator = m.view.getUint32(0x60, true);
    assert.equal(new TextDecoder().decode(m.memory.subarray(creator, creator + 13)),
        'test compiler');
    assert.deepEqual([4, 8, 12, 16].map(at=>m.view.getUint32(0x60 + at, true)),
        [0, 0xfffe0300, 4, 0xcccccccc]);

    const lights = call('GetConstantByName', 0, m.put('Lights'));
    assert.equal(call('GetConstantDesc', lights, 0x80, 0x70), 0);
    const desc = Array.from({ length: 15 }, (_, i)=>m.view.getUint32(0x80 + i * 4, true));
    assert.equal(new TextDecoder().decode(m.memory.subarray(desc[0], desc[0] + 6)), 'Lights');
    assert.deepEqual(desc.slice(1, 12), [0, 2, 5, 2, 1, 3, 1, 4, 2, 0, 32],
        'the name\'s high half, then FLOAT4 c5, two registers, two vectors, 32 bytes');
    assert.notEqual(desc[12], 0, 'the default value');
    assert.deepEqual(desc.slice(13), [0, 0xcccccccc], 'its high half, and no byte past 56');

    new Float32Array(m.memory.buffer, 0x2000, 16).set(Array.from({ length: 16 }, (_, i)=>i));
    new DataView(m.memory.buffer).setBigUint64(0x2100, 0x2000n, true);
    new DataView(m.memory.buffer).setBigUint64(0x2108, 0x2000n, true);
    assert.equal(await call('SetMatrixPointerArray', m.DEVICE, m.put('WorldViewProj'), 0x2100,
        1), 0);
    assert.equal(m.calls[0].slot, 94, 'SetVertexShaderConstantF, read from the quadword slot');
});

test('a 64-bit process takes the setters\' x86-64 through their guest slot, every one the'
    + ' i386 has', ()=>{
    const m = machine(shader(), { pointerSize: 8 });
    assert.equal(m.tables.D3DXGetShaderConstantTable.handler([0x1000, 0x50]), 0);
    const [table] = m.published;
    const methods = /** @type {any[]} */ (table.interfaceFor(
        '{AB3C758F-093E-4356-B762-4DB18F1B3A01}').methods);
    const named = (/** @type {string} */ name)=>methods.find(method=>method.name === name);
    assert.deepEqual(Object.keys(SETTERS_LONG).sort(), Object.keys(SETTERS_32).sort());
    // What SetMatrix and its transpose call is no method of the table's.
    for (const name of Object.keys(SETTERS_LONG).filter(one=>one !== 'LayRegisters'))
    {
        const { guest } = named(name);
        assert.equal(guest?.wide, true, `${name}: built for the process's width`);
        const at = guest({ trap: 0x7000 });
        const { code, host } = /** @type {Record<string, any>} */ (SETTERS_LONG)[name];
        assert.deepEqual([...m.memory.subarray(at, at + host - 1)], [...code.subarray(0, host - 1)],
            `${name}: its x86-64`);
    }
});

test('a shader with no table is refused, and what is no shader has none', ()=>{
    const answers = (/** @type {number[]} */ words)=>{
        const m = machine(new Uint8Array(new Uint32Array(words).buffer));
        m.view.setUint32(0x50, 0xdeadbeef, true);
        const answer = m.tables.D3DXGetShaderConstantTableEx.handler([0x1000, 0x20000, 0x50]);
        return [answer, m.view.getUint32(0x50, true)];
    };
    assert.deepEqual(answers([0xfffe0200, 0x0000ffff]), [0x88760b59, 0]);
    assert.deepEqual(answers([0xfffe0300, 0x0005fffe, 0x42415443, 28, 0xa9, 0xfffe0300, 0,
        0x0000ffff]), [0x88760b59, 0], 'a table cut short of its header');
    for (const version of [0, 0xeeee0100, 0x46580000, 0x54580000])
    {
        assert.deepEqual(answers([version, 0x0000ffff]), [0, 0]);
    }
    const m = machine(shader());
    assert.equal(m.tables.D3DXGetShaderConstantTableEx.handler([0x1000, 0, 0x50]), 0);
    assert.equal(m.published.length, 1);
    assert.equal(m.tables.D3DXGetShaderConstantTableEx.handler([0, 0, 0x50]), 0x8876086c);
    assert.equal(m.view.getUint32(0x50, true), 0);
});
