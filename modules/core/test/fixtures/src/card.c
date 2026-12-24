/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * Which card the machine has, asked of everyone who says it, from one source at both widths:
 * a line each of who answered, the vendor, device, subsystem and revision, the driver's
 * version and the memory in megabytes, "-" for what it does not say (video-card.itest.js).
 * Every library is loaded by name, so that one the machine lacks is a line too. The exit
 * code counts the calls that failed.
 *
 * Written against the interfaces' slots rather than their headers, which this build does
 * not have.
 */

typedef unsigned char BYTE;
typedef unsigned long DWORD;
typedef unsigned int UINT;
typedef unsigned short WCHAR;
typedef long HRESULT;
typedef void *HANDLE;
#ifdef _WIN64
typedef unsigned long long SIZE_T;
#else
typedef unsigned int SIZE_T;
#endif
#define API __stdcall
#define IMPORT __declspec(dllimport)
typedef struct { DWORD a; WCHAR b, c; BYTE d[8]; } GUID;

IMPORT void API ExitProcess(UINT code);
IMPORT HANDLE API GetStdHandle(DWORD which);
IMPORT int API WriteFile(HANDLE file, const void *data, DWORD length, DWORD *written, void *over);
IMPORT HANDLE API LoadLibraryA(const char *name);
IMPORT void *API GetProcAddress(HANDLE module, const char *name);

#define METHOD(object, slot, type) ((type)(*(void ***)(object))[slot])
#define CALL(library, name, type) ((type)GetProcAddress(LoadLibraryA(library), name))

static const GUID IID_IDirectDraw7 = { 0x15e65ec0, 0x3b9c, 0x11d2,
    { 0xb9, 0x2f, 0x00, 0x60, 0x97, 0x97, 0xea, 0x5b } };
static const GUID IID_IDXGIFactory = { 0x7b7166ec, 0x21c7, 0x44ae,
    { 0xb2, 0x1a, 0xc9, 0xae, 0x32, 0x1a, 0xe3, 0x69 } };
static const GUID IID_IDXGIAdapter3 = { 0x645967a4, 0x1392, 0x4310,
    { 0xa7, 0x98, 0x80, 0x53, 0xce, 0x3e, 0x93, 0xfd } };
static const GUID IID_ID3D10Device = { 0x9b7e4c0f, 0x342c, 0x4106,
    { 0xa1, 0x9f, 0x4f, 0x27, 0x04, 0xf6, 0x89, 0xf0 } };
static const GUID GUID_DEVCLASS_DISPLAY = { 0x4d36e968, 0xe325, 0x11ce,
    { 0xbf, 0xc1, 0x08, 0x00, 0x2b, 0xe1, 0x03, 0x18 } };
static const GUID CLSID_WbemLocator = { 0x4590f811, 0x1d3a, 0x11d0,
    { 0x89, 0x1f, 0x00, 0xaa, 0x00, 0x4b, 0x2e, 0x24 } };
static const GUID IID_IWbemLocator = { 0xdc12a687, 0x737f, 0x11cf,
    { 0x88, 0x4d, 0x00, 0xaa, 0x00, 0x4b, 0x2e, 0x24 } };
static const GUID CLSID_DxDiagProvider = { 0xa65b8071, 0x3bfe, 0x4213,
    { 0x9a, 0x5b, 0x49, 0x1d, 0xa4, 0x46, 0x1c, 0xa7 } };
static const GUID IID_IDxDiagProvider = { 0x9c6b4cb0, 0x23f8, 0x49cc,
    { 0xa3, 0xed, 0x45, 0xa5, 0x50, 0x00, 0xa6, 0xd2 } };

static int failures = 0;
static BYTE block[0x1000];
static char driver[64];

static void say(const char *text)
{
    DWORD length = 0, written;
    while (text[length])
    {
        length++;
    }
    WriteFile(GetStdHandle((DWORD)-11), text, length, &written, 0);
}

static void number(DWORD value, DWORD base, int least)
{
    char text[12];
    int at = 11;
    text[at] = 0;
    do
    {
        text[--at] = "0123456789abcdef"[value % base];
        value /= base;
        least--;
    } while (value || least > 0);
    say(text + at);
}

static void clear(void)
{
    for (volatile BYTE *byte = block; byte < block + sizeof block; byte++)
    {
        *byte = 0;
    }
}

/* Whether a call went through; one that did not is a line and counted. */
static int went(const char *who, int ok)
{
    if (!ok)
    {
        say("FAIL ");
        say(who);
        say("\r\n");
        failures++;
    }
    return ok;
}

