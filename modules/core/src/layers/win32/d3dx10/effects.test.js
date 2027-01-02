/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * D3DX 10's effects and preprocessor: what is handed to d3dcompiler_43 and d3d10, in the order
 * and on the thread of the call, what each refusal leaves as it was, and what is given back.
 * The libraries are stand-ins; that the real ones take the same calls is Wine's d3dx10 test.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { argBytesOf } from '../../../system/signature.js';
import { deviceRig } from '../d3dx9/device.fixture.js';
import { createD3dx10Functions } from './functions.js';
import { createD3dx11Functions } from '../d3dx11/functions.js';

const E_FAIL = 0x80004005;
const D3DERR_INVALIDCALL = 0x8876086c;
const D3DX10_ERR_INVALID_DATA = 0x88760b59;
const D3D10_ERROR_FILE_NOT_FOUND = 0x88790002;
const DXBC = 'DXBC compiled';
const SOURCE = 'technique10 t { }';
/** What an out-parameter holds until something is written to it. */
const UNTOUCHED = 0xdead0;

/**
 * A process with the two libraries: each call of theirs recorded, with its strings as they were.
 *
 * @param {4 | 8} pointerSize
 * @param {{ files?: Record<string, string>, resource?: string, refuse?: boolean,
 *     missing?: boolean, version?: number }} [options]
 */
function machine(pointerSize, options = {}){
    const rig = deviceRig({ pointerSize });
    const { guest } = rig.host;
    /** @type {any[][]} */
    const asked = [];
    /** @param {number} at */
    const text = at=>(at === 0 ? null : guest.cstr(at, 260));
    const put = (/** @type {string} */ value, wide = false)=>{
        const at = rig.heap.allocate((value.length + 1) * 2);
        if (wide)
        {
            guest.writeWide(at, value, value.length + 1);
        }
        else
        {
            guest.writeAnsi(at, value, value.length + 1);
        }
        return at;
    };
    const out = ()=>{
        const at = rig.heap.allocate(8);
        guest.setPtr(at, UNTOUCHED);
        return at;
    };
    /** A blob of the compiler's, its methods in the order of ID3D10Blob. */
    const blobs = new Map();
    const table = rig.heap.allocate(5 * pointerSize);
    [()=>0, ()=>0, (/** @type {number[]} */ [at])=>blobs.delete(at) ? 0 : 1,
        (/** @type {number[]} */ [at])=>blobs.get(at).at,
        (/** @type {number[]} */ [at])=>blobs.get(at).size].forEach((fn, slot)=>
        guest.setPtr(table + slot * pointerSize, rig.guestFunction(fn)));
    const giveBlob = (/** @type {number} */ to, /** @type {string} */ value)=>{
        const at = rig.heap.allocate(pointerSize);
        guest.setPtr(at, table);
        blobs.set(at, { at: put(value), size: value.length });
        guest.setPtr(to, at);
    };
    const macros = (/** @type {number} */ at)=>{
        const list = [];
        for (; at !== 0 && guest.ptr(at) !== 0; at += 2 * pointerSize)
        {
            list.push([text(guest.ptr(at)), text(guest.ptr(at + pointerSize))]);
        }
        return list;
    };
    const libraries = /** @type {Record<string, number>} */ ({
        'd3dcompiler_43.dll!D3DCompile': rig.guestFunction(([data, size, name, defines, include,
            entry, profile, flags, effectFlags, code, errors])=>{
            asked.push(['compile', guest.cstr(data, size), text(name), macros(defines), include,
                entry, text(profile), flags, effectFlags]);
            guest.setPtr(errors, 0);
            if (options.refuse)
            {
                giveBlob(errors, 'error X3000');
                return E_FAIL | 0;
            }
            giveBlob(code, DXBC);
            return 0;
        }),
        'd3d10.dll!D3D10CompileEffectFromMemory': rig.guestFunction(args=>{
            asked.push(['compile in d3d10', guest.cstr(args[0], args[1]), text(args[2]),
                ...args.slice(5, 7)]);
            giveBlob(args[7], DXBC);
            return 0;
        }),
        'd3dcompiler_43.dll!D3DPreprocess': rig.guestFunction(args=>{
            asked.push(['preprocess', guest.cstr(args[0], args[1]), text(args[2]),
                macros(args[3]), args[4]]);
            giveBlob(args[5], 'text');
            return 0;
        }),
        'd3d10.dll!D3D10CreateEffectFromMemory': rig.guestFunction(([data, size, flags, device,
            pool, made])=>{
            asked.push(['effect', guest.cstr(data, size), flags, device, pool]);
            guest.setPtr(made, 0x7770);
            return 0;
        }),
        'd3d10.dll!D3D10CreateEffectPoolFromMemory': rig.guestFunction(([data, size, flags,
            device, made])=>{
            asked.push(['pool', guest.cstr(data, size), flags, device]);
            guest.setPtr(made, 0x7780);
            return 0;
        }),
    });
    /** @param {string} library @param {string} name @param {any} thread */
    const routine = async(library, name, thread)=>{
        assert.equal(thread, rig.caller, 'a library is loaded on the caller\'s thread');
        return options.missing ? 0 : libraries[`${library}!${name}`];
    };
    const host = { ...rig.host,
        vtables: { ...rig.host.vtables, unpublish: ()=>true },
        routine,
        readIntoHeap: async(/** @type {string} */ path)=>{
            const held = options.files?.[path];
            return held === undefined ? null : { at: put(held), size: held.length };
        },
        resource: async()=>(options.resource === undefined ? null
            : Uint8Array.from(options.resource, c=>c.charCodeAt(0))),
    };
    const fns = /** @type {Record<string, any>} */ (createD3dx10Functions(
        /** @type {any} */ (host), options.version ?? 43));
    /** @param {string} name @param {number[]} args */
    const call = async(name, ...args)=>{
        assert.equal(argBytesOf(fns[name]), args.length * 4, `${name}'s arguments`);
        return (await rig.call(fns[name], args)) >>> 0;
    };
    return { rig, guest, host, asked, put, out, call, text, blobs, fns };
}

