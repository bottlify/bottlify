/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { freshSpace } from '../../cache/testing.fixture.js';
import { createD3dxFunctions } from './functions.js';
import { parseShader } from '../../graphics/d3d9/shader.js';
import { translateShader } from '../../graphics/d3d9/wgsl.js';
import { testCache } from '../../cache/testing.fixture.js';
import { compileName } from './compile-cache.js';
import { guestOver, heapGuest, heapOver, readIntoPieces } from '../common/guest.fixture.js';
import { withFile as volumeFile } from '../kernel32/vfs.js';
import { argBytesOf } from '../../../system/signature.js';

const E_FAIL = 0x80004005;
const D3DERR_INVALIDCALL = 0x8876086c;

const OPEN = 0x1111;
const CLOSE = 0x2222;

/**
 * A guest with a heap, a place for COM objects, and an include that serves some
 * files; the files and RT_RCDATA resources the host reads are `disk`'s.
 *
 * @param {Record<string, string>} [files]
 * @param {Record<string, string>} [disk]  By path, and resources by `module:name`.
 * @param {import('../../cache/module.js').CacheSpace} [compiles]  Where compiles are kept: a space of its own if absent.
 * @param {import('./functions.js').D3dxHost['withFile']} [withFile]  How a file is read,
 *     when not `disk`'s.
 */
function guest(files = {}, disk = {}, compiles = freshSpace('d3dx-compiles'), withFile = undefined){
    const memory = new Uint8Array(0x100000);
    const view = new DataView(memory.buffer);
    let free = 0x20000;
    /** @type {any[]} */
    const published = [];
    const INCLUDE = 0x400;
    view.setUint32(INCLUDE, 0x410, true);
    view.setUint32(0x410, OPEN, true);
    view.setUint32(0x414, CLOSE, true);
    /** @type {string[]} */
    const opened = [];
    const port = guestOver(memory);
    const fns = /** @type {any} */ (createD3dxFunctions({ images: freshSpace('d3dx-images'),
        guest: port,
        compiles,
        withFile: withFile ?? (async(path, use)=>{
            opened.push(`disk:${path}`);
            return path in disk ? use(Uint8Array.from(disk[path], c=>c.charCodeAt(0))) : null;
        }),
        resource: (module, name, type)=>name === 9 ? { address: 0xfffe, size: ASSEMBLY.length }
            : (type === 10 && `${module}:${name}` in disk
                ? Uint8Array.from(disk[`${module}:${name}`], c=>c.charCodeAt(0)) : null),
        heap: { allocate: bytes=>{
            const at = free;
            free += bytes + 15 & ~15;
            return at;
        }, free: ()=>{} },
        vtables: { publish: object=>{
            published.push(object);
            return 0x300 + published.length * 16;
        } },
        callGuest: ({ entry, args })=>{
            if (entry === OPEN)
            {
                // Open(this, type, name, parentData, ppData, pBytes)
                const [, , name, , data, bytes] = args;
                let text = '';
                for (let at = name; memory[at] !== 0; at++)
                {
                    text += String.fromCharCode(memory[at]);
                }
                opened.push(text);
                const content = /** @type {Record<string, string>} */ (files)[text];
                if (content === undefined)
                {
                    return Promise.resolve(0x80004005);
                }
                const where = free;
                free += content.length + 16 & ~15;
                memory.set([...content].map(c=>c.charCodeAt(0)), where);
                view.setUint32(data, where, true);
                view.setUint32(bytes, content.length, true);
            }
            return Promise.resolve(0);
        },
    }));
    /** @param {string} text */
    const put = text=>{
        const at = free;
        memory.set([...text].map(c=>c.charCodeAt(0)), at);
        memory[at + text.length] = 0;
        free += text.length + 16 & ~15;
        return at;
    };
    /** @param {number} pointer The out parameter's contents, as the buffer object. */
    const buffer = pointer=>{
        const at = view.getUint32(pointer, true);
        return at === 0 ? null : published[(at - 0x300) / 16 - 1];
    };
    /** @param {number} pointer */
    const text = pointer=>{
        const object = buffer(pointer);
        return object === null ? null : String.fromCharCode(
            ...memory.subarray(object.state.data, object.state.data + object.state.size - 1));
    };
    /**
     * @param {string} source @param {string | null} entry @param {string} profile
     * @param {{ defines?: [string, string][], include?: boolean, flags?: number }} [options]
     */
    const compile = async(source, entry, profile, options = {})=>{
        const code = put(source);
        const out = 0x800;
        view.setUint32(out, 0xdead, true);
        view.setUint32(out + 4, 0xdead, true);
        view.setUint32(out + 8, 0xdead, true);
        let macros = 0;
        if (options.defines)
        {
            macros = free;
            free += 8 * (options.defines.length + 1);
            let at = macros;
            for (const [name, value] of options.defines)
            {
                view.setUint32(at, put(name), true);
                view.setUint32(at + 4, put(value), true);
                at += 8;
            }
        }
        const answer = await fns.D3DXCompileShader.handler([code, source.length, macros,
            options.include ? INCLUDE : 0, entry === null ? 0 : put(entry), put(profile),
            options.flags ?? 0, out, out + 4, out + 8]);
        return { answer: answer >>> 0, shader: out, errors: out + 4, table: out + 8 };
    };
    return { compile, buffer, text, put, memory, view, published, opened, fns, port };
}