static void version(DWORD high, DWORD low)
{
    number(high >> 16, 10, 1);
    say(".");
    number(high & 0xffff, 10, 1);
    say(".");
    number(low >> 16, 10, 1);
    say(".");
    number(low & 0xffff, 10, 1);
}

/* An identifier from its driver version on, which every generation lays out alike. */
static void identifier(const char *who, const DWORD *at)
{
    say(who);
    say(" ");
    number(at[2], 16, 4);
    say(":");
    number(at[3], 16, 4);
    say(":");
    number(at[4], 16, 8);
    say(":");
    number(at[5], 16, 2);
    say(" ");
    version(at[1], at[0]);
    say(" ");
}

static void megabytes(DWORD bytes)
{
    number(bytes >> 20, 10, 1);
    say("\r\n");
}

static void wide(const WCHAR *text)
{
    char one[2] = { 0, 0 };
    for (; *text; text++)
    {
        one[0] = (char)*text;
        say(one);
    }
}

static void ddraw(void)
{
    void *draw = 0;
    DWORD caps[4] = { 0x10004000, 0, 0, 0 }, total = 0, left = 0;
    CALL("ddraw.dll", "DirectDrawCreateEx", HRESULT(API *)(void *, void **, const GUID *, void *))(
        0, &draw, &IID_IDirectDraw7, 0);
    clear();
    if (went("ddraw", draw && METHOD(draw, 27, HRESULT(API *)(void *, void *, DWORD))(
        draw, block, 0) >= 0 && METHOD(draw, 23, HRESULT(API *)(void *, DWORD *, DWORD *,
        DWORD *))(draw, caps, &total, &left) >= 0))
    {
        identifier("ddraw", (DWORD *)(block + 0x400));
        megabytes(total);
    }
}

static void direct3d(const char *who, const char *library, const char *create, UINT sdk,
    UINT version_at, UINT create_device)
{
    void *(API *make)(UINT) = CALL(library, create, void *(API *)(UINT));
    void *root = make ? make(sdk) : 0, *device = 0;
    clear();
    /* D3DPRESENT_PARAMETERS, which Direct3D 9 put a multisample quality into. */
    int nine = create_device == 16, at = 0;
    HANDLE window = CALL("user32.dll", "CreateWindowExA", HANDLE(API *)(DWORD, const char *,
        const char *, DWORD, int, int, int, int, HANDLE, HANDLE, HANDLE, void *))(
        0, "STATIC", "card", 0, 0, 0, 64, 64, 0, 0, 0, 0);
    struct { UINT width, height, format, count, samples, more[2]; } *shape = (void *)block;
    shape->width = shape->height = 64;
    shape->format = 22;
    shape->count = 1;
    shape->more[nine] = 1;
    BYTE *rest = block + (nine ? 28 : 24);
#ifdef _WIN64
    rest = block + 32;
#endif
    *(HANDLE *)rest = window;
    *(int *)(rest + sizeof(HANDLE)) = 1;
    went("a device", root && METHOD(root, create_device, HRESULT(API *)(void *, UINT, UINT,
        HANDLE, DWORD, void *, void **))(root, 0, 1, window, 0x20, block, &device) >= 0);
    DWORD memory = device ? METHOD(device, 4, UINT(API *)(void *))(device) : 0;
    clear();
    if (went(who, root && METHOD(root, 5, HRESULT(API *)(void *, UINT, DWORD, void *))(
        root, 0, 0, block) >= 0))
    {
        for (; block[at] && at < 63; at++)
        {
            driver[at] = (char)block[at];
        }
        driver[at] = 0;
        identifier(who, (DWORD *)(block + version_at));
        megabytes(memory);
    }
}

/* The version resource of the file Direct3D names the driver by. */
static void driver_file(void)
{
    void *fixed = 0;
    UINT length = 0;
    clear();
    if (went("file", CALL("version.dll", "GetFileVersionInfoA", int(API *)(const char *, DWORD,
        DWORD, void *))(driver, 0, sizeof block, block)
        && CALL("version.dll", "VerQueryValueA", int(API *)(const void *, const char *, void **,
        UINT *))(block, "\\", &fixed, &length)))
    {
        say("file - ");
        version(((DWORD *)fixed)[2], ((DWORD *)fixed)[3]);
        say(" -\r\n");
    }
}

