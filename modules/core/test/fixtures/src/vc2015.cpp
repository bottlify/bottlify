/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/*
 * What Visual C++ 2015's headers and those after them ask of MSVCP140 without iostreams, at both
 * widths: a mutex and a condition variable in the program's own objects, one of them laid out by
 * the compiler and never initialized by a call; threads and what is done as one ends; a call
 * made once; what the library throws, its codes and their categories; its clocks and numbers.
 */

#include "rt.h"

typedef __SIZE_TYPE__ size;
static int same(const char *one, const char *other)
{
    while (*one && *one == *other)
        one++, other++;
    return *one == *other;
}

struct xtime { long long sec; long nsec; };
struct Thrd { void *handle; unsigned id; };
/* The headers' own: a kind, what is not used, the lock, room, the owner and the count. */
struct Mutex { int kind; void *unused, *lock, *room[sizeof(void *) == 8 ? 6 : 7]; int owner, count; };
struct Condition { void *unused, *sleepers, *room[sizeof(void *) == 8 ? 7 : 8]; };

extern "C" {
#ifdef _WIN64
extern const void *type_info_vftable[2] __asm__("??_7type_info@@6B@");
const void *type_info_vftable[2] = { 0, 0 };
#endif
#define IMPORT __declspec(dllimport)
IMPORT int __cdecl _Thrd_start(Thrd *, unsigned (__stdcall *)(void *), void *);
IMPORT int __cdecl _Thrd_join(Thrd, int *);
IMPORT int __cdecl _Thrd_detach(Thrd);
IMPORT unsigned __cdecl _Thrd_id(void);
IMPORT unsigned __cdecl _Thrd_hardware_concurrency(void);
IMPORT void __cdecl _Thrd_yield(void);
IMPORT void __cdecl _Mtx_init_in_situ(Mutex *, int);
IMPORT void __cdecl _Mtx_destroy_in_situ(Mutex *);
IMPORT int __cdecl _Mtx_lock(Mutex *);
IMPORT int __cdecl _Mtx_trylock(Mutex *);
IMPORT int __cdecl _Mtx_unlock(Mutex *);
IMPORT int __cdecl _Mtx_current_owns(Mutex *);
IMPORT void *__cdecl _Mtx_getconcrtcs(Mutex *);
IMPORT int __cdecl _Mtx_init(Mutex **, int);
IMPORT void __cdecl _Mtx_destroy(Mutex *);
IMPORT void __cdecl _Cnd_init_in_situ(Condition *);
IMPORT void __cdecl _Cnd_destroy_in_situ(Condition *);
IMPORT int __cdecl _Cnd_wait(Condition *, Mutex *);
IMPORT int __cdecl _Cnd_timedwait(Condition *, Mutex *, const xtime *);
IMPORT int __cdecl _Cnd_signal(Condition *);
IMPORT int __cdecl _Cnd_broadcast(Condition *);
IMPORT void __cdecl _Cnd_register_at_thread_exit(Condition *, Mutex *, int *);
IMPORT void __cdecl _Cnd_do_broadcast_at_thread_exit(void);
IMPORT int __cdecl xtime_get(xtime *, int);
IMPORT long long __cdecl _Xtime_get_ticks(void);
IMPORT long long __cdecl _Query_perf_counter(void);
IMPORT long long __cdecl _Query_perf_frequency(void);
IMPORT unsigned __stdcall GetCurrentThreadId(void);
IMPORT void __stdcall SetLastError(unsigned);
}

namespace std {
class exception
{
public:
    virtual ~exception() { }
    virtual const char *what() const { return text; }
    const char *text;
    bool owned;
};
class bad_alloc : public exception { };
class bad_function_call : public exception { };
class logic_error : public exception { };
class length_error : public logic_error { };
class runtime_error : public exception { };
struct string { char text[16]; size length, capacity; ~string() { } };
class error_category;
struct error_condition { int value; const error_category *category; };
struct error_code { int value; const error_category *category; };
class error_category
{
public:
    virtual ~error_category() { }
    virtual const char *name() const = 0;
    virtual string message(int) const = 0;
    virtual error_condition default_error_condition(int) const = 0;
    virtual bool equivalent(int, const error_condition &) const = 0;
    virtual bool equivalent(const error_code &, int) const = 0;
    size number;
};
class system_error : public runtime_error { public: error_code code; };
class regex_error : public runtime_error { public: int code; };
namespace regex_constants { enum error_type { none }; }
struct once_flag { void *state; };
IMPORT void __cdecl _Throw_Cpp_error(int);
IMPORT void __cdecl _Throw_C_error(int);
IMPORT void __cdecl _XGetLastError();
IMPORT void __cdecl _Xbad_alloc();
IMPORT void __cdecl _Xbad_function_call();
IMPORT void __cdecl _Xlength_error(const char *);
IMPORT void __cdecl _Xregex_error(regex_constants::error_type);
IMPORT const char *__cdecl _Syserror_map(int);
IMPORT int __cdecl _Winerror_map(int);
IMPORT unsigned __cdecl _Random_device();
IMPORT int __cdecl _Execute_once(once_flag &, int (__stdcall *)(void *, void *, void **), void *);
}