/** The bytecode in a buffer object. @param {any} object @param {Uint8Array} memory */
function words(object, memory){
    const { data, size } = object.state;
    return new Uint32Array(memory.slice(data, data + size).buffer);
}

const PIXEL = `
sampler2D Diffuse : register(s0);
float4 Tint = float4(1, 0.5, 0.25, 1);
float4 main(float2 uv : TEXCOORD0) : COLOR0
{
    return tex2D(Diffuse, uv) * Tint;
}`;

test('a pixel shader compiles to bytecode the translator takes, with its constant table', async()=>{
    const g = guest();
    const result = await g.compile(PIXEL, 'main', 'ps_2_0');
    assert.equal(result.answer, 0);
    const shader = g.buffer(result.shader);
    const tokens = words(shader, g.memory);
    assert.equal(tokens[0], 0xffff0200);
    const parsed = parseShader(tokens);
    assert.equal(parsed.error, null);
    assert.equal(translateShader(parsed).error, null);
    assert.equal(g.view.getUint32(result.errors, true), 0, 'no warnings, no error buffer');
    assert.notEqual(g.view.getUint32(result.table, true), 0, 'a constant table');
});

test('the constant table the compile hands out is the one in the bytecode', async()=>{
    const g = guest();
    const result = await g.compile(PIXEL, 'main', 'ps_2_0');
    const table = g.buffer(result.table);
    assert.ok(table, 'an object');
    const names = table.state.constants.map((/** @type {any} */ c)=>[c.name, c.set, c.index]);
    assert.deepEqual(names, [['Diffuse', 3, 0], ['Tint', 2, 0]]);
});

test('a source with an error answers E_FAIL with fxc\'s message and no shader', async()=>{
    const g = guest();
    const result = await g.compile('float4 main() : COLOR0\n{\n    return foo;\n}\n', 'main',
        'ps_2_0');
    assert.equal(result.answer, E_FAIL);
    assert.equal(g.view.getUint32(result.shader, true), 0);
    assert.equal(g.view.getUint32(result.table, true), 0);
    assert.equal(g.text(result.errors),
        'memory(3,12): error X3004: undeclared identifier \'foo\'\n');
});

test('a syntax error and a missing entry point are reported too', async()=>{
    const g = guest();
    let result = await g.compile('float4 main() : COLOR0 { return 1 }', 'main', 'ps_2_0');
    assert.equal(result.answer, E_FAIL);
    assert.match(/** @type {string} */ (g.text(result.errors)), /error X3000: syntax error/);
    result = await g.compile(PIXEL, 'missing', 'ps_2_0');
    assert.equal(result.answer, E_FAIL);
    assert.match(/** @type {string} */ (g.text(result.errors)), /error X3501: 'missing'/);
});

test('a null function name means main; a profile that is none is refused', async()=>{
    const g = guest();
    assert.equal((await g.compile(PIXEL, null, 'ps_2_0')).answer, 0);
    const result = await g.compile(PIXEL, 'main', 'ps_9_9');
    assert.equal(result.answer, E_FAIL);
    assert.match(/** @type {string} */ (g.text(result.errors)), /X3506: 'ps_9_9'/);
});

