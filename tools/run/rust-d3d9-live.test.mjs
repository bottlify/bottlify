/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { testSpanSets } from '../../modules/core/src/system/byte-spans.fixture.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { liveHooks, workerHooks } from './rust-d3d9-live.mjs';
import { packets } from '../../modules/core/src/layers/graphics/d3d9-core/live/packets.mjs';
import { bindings } from '../../modules/core/src/layers/graphics/d3d9-core/live/bindings.mjs';
import { commandSlot, D3D9_COMMANDS } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { D3D8_COMMANDS } from '../../modules/core/src/layers/graphics/d3d8/commands.js';
import { storageReads } from '../../modules/core/src/layers/graphics/d3d9-core/live/memory.mjs';
import { declaration } from '../../modules/core/src/layers/graphics/d3d9-core/live/resources.mjs';
import { coreAlone } from './d3d9-core-alone.mjs';

/** @param {string} file */
function source(file){
    const path = '/modules/core/src/layers/graphics/' + file;
    const url = new URL('../..' + path, import.meta.url);
    return liveHooks.script(path, readFileSync(url, 'utf8'));
}

test('a capture is played by the Rust alone, and a changed source is said', ()=>{
    const routes = source('remote/plays-d3d.js');
    assert.match(routes, /d3d9: RUST\.d3d9,/);
    assert.doesNotMatch(routes, /createDirect3D9/);
    assert.match(routes, /createDirect3D8/);
    assert.throws(()=>liveHooks.script('/layers/graphics/remote/plays-d3d.js', ''), /hook/);
});

function bridge(){
    const probe = {
        input: new Uint8Array(128),
        /** @param {number} n @param {any} refs @param {any} identify */
        replay(n, refs, identify){
            const ids = identify ? refs.map((/** @type {any} */ obj)=>obj == null ? 0 : identify(obj)) : refs;
            const words = new Uint32Array(this.input.buffer, this.input.byteOffset, n/4);
            return [[...words], [...ids]];
        },
    };
    return packets(probe, (/** @type {any} */ obj)=>{
        probe.input = probe.input.slice();
        return obj.id;
    });
}

test('the same object IDs accompany direct and batched commands across memory growth', ()=>{
    const pipe = bridge();
    const tex = { id: 45 };
    const storage = Uint32Array.of(0, 65, 16, 2, 0, 0);
    const direct = pipe.single('SetTexture', [2, tex]);
    assert.deepEqual(direct, [[65, 16, 2, 0], [45]]);
    const bytes = new Uint8Array(storage.buffer);
    assert.deepEqual(pipe.send(bytes, [tex], 4, 20), direct);
    assert.deepEqual(pipe.single('SetTexture', [2, null]), [[65, 16, 2, 0], [0]]);
    assert.throws(()=>pipe.send(bytes, [], -4, 8), RangeError);
    assert.throws(()=>pipe.send(bytes, [], 4, 17), RangeError);
    assert.throws(()=>pipe.send(new Uint8Array(132), []), RangeError);
});

test('a run longer than the input is played in parts of whole records, each with its objects', ()=>{
    for (const legacy of [undefined, { api: 8, set: D3D8_COMMANDS }])
    {
        const { send, inParts } = packets({ input: new Uint8Array(64), replay: ()=>1 },
            (/** @type {any} */ obj)=>obj.id, legacy);
        const slot = (legacy?.set ?? D3D9_COMMANDS).commandSlot;
        // A texture, a state, and a texture of none, seven times over: 48 bytes a turn.
        const objects = Array.from({ length: 14 }, (_, i)=>i % 2 ? null : { id: i });
        const words = Uint32Array.from([7, 7, ...Array.from({ length: 7 }, (_, i)=>[
            slot('SetTexture'), 16, i, 1, slot('SetRenderState'), 16, 7, i,
            slot('SetTexture'), 16, i, 0]).flat()]);
        const bytes = new Uint8Array(words.buffer);
        /** @type {any[][]} */
        const played = [];
        const calls = inParts(bytes, objects, 8, bytes.length, (records, refs, from, to)=>{
            assert.ok(to - from <= 64 && (from - 8) % 16 === 0, `${from} to ${to}`);
            send(records, refs, from, to);
            const textures = [];
            for (let at = from / 4; at < to / 4; at += 4)
            {
                if (words[at] === slot('SetTexture'))
                {
                    textures.push(words[at + 2]);
                }
            }
            assert.equal(refs.length, textures.length, 'as many as its records name');
            played.push(...refs);
            return (to - from) / 16;
        });
        assert.equal(calls, 21);
        assert.deepEqual(played, objects, 'and in their order');
        words[3] = 0;
        assert.throws(()=>inParts(bytes, objects, 8, bytes.length, ()=>0), /record of 0 bytes/);
    }
});

