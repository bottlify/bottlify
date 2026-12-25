/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One machine has one card, whoever is asked: DirectDraw, Direct3D 8 and 9, the driver's file,
 * DXGI, the display devices, SetupAPI and the registry, WMI, DxDiag and nvapi, for each card the
 * machine can be shown with, in a 32-bit and a 64-bit program from one source
 * (`test/fixtures/src/card.c` says which calls).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { VIDEO_ADAPTER_NAME, VIDEO_CARDS } from './layers/win32/devices.js';

const MB = 1024 * 1024;

/**
 * What each of them answers: `VVVV:DDDD:SSSSSSSS:RR`, the driver's version and the memory, null
 * for what it does not say.
 *
 * @param {string} name @param {any} options
 * @returns {Promise<{ said: Record<string, (string | null)[]>, nvapi: string }>}
 *     `nvapi`: what the NVIDIA driver's own interface says, or that there is none
 */
async function answers(name, options){
    const app = await createApp({ ...options, executable: new Uint8Array(await readFile(
        new URL(`../test/fixtures/${name}.exe`, import.meta.url))) });
    try
    {
        let output = '';
        app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>{
            output += text;
        });
        const code = await app.run({ timeoutMs: 100000 });
        assert.equal(code, 0, output);
        const lines = output.split('\r\n').filter(Boolean);
        return { nvapi: /** @type {string} */ (lines.pop()),
            said: Object.fromEntries(lines.map(answerOf)) };
    }
    finally
    {
        await app.dispose();
    }
}

/** @param {string} id  A Plug and Play hardware or instance id. */
const fromId = id=>id.replace(
    /^(?:Enum\\)?PCI\\VEN_(.{4})&DEV_(.{4})&SUBSYS_(.{8})&REV_(.{2})(?:\\0000)?$/, '$1:$2:$3:$4')
    .toLowerCase();

/** @param {string} line @returns {[string, (string | null)[]]} */
function answerOf(line){
    if (line.startsWith('dxdiag|'))
    {
        const [who, vendor, device, subsystem, revision, driver, memory, key] = line.split('|');
        const ids = [vendor, device, subsystem].map(part=>part.slice(2))
            .concat(revision.slice(4)).join(':').toLowerCase();
        assert.equal(fromId(key), ids, 'DxDiag\'s own device ID');
        return [who, [ids, driver.split('.').map(Number).join('.'), String(parseInt(memory, 10))]];
    }
    const [who, ids, driver, memory] = line.split(' ');
    return [who, [ids === '-' ? null : fromId(ids), driver === '-' ? null : driver,
        memory === '-' ? null : memory]];
}

/** Who is asked in a 32-bit program; a 64-bit one has no Direct3D 8. */
const ASKED = ['ddraw', 'd3d8', 'd3d9', 'file', 'dxgi', 'budget', 'user32', 'setupapi', 'wmi',
    'dxdiag'];

/** What nvapi says beside each card: the driver as NVIDIA counts it, and the one GPU's name. */
const RELEASES = /** @type {Record<string, number>} */ ({ sm3: 8443, sm4: 10065, sm5: 27061 });

/**
 * @param {any} options @param {string[]} wanted  The ids, the version and the megabytes.
 * @param {number | string | null} [nvapiSays]  Its driver, '-' for one not told; null, no nvapi.
 */
async function everyoneSays(options, wanted,
    nvapiSays = RELEASES[options.gpuProfile] ?? null)
{
    for (const [name, asked] of /** @type {[string, string[]][]} */ ([['card', ASKED],
        ['card64', ASKED.filter(who=>who !== 'd3d8')]]))
    {
        const { said, nvapi } = await answers(name, options);
        assert.equal(nvapi, nvapiSays === null ? 'nvapi absent'
            : `nvapi ${nvapiSays} ${VIDEO_ADAPTER_NAME}`);
        assert.deepEqual(Object.keys(said), asked, name);
        for (const [who, parts] of Object.entries(said))
        {
            assert.ok(parts.some(part=>part !== null), `${name}: ${who} says something`);
            parts.forEach((part, index)=>assert.equal(part ?? wanted[index], wanted[index],
                `${name}: ${who}`));
        }
    }
}

/** In a bottle of 1 GiB. @param {import('./layers/win32/devices.js').KnownCard} card */
const wantedOf = card=>[[[card.vendorId, 4], [card.deviceId, 4], [card.subsystemId, 8],
    [card.revision, 2]].map(([value, digits])=>value.toString(16).padStart(digits, '0')).join(':'),
card.driverVersion, '256'];

for (const [profile, card] of Object.entries(VIDEO_CARDS))
{
    test(`shown as ${profile}'s card, every API names that card, its driver and its memory`,
        { timeout: 200000 }, ()=>everyoneSays({ gpuProfile: profile }, wantedOf(card)));
}

for (const [vendor, id, nvapiSays] of /** @type {[string, string, string | null][]} */ ([
    ['', '0000', null], ['nvidia', '10de', '-'], ['amd', '1002', null]]))
{
    test(`shown as the host's${vendor && `, ${vendor}'s`}, every API gives its vendor alone`,
        { timeout: 200000 }, async()=>{
            const gpu = createFakeDevice();
            await everyoneSays({ device: { device: gpu.device, queue: gpu.queue,
                screen: gpu.screen, canvas: gpu.canvas, adapter: { vendor } } },
            [`${id}:0000:00000000:00`, '1.0.0.0', '256'], nvapiSays);
        });
}

test('a quarter of the bottle\'s RAM is the card\'s memory, for every API',
    { timeout: 200000 }, async()=>{
        await everyoneSays({ gpuProfile: 'sm3', memorySize: 512 * MB },
            [...wantedOf(VIDEO_CARDS.sm3).slice(0, 2), '128']);
    });

test('the memory a bottle names stands above that, for every API',
    { timeout: 200000 }, async()=>{
        await everyoneSays({ gpuProfile: 'sm3', graphics: { videoMemory: 512 } },
            [...wantedOf(VIDEO_CARDS.sm3).slice(0, 2), '512']);
    });
