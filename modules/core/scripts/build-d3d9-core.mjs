/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Build the stand-alone D3D9 probe. Slots and render state IDs come from the JS device. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { D3D7_COMMANDS } from '../src/layers/graphics/d3d7/commands.js';
import { D3D8_COMMANDS } from '../src/layers/graphics/d3d8/commands.js';
import { COMMANDS, commandSlot } from '../src/layers/graphics/d3d9/commands.js';
import { stampOf } from '../src/layers/graphics/internal/command-table.js';
import { stamped } from './stamped.mjs';
import { D3DRS } from '../src/layers/graphics/d3d9/constants.js';
import { DEFAULT_RENDER_STATES } from '../src/layers/graphics/d3d9/renderstates.js';
import { D3DTSS9, SAMPLER_STATE_KEY, addDirect3D9StageDefaults }
    from '../src/layers/graphics/d3d9/samplerstates.js';
import { UNREAD_STATES, unreadState } from '../src/layers/graphics/d3d9-core/unread-states.js';
import { createDefaultStageStates } from '../src/layers/graphics/d3d8/stagestates.js';

const root = fileURLToPath(new URL('../src/layers/graphics/d3d9-core/', import.meta.url));
const compiler = execFileSync('rustc', ['-vV']).toString();
if (!compiler.startsWith('rustc 1.100.1 '))
{
    throw new Error('D3D replay requires rustc 1.100.1');
}
const sys = execFileSync('rustc', ['--print', 'sysroot']).toString().trim();
const library = join(sys, 'lib', 'rustlib', 'src', 'rust', 'library');
const hash = /commit-hash: (\w+)/.exec(compiler)?.[1];
const dir = mkdtempSync(join(tmpdir(), 'd3d9-compile-'));
try
{
    const paths = [`--remap-path-prefix=${dir}=.`,
        `--remap-path-prefix=${library}=/rustc/${hash}/library`];
    const codes = [];
    for (const name of ['BeginScene', 'EndScene', 'SetRenderState', 'SetFVF', 'Clear',
        'SetViewport', 'SetScissorRect', 'SetTransform', 'MultiplyTransform',
        'StretchRect', 'SetRenderTarget', 'SetDepthStencilSurface', 'SetTexture', 'SetSamplerState',
        'SetTextureStageState', 'SetLight', 'LightEnable', 'SetMaterial', 'SetClipPlane',
        'SetSoftwareVertexProcessing',
        'Texture.AddDirtyRect', 'VolumeTexture.AddDirtyBox',
        'SetVertexDeclaration', 'Buffer.Rename', 'SetStreamSource', 'SetIndices',
        'SetStreamSourceFreq', 'DrawPrimitive', 'DrawIndexedPrimitive',
        'SetVertexShader', 'SetPixelShader', 'SetVertexShaderConstantF', 'SetPixelShaderConstantF',
        'SetVertexShaderConstantI', 'SetPixelShaderConstantI',
        'SetVertexShaderConstantB', 'SetPixelShaderConstantB',
        'DrawPrimitiveUP', 'DrawIndexedPrimitiveUP'])
    {
        const key = name.toUpperCase().replace('.', '_');
        codes.push('const ' + key + ': u32 = ' + commandSlot(name) + ';');
    }
    for (const name of ['ALPHAFUNC', 'ALPHATESTENABLE', 'ALPHAREF', 'DITHERENABLE',
        'POINTSIZE', 'POINTSIZE_MIN', 'POINTSIZE_MAX', 'POINTSPRITEENABLE',
        'STENCILENABLE', 'STENCILFAIL', 'STENCILZFAIL', 'STENCILPASS', 'STENCILFUNC',
        'STENCILREF', 'STENCILMASK', 'STENCILWRITEMASK', 'SLOPESCALEDEPTHBIAS', 'BLENDOP',
        'FOGENABLE', 'FOGCOLOR', 'FOGTABLEMODE', 'FOGSTART', 'FOGEND', 'FOGDENSITY',
        'FOGVERTEXMODE', 'RANGEFOGENABLE',
        'AMBIENT', 'COLORVERTEX', 'VERTEXBLEND', 'INDEXEDVERTEXBLENDENABLE', 'TWEENFACTOR',
        'DIFFUSEMATERIALSOURCE', 'AMBIENTMATERIALSOURCE',
        'EMISSIVEMATERIALSOURCE', 'NORMALIZENORMALS',
        'SPECULARENABLE', 'SPECULARMATERIALSOURCE', 'LOCALVIEWER',
        'CLIPPING', 'CLIPPLANEENABLE',
        'CULLMODE', 'LIGHTING', 'SHADEMODE', 'FILLMODE',
        'ZFUNC', 'ZENABLE', 'ZWRITEENABLE', 'SRCBLEND',
        'DEPTHBIAS', 'SEPARATEALPHABLENDENABLE', 'SRCBLENDALPHA', 'DESTBLENDALPHA',
        'BLENDOPALPHA', 'BLENDFACTOR', 'CCW_STENCILFUNC', 'CCW_STENCILFAIL', 'CCW_STENCILPASS',
        'CCW_STENCILZFAIL', 'TWOSIDEDSTENCILMODE', 'COLORWRITEENABLE1', 'COLORWRITEENABLE2',
        'COLORWRITEENABLE3', 'DESTBLEND', 'ALPHABLENDENABLE',
        'SCISSORTESTENABLE', 'COLORWRITEENABLE', 'SRGBWRITEENABLE'])
    {
        codes.push('const ' + name + ': u32 = ' + D3DRS[name] + ';');
    }
    // What no draw does, by the state and the one value it is no matter of.
    codes.push('const UNREAD_RS: &[(u32, u32, &str)] = &[' + UNREAD_STATES
        .filter(one=>one.still !== undefined).map(one=>`(${one.state}, ${one.still}, ${
            JSON.stringify(unreadState(one))})`) + '];');
    // Clear stores one linear byte per channel. Match the JS sRGB transfer before rounding.
    const srgb = Array.from({ length: 256 }, (_, i)=>{
        const x = i / 255;
        return Math.round(255*(x <= 0.0031308 ? x*12.92 : 1.055*x**(1/2.4)-0.055));
    });
    codes.push('const SRGB_CLEAR: [u32; 256] = [' + srgb + '];');
    // Keep sparse state IDs, stage zero's cascade and sampler defaults in sync with JS.
    const max = Math.max(...DEFAULT_RENDER_STATES.map(row=>row.state))+1;
    const values = Array(max).fill(0);
    const valid = Array(max).fill(false);
    for (const { state, value } of DEFAULT_RENDER_STATES)
    {
        valid[state] = true;
        values[state] = value >>> 0;
    }
    const known = Array(33).fill(false);
    const stages = Array.from({ length: 8 }, (_, stage)=>{
        const defaults = addDirect3D9StageDefaults(createDefaultStageStates(stage));
        const row = Array(33).fill(0);
        for (const type of Object.values(D3DTSS9))
        {
            known[type] = true;
            row[type] = defaults.get(type) >>> 0;
        }
        return row;
    });
    const samplers = addDirect3D9StageDefaults(createDefaultStageStates(0));
    const sampler = SAMPLER_STATE_KEY.map(id=>samplers.get(id) >>> 0);
    codes.push('const N_RS: usize = ' + max + ';',
        'const DEFAULT_RS: [u32; N_RS] = [' + values + '];',
        'const VALID_RS: [bool; N_RS] = [' + valid + '];',
        'const VALID_TSS: [bool; 33] = [' + known + '];',
        'const DEFAULT_TSS: [[u32; 33]; 8] = ' + JSON.stringify(stages) + ';',
        'const DEFAULT_SAMPLER: [u32; 14] = [' + sampler + '];');
    const shapes = Array(256).fill('(255, 0)');
    for (const [name, entry] of Object.entries(COMMANDS))
    {
        if (entry.copiedObjects || commandSlot(name) >= shapes.length)
        {
            throw new Error('D3D9 audit needs a new object layout for ' + name);
        }
        shapes[commandSlot(name)] = '(' + entry.args + ', ' + (entry.objects?.length ?? 0) + ')';
    }
    codes.push('const AUDIT_SHAPE: [(u8,u8); 256] = [' + shapes.join(',') + '];');
    writeFileSync(join(dir, 'codes.rs'), codes.join('\n'));
    const legacy = [];
    for (const [api, set] of /** @type {const} */ ([[7, D3D7_COMMANDS], [8, D3D8_COMMANDS]]))
    {
        const slots = Array(256).fill('MISSING');
        const objects = Array(256).fill(255);
        for (const [name, entry] of Object.entries(set.COMMANDS))
        {
            const slot = set.commandSlot(name);
            if (slot >= slots.length || slots[slot] !== 'MISSING' || entry.copiedObjects)
            {
                throw new Error('Unknown legacy command layout ' + name);
            }
            const aliases = {
                SetVertexShaderConstant: 'SetVertexShaderConstantF',
                SetPixelShaderConstant: 'SetPixelShaderConstantF',
                CopyRects: 'StretchRect',
            };
            const key = (aliases[/** @type {keyof typeof aliases} */ (name)] ?? name)
                .toUpperCase().replace('.', '_');
            slots[slot] = key;
            objects[slot] = entry.objects?.length ?? 0;
        }
        legacy.push(`const V${api}: [u32; 256] = [${slots.join(',')}];`,
            `pub const OBJECTS${api}: [u8; 256] = [${objects.join(',')}];`,
            `const STAMP${api}: u32 = 0x${stampOf(set).split(':')[1]};`);
    }
    writeFileSync(join(dir, 'legacy-codes.rs'), legacy.join('\n'));
    for (const name of [
        'legacy.rs', 'lib.rs', 'process.rs', 'process-math.rs', 'buffers.rs', 'declarations.rs',
        'stages.rs', 'audit.rs', 'textures.rs', 'reached.rs', 'regions.rs', 'targets.rs',
        'bytecode.rs', 'combiner.rs', 'com.rs', 'translate.rs', 'blit.wgsl', 'clip.wgsl',
        'blend.wgsl', 'fixed.wgsl', 'fog.wgsl', 'srgb.wgsl', 'fixed.rs', 'block.rs'])
    {
        writeFileSync(join(dir, name), readFileSync(join(root, name)));
    }
    // Link the target's scalar math into the no_std device. The math
    // archive has no device state, allocator use or host callbacks.
    execFileSync('rustc', [...paths, '--edition=2021', '--crate-type=staticlib', '--target',
        'wasm32-unknown-unknown', '-Dwarnings', '-Copt-level=3', '-Cpanic=abort', '-Cstrip=symbols',
        '-Clto=fat', '-o', 'math.a', 'process-math.rs'], { cwd: dir, stdio: 'inherit' });
    execFileSync('rustc', [...paths, '--edition=2021', '--crate-type=cdylib', '--target',
        'wasm32-unknown-unknown', '-Dwarnings', '-Copt-level=3', '-Cpanic=abort', '-Cstrip=symbols',
        '-Clto=fat', '-Clink-arg=math.a', '-o', 'd3d9.wasm', 'lib.rs'],
    { cwd: dir, stdio: 'inherit' });
    // The guest must receive ProcessVertices bytes synchronously. Ship
    // a separate kernel for lazy instantiation by the recording worker.
    // Keep both builds on precisely the same generated state IDs. Public
    // constants here are compile-time values only, never WASM exports.
    writeFileSync(join(dir, 'record-codes.rs'), codes.map(line=>'pub ' + line).join('\n'));
    const recorder = 'process-recorder.rs';
    writeFileSync(join(dir, recorder), readFileSync(join(root, recorder)));
    execFileSync('rustc', [...paths, '--edition=2021', '--crate-type=cdylib', '--target',
        'wasm32-unknown-unknown', '-Dwarnings', '-Copt-level=3', '-Cpanic=abort', '-Cstrip=symbols',
        '-Clto=fat', '-Clink-arg=math.a', '-Clink-arg=-zstack-size=524288',
        '-o', 'record.wasm', recorder], { cwd: dir, stdio: 'inherit' });
    const data = readFileSync(join(dir, 'record.wasm'));
    const file = join(root, 'd3d9-record.wasm');
    if (process.argv.includes('--check'))
    {
        if (!data.equals(readFileSync(file)))
        {
            throw new Error('D3D9 recorder is stale');
        }
    }
    else
    {
        writeFileSync(file, data);
    }
    writeFileSync(join(dir, 'processor.rs'), readFileSync(join(root, 'processor.rs')));
    execFileSync('rustc', [...paths, '--edition=2021', '--crate-type=cdylib', '--target',
        'wasm32-unknown-unknown', '-Dwarnings', '-Copt-level=s', '-Cpanic=abort', '-Cstrip=symbols',
        '-Clto=fat', '-Clink-arg=-zstack-size=16384', '-o', 'processor.wasm', 'processor.rs'],
    { cwd: dir, stdio: 'inherit' });
    const cpu = readFileSync(join(dir, 'processor.wasm'));
    const cpuFile = join(root, 'processor.wasm');
    const output = join(root, 'd3d9.wasm');
    const native = stamped(readFileSync(join(dir, 'd3d9.wasm')),
        stampOf({ COMMANDS, commandSlot }));
    const bytes = stamped(stamped(native, stampOf(D3D7_COMMANDS)), stampOf(D3D8_COMMANDS));
    for (const path of ['/Users/', '/private/', '/home/', sys, dir])
    {
        if (cpu.includes(path) || data.includes(path) || bytes.includes(path))
        {
            throw new Error('Local path in the compiled device');
        }
    }
    if (process.argv.includes('--check'))
    {
        if (!cpu.equals(readFileSync(cpuFile)))
        {
            throw new Error('D3D7 processor is stale');
        }
        if (!bytes.equals(readFileSync(output)))
        {
            throw new Error('d3d9.wasm is stale or the compiler differs (rustc 1.100.1)');
        }
    }
    else
    {
        writeFileSync(cpuFile, cpu);
        writeFileSync(output, bytes);
    }
}
finally
{
    rmSync(dir, { recursive: true, force: true });
}
