/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A graphics site that works in the run's cache is handed its rooms, and says so
 * when it is not: there is no default room that refuses every request in its place.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUniformPool } from './webgpu/internal/bindings.js';
import { createPresenter } from './webgpu/internal/presenter.js';
import { createFakeDevice } from './webgpu/internal/checked-device.fixture.js';

test('a uniform pool without its staging room throws', ()=>{
    const gpu = createFakeDevice();
    assert.throws(()=>createUniformPool(/** @type {any} */ ({ device: gpu.device, queue: gpu.queue })), /staging/);
});

test('a presenter without its scratches throws', ()=>{
    const gpu = createFakeDevice();
    assert.throws(()=>createPresenter(/** @type {any} */ ({
        device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
        now: ()=>0,
    })), /scratches/);
});

test('a presenter that sends bytes to the GPU\'s thread needs no scratches', ()=>{
    const presenter = createPresenter({ display: { send: ()=>{}, bytes: ()=>null } });
    assert.equal(typeof presenter.show, 'function');
});
