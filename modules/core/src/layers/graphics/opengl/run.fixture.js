/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run's memory for a test's OpenGL contexts (`GlContextOptions.run`), where
 * their matrices are placed. Tests only.
 */

import { createMemory } from '@bottlify/cellar';

export const glRun = await createMemory({ memory: { hot: 16 << 20 } });
