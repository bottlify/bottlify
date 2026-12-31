/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** node tools/read/d3d9-census.mjs FILE.gz >counts.json
 * Stream a local graphics-worker capture. Output counts and layouts only.
 * Never save tokens, textures, game memory or the original capture in git.
 */
import { createReadStream } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { CAPTURE, captureRecords } from '../../modules/core/src/layers/graphics/remote/capture.js';
import { createReader, OP } from '../../modules/core/src/layers/graphics/remote/wire.js';
import { COMMANDS, commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { createDecoderCheck } from './d3d9-bytecode.mjs';

const file = process.argv[2];
if (!file)
{
    throw new Error('Usage: node tools/read/d3d9-census.mjs FILE.gz');
}
const bySlot = new Map(Object.keys(COMMANDS).map(name=>[commandSlot(name), name]));
const { compare } = createDecoderCheck();
const roots = new Map();
/** @param {any} dict @param {string} key */
const inc = (dict, key)=>dict[key] = (dict[key] ?? 0)+1;
/** @type {any} */
const out = { roots: 0, batches: 0, pending: 0, presents: 0, calls: {}, commands: {},
    bytes: 0, records: 0, draws: 0, directDraws: 0, drawsWithBothShaders: 0,
    streams: {}, streamFrequencies: {},
    primitiveTypes: {}, stages: {}, declarations: {}, textures: {}, vertexFormats: {},
    shaderCreates: 0, comparedInstructions: 0, frameBins: [] };

/** @param {string} name @param {any} words */
function shader(name, words){
    const tag = words[0];
    const kind = name === 'CreateVertexShader' ? 'vs' : 'ps';
    if ((tag>>>16) !== (kind === 'vs' ? 0xfffe : 0xffff))
    {
        throw new Error('Unexpected D3D9 shader stage');
    }
    const key = kind+'_'+((tag>>>8)&255)+'_'+(tag&255);
    const stage = out.stages[key] ??= { creates: 0, instructions: 0, opcodes: {},
        relative: 0, predicated: 0, coissued: 0 };
    const count = compare(words, (/** @type {any} */ op)=>{
        inc(stage.opcodes, op.name);
        stage.relative += Number(!!op.dest?.relative)
            + op.sources.filter((/** @type {any} */ p)=>p.relative).length;
        stage.predicated += Number(op.predicated);
        stage.coissued += Number(op.coissue);
    });
    stage.instructions += count;
    stage.creates++;
    out.comparedInstructions += count;
    out.shaderCreates++;
}

/** @param {any} device @param {string} name @param {any} arg @param {any} bound */
function track(device, name, arg, bound){
    if (name === 'SetVertexShader')
    {
        device.vertex = !!bound;
    }
    if (name === 'SetPixelShader')
    {
        device.pixel = !!bound;
    }
    if (name === 'SetStreamSource')
    {
        inc(out.streams, arg(0));
    }
    if (name === 'SetStreamSourceFreq')
    {
        inc(out.streamFrequencies, arg(0) + '/' + (arg(1)>>>30));
    }
    if (COMMANDS[name]?.draws)
    {
        inc(out.primitiveTypes, arg(0));
        out.draws++;
        out.drawsWithBothShaders += Number(device.vertex && device.pixel);
    }
}

/** @param {any} device @param {any} bytes @param {any} refs */
function commands(device, bytes, refs){
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let used = 0;
    for (let at = 0; at < dv.byteLength;)
    {
        const name = bySlot.get(dv.getUint32(at, true));
        const length = dv.getUint32(at+4, true);
        if (!name || length < 8 || length%4 || length > dv.byteLength-at)
        {
            throw new Error('Unexpected D3D9 packet at byte ' + at);
        }
        const spec = COMMANDS[name];
        /** @param {any} i */
        const arg = i=>dv.getUint32(at+8+i*4, true);
        inc(out.commands, name);
        out.records++;
        track(device, name, arg, refs[used]);
        used += (spec.objects?.length ?? 0) + (spec.copiedObjects?.(arg) ?? 0);
        at += length;
    }
    if (used !== refs.length)
    {
        throw new Error('D3D9 object count mismatch');
    }
    out.bytes += dv.byteLength;
}

/** @param {any} root @param {any} call */
function callIn(root, call){
    if (call.op !== OP.CALL)
    {
        return;
    }
    const name = call.m;
    const args = call.a;
    inc(out.calls, name);
    if (!root.devices.has(call.t) && (name === 'commands' || COMMANDS[name]))
    {
        root.devices.set(call.t, { vertex: false, pixel: false });
    }
    const device = root.devices.get(call.t);
    if (device && COMMANDS[name])
    {
        track(device, name, (/** @type {any} */ i)=>args[i], args[0]);
        out.directDraws += Number(!!COMMANDS[name].draws);
    }
    if (device && name === 'Reset')
    {
        device.pixel = device.vertex = false;
    }
    switch (name){
        case 'CreateVertexShader':
        case 'CreatePixelShader':
            shader(name, args[0]);
            break;
        case 'CreateVertexDeclaration':
            inc(out.declarations, JSON.stringify(args[0].map((/** @type {any} */ e)=>[e.Stream, e.Offset, e.Type,
                e.Method, e.Usage, e.UsageIndex])));
            break;
        case 'CreateVertexBuffer':
            inc(out.vertexFormats, args[2]);
            break;
        case 'CreateTexture':
            inc(out.textures, args[4]);
            break;
        case 'commands':
            commands(device, args[0], args[1] ?? []);
            break;
        default: break;
    }
}
const stream = createReadStream(file).pipe(createGunzip({ chunkSize: 1<<20 }));
for await (const record of captureRecords(stream))
{
    if (record.kind === CAPTURE.ROOT && record.json.api === 'd3d9')
    {
        roots.set(record.root, { devices: new Map(),
            reader: createReader({ ref: n=>n, service: ()=>null }) });
        out.roots++;
    }
    const root = roots.get(record.root);
    if (!root)
    {
        continue;
    }
    if (record.kind === CAPTURE.CALLS)
    {
        root.reader.read(record.buffer, (/** @type {any} */ call)=>callIn(root, call));
        out.batches++;
        out.pending++;
        const before = out.presents;
        out.presents += record.presents;
        if (Math.floor(before/100) < Math.floor(out.presents/100))
        {
            out.frameBins.push({ presents: out.presents, draws: out.draws,
                records: out.records, bytes: out.bytes });
        }
    }
    if (record.kind === CAPTURE.MEMORY)
    {
        out.pending--;
    }
    if (record.kind === CAPTURE.CLOSE)
    {
        roots.delete(record.root);
    }
}
if (!out.roots || !out.records)
{
    throw new Error('No D3D9 command packets in capture');
}
console.log(JSON.stringify(out, null, 2));