test('the program\'s macros are defined and its includes are read', async()=>{
    const g = guest({ 'lib.fxh': 'float4 Scale(float4 x){ return x * K; }' });
    const result = await g.compile('#include "lib.fxh"\nfloat4 main(float4 c : COLOR0) : COLOR0'
        + '{ return Scale(c); }', 'main', 'ps_2_0', { defines: [['K', '2.0']], include: true });
    assert.equal(result.answer, 0, String(g.text(result.errors)));
    assert.deepEqual(g.opened, ['lib.fxh']);
    const missing = await g.compile('#include "gone.fxh"\n', 'main', 'ps_2_0', { include: true });
    assert.equal(missing.answer, E_FAIL);
    assert.match(/** @type {string} */ (g.text(missing.errors)), /cannot open include file/);
});

test('an error in an included file names that file and its own line', async()=>{
    const g = guest({ 'bad.fxh': '\n\nfloat4 Bad(){ return nothing; }\n' });
    const result = await g.compile('#include "bad.fxh"\nfloat4 main() : COLOR0 { return Bad(); }',
        'main', 'ps_2_0', { include: true });
    assert.equal(result.answer, E_FAIL);
    assert.match(/** @type {string} */ (g.text(result.errors)),
        /^bad\.fxh\(3,\d+\): error X3004: undeclared identifier 'nothing'/);
});

test('invalid arguments are refused before anything is written', async()=>{
    const g = guest();
    const bad = await g.fns.D3DXCompileShader.handler([0, 0, 0, 0, 0, 0, 0, 0x800, 0, 0]);
    assert.equal(bad >>> 0, D3DERR_INVALIDCALL);
});

test('warnings come back in the error buffer of a compile that succeeded', async()=>{
    const g = guest();
    const result = await g.compile('float4 main(float4 c : COLOR0) : COLOR0'
        + '{ float3 t = c; return float4(t, 1); }', 'main', 'ps_2_0');
    assert.equal(result.answer, 0);
    assert.match(/** @type {string} */ (g.text(result.errors)), /warning X3206/);
});

test('every profile of the family compiles the same vertex shader', async()=>{
    const g = guest();
    const source = 'float4x4 M; float4 main(float4 p : POSITION) : POSITION { return mul(p, M); }';
    for (const profile of ['vs_1_1', 'vs_2_0', 'vs_2_a', 'vs_3_0'])
    {
        const result = await g.compile(source, 'main', profile);
        assert.equal(result.answer, 0, profile);
        const tokens = words(g.buffer(result.shader), g.memory);
        assert.equal(translateShader(parseShader(tokens)).error, null, profile);
    }
});

/** A guest for the assembler's exports: the same heap and buffers, its own tests below. */
const ASSEMBLY = `
ps_2_0
dcl t0.xy
dcl_2d s0
texld r0, t0, s0
mul r0, r0, c0
mov oC0, r0
`;

test('D3DXAssembleShader assembles to bytecode the translator takes', async()=>{
    const g = guest();
    const source = g.put(ASSEMBLY);
    const out = 0x800;
    const answer = await g.fns.D3DXAssembleShader.handler([source, ASSEMBLY.length, 0, 0, 0,
        out, out + 4]);
    assert.equal(answer, 0);
    const tokens = words(g.buffer(out), g.memory);
    assert.equal(tokens[0], 0xffff0200);
    assert.equal(tokens[tokens.length - 1], 0xffff);
    const parsed = parseShader(tokens);
    assert.equal(parsed.error, null);
    assert.equal(translateShader(parsed).error, null);
    assert.equal(g.view.getUint32(out + 4, true), 0, 'no error buffer');
});

test('D3DXAssembleShader reads the text up to a terminator the size takes in', async()=>{
    // 3DMark06 passes strlen + 1: the NUL is handed over with the text.
    const g = guest();
    const source = g.put(`${ASSEMBLY}\0`);
    const out = 0x800;
    const answer = await g.fns.D3DXAssembleShader.handler([source, ASSEMBLY.length + 1, 0, 0, 0,
        out, out + 4]);
    assert.equal(answer, 0);
    assert.equal(words(g.buffer(out), g.memory)[0], 0xffff0200);
});

