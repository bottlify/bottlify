/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** node tools/run/d3d9-audit.mjs capture.gz
 * Stream a worker recording. Only aggregate counts go to stdout. */
import { createReadStream, readFileSync } from 'node:fs';
import { createGunzip } from 'node:zlib';
import { CAPTURE, captureRecords } from '../../modules/core/src/layers/graphics/remote/capture.js';
import { OP, createReader } from '../../modules/core/src/layers/graphics/remote/wire.js';
import { COMMANDS, commandSlot } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { coreAlone } from '../lib/d3d9-core-alone.mjs';

if (!process.argv[2])
{
    throw new Error('Expected a Bottlify D3D9 worker capture (.gz)');
}
const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));
const unexpected = ()=>{ throw new Error('GPU call during shader audit'); };
const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm).map(i=>[i.name, unexpected]));
const devices = new Map();
const readers = new Map();
const commands = new Map(Object.keys(COMMANDS).map(name=>[commandSlot(name), name]));
const properties = ['drawsWithBothShaders', 'draws', 'vertexVectors', 'pixelVectors',
    'vertexWritesChangingBits', 'pixelWritesChangingBits', 'vertexRegisterLimit',
    'pixelRegisterLimit', 'vertexSwitches', 'pixelSwitches'];

const counters = { roots: 0, batches: 0, presents: 0, runs: 0, ringBytes: 0, ringRecords: 0,
    resets: 0, complete: false };
const direct = Object.create(null);
const outside = Object.create(null);
const consumed = new Set(['SetVertexShader', 'SetPixelShader', 'SetVertexShaderConstantF',
    'SetPixelShaderConstantF']);
const drawNames = new Set(['DrawPrimitive', 'DrawIndexedPrimitive',
    'DrawPrimitiveUP', 'DrawIndexedPrimitiveUP']);

/** @param {string} root @param {string} token */
function device(root, token){
    const key = root + '/' + token;
    if (!devices.has(key))
    {
        const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
        const memory = core.memory.buffer;
        devices.set(key, { core,
            counts: new Uint32Array(memory, core.audit_counts(), 256 + properties.length),
            input: new Uint8Array(memory, core.input(), core.capacity()),
            words: new Uint32Array(memory, core.input(), core.capacity() / 4),
            ids: new Uint32Array(memory, core.objects(), core.object_capacity()) });
    }
    return devices.get(key);
}

/**
 * Normalise individual state calls into a single record. The original objects
 * travel in their own list, just as on the command ring.
 *
 * @param {any} target @param {string} name @param {any} args
 */
function single(target, name, args){
    const { words, ids, core } = target;
    words[0] = commandSlot(name);
    let references = 0;
    if (name === 'SetVertexShader' || name === 'SetPixelShader')
    {
        words[1] = 12;
        words[2] = 0;
        ids[0] = args[0] ?? 0;
        references++;
    }
    else if (name === 'SetVertexShaderConstantF' || name === 'SetPixelShaderConstantF')
    {
        const [start, values, n] = args;
        if (!(values instanceof Float32Array) || values.length < n * 4)
        {
            throw new Error('Invalid constant input for ' + name);
        }
        words[1] = 20 + 16 * n;
        words[2] = start;
        words[3] = 0;
        words[4] = n;
        words.set(new Uint32Array(values.buffer, values.byteOffset, n * 4), 5);
    }
    else
    {
        words[1] = 8 + args.length * 4;
        words.set(args, 2);
    }
    if (core.audit(words[1], references) !== 1)
    {
        throw new Error('Invalid direct call ' + name);
    }
}
/** @param {any} root @param {any} call */
function inspect(root, call){
    if (call.op !== OP.CALL)
    {
        return;
    }
    const { m: name, a: args, t } = call;
    if (name === 'commands')
    {
        const { input, ids, core } = device(root, t);
        const [bytes, objects = []] = args;
        input.set(bytes);
        ids.set(objects);
        const count = core.audit(bytes.byteLength, objects.length);
        if (count < 0)
        {
            throw new Error('Rust rejected ring ' + counters.runs + ' with code ' + count);
        }
        counters.runs++;
        counters.ringRecords += count;
        counters.ringBytes += bytes.byteLength;
    }
    else if (name === 'Reset')
    {
        device(root, t).core.audit_reset_device();
        counters.resets++;
    }
    else if (consumed.has(name) || name === 'DrawPrimitive' || name === 'DrawIndexedPrimitive')
    {
        single(device(root, t), name, args);
        direct[name] = (direct[name] ?? 0) + 1;
    }
    else
    {
        outside[name] = (outside[name] ?? 0) + 1;
    }
}

const chunks = createReadStream(process.argv[2]).pipe(createGunzip({ chunkSize: 1 << 20 }));
for await (const r of captureRecords(chunks))
{
    if (r.kind === CAPTURE.ROOT)
    {
        if (r.json.api !== 'd3d9')
        {
            throw new Error('Expected D3D9 root, found ' + r.json.api);
        }
        readers.set(r.root, createReader({ ref: n=>n, service: ()=>null }));
        counters.roots++;
    }
    if (r.kind === CAPTURE.CALLS)
    {
        readers.get(r.root).read(r.buffer, (/** @type {any} */ call)=>inspect(r.root, call));
        counters.batches++;
        counters.presents += /** @type {any} */ (r.presents);
    }
    if (r.kind === CAPTURE.CLOSE)
    {
        counters.complete = true;
    }
}
/** @type {any} */
const totals = {};
/** @type {any} */
const ring = {};
for (const { counts } of devices.values())
{
    for (const [slot, name] of commands)
    {
        if (counts[slot])
        {
            ring[name] = (ring[name] ?? 0) + counts[slot];
        }
    }
    for (const [i, key] of properties.entries())
    {
        const n = counts[256 + i];
        totals[key] = key.endsWith('Limit') ? Math.max(totals[key] ?? 0, n)
            : (totals[key] ?? 0) + n;
    }
}
for (const [name, count] of Object.entries(direct))
{
    ring[name] -= count;
}
const entries = Object.entries(ring);
const stageRecords = entries.filter(([name])=>consumed.has(name));
const countedOnly = entries.filter(([name])=>!consumed.has(name) && !drawNames.has(name));
const observedDraws = entries.filter(([name])=>drawNames.has(name));
/** @param {any} pairs */
const total = pairs=>pairs.reduce((/** @type {any} */ n, /** @type {any} */ [, count])=>n + count, 0);
if (total(entries) !== counters.ringRecords || !devices.size)
{
    throw new Error('Mismatched or missing command records');
}
console.log(JSON.stringify({ ...counters, devices: devices.size,
    appliedRingState: total(stageRecords), applied: Object.fromEntries(stageRecords),
    observedDraws: Object.fromEntries(observedDraws), countedOnly: Object.fromEntries(countedOnly),
    direct, totals, otherDirectCalls: outside }, null, 2));