test('direct calls keep the signed base vertex and the original float constant bits', ()=>{
    const pipe = bridge();
    assert.deepEqual(pipe.single('DrawIndexedPrimitive', [4, -1, 0, 3, 5, 1]),
        [[82, 32, 4, 0xffffffff, 0, 3, 5, 1], []]);
    const src = Float32Array.of(2, 0, -0, 1, -1).subarray(1);
    assert.deepEqual(pipe.single('SetVertexShaderConstantF', [3, src, 1]),
        [[94, 36, 3, 0, 1, 0, 0x80000000, 0x3f800000, 0xbf800000], []]);
    assert.throws(()=>pipe.single('SetPixelShaderConstantF', [0, src, 2]), /Malformed/);
    assert.throws(()=>pipe.single('Unimplemented', []), /Unsupported/);
});

test('D3DVERTEXELEMENT9 is packed as two little-endian shorts and four bytes', ()=>{
    assert.deepEqual([...declaration([{ Stream: 3, Offset: 258, Type: 4, Method: 0,
        Usage: 10, UsageIndex: 2 }])], [3, 0, 2, 1, 4, 0, 10, 2]);
});

function fixture(){
    const sourceBytes = Uint8Array.from({ length: 64 }, (_, i)=>i+1);
    /** @type {any[]} */
    const reads = [];
    /** @type {any[]} */
    let incoming = [];
    const storage = storageReads({
        watchWrites: ()=>({ sets: testSpanSets,
            take: ()=>[],
            /** @param {any} address @param {any} size @param {any} out */
            brought(address, size, out){
                const count = incoming.length;
                for (let k = 0; k < count; k++)
                {
                    out[k] = incoming[k];
                }
                incoming = [];
                return count;
            },
        }),
        guest: { snapshot(/** @type {any} */ at, /** @type {any} */ length, /** @type {any} */ dst, /** @type {any} */ start){
            reads.push([at, length]);
            dst.set(sourceBytes.subarray(at-4096, at-4096+length), start);
        } },
    });
    storage.add(12, 4096, 64, true);
    return { storage, reads, give: (/** @type {any} */ values)=>{ incoming = values; } };
}

test('a range lent for one draw survives later draws and a new memory view', ()=>{
    const { storage, give, reads } = fixture();
    const bytes = new Uint8Array(128);
    give([0, 64]);
    assert.deepEqual(storage.readBuffer(12, 4096, 0, 4, bytes.buffer, 16, 64),
        { start: 0, end: 64 });
    assert.equal(bytes[79], 64);
    assert.equal(storage.readBuffer(12, 4096, 24, 8, bytes.buffer, 16, 64), null);
    const grown = new Uint8Array(256);
    give([12, 20, 42, 44]);
    assert.deepEqual(storage.readBuffer(12, 4096, 12, 16, grown.buffer, 16, 64),
        { start: 12, end: 44 });
    assert.deepEqual(reads, [[4096, 64], [4108, 8], [4138, 2]]);
    assert.equal(grown[28], 13);
    assert.equal(grown[58], 43);
    storage.add(13, 4096, 64, true);
    storage.release({ storages: [4096] }, 12);
    assert.throws(()=>storage.readBuffer(12, 4096, 0, 4, grown.buffer, 0, 64), /storage/);
    assert.deepEqual(storage.readBuffer(13, 4096, 0, 4, grown.buffer, 0, 64),
        { start: 0, end: 4 });
});