test('D3DXAssembleShader expands the program\'s macros and names the bad line', async()=>{
    const g = guest();
    const text = '#define SRC c0\nps_2_0\nmov r0, REG\nbogus r0\nmov oC0, SRC\n';
    const source = g.put(text);
    const out = 0x800;
    const name = g.put('REG');
    const value = g.put('c3');
    const macros = 0x900;
    g.view.setUint32(macros, name, true);
    g.view.setUint32(macros + 4, value, true);
    g.view.setUint32(macros + 8, 0, true);
    const answer = await g.fns.D3DXAssembleShader.handler([source, text.length, macros, 0, 0,
        out, out + 4]);
    assert.equal(answer, E_FAIL);
    assert.equal(g.view.getUint32(out, true), 0, 'no shader');
    assert.match(/** @type {string} */ (g.text(out + 4)), /^memory\(4\): error: [^\n]*\n$/,
        'one error, on the bad line; the macros expanded');
});

test('D3DXAssembleShaderFromFile reads the file, its includes from beside it when the program'
    + ' gives no ID3DXInclude; a file not there answers D3DXERR_INVALIDDATA', async()=>{
    const g = guest({}, { 'shaders\\tint.psh': 'ps_2_0\n#include "body.inc"\n',
        'shaders\\body.inc': ASSEMBLY.replace('ps_2_0', '') });
    const out = 0x800;
    assert.equal(argBytesOf(g.fns.D3DXAssembleShaderFromFileA), 24);
    assert.equal(await g.fns.D3DXAssembleShaderFromFileA.handler([g.put('shaders\\tint.psh'), 0, 0,
        0, out, out + 4]), 0);
    assert.deepEqual(g.opened, ['disk:shaders\\tint.psh', 'disk:shaders\\body.inc']);
    const tokens = words(g.buffer(out), g.memory);
    assert.equal(tokens[0], 0xffff0200);
    const wide = 0xc00;
    [...'none.psh\0'].forEach((c, i)=>g.view.setUint16(wide + i * 2, c.charCodeAt(0), true));
    g.view.setUint32(out, 0xdead, true);
    assert.equal(await g.fns.D3DXAssembleShaderFromFileW.handler([wide, 0, 0, 0, out, out + 4]),
        0x88760b59);
    assert.equal(g.view.getUint32(out, true), 0, 'no shader');
    assert.equal(g.fns.D3DXAssembleShaderFromFileA.handler([0, 0, 0, 0, out, out + 4]),
        D3DERR_INVALIDCALL);
});

test('a shader source past a mebibyte is read into the program heap, or refused for no room',
    async()=>{
        // D3DX reads a source file into the process; an array of the file's
        // size beside the guest's memory was a copy of it.
        const source = `${ASSEMBLY}\n${`//${'x'.repeat(60000)}\n`.repeat(20)}`;
        const file = Uint8Array.from(source, c=>c.charCodeAt(0));
        const memory = new Uint8Array(4 << 20);
        const heap = heapOver(0x1000, memory.length);
        const volume = {
            stat: ()=>({ isDirectory: false, size: file.length }),
            open: ()=>({}),
            close(){},
            readInto: readIntoPieces(()=>file),
        };
        const g = guest({}, {}, undefined, (path, use)=>volumeFile(volume,
            { heap, guest: heapGuest(memory) }, path, use));
        let allocated = 0;
        const { allocate } = heap;
        heap.allocate = bytes=>(allocated = allocate(bytes));
        const out = 0x800;
        assert.equal(await g.fns.D3DXAssembleShaderFromFileA.handler([g.put('big.psh'), 0, 0, 0,
            out, out + 4]), 0);
        assert.equal(words(g.buffer(out), g.memory)[0], 0xffff0200);
        assert.ok(isDeepStrictEqual(memory.subarray(allocated, allocated + file.length),
            file), 'the source was read into a block of the heap');
        assert.equal(heap.live.size, 0, 'and let go once read');
        heap.allocate = ()=>0;
        assert.equal(await g.fns.D3DXAssembleShaderFromFileA.handler([g.put('big.psh'), 0, 0, 0,
            out, out + 4]), 0x8007000e, 'E_OUTOFMEMORY');
    });

