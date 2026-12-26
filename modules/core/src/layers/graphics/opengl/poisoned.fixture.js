/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Loaded before a test, an object let go of throws where it is met (`let-go.itest.js`). */

import { poisonSpares } from '../internal/spares.js';

poisonSpares(true);
