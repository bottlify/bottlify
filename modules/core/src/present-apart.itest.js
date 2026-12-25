/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A picture of the program's shown from a real space whose frames lie apart in the run's memory
 * (`apartMemory`): its bytes reach the GPU as they are, and nobody asks the memory for more than
 * a frame of them at once, which there is a copy: a desktop's worth of garbage a present.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as cork from '../../cork/src/index.js';
import { FRAME, apartMemory } from './apart-memory.fixture.js';
import { createBackend } from './layers/graphics/webgpu/backend.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { createPresenter } from './layers/graphics/webgpu/internal/presenter.js';

for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
{
    test(`a desktop in frames apart is shown by its pieces, ${bits}-bit`, async t=>{
        const memory = await apartMemory({ engine: cork, bits });
        t.after(()=>memory.close());
        const [width, height, pitch] = [640, 480, 640 * 4 + 12];
        const buffer = memory.base + FRAME - 36;
        const picture = Uint8Array.from({ length: pitch * height }, (_, at)=>at * 31 >>> 3);
        memory.memory.writeBytes(buffer, picture);
        const { asked } = memory;
        asked.length = 0;
        memory.memory.window(buffer, 2 * FRAME);
        assert.deepEqual(asked.splice(0), [2 * FRAME], 'what is asked for whole is seen here');

        const gpu = createFakeDevice();
        const backend = createBackend({ scratches: memory.rooms.scratches, device: gpu.device,
            queue: gpu.queue, presentTo: ()=>{}, now: ()=>0 });
        /** @type {(() => void)[]} */
        const armed = [];
        const presenter = createPresenter({ scratches: memory.rooms.scratches,
            backend: ()=>backend, foldRuns: memory.guest.foldRuns,
            schedule: flush=>armed.push(flush) });
        presenter.present({ buffer, width, height, pitch, bitCount: 32, palette: null });
        armed.forEach(flush=>flush());

        const { bytes } = gpu.of('writeTexture').at(-1);
        assert.equal(bytes.length, width * height * 4);
        let wrong = 0;
        for (let y = 0; y < height; y++)
        {
            for (let x = 0; x < width * 4; x++)
            {
                wrong += Number(bytes[y * width * 4 + x]
                    !== (x % 4 === 3 ? 0xff : picture[y * pitch + x]));
            }
        }
        assert.equal(wrong, 0);
        assert.deepEqual(asked.filter(length=>length > FRAME), []);
    });
}