static void dxgi(void)
{
    void *factory = 0, *adapter = 0, *third = 0;
    DWORD umd[2] = { 0, 0 };
    unsigned long long budget[4] = { 0, 0, 0, 0 };
    CALL("dxgi.dll", "CreateDXGIFactory", HRESULT(API *)(const GUID *, void **))(
        &IID_IDXGIFactory, &factory);
    clear();
    if (went("dxgi", factory && METHOD(factory, 7, HRESULT(API *)(void *, UINT, void **))(
        factory, 0, &adapter) >= 0
        && METHOD(adapter, 8, HRESULT(API *)(void *, void *))(adapter, block + 8) >= 0
        && METHOD(adapter, 9, HRESULT(API *)(void *, const GUID *, DWORD *))(
            adapter, &IID_ID3D10Device, umd) >= 0
        && METHOD(adapter, 0, HRESULT(API *)(void *, const GUID *, void **))(
            adapter, &IID_IDXGIAdapter3, &third) >= 0
        && METHOD(third, 14, HRESULT(API *)(void *, UINT, UINT, void *))(
            third, 0, 0, budget) >= 0))
    {
        DWORD *ids = (DWORD *)(block + 8 + 0x100 - 8);
        SIZE_T dedicated = *(SIZE_T *)(block + 8 + 0x110);
        /* The two dwords before the ids are the description's end, not written by it. */
        ids[0] = umd[0];
        ids[1] = umd[1];
        identifier("dxgi", ids);
        megabytes((DWORD)dedicated);
        say("budget - - ");
        megabytes((DWORD)budget[0]);
    }
}

static void user32(void)
{
    clear();
    *(DWORD *)block = 424;
    if (went("user32", CALL("user32.dll", "EnumDisplayDevicesA", int(API *)(const char *, DWORD,
        void *, DWORD))(0, 0, block, 0)))
    {
        say("user32 ");
        say((char *)block + 168);
        say(" - -\r\n");
    }
}

/* The one display device of the set, and the driver key the registry keeps of it. */
static void setupapi(void)
{
    struct { DWORD size; GUID class; DWORD node; SIZE_T reserved; } device;
    HANDLE key = 0;
    static char path[160] = "SYSTEM\\CurrentControlSet\\Control\\Class\\";
    DWORD length = sizeof block, type = 0;
    int at = 0;
    HANDLE set = CALL("setupapi.dll", "SetupDiGetClassDevsA", HANDLE(API *)(const GUID *,
        const char *, HANDLE, DWORD))(&GUID_DEVCLASS_DISPLAY, 0, 0, 2);
    int(API *next)(HANDLE, DWORD, void *) = CALL("setupapi.dll", "SetupDiEnumDeviceInfo",
        int(API *)(HANDLE, DWORD, void *));
    clear();
    device.size = sizeof device;
    if (!went("setupapi", next(set, 0, &device) && CALL("setupapi.dll",
        "SetupDiGetDeviceInstanceIdA", int(API *)(HANDLE, void *, char *, DWORD, DWORD *))(
        set, &device, (char *)block, sizeof block, 0)))
    {
        return;
    }
    say("setupapi ");
    say((char *)block);
    say(" ");
    while (path[at])
    {
        at++;
    }
    CALL("setupapi.dll", "SetupDiGetDeviceRegistryPropertyA", int(API *)(HANDLE, void *, DWORD,
        DWORD *, void *, DWORD, DWORD *))(set, &device, 9, 0, path + at, 100, 0);
    CALL("advapi32.dll", "RegOpenKeyExA", long(API *)(HANDLE, const char *, DWORD, DWORD,
        HANDLE *))((HANDLE)(SIZE_T)0x80000002, path, 0, 0x20019, &key);
    clear();
    CALL("advapi32.dll", "RegQueryValueExA", long(API *)(HANDLE, const char *, DWORD *, DWORD *,
        void *, DWORD *))(key, "DriverVersion", 0, &type, block, &length);
    say((char *)block);
    say(" -\r\n");
    went("one display device", !next(set, 1, &device));
}

typedef struct { WCHAR type, reserved[3]; union { DWORD value; const WCHAR *text; void *room[2]; }; }
    VARIANT;

static void wmi(void)
{
    void *locator = 0, *services = 0, *found = 0, *object = 0;
    DWORD count = 0;
    VARIANT id, driver_version, memory;
    CALL("ole32.dll", "CoCreateInstance", HRESULT(API *)(const GUID *, void *, DWORD, const GUID *,
        void **))(&CLSID_WbemLocator, 0, 1, &IID_IWbemLocator, &locator);
#define GET(name, into) (METHOD(object, 4, HRESULT(API *)(void *, const WCHAR *, long, VARIANT *, \
    long *, long *))(object, name, 0, into, 0, 0) >= 0)
    if (went("wmi", locator && METHOD(locator, 3, HRESULT(API *)(void *, const WCHAR *, void *,
        void *, void *, long, void *, void *, void **))(locator, L"root\\cimv2", 0, 0, 0, 0, 0, 0,
        &services) >= 0 && METHOD(services, 18, HRESULT(API *)(void *, const WCHAR *, long, void *,
        void **))(services, L"Win32_VideoController", 0, 0, &found) >= 0
        && METHOD(found, 4, HRESULT(API *)(void *, long, DWORD, void **, DWORD *))(
            found, -1, 1, &object, &count) >= 0 && count == 1
        && GET(L"PNPDeviceID", &id) && GET(L"DriverVersion", &driver_version)
        && GET(L"AdapterRAM", &memory)))
    {
        say("wmi ");
        wide(id.text);
        say(" ");
        wide(driver_version.text);
        say(" ");
        megabytes(memory.value);
    }
}

