/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * Memory past 4 GiB for a 64-bit program, as a Unity player reserves its heap:
 * address space is reserved until a block of it lies there. Null where none does.
 */

__declspec(dllimport) void *__stdcall VirtualAlloc(void *address, unsigned long long size,
    unsigned long type, unsigned long protect);

static void *far_memory(unsigned long long bytes)
{
    for (int i = 0; i < 16; i++)
    {
        char *block = VirtualAlloc(0, 0x1ffff000, 0x2000 /* MEM_RESERVE */, 4);
        if ((unsigned long long)block >> 32)
        {
            return VirtualAlloc(block, bytes, 0x1000 /* MEM_COMMIT */, 4 /* PAGE_READWRITE */);
        }
    }
    return 0;
}
