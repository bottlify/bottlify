/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import '../system/last-words.js';
import { tickFrameClock } from './frame-clock.js';
import { joinGraphics } from './graphics-service.js';
import { servePorts } from './page-graphics.js';

const serving = { alone: async()=>false };
const scope = servePorts(globalThis, ()=>serving.alone());
// Opened by the page before there is a run to join: who attaches it says where that fails.
joinGraphics(scope, { gpu: /** @type {any} */ (navigator).gpu,
    clockAt: tickFrameClock }, Infinity, serving);