enum { PLAIN = 1, TRY = 2, RECURSIVE = 0x100, THREADS = 4, ROUNDS = 5000 };

/* As a constexpr std::mutex lies: its kind, nobody's, all else zero. */
static Mutex mutex = { TRY, 0, 0, {}, -1, 0 };
static Condition condition;
static int waiting, woken, ready, total, begun;
static volatile int inside, crowded;
static std::once_flag once;

static unsigned __stdcall answer(void *id)
{
    *(unsigned *)id = _Thrd_id();
    return 0x42;
}
static unsigned __stdcall count(void *)
{
    for (int round = 0; round < ROUNDS; round++)
    {
        _Mtx_lock(&mutex);
        if (inside++)
            crowded = 1;
        total++;
        inside--;
        _Mtx_unlock(&mutex);
    }
    return 0;
}
static unsigned __stdcall sleeper(void *)
{
    _Mtx_lock(&mutex);
    waiting++;
    while (!ready)
        _Cnd_wait(&condition, &mutex);
    woken++;
    _Mtx_unlock(&mutex);
    return 0;
}
static unsigned __stdcall leaving(void *done)
{
    _Mtx_lock(&mutex);
    _Cnd_register_at_thread_exit(&condition, &mutex, (int *)done);
    _Cnd_do_broadcast_at_thread_exit();
    return 0;
}
static int __stdcall begin(void *, void *good, void **)
{
    begun++;
    return good != 0;
}

static void mutexes()
{
    static const struct { int kind, again; } kinds[] = { { 0, 3 }, { PLAIN, 0 }, { TRY, 3 },
        { RECURSIVE, 0 }, { PLAIN | RECURSIVE, 0 }, { TRY | RECURSIVE, 0 } };
    int good = 1, whole = 1;
    for (unsigned each = 0; each < sizeof kinds / sizeof *kinds; each++)
    {
        struct { Mutex mutex; unsigned past; } one;
        unsigned char *bytes = (unsigned char *)&one;
        for (unsigned at = 0; at < sizeof one; at++)
            bytes[at] = 0xcc;
        int again = kinds[each].again;
        _Mtx_init_in_situ(&one.mutex, kinds[each].kind);
        good &= one.mutex.kind == kinds[each].kind && one.mutex.owner == -1 && !one.mutex.count;
        good &= _Mtx_lock(&one.mutex) == 0 && one.mutex.owner == (int)GetCurrentThreadId();
        good &= _Mtx_trylock(&one.mutex) == again && one.mutex.count == (again ? 1 : 2);
        if (!again)
            _Mtx_unlock(&one.mutex);
        _Mtx_unlock(&one.mutex);
        good &= one.mutex.owner == -1 && one.mutex.count == 0 && !_Mtx_current_owns(&one.mutex);
        whole &= one.past == 0xcccccccc
            && _Mtx_getconcrtcs(&one.mutex) == (char *)&one + sizeof(void *);
        _Mtx_destroy_in_situ(&one.mutex);
    }
    check("a mutex in place, taken again by its owner by its kind", good);
    check("and nothing written past it", whole);
}

static void waitForSleepers(int wanted)
{
    for (;;)
    {
        _Mtx_lock(&mutex);
        int now = waiting;
        _Mtx_unlock(&mutex);
        if (now == wanted)
            return;
        _Thrd_yield();
    }
}

static int thrown(int which, int code, int errnoWanted, const char *text)
{
    try
    {
        which == 0 ? std::_Throw_Cpp_error(code) : which == 1 ? std::_Throw_C_error(code)
            : (SetLastError(code), std::_XGetLastError());
    }
    catch (const std::system_error &error)
    {
        const std::error_category *category = error.code.category;
        return error.code.value == errnoWanted && same(error.what(), text)
            && same(category->name(), which == 2 ? "system" : "generic")
            && category->number == (which == 2 ? 7u : 3u);
    }
    return 0;
}