test('the shader functions read a file or an RT_RCDATA resource as the in-memory form reads its'
    + ' data', async()=>{
    const g = guest({}, { 'p.hlsl': PIXEL, '4194304:7': ASSEMBLY });
    const out = 0x800;
    assert.equal(argBytesOf(g.fns.D3DXCompileShaderFromFileA), 36);
    assert.equal(argBytesOf(g.fns.D3DXCompileShaderFromResourceA), 40);
    assert.equal(argBytesOf(g.fns.D3DXPreprocessShaderFromFileA), 20);
    assert.equal(argBytesOf(g.fns.D3DXAssembleShaderFromResourceW), 28);
    assert.equal(await g.fns.D3DXCompileShaderFromFileA.handler([g.put('p.hlsl'), 0, 0,
        g.put('main'), g.put('ps_2_0'), 0, out, out + 4, out + 8]), 0);
    assert.equal(words(g.buffer(out), g.memory)[0], 0xffff0200);
    assert.notEqual(g.view.getUint32(out + 8, true), 0, 'a constant table');
    assert.equal(await g.fns.D3DXAssembleShaderFromResourceA.handler([0x400000, 7, 0, 0, 0, out,
        out + 4]), 0);
    assert.equal(await g.fns.D3DXPreprocessShaderFromFileA.handler([g.put('p.hlsl'), 0, 0, out,
        out + 4]), 0);
    assert.match(/** @type {string} */ (g.text(out)), /tex2D\(Diffuse, uv\) \* Tint/);
    assert.equal(await g.fns.D3DXCompileShaderFromResourceA.handler([0x400000, 8, 0, 0, 0,
        g.put('ps_2_0'), 0, out, out + 4, out + 8]), 0x88760b59, 'no such resource');
});

test('D3DXDisassembleShader lists what D3DXAssembleShader wrote, and refuses what is no shader',
    async()=>{
        const g = guest();
        const out = 0x800;
        await g.fns.D3DXAssembleShader.handler([g.put(ASSEMBLY), ASSEMBLY.length, 0, 0, 0, out,
            out + 4]);
        const object = g.buffer(out);
        const listing = 0xa00;
        assert.equal(g.fns.D3DXDisassembleShader.handler([object.state.data, 0, 0, listing]), 0);
        const text = /** @type {string} */ (g.text(listing));
        assert.match(text, /^\s+ps_2_0\n/);
        assert.match(text, /texld r0, t0, s0/);
        // What it lists assembles to the same tokens.
        const again = 0xb00;
        assert.equal(await g.fns.D3DXAssembleShader.handler([g.put(text), text.length - 1, 0, 0,
            0, again, again + 4]), 0);
        assert.deepEqual([...words(g.buffer(again), g.memory)],
            [...words(object, g.memory)]);
        g.memory.fill(0, 0x1f00, 0x2000);
        assert.equal(g.fns.D3DXDisassembleShader.handler([0x1f00, 0, 0, listing]) >>> 0,
            D3DERR_INVALIDCALL);
    });

test('a compile asked again answers as before, until a file it included changes', async()=>{
    /** @type {Record<string, string>} */
    const files = { 'k.h': '#define K 0.25' };
    const cache = await testCache();
    const g = guest(files, {}, cache.space('d3dx-compiles'));
    const source = '#include "k.h"\nfloat4 main() : COLOR { return K; }';
    const bytes = async()=>{
        const { answer, shader } = await g.compile(source, 'main', 'ps_2_0', { include: true });
        assert.equal(answer, 0);
        return words(g.buffer(shader), g.memory);
    };
    const first = await bytes();
    assert.deepEqual(await bytes(), first);
    assert.deepEqual(g.opened, ['k.h', 'k.h'], 'the include is asked for again and compared');
    files['k.h'] = '#define K 0.5';
    assert.notDeepEqual(await bytes(), first, 'a changed include is compiled anew');
    // A refusal answers the same each time, its message with it.
    for (let i = 0; i < 2; i++)
    {
        const refused = await g.compile('float4 main() : COLOR { return x; }', 'main', 'ps_2_0');
        assert.equal(refused.answer, E_FAIL);
        assert.match(String(g.text(refused.errors)), /X3004: undeclared identifier 'x'/);
    }
});

/**
 * The key D3DXCompileShader keeps a compile of `source`'s `main` for ps_2_0 under, with
 * no flags, macros or includer.
 *
 * @param {string} source
 */
const keyOf = source=>JSON.stringify([source, 'main', 'ps_2_0', 0, [], false]);

