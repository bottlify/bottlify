/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate for what is given back to a GPU more than one owner draws on, neither too
 * early - a submit that names a destroyed object is refused (`checked-device.fixture.js`), and
 * the frame lost is another's - nor left behind: a process that ends while its frames
 * wait for their pipelines, and a texture two devices share.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    PLACES, RESOURCES, modernDrawing, modernTarget, runOn, seeded,
} from './gpu-programs.fixture.js';
import { S_OK } from './d3d10/constants.js';
import { takeRefusals } from './webgpu/internal/checked-device.fixture.js';

/** @param {number} ms */
const waited = ms=>new Promise(resolve=>setTimeout(resolve, ms));

for (const [apiName, programOf] of Object.entries(RESOURCES))
{
    for (const where of PLACES)
    {
        test(`${apiName} drawn on the ${where}: a process that ends with frames waiting for their`
            + ' pipelines leaves nothing, and spoils no frame of the process beside it',
        { timeout: 60_000 }, async t=>{
            for (const seed of [1, 2, 3, 4])
            {
                const { gpu, held, process, end } = await runOn(t, where,
                    { features: ['texture-compression-bc'], pipelineDelayMs: 15 });
                const next = seeded(seed * 104729);
                const [ending, staying] = [await process(), await process()];
                const programs = [programOf(ending), programOf(staying)];
                /** @type {any[][]} */
                const live = [[], []];
                /** @param {number} which @param {number} steps */
                const play = (which, steps)=>{
                    const program = programs[which];
                    for (let step = 0; step < steps; step++)
                    {
                        live[which].push(program.make(next));
                        program.use(live[which][next(live[which].length)], next);
                        if (next(3) === 0)
                        {
                            program.drop(live[which].splice(next(live[which].length), 1)[0]);
                        }
                        if (next(4) === 0)
                        {
                            program.present();
                        }
                    }
                    program.present();
                };
                await programs[1].show();
                play(0, 12);
                play(1, 6);
                // Nothing let go of, or the device too: either way its frames still wait.
                if (seed % 2 === 0)
                {
                    live[0].splice(0).forEach(one=>programs[0].drop(one));
                    programs[0].close();
                }
                await waited(next(12));
                await ending.leave();
                const before = gpu.count('submit');
                play(1, 6);
                await programs[1].show();
                await waited(40);
                assert.ok(gpu.count('submit') > before, 'the one beside it drew on');
                assert.deepEqual(gpu.errors, [], `seed ${seed}`);
                await end();
                assert.deepEqual(held.named(), [], `seed ${seed}: left on the device`);
            }
        });
    }
}

// On the engine thread the device goes with the process, and its waiting frames with it.
test('two Direct3D 11 devices drawn on the graphics worker: a process that ends with a frame of one'
    + ' waiting for its pipelines submits it whole, however many the other drew',
{ timeout: 60_000 }, async t=>{
    const { gpu, held, process, end } = await runOn(t, 'graphics worker', { pipelineDelayMs: 30 });
    const { api, leave } = await process();
    const root = api.create('d3d10', {});
    const devices = [0, 1].map(()=>{
        /** @type {any} */
        const out = { wantDevice: true, wantContext: true };
        assert.equal(root.CreateDevice11(null, 1, null, 0, [0xb000], out), S_OK);
        return { ...out, drawing: modernDrawing(out.device) };
    });
    const [{ device, context, drawing }, late] = devices;
    for (let frame = 0; frame < 6; frame++)
    {
        drawing.draw(context, {});
        context.Flush();
    }
    await device.idle();
    const draws = gpu.count('draw');
    late.drawing.draw(late.context, {});
    late.context.Flush();
    // Played there, its pipelines not yet compiled.
    await waited(10);
    await leave();
    await waited(60);
    assert.equal(gpu.count('draw'), draws + 1, 'the last frame is drawn');
    assert.deepEqual(takeRefusals(), []);
    assert.deepEqual(gpu.errors, []);
    await end();
    assert.deepEqual(held.named(), [], 'left on the device');
});

for (const where of PLACES)
{
    test(`two Direct3D 11 devices drawn on the ${where} share textures, each letting go of its`
        + ' own objects when it likes', { timeout: 60_000 }, async t=>{
        for (const seed of [1, 2, 3, 4, 5, 6])
        {
            const { gpu, held, process, end } = await runOn(t, where,
                { pipelineDelayMs: seed % 2 });
            const { api } = await process();
            const root = api.create('d3d10', {});
            const next = seeded(seed * 15485863);
            const devices = [0, 1].map(()=>{
                /** @type {any} */
                const out = { wantDevice: true, wantContext: true };
                assert.equal(root.CreateDevice11(null, 1, null, 0, [0xb000], out), S_OK);
                return { ...out, drawing: modernDrawing(out.device),
                    objects: /** @type {any[]} */ ([]), gone: false };
            });
            let drawn = 0;
            for (let step = 0; step < 160; step++)
            {
                const which = next(2);
                const one = devices[which];
                const other = devices[1 - which];
                const choice = next(12);
                if (one.gone)
                {
                    continue;
                }
                const { device, context, drawing, objects } = one;
                if (choice < 2 && !other.gone)
                {
                    const resource = drawing.made('CreateTexture2D',
                        { ...modernTarget(4 << next(4)), MiscFlags: 0x2 }, null);
                    /** @type {any} */
                    const shared = {};
                    assert.equal(resource.GetSharedHandle(shared), S_OK);
                    for (const [holder, over] of [[one, resource],
                        [other, other.drawing.made('OpenSharedResource', shared.handle)]])
                    {
                        holder.objects.push({ resource: over,
                            sampled: holder.drawing.made('CreateShaderResourceView', over, null),
                            target: holder.drawing.made('CreateRenderTargetView', over, null) });
                    }
                }
                else if (choice < 8 && objects.length > 0)
                {
                    const { target, sampled } = objects[next(objects.length)];
                    context.ClearRenderTargetView(target, [1, 0, 0, 1]);
                    drawing.draw(context, { sampled });
                    drawn++;
                }
                else if (choice < 10 && objects.length > 0)
                {
                    const [gone] = objects.splice(next(objects.length), 1);
                    Object.values(gone).forEach(object=>object.release());
                }
                else if (choice === 10)
                {
                    context.Flush();
                    if (next(3) === 0)
                    {
                        await device.idle();
                    }
                }
                else if (step > 100 && next(4) === 0)
                {
                    objects.splice(0).forEach((/** @type {any} */ gone)=>
                        Object.values(gone).forEach(object=>object.release()));
                    context.Flush();
                    drawing.release();
                    context.release();
                    device.release();
                    one.gone = true;
                }
            }
            await waited(20);
            assert.ok(drawn > 10 && gpu.count('draw') > 10, `seed ${seed}: ${drawn} drawn`);
            assert.deepEqual(gpu.errors, [], `seed ${seed}`);
            await end();
            assert.deepEqual(held.named(), [], `seed ${seed}: left on the device`);
        }
    });
}