static void errors()
{
    check("a thread's error", thrown(0, 5, 36,
        "resource deadlock would occur: resource deadlock would occur"));
    check("a C error", thrown(1, 3, 16, "device or resource busy: device or resource busy"));
    check("a Windows error, by the system's text",
        thrown(2, 5, 5, "Access is denied."));
    int good = 0;
    try
    {
        SetLastError(183);
        std::_XGetLastError();
    }
    catch (const std::system_error &error)
    {
        /* A generic category of the program's own is the library's by its number. */
        const std::error_category *system = error.code.category;
        std::error_condition is = system->default_error_condition(183);
        good = is.value == 17 && is.category->number == 3 && same(is.category->name(), "generic")
            && system->equivalent(183, is) && system->equivalent(error.code, 183)
            && !system->equivalent(error.code, 17);
        std::error_condition none = system->default_error_condition(99999);
        good &= none.value == 99999 && none.category == system;
    }
    check("is the errno it stands for", good);

    good = 0;
    try { std::_Xbad_alloc(); }
    catch (const std::bad_alloc &error) { good += same(error.what(), "bad allocation"); }
    try { std::_Xbad_function_call(); }
    catch (const std::bad_function_call &error) { good += same(error.what(), "bad function call"); }
    try { std::_Xlength_error("too long"); }
    catch (const std::logic_error &error) { good += same(error.what(), "too long"); }
    check("the headers' exceptions are caught as themselves and as their bases", good == 3);
    good = 0;
    try { std::_Xregex_error((std::regex_constants::error_type)5); }
    catch (const std::regex_error &error)
    {
        char begins[25];
        for (int at = 0; at < 24; at++)
            begins[at] = error.what()[at];
        begins[24] = 0;
        good = error.code == 5 && same(begins, "regex_error(error_paren)");
    }
    check("a regular expression's says which", good);
    check("an errno's name and a Windows error's errno", same(std::_Syserror_map(2),
        "no such file or directory") && std::_Winerror_map(2) == 2 && std::_Winerror_map(87) == 22
        && std::_Winerror_map(99999) == 0);
}

extern "C" void mainCRTStartup(void)
{
    Thrd threads[THREADS];
    unsigned id = 0;
    int code = 0;
    xtime before, after;

    check("a thread is started", _Thrd_start(threads, answer, &id) == 0);
    check("and joined, with its answer", _Thrd_join(threads[0], &code) == 0 && code == 0x42);
    check("under the id it was given", id == threads[0].id && id != _Thrd_id()
        && _Thrd_id() == GetCurrentThreadId());
    check("a joined thread is nobody's to detach", _Thrd_detach(threads[0]) == 4);
    check("there is a processor", _Thrd_hardware_concurrency() > 0);

    mutexes();
    for (int each = 0; each < THREADS; each++)
        _Thrd_start(&threads[each], count, 0);
    for (int each = 0; each < THREADS; each++)
        _Thrd_join(threads[each], 0);
    check("four threads count under one no call has initialized", total == THREADS * ROUNDS);
    check("one at a time", !crowded);

    xtime_get(&before, 1);
    after = before;
    after.nsec += 50000000;
    _Mtx_lock(&mutex);
    code = _Cnd_timedwait(&condition, &mutex, &after);
    check("a wait nobody ends runs out of time, the mutex its own again",
        code == 2 && _Mtx_current_owns(&mutex) && mutex.count == 1);
    _Mtx_unlock(&mutex);

    for (int each = 0; each < THREADS; each++)
        _Thrd_start(&threads[each], sleeper, 0);
    waitForSleepers(THREADS);
    _Mtx_lock(&mutex);
    ready = 1;
    _Mtx_unlock(&mutex);
    _Cnd_broadcast(&condition);
    for (int each = 0; each < THREADS; each++)
        _Thrd_join(threads[each], 0);
    check("a broadcast wakes everyone", woken == THREADS);
    waiting = woken = ready = 0;
    _Cnd_init_in_situ(&condition);
    _Thrd_start(threads, sleeper, 0);
    waitForSleepers(1);
    _Mtx_lock(&mutex);
    ready = 1;
    _Mtx_unlock(&mutex);
    _Cnd_signal(&condition);
    _Thrd_join(threads[0], 0);
    _Cnd_destroy_in_situ(&condition);
    check("a signal wakes one", woken == 1);

    int done = 0;
    _Thrd_start(threads, leaving, &done);
    _Thrd_join(threads[0], 0);
    check("a thread that ends lets go of what it registered", done == 1
        && _Mtx_trylock(&mutex) == 0 && _Mtx_unlock(&mutex) == 0);

    Mutex *made = 0;
    check("a mutex the library makes is an object as well", _Mtx_init(&made, PLAIN) == 0
        && made->kind == PLAIN && _Mtx_lock(made) == 0 && made->count == 1
        && _Mtx_unlock(made) == 0);
    _Mtx_destroy(made);

    int first = std::_Execute_once(once, begin, 0);
    int second = std::_Execute_once(once, begin, &once);
    int third = std::_Execute_once(once, begin, &once);
    check("a call once is made again until it does not fail", !first && second && third
        && begun == 2);

    errors();
    long long ticks = _Xtime_get_ticks(), counter = _Query_perf_counter();
    xtime_get(&after, 1);
    long long apart = ticks - after.sec * 10000000;
    check("the clocks agree", apart > -20000000 && apart < 20000000
        && _Query_perf_frequency() > 0 && _Query_perf_counter() >= counter);
    check("a random device's numbers differ", std::_Random_device() != std::_Random_device());
    ExitProcess((unsigned)failures);
}