test('a compile one process did is answered from the run\'s cache in another, its errors too',
    async()=>{
        const cache = await testCache();
        const space = cache.space('d3dx-compiles');
        const first = guest({}, {}, space);
        const second = guest({}, {}, space);
        const done = await first.compile(PIXEL, 'main', 'ps_2_0');
        assert.equal(done.answer, 0);
        const shader = [...words(first.buffer(done.shader), first.memory)];
        const refused = await first.compile('float4 main() : COLOR { return y; }', 'main',
            'ps_2_0');
        assert.equal(refused.answer, E_FAIL);
        const before = cache.reader.figures().hits;
        const again = await second.compile(PIXEL, 'main', 'ps_2_0');
        assert.equal(again.answer, 0);
        assert.deepEqual([...words(second.buffer(again.shader), second.memory)], shader);
        assert.ok(second.buffer(again.table), 'the constant table comes with the kept compile');
        const refusedAgain = await second.compile('float4 main() : COLOR { return y; }', 'main',
            'ps_2_0');
        assert.equal(refusedAgain.answer, E_FAIL);
        assert.equal(second.text(refusedAgain.errors), first.text(refused.errors));
        assert.equal(cache.reader.figures().hits - before, 2, 'both answered from the cache');
    });

test('a compile nobody asked for in a while goes from the cache, and is done again when asked',
    async()=>{
        const cache = await testCache({ coldAfterMs: 1000 });
        const g = guest({}, {}, cache.space('d3dx-compiles'));
        const done = await g.compile(PIXEL, 'main', 'ps_2_0');
        const bytes = [...words(g.buffer(done.shader), g.memory)];
        const kept = ()=>cache.space('d3dx-compiles').look(compileName(keyOf(PIXEL)));
        assert.equal(kept(), 'hot', 'the compile is a body of the run\'s cache');
        for (let i = 0; i < 4; i++)
        {
            cache.clock.time += 60_000;
            cache.keeper.sweep();
        }
        assert.equal(kept(), null, 'idle, it went');
        const again = await g.compile(PIXEL, 'main', 'ps_2_0');
        assert.deepEqual([...words(g.buffer(again.shader), g.memory)], bytes);
        assert.equal(kept(), 'hot', 'compiled again, it is kept again');
    });

test('a compile kept under a name another key\'s digest also gives is not that key\'s answer',
    async()=>{
        const cache = await testCache();
        const space = cache.space('d3dx-compiles');
        const g = guest({}, {}, space);
        const done = await g.compile(PIXEL, 'main', 'ps_2_0');
        assert.equal(done.answer, 0);
        const shader = [...words(g.buffer(done.shader), g.memory)];
        // The same body, under the name the next compile's key gives: as if the two
        // digests met.
        const other = 'float4 main() : COLOR { return 0.5; }';
        const body = space.with(compileName(keyOf(PIXEL)), bytes=>bytes.slice());
        assert.ok(body, 'the compile is kept under its digest');
        assert.ok(space.put(compileName(keyOf(other)), /** @type {Uint8Array} */ (body)));
        const answered = await g.compile(other, 'main', 'ps_2_0');
        assert.equal(answered.answer, 0);
        assert.notDeepEqual([...words(g.buffer(answered.shader), g.memory)], shader,
            'compiled for itself');
    });

test('a compile\'s name is what it was before the hash was shared: the cache keeps the names', ()=>{
    // The function as it was, its lines only rewrapped.
    /** @param {string} text */
    const before = text=>{
        let a = 0x811c9dc5;
        let b = 0x050c5d1f;
        for (let i = 0; i < text.length; i++)
        {
            const unit = text.charCodeAt(i);
            a = Math.imul(a ^ unit, 0x01000193);
            b = Math.imul(b ^ unit, 0x01000193) ^ b >>> 15;
        }
        return `${(a >>> 0).toString(16).padStart(8, '0')}`
            + `${(b >>> 0).toString(16).padStart(8, '0')}-${text.length.toString(36)}`;
    };
    let state = 0xa54ff53a;
    const next = (/** @type {number} */ below)=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) % below;
    };
    for (let round = 0; round < 300; round++)
    {
        const text = String.fromCharCode(...Array.from({ length: next(200) },
            ()=>(next(4) === 0 ? next(0x10000) : 0x20 + next(0x5f))));
        assert.equal(compileName(text), before(text), JSON.stringify(text));
    }
});

test('a shader resource is read as guest pieces without a host image', async()=>{
    const g = guest();
    g.memory.set([...ASSEMBLY].map(c=>c.charCodeAt(0)), 0xfffe);
    g.port.snapshot = ()=>assert.fail('staged a shader resource');
    g.port.contiguous = ()=>null;
    assert.equal(await g.fns.D3DXAssembleShaderFromResourceA.handler(
        [0x400000, 9, 0, 0, 0, 0x800, 0x804]), 0);
    assert.equal(words(g.buffer(0x800), g.memory)[0], 0xffff0200);
});
