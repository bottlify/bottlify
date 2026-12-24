/*
 * The library of crowded.c: a call guarded. Its handler's tables lie in frames of their own, 64 KiB
 * from its code and from its data, so that only an exception reads them.
 */
#pragma section(".rdata$a", read)
#pragma section(".xdata$z", read)
__declspec(allocate(".rdata$a")) __declspec(dllexport) const unsigned char before[0x10000] = { 1 };
__declspec(allocate(".xdata$z")) __declspec(dllexport) const unsigned char after[0x10000] = { 1 };

__declspec(dllexport) int __cdecl guarded(void (__cdecl *inside)(void))
{
    __try { inside(); return 1; }
    __except (1) { return 7; }
}

int __stdcall library(void *module, unsigned reason, void *reserved)
{
    return 1;
}
