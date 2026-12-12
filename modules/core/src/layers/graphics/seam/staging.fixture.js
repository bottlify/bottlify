/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run's memory for a test's graphics services (`run`), where `createFields` puts a
 * structure together before it is written. Tests only.
 */

import { createMemory } from '@bottlify/cellar';

export const stagingRun = await createMemory({ memory: { hot: 8 << 20 } });
