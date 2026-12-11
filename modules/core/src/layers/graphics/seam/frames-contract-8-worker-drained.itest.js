/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The frames gate of Direct3D 8 recorded for a graphics worker, the guest code's command
 * rings played between calls as the engine plays them between turns
 * (`frames-contract.itest.js`).
 */

import { D3D8 } from './guest-machine.itest.js';
import { frameGate } from './frames-contract.itest.js';

frameGate(D3D8, 'workerDrained');
