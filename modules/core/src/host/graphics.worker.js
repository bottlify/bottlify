/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import '../system/last-words.js';
import { tickFrameClock } from './frame-clock.js';
import { joinGraphics } from './graphics-service.js';

joinGraphics(/** @type {any} */ (globalThis), { gpu: /** @type {any} */ (navigator).gpu,
    clockAt: tickFrameClock });