static void dxdiag(void)
{
    struct { DWORD size, header; int whql; void *reserved; } how = { sizeof how, 111, 0, 0 };
    void *provider = 0, *root = 0, *displays = 0, *display = 0;
    VARIANT value;
    static const WCHAR *const asked[] = { L"szVendorId", L"szDeviceId", L"szSubSysId",
        L"szRevisionId", L"szDriverVersion", L"szDisplayMemoryEnglish", L"szKeyDeviceID" };
    CALL("ole32.dll", "CoCreateInstance", HRESULT(API *)(const GUID *, void *, DWORD, const GUID *,
        void **))(&CLSID_DxDiagProvider, 0, 1, &IID_IDxDiagProvider, &provider);
#define CHILD(of, name, into) (METHOD(of, 5, HRESULT(API *)(void *, const WCHAR *, void **))( \
    of, name, into) >= 0)
    if (went("dxdiag", provider && METHOD(provider, 3, HRESULT(API *)(void *, void *))(
        provider, &how) >= 0 && METHOD(provider, 4, HRESULT(API *)(void *, void **))(
        provider, &root) >= 0 && CHILD(root, L"DxDiag_DisplayDevices", &displays)
        && CHILD(displays, L"0", &display)))
    {
        say("dxdiag");
        for (int at = 0; at < 7; at++)
        {
            say("|");
            if (METHOD(display, 8, HRESULT(API *)(void *, const WCHAR *, VARIANT *))(
                display, asked[at], &value) >= 0)
            {
                wide(value.text);
            }
        }
        say("\r\n");
    }
}

/* The driver's own interface, which only an NVIDIA card's machine has. */
static void nvapi(void)
{
#ifdef _WIN64
    const char *library = "nvapi64.dll";
#else
    const char *library = "nvapi.dll";
#endif
    void *(*query)(UINT) = (void *(*)(UINT))GetProcAddress(LoadLibraryA(library),
        "nvapi_QueryInterface");
    HANDLE gpus[64];
    DWORD count = 0, release = 0, sli[7] = { 28 | 1 << 16 };
    char branch[64];
    if (!query)
    {
        say("nvapi absent\r\n");
        return;
    }
    clear();
    *(DWORD *)block = 140 | 1 << 16;
    if (went("nvapi", ((long (*)(void))query(0x0150e828))() == 0
        && ((long (*)(HANDLE *, DWORD *))query(0xe5ac921f))(gpus, &count) == 0 && count == 1
        /* Both of the driver's versions, or neither. */
        && (query(0x2926aaad) ? ((long (*)(DWORD *, char *))query(0x2926aaad))(&release, branch) == 0
            && ((long (*)(HANDLE, void *))query(0xf951a4d1))(0, block) == 0
            && ((DWORD *)block)[1] == release && release : !query(0xf951a4d1))
        && ((long (*)(void *, DWORD *))query(0x4b708b54))(block, sli) == 0 && sli[2] == 1
        && ((long (*)(HANDLE, char *))query(0xceee8e9f))(gpus[0], (char *)block) == 0
        && ((long (*)(HANDLE, char *))query(0xceee8e9f))(0, (char *)block) == -101
        && !query(0x12345678) && !query(0x12345678)))
    {
        say("nvapi ");
        if (release)
        {
            number(release, 10, 1);
        }
        else
        {
            say("-");
        }
        say(" ");
        say((char *)block);
        say("\r\n");
    }
}

int mainCRTStartup(void)
{
    CALL("ole32.dll", "CoInitialize", HRESULT(API *)(void *))(0);
    ddraw();
#ifndef _WIN64
    direct3d("d3d8", "d3d8.dll", "Direct3DCreate8", 220, 0x400, 15);
#endif
    direct3d("d3d9", "d3d9.dll", "Direct3DCreate9", 32, 0x420, 16);
    driver_file();
    dxgi();
    user32();
    setupapi();
    wmi();
    dxdiag();
    nvapi();
    ExitProcess(failures);
    return 0;
}