for (const pointerSize of /** @type {const} */ ([4, 8]))
{
    const bits = `${pointerSize * 8} bits`;

    test(`an effect is compiled from its source and made on the device, ${bits}`, async()=>{
        const m = machine(pointerSize, { files: { 'C:\\fx\\a.fx': SOURCE }, resource: SOURCE });
        const pairs = m.rig.heap.allocate(4 * pointerSize);
        [m.put('A'), m.put('1'), 0, 0].forEach((at, i)=>
            m.guest.setPtr(pairs + i * pointerSize, at));
        const data = m.put(SOURCE);
        const name = m.put('named.fx');
        const rest = [pairs, 0x40, m.put('fx_4_0'), 2, 3, m.rig.device];
        for (const [api, source, called] of /** @type {[string, number[], string][]} */ ([
            ['FromMemory', [data, SOURCE.length, name], 'named.fx'],
            ['FromFileA', [m.put('C:\\fx\\a.fx')], 'C:\\fx\\a.fx'],
            ['FromFileW', [m.put('C:\\fx\\a.fx', true)], 'C:\\fx\\a.fx'],
            ['FromResourceA', [0x400000, 5, name], 'named.fx'],
            ['FromResourceW', [0x400000, 5, m.put('named.fx', true)], 'named.fx']]))
        {
            for (const isPool of [false, true])
            {
                const live = m.rig.live.size;
                const [made, errors, hr] = [m.out(), m.out(), m.out()];
                const own = isPool ? [0] : [0x55550, 0];
                assert.equal(await m.call(`D3DX10CreateEffect${isPool ? 'Pool' : ''}${api}`,
                    ...source, ...rest, ...own, made, errors, hr), 0, api);
                assert.deepEqual(m.asked.splice(0), [['compile', SOURCE, called, [['A', '1']],
                    0x40, 0, 'fx_4_0', 2, 3], isPool ? ['pool', DXBC, 3, m.rig.device]
                    : ['effect', DXBC, 3, m.rig.device, 0x55550]], api);
                assert.deepEqual([m.guest.ptr(made), m.guest.ptr(errors), m.guest.u32(hr)],
                    [isPool ? 0x7780 : 0x7770, 0, 0], api);
                assert.equal(m.blobs.size, 0, 'the compiled blob is released');
                // The three outs, and the stand-in's own blob and its text (the file's too).
                assert.ok(m.rig.live.size - live <= 6, `${api} keeps nothing of its own`);
            }
        }
    });

    test(`what an effect is refused for, and what that leaves as it was, ${bits}`, async()=>{
        const m = machine(pointerSize);
        const source = m.put(SOURCE);
        const compiled = m.put(DXBC);
        const profile = m.put('fx_4_0');
        const { device } = m.rig;
        /** @param {string} api @param {number[]} args */
        const ask = async(api, ...args)=>{
            const [made, errors, hr] = [m.out(), m.out(), m.out()];
            const answer = await m.call(api, ...args, 0, 0, made, errors, hr);
            return [answer, m.guest.ptr(made), m.guest.ptr(errors), m.guest.u32(hr)];
        };
        const memory = 'D3DX10CreateEffectFromMemory';
        const kept = [UNTOUCHED, UNTOUCHED, UNTOUCHED];
        assert.deepEqual(await ask(memory, 0, 0, 0, 0, 0, 0, 0, 0, device), [E_FAIL, ...kept]);
        assert.deepEqual(await ask(memory, compiled, 13, 0, 0, 0, 0, 0, 0, 0), [E_FAIL, ...kept]);
        assert.deepEqual(await ask('D3DX10CreateEffectFromFileA', 0, 0, 0, 0, 0, 0, device),
            [E_FAIL, ...kept]);
        assert.deepEqual(await ask('D3DX10CreateEffectFromResourceW', 1, 0, 0, 0, 0, 0, 0, 0,
            device), [D3DX10_ERR_INVALID_DATA, ...kept]);
        assert.deepEqual(await ask('D3DX10CreateEffectFromFileA', m.put('none'), 0, 0, 0, 0, 0,
            device), [D3D10_ERROR_FILE_NOT_FOUND, UNTOUCHED, 0, D3D10_ERROR_FILE_NOT_FOUND]);
        // Compiled already: no profile needed, no compiler asked.
        assert.deepEqual(await ask(memory, compiled, 13, 0, 0, 0, 0, 0, 0, device),
            [0, 0x7770, 0, 0]);
        assert.deepEqual(m.asked.map(one=>one[0]), ['effect']);
        const [answer, made, errors, hr] = await ask(memory, source, SOURCE.length, 0, 0, 0, 0, 0,
            0, device);
        assert.deepEqual([answer, made, hr], [D3DERR_INVALIDCALL, UNTOUCHED, D3DERR_INVALIDCALL]);
        assert.ok(errors !== 0 && errors !== UNTOUCHED, 'a source with no profile says why');

        const refusing = machine(pointerSize, { refuse: true });
        const outs = [refusing.out(), refusing.out(), refusing.out()];
        assert.equal(await refusing.call(memory, refusing.put(SOURCE), SOURCE.length, 0, 0, 0,
            refusing.put('fx_4_0'), 0, 0, refusing.rig.device, 0, 0, ...outs), E_FAIL);
        assert.deepEqual([refusing.guest.ptr(outs[0]), refusing.blobs.has(
            refusing.guest.ptr(outs[1])), refusing.guest.u32(outs[2])], [UNTOUCHED, true, E_FAIL]);

        const without = machine(pointerSize, { missing: true });
        const last = [without.out(), without.out(), 0];
        assert.equal(await without.call(memory, without.put(SOURCE), SOURCE.length, 0, 0, 0,
            without.put('fx_4_0'), 0, 0, without.rig.device, 0, 0, ...last), E_FAIL);
        assert.match(without.rig.diverged.join('\n'), /no D3DCompile in d3dcompiler_43/);
        void profile;
    });

    test(`before version 40 an effect is compiled by D3D10.dll, ${bits}`, async()=>{
        const m = machine(pointerSize, { version: 39 });
        for (const [profile, by] of [['fx_4_0', 'compile in d3d10'], ['fx_4_1', 'compile']])
        {
            assert.equal(await m.call('D3DX10CreateEffectFromMemory', m.put(SOURCE),
                SOURCE.length, 0, 0, 0, m.put(profile), 2, 3, m.rig.device, 0, 0, m.out(), 0, 0),
            0);
            assert.equal(m.asked.splice(0)[0][0], by);
        }
    });

    test(`a pump is handed a processor that outlives the call, ${bits}`, async()=>{
        const m = machine(pointerSize);
        const errors = m.out();
        const made = m.out();
        /** @type {number[][]} */
        const added = [];
        const pump = m.rig.heap.allocate(pointerSize);
        const slots = m.rig.heap.allocate(4 * pointerSize);
        m.guest.setPtr(pump, slots);
        m.guest.setPtr(slots + 3 * pointerSize, m.rig.guestFunction(args=>{
            added.push(args.slice(1));
            return 0;
        }));
        const profile = m.put('fx_4_0');
        const name = m.put('a.fx');
        const data = m.put(SOURCE);
        assert.equal(await m.call('D3DX10CreateEffectFromMemory', data, SOURCE.length, name, 0, 0,
            profile, 0, 0, m.rig.device, 0, pump, made, errors, 0), 0);
        assert.deepEqual(m.asked, [], 'nothing is done before the pump does it');
        assert.equal(m.guest.ptr(errors), 0);
        // The program's strings are gone by the time a thread gets to the work.
        m.guest.fill(profile, 0x5a, 6);
        m.guest.fill(name, 0x5a, 4);
        const [, processor, , object] = added[0];
        assert.equal(object, made);
        const self = m.rig.published(processor);
        const descriptor = self.interfaceFor('ID3DXDataProcessor');
        const step = (/** @type {string} */ which, /** @type {number[]} */ ...args)=>
            m.rig.invoke(descriptor, which, self, args);
        assert.equal(await step('CreateDeviceObject', made) >>> 0, E_FAIL, 'not processed yet');
        assert.equal(await step('Process', data, SOURCE.length), 0);
        assert.deepEqual(m.asked.splice(0).map(one=>[one[0], one[2], one[6]]),
            [['compile', 'a.fx', 'fx_4_0']]);
        assert.equal(await step('CreateDeviceObject', made), 0);
        assert.equal(m.guest.ptr(made), 0x7770);
        assert.equal(m.blobs.size, 1, 'kept until the work is destroyed');
        assert.equal(await step('Destroy'), 0);
        assert.equal(m.blobs.size, 0);
    });

    test(`a source is preprocessed by D3DPreprocess, ${bits}`, async()=>{
        const m = machine(pointerSize, { files: { 'a.hlsl': SOURCE } });
        const [text, errors, hr] = [m.out(), m.out(), m.out()];
        assert.equal(await m.call('D3DX10PreprocessShaderFromMemory', 0, 0, 0, 0, 0, 0, text,
            errors, hr), E_FAIL);
        assert.equal(m.guest.u32(hr), UNTOUCHED);
        assert.equal(await m.call('D3DX10PreprocessShaderFromMemory', m.put(SOURCE),
            SOURCE.length, 0, 0, 0x40, 0, text, errors, hr), 0);
        assert.deepEqual(m.asked.splice(0), [['preprocess', SOURCE, null, [], 0x40]]);
        assert.ok(m.blobs.has(m.guest.ptr(text)));
        assert.deepEqual([m.guest.ptr(errors), m.guest.u32(hr)], [0, 0]);
        // A file's #includes are read beside it: an include is made where none is given.
        assert.equal(await m.call('D3DX10PreprocessShaderFromFileA', m.put('a.hlsl'), 0, 0, 0,
            text, errors, 0), 0);
        const [[, , name, , include]] = m.asked;
        assert.equal(name, 'a.hlsl');
        assert.ok(include !== 0);
    });
}

test('the counts of arguments are those of the import libraries; D3DX 11 has no effects', ()=>{
    const { fns, host } = machine(4);
    for (const [name, bytes] of Object.entries({ CreateAsyncEffectCreateProcessor: 40,
        CreateAsyncEffectPoolCreateProcessor: 36, CreateAsyncShaderPreprocessProcessor: 24,
        CreateEffectFromFileA: 48, CreateEffectFromMemory: 56, CreateEffectFromResourceW: 56,
        CreateEffectPoolFromFileW: 44, CreateEffectPoolFromMemory: 52,
        CreateEffectPoolFromResourceA: 52, PreprocessShaderFromFileA: 28,
        PreprocessShaderFromMemory: 36, PreprocessShaderFromResourceW: 36 }))
    {
        assert.equal(argBytesOf(fns[`D3DX10${name}`]), bytes, name);
    }
    const eleven = createD3dx11Functions(/** @type {any} */ (host), 43);
    assert.ok('D3DX11PreprocessShaderFromMemory' in eleven);
    assert.deepEqual(Object.keys(eleven).filter(name=>/Effect/.test(name)), []);
});