test('a read-only lock uploads nothing and the last writable unlock updates just its bytes', ()=>{
    const { storage, give, reads } = fixture();
    /** @type {any} */
    const owner = { base: 4096, length: 64, pool: 0 };
    const dst = new Uint8Array(64);
    let writes = 0;
    storage.attach({
        lockedAt: (/** @type {any} */ _id, /** @type {number} */ start)=>start,
        memory: dst.buffer,
        unlock: ()=>writes++,
    }, owner, 12);
    owner.locked(0, 64, 16);
    owner.unlocked();
    assert.equal(writes, 0);
    give([8, 16]);
    owner.locked(8, 8, 0);
    owner.unlocked();
    assert.equal(writes, 1);
    assert.deepEqual(reads, [[4104, 8]]);
    assert.equal(dst[8], 9);
    assert.equal(dst[16], 0);
});

test('a managed buffer sharing a page with another resource uses only its own lends', ()=>{
    const dst = new Uint8Array(64);
    /** @type {any[]} */
    const reads = [];
    let incoming = [0, 40];
    let dirty = false;
    const memory = storageReads({
        watchWrites: ()=>({ sets: testSpanSets,
            take: ()=>dirty ? [1] : [],
            /** @param {any} _base @param {any} _length @param {number[]} out */
            brought(_base, _length, out){
                const values = incoming;
                incoming = [];
                for (let k = 0; k < values.length; k++)
                {
                    out[k] = values[k];
                }
                return values.length;
            },
        }),
        guest: { snapshot(/** @type {any} */ at, /** @type {any} */ length, /** @type {any} */ target, /** @type {any} */ offset){
            reads.push([at, length]);
            target.fill(7, offset, offset+length);
        } },
    });
    /** @type {any} */
    const owner = { base: 4096, length: 64, pool: 1 };
    memory.add(5, 4096, 64, true);
    memory.attach({ lockedAt: (/** @type {any} */ _id, /** @type {number} */ at)=>at,
        memory: dst.buffer, unlock(){} }, owner, 5);
    owner.locked(0, 40, 0);
    owner.unlocked();
    assert.deepEqual(reads, [[4096, 40], [4136, 24]]);
    dirty = true;
    assert.equal(memory.readBuffer(5, 4096, 60, 4, dst.buffer, 0, 64), null);
    incoming = [60, 64];
    assert.deepEqual(memory.readBuffer(5, 4096, 60, 4, dst.buffer, 0, 64), { start: 60, end: 64 });
    assert.deepEqual(reads.at(-1), [4156, 4]);
});

test('the optional benchmark page adds the local launch only to the game entry', ()=>{
    let automatic = '';
    const hooks = workerHooks(()=>automatic);
    const game = '/sandbox/test/page/game/game.js';
    assert.equal(hooks.script(game, 'original;'), 'original;');
    automatic = 'start();';
    assert.equal(hooks.script(game, 'original;'), 'original;start();');
    assert.equal(hooks.script('/sandbox/test/page/game/worker.js', 'a'), 'a');
});

test('the Rust batch publishes only surviving bindings and preserves storage changes', ()=>{
    const file = new URL('../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm',
        import.meta.url);
    const module = new WebAssembly.Module(readFileSync(file));
    const gpu = Object.fromEntries(WebAssembly.Module.imports(module).map(({ name })=>
        [name, ()=>{}]));
    const { exports: core } = /** @type {any} */ (coreAlone(module, gpu));
    assert.equal(core.reset(64, 64), 0);
    const com = core.com_changes()/4;
    assert.equal(core.create_vertex_buffer(7, 256, 512, 0, 0), 0);
    assert.equal(core.add_storage(7, 4096, 1), 0);
    assert.equal(core.add_storage(7, 8192, 0), 0);
    const words = new Uint32Array(core.memory.buffer);
    /** @param {string} name @param {...any} args */
    const record = (name, ...args)=>[commandSlot(name), 8+4*args.length, ...args];
    /** @type {any[]} */
    const seen = [];
    let refs = 0;
    const vb = {
        hold(){ refs++; },
        letGo(){ refs--; },
        /** @param {any} address */
        Rename(address){ seen.push(['rename', address]); return 0; },
    };
    const apply = bindings({
        /** @param {any} slot @param {any} buffer @param {any} at @param {any} stride */
        SetStreamSource(slot, buffer, at, stride){
            assert.ok(refs > 0);
            seen.push([slot, buffer === vb, at, stride]);
            return 0;
        },
        BeginScene(){ seen.push('begin'); return 0; },
        EndScene(){ seen.push('end'); return 0; },
    });
    /** @param {any} records @param {any} objects */
    function run(records, objects){
        const src = records.flat();
        words.set(src, core.input()/4);
        words.set(objects.map((/** @type {any} */ o)=>o === vb ? 7 : 0), core.objects()/4);
        assert.equal(core.replay_objects(src.length*4, objects.length), records.length);
        return apply(words, com, objects);
    }
    assert.equal(run([record('BeginScene'), record('SetStreamSource', 2, 0, 4, 8),
        record('SetVertexShaderConstantF', 0, 0, 1, 0, 0, 0, 0),
        record('SetStreamSource', 2, 0, 8, 24), record('Buffer.Rename', 0, 8192),
        record('SetStreamSource', 2, 0, 0, 0), record('EndScene')], [vb, vb, vb, null]), 3);
    assert.deepEqual(seen, [[2, true, 8, 24], ['rename', 8192], [2, false, 0, 0]]);
    assert.equal(refs, 0);
    assert.equal(run([record('BeginScene')], []), 1);
    assert.equal(run([record('EndScene')], []), 1);
    assert.equal(run([], []), 0);
    assert.deepEqual(seen.slice(-2), ['begin', 'end']);
});

test('COM holds survive slot transfers and are balanced even on refusal', ()=>{
    const obj = {
        holds: 1,
        hold(){ this.holds++; },
        letGo(){ this.holds--; assert.ok(this.holds > 0); },
    };
    const texture = commandSlot('SetTexture');
    const words = Uint32Array.of(2, texture, 0, 0, 0, 0, texture, 1, 1, 0, 0);
    const apply = bindings({
        /** @param {number} slot @param {any} value */
        SetTexture(slot, value){
            if (slot === 0)
            {
                assert.equal(value, null);
                obj.letGo();
            }
            else
            {
                value.hold();
            }
            return 0;
        },
    });
    assert.equal(apply(words, 0, [null, obj]), 2);
    assert.equal(obj.holds, 1);
    const refuse = bindings({ SetTexture: ()=>1 });
    assert.throws(()=>refuse(words, 0, [null, obj]), /COM slot/);
    assert.throws(()=>refuse(words, 0, [obj]), /out of bounds/);
    assert.equal(obj.holds, 1);
});

test('partial mirrors stay range-sensitive until the entire storage is current', ()=>{
    const { storage, give, reads } = fixture();
    const bytes = new Uint8Array(64);
    /** @type {any} */
    const status = {};
    /** @param {any} offset */
    const read = offset=>storage.readBuffer(12, 4096, offset, 4, bytes.buffer, 0, 64, status);
    read(0);
    assert.equal(status.complete, false);
    read(28);
    assert.deepEqual(reads, [[4096, 4], [4124, 4]]);
    give([0, 64]);
    read(16);
    assert.equal(status.complete, true);
    give([8, 12]);
    assert.deepEqual(read(0), { start: 8, end: 12 });
    assert.equal(status.complete, true);
});

test('overlapping buffer lends read each byte once without reading across a hole', ()=>{
    const { storage, give, reads } = fixture();
    const bytes = new Uint8Array(64);
    give([0, 64]);
    storage.readBuffer(12, 4096, 0, 64, bytes.buffer, 0, 64);
    reads.length = 0;
    bytes.fill(0);
    give([16, 32, 8, 24, 24, 32, 28, 40, 48, 56]);
    storage.readBuffer(12, 4096, 0, 64, bytes.buffer, 0, 64);
    assert.deepEqual(reads, [[4104, 32], [4144, 8]]);
    assert.equal(bytes[39], 40);
    assert.equal(bytes[40], 0);
    assert.equal(bytes[55], 56);
});
