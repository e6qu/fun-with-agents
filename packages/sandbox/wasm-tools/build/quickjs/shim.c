/*
 * shim.c: the only code between the QuickJS engine and the host.
 *
 * The engine (quickjs.c, libregexp.c, libunicode.c, cutils.c, dtoa.c) is
 * built without quickjs-libc, so guest code has no file, network, process or
 * clock access. Everything the guest can reach outside its own heap goes
 * through the seven functions imported from the "host" module below.
 *
 * Data crosses the boundary as UTF-8 text in linear memory (pointer, length).
 * One wasm instance holds exactly one runtime and one context.
 *
 * The status codes, the import list and the export list are mirrored in
 * packages/sandbox/wasm-tools/src/quickjs.ts. Change them together.
 */
#include <errno.h>
#include <malloc.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>

#include "quickjs.h"

#define HOST_IMPORT(name) __attribute__((import_module("host"), import_name(#name)))
#define SHIM_EXPORT(name) __attribute__((export_name(#name)))

/* ------------------------------------------------------------------ */
/* Imports                                                             */
/* ------------------------------------------------------------------ */

/* 0 = continue, anything else = abort the running script. */
HOST_IMPORT(should_interrupt) int32_t host_should_interrupt(void);
/* Returns 0 (reply holds JSON text), 1 (reply holds an error message) or
   2 (the host could not get a reply buffer from qjs_reply_alloc). */
HOST_IMPORT(call_sync) int32_t host_call_sync(const char *name, size_t name_len,
                                              const char *args, size_t args_len);
HOST_IMPORT(call_async) void host_call_async(int32_t call_id,
                                             const char *name, size_t name_len,
                                             const char *args, size_t args_len);
/* level: 0 log, 1 info, 2 warn, 3 error */
HOST_IMPORT(log) void host_log(int32_t level, const char *text, size_t len);
HOST_IMPORT(now_ms) double host_now_ms(void);
HOST_IMPORT(random) double host_random(void);
/* Engine invariant violated. The host must not return normally. */
HOST_IMPORT(panic) void host_panic(const char *text, size_t len);

/* ------------------------------------------------------------------ */
/* Status codes returned by the exports                                */
/* ------------------------------------------------------------------ */

enum {
    QJS_JSON = 0,           /* result buffer holds JSON text */
    QJS_NO_JSON = 1,        /* success, the value has no JSON form (undefined, function, symbol) */
    QJS_THREW = 2,          /* result buffer holds {"name","message","stack"} */
    QJS_INTERRUPTED = 3,    /* the host asked to stop; the instance is finished */
    QJS_OUT_OF_MEMORY = 4,
    QJS_STACK_OVERFLOW = 5,
    QJS_PENDING = 6,        /* qjs_main_state: not settled yet */
    QJS_UNKNOWN_CALL = 7,   /* qjs_settle: no pending call has this id */
    QJS_NOT_A_PROMISE = 8,  /* qjs_eval mode 1: the wrapper did not evaluate to a promise */
    QJS_MISUSE = 9,         /* wrong call order: a bug in the binding */
    QJS_BAD_STACK_LIMIT = 10 /* qjs_init: stack limit does not fit the linked stack */
};

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

#define WASM_PAGE_SIZE 65536u
/* Shadow stack the engine may still use after its last stack check passed. */
#define STACK_HEADROOM (64u * 1024u)
/* Call ids are stored under the property keys 2*id and 2*id+1. */
#define MAX_CALL_ID (1 << 30)

static JSRuntime *g_rt;
static JSContext *g_ctx;
static JSMallocState *g_malloc_state;
/* Ceiling for memory.grow, in pages. 0 until qjs_init: nothing may grow before. */
static size_t g_max_pages;
/* Set once the host answers "interrupt". Never cleared: from then on every
   interrupt poll aborts and every allocation fails, so guest code that
   swallows the abort (an async function turns it into a rejection) cannot
   start anything new. */
static int g_interrupted;
/* Set when an allocation was refused since the current export was entered. */
static int g_oom;
/* Set when an allocation was ever refused. An out-of-memory error can reach
   the host long after it happened, as the rejection of the main promise. */
static int g_oom_ever;

static void note_out_of_memory(void)
{
    g_oom = 1;
    g_oom_ever = 1;
}

static JSValue g_main_promise;
static int g_has_main;
static JSValue g_pending; /* null-prototype object: 2*id -> resolve, 2*id+1 -> reject */
static int32_t g_next_call_id = 1;
static JSValue g_to_well_formed; /* the original String.prototype.toWellFormed */

/* Result of the last export, owned by the engine until the next export. */
static const char *g_result;
static size_t g_result_len;

/* Reply of the sync host call in progress, allocated by qjs_reply_alloc. */
static char *g_reply;
static size_t g_reply_len;

/* Bounds of the shadow stack, defined by wasm-ld. */
extern unsigned char __stack_low;
extern unsigned char __stack_high;

/* ------------------------------------------------------------------ */
/* libc overrides                                                      */
/* ------------------------------------------------------------------ */

/* Replaces wasi-libc's sbrk so that linear memory cannot grow past the
   ceiling fixed in qjs_init. This is the only memory.grow in the module. */
void *sbrk(intptr_t increment)
{
    size_t old_pages = __builtin_wasm_memory_size(0);
    size_t add_pages, previous;

    if (increment == 0)
        return (void *)(old_pages * WASM_PAGE_SIZE);
    if (increment < 0 || ((size_t)increment % WASM_PAGE_SIZE) != 0)
        abort();
    add_pages = (size_t)increment / WASM_PAGE_SIZE;
    if (old_pages + add_pages > g_max_pages) {
        errno = ENOMEM;
        return (void *)-1;
    }
    previous = __builtin_wasm_memory_grow(0, add_pages);
    if (previous == SIZE_MAX) {
        errno = ENOMEM;
        return (void *)-1;
    }
    return (void *)(previous * WASM_PAGE_SIZE);
}

/* Replaces wasi-libc's gettimeofday (which would import clock_time_get).
   The engine reads the clock only through this function: Date.now(),
   new Date() and the seed of its own random state. */
int gettimeofday(struct timeval *restrict tv, void *restrict tz)
{
    double ms = host_now_ms();
    double seconds = __builtin_floor(ms / 1000.0);
    (void)tz;
    tv->tv_sec = (time_t)seconds;
    tv->tv_usec = (suseconds_t)((ms - seconds * 1000.0) * 1000.0);
    return 0;
}

static _Noreturn void shim_panic(const char *text, size_t len)
{
    host_panic(text, len);
    __builtin_trap();
}

/* Replaces wasi-libc's assert handler (which would pull in stdio). */
_Noreturn void __assert_fail(const char *expr, const char *file, int line, const char *func)
{
    char buf[320];
    int n = snprintf(buf, sizeof(buf), "assertion failed: %s (%s:%d, %s)", expr, file, line, func);
    if (n < 0)
        n = 0;
    if ((size_t)n >= sizeof(buf))
        n = sizeof(buf) - 1;
    shim_panic(buf, (size_t)n);
}

_Noreturn void abort(void)
{
    static const char text[] = "abort() called";
    shim_panic(text, sizeof(text) - 1);
}

/* ------------------------------------------------------------------ */
/* Engine allocator: the default one plus the two flags                */
/* ------------------------------------------------------------------ */

#define MALLOC_OVERHEAD 8

static void *shim_js_malloc(JSMallocState *s, size_t size)
{
    void *ptr;

    g_malloc_state = s;
    if (g_interrupted)
        return NULL;
    if (s->malloc_size + size > s->malloc_limit) {
        note_out_of_memory();
        return NULL;
    }
    ptr = malloc(size);
    if (!ptr) {
        note_out_of_memory();
        return NULL;
    }
    s->malloc_count++;
    s->malloc_size += malloc_usable_size(ptr) + MALLOC_OVERHEAD;
    return ptr;
}

static void shim_js_free(JSMallocState *s, void *ptr)
{
    if (!ptr)
        return;
    s->malloc_count--;
    s->malloc_size -= malloc_usable_size(ptr) + MALLOC_OVERHEAD;
    free(ptr);
}

static void *shim_js_realloc(JSMallocState *s, void *ptr, size_t size)
{
    size_t old_size;

    if (!ptr) {
        if (size == 0)
            return NULL;
        return shim_js_malloc(s, size);
    }
    old_size = malloc_usable_size(ptr);
    if (size == 0) {
        s->malloc_count--;
        s->malloc_size -= old_size + MALLOC_OVERHEAD;
        free(ptr);
        return NULL;
    }
    if (g_interrupted)
        return NULL;
    if (s->malloc_size + size - old_size > s->malloc_limit) {
        note_out_of_memory();
        return NULL;
    }
    ptr = realloc(ptr, size);
    if (!ptr) {
        note_out_of_memory();
        return NULL;
    }
    s->malloc_size += malloc_usable_size(ptr) - old_size;
    return ptr;
}

static size_t shim_js_malloc_usable_size(const void *ptr)
{
    return malloc_usable_size((void *)ptr);
}

static const JSMallocFunctions shim_malloc_functions = {
    shim_js_malloc,
    shim_js_free,
    shim_js_realloc,
    shim_js_malloc_usable_size,
};

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

static int shim_interrupt_handler(JSRuntime *rt, void *opaque)
{
    (void)rt;
    (void)opaque;
    if (!g_interrupted && host_should_interrupt() != 0)
        g_interrupted = 1;
    return g_interrupted;
}

static void drop_exception(JSContext *ctx)
{
    JS_FreeValue(ctx, JS_GetException(ctx));
}

static void release_result(void)
{
    if (g_result) {
        JS_FreeCString(g_ctx, g_result);
        g_result = NULL;
    }
    g_result_len = 0;
}

/* Every export that runs the engine starts here. */
static void enter(void)
{
    release_result();
    g_oom = 0;
    JS_UpdateStackTop(g_rt);
}

/* UTF-8 of a JS string after replacing lone surrogates with U+FFFD, so the
   bytes handed to the host are always valid UTF-8. NULL with a pending
   exception on failure. */
static const char *to_utf8(JSContext *ctx, size_t *plen, JSValueConst str)
{
    JSValue well_formed = JS_Call(ctx, g_to_well_formed, str, 0, NULL);
    const char *text;

    if (JS_IsException(well_formed))
        return NULL;
    text = JS_ToCStringLen(ctx, plen, well_formed);
    JS_FreeValue(ctx, well_formed);
    return text;
}

/* Takes ownership of `text` (a JS string). 0 on success, -1 with a pending
   exception on failure. */
static int set_result(JSContext *ctx, JSValue text)
{
    g_result = JS_ToCStringLen(ctx, &g_result_len, text);
    JS_FreeValue(ctx, text);
    return g_result ? 0 : -1;
}

/* Property of an error as a string; the empty string when it cannot be read. */
static JSValue error_field(JSContext *ctx, JSValueConst error, const char *field)
{
    JSValue value = JS_GetPropertyStr(ctx, error, field);
    JSValue text;

    if (JS_IsException(value)) {
        drop_exception(ctx);
        return JS_NewString(ctx, "");
    }
    if (JS_IsString(value))
        return value;
    if (JS_IsUndefined(value))
        return JS_NewString(ctx, "");
    text = JS_ToString(ctx, value);
    JS_FreeValue(ctx, value);
    if (JS_IsException(text)) {
        drop_exception(ctx);
        return JS_NewString(ctx, "");
    }
    return text;
}

static int define_text(JSContext *ctx, JSValueConst obj, const char *field, JSValue text)
{
    if (JS_IsException(text))
        return -1;
    return JS_DefinePropertyValueStr(ctx, obj, field, text, JS_PROP_C_W_E) < 0 ? -1 : 0;
}

/* Writes {"name","message","stack"} for a thrown value to the result
   buffer. 0 on success, -1 with a pending exception on failure. */
static int describe_thrown(JSContext *ctx, JSValueConst thrown)
{
    JSValue description = JS_NewObjectProto(ctx, JS_NULL);
    JSValue json;
    int failed;

    if (JS_IsException(description))
        return -1;
    if (JS_IsError(ctx, thrown)) {
        failed = define_text(ctx, description, "name", error_field(ctx, thrown, "name")) < 0 ||
                 define_text(ctx, description, "message", error_field(ctx, thrown, "message")) < 0 ||
                 define_text(ctx, description, "stack", error_field(ctx, thrown, "stack")) < 0;
    } else {
        JSValue text = JS_ToString(ctx, thrown);
        if (JS_IsException(text)) {
            drop_exception(ctx);
            text = JS_NewString(ctx, "[value that cannot be converted to a string]");
        }
        failed = define_text(ctx, description, "name", JS_NewString(ctx, "ThrownValue")) < 0 ||
                 define_text(ctx, description, "message", text) < 0 ||
                 define_text(ctx, description, "stack", JS_NewString(ctx, "")) < 0;
    }
    if (failed) {
        JS_FreeValue(ctx, description);
        return -1;
    }
    json = JS_JSONStringify(ctx, description, JS_UNDEFINED, JS_UNDEFINED);
    JS_FreeValue(ctx, description);
    if (JS_IsException(json))
        return -1;
    return set_result(ctx, json);
}

/* 1 when `thrown` is an error whose message is exactly `expected`. Reads an
   own data property and compares bytes: no allocation for ASCII text. */
static int has_message(JSContext *ctx, JSValueConst thrown, const char *expected)
{
    JSValue message;
    const char *text;
    size_t len;
    int equal = 0;

    if (!JS_IsError(ctx, thrown))
        return 0;
    message = JS_GetPropertyStr(ctx, thrown, "message");
    if (JS_IsException(message)) {
        drop_exception(ctx);
        return 0;
    }
    if (JS_IsString(message)) {
        text = JS_ToCStringLen(ctx, &len, message);
        if (text) {
            equal = len == strlen(expected) && memcmp(text, expected, len) == 0;
            JS_FreeCString(ctx, text);
        } else {
            drop_exception(ctx);
        }
    }
    JS_FreeValue(ctx, message);
    return equal;
}

/* Turns a thrown value (owned) into a status code. */
static int32_t classify_thrown(JSContext *ctx, JSValue thrown)
{
    int32_t status;

    if (g_interrupted) {
        JS_FreeValue(ctx, thrown);
        return QJS_INTERRUPTED;
    }
    g_oom = 0;
    if (g_oom_ever && (JS_IsNull(thrown) || has_message(ctx, thrown, "out of memory"))) {
        /* The engine's own error, or the null it throws when it cannot even
           allocate that error. */
        status = QJS_OUT_OF_MEMORY;
    } else if (has_message(ctx, thrown, "stack overflow")) {
        status = QJS_STACK_OVERFLOW;
    } else if (describe_thrown(ctx, thrown) == 0) {
        status = QJS_THREW;
    } else {
        /* Describing the error failed. The only expected reason is that
           memory ran out while doing it. */
        JSValue second = JS_GetException(ctx);
        if (g_oom)
            status = QJS_OUT_OF_MEMORY;
        else if (has_message(ctx, second, "stack overflow"))
            status = QJS_STACK_OVERFLOW;
        else
            status = QJS_MISUSE;
        JS_FreeValue(ctx, second);
    }
    JS_FreeValue(ctx, thrown);
    if (g_interrupted)
        return QJS_INTERRUPTED;
    return status;
}

/* Turns a completion value (owned) into a status code and a result. */
static int32_t finish_value(JSContext *ctx, JSValue value)
{
    JSValue json = JS_JSONStringify(ctx, value, JS_UNDEFINED, JS_UNDEFINED);

    JS_FreeValue(ctx, value);
    if (JS_IsException(json))
        return classify_thrown(ctx, JS_GetException(ctx));
    if (g_interrupted) {
        JS_FreeValue(ctx, json);
        return QJS_INTERRUPTED;
    }
    if (!JS_IsString(json)) {
        JS_FreeValue(ctx, json);
        return QJS_NO_JSON;
    }
    if (set_result(ctx, json) < 0)
        return classify_thrown(ctx, JS_GetException(ctx));
    return QJS_JSON;
}

/* ------------------------------------------------------------------ */
/* Guest-visible functions                                             */
/* ------------------------------------------------------------------ */

typedef struct {
    JSContext *ctx;
    char *data;
    size_t len;
    size_t capacity;
    int failed;
} TextBuffer;

static void text_append(void *opaque, const char *data, size_t len)
{
    TextBuffer *buffer = opaque;

    if (buffer->failed)
        return;
    if (buffer->len + len > buffer->capacity) {
        size_t capacity = buffer->capacity ? buffer->capacity * 2 : 256;
        char *grown;
        while (capacity < buffer->len + len)
            capacity *= 2;
        grown = js_realloc(buffer->ctx, buffer->data, capacity);
        if (!grown) {
            /* js_realloc has thrown the out-of-memory error */
            buffer->failed = 1;
            return;
        }
        buffer->data = grown;
        buffer->capacity = capacity;
    }
    memcpy(buffer->data + buffer->len, data, len);
    buffer->len += len;
}

/* console.log / info / warn / error: strings as they are, every other value
   in the engine's inspection format, separated by one space. */
static JSValue shim_console(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv,
                            int level)
{
    TextBuffer buffer = { ctx, NULL, 0, 0, 0 };
    int i;

    (void)this_val;
    for (i = 0; i < argc && !buffer.failed; i++) {
        if (i != 0)
            text_append(&buffer, " ", 1);
        if (JS_IsString(argv[i])) {
            size_t len;
            const char *text = to_utf8(ctx, &len, argv[i]);
            if (!text) {
                js_free(ctx, buffer.data);
                return JS_EXCEPTION;
            }
            text_append(&buffer, text, len);
            JS_FreeCString(ctx, text);
        } else {
            JS_PrintValue(ctx, text_append, &buffer, argv[i], NULL);
        }
    }
    if (buffer.failed) {
        js_free(ctx, buffer.data);
        return JS_EXCEPTION;
    }
    host_log(level, buffer.data, buffer.len);
    js_free(ctx, buffer.data);
    return JS_UNDEFINED;
}

static JSValue shim_math_random(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv)
{
    (void)this_val;
    (void)argc;
    (void)argv;
    return JS_NewFloat64(ctx, host_random());
}

static JSValue throw_error_with_message(JSContext *ctx, const char *message, size_t len)
{
    JSValue error = JS_NewError(ctx);
    JSValue text;

    if (JS_IsException(error))
        return JS_EXCEPTION;
    text = JS_NewStringLen(ctx, message, len);
    if (JS_IsException(text) ||
        JS_DefinePropertyValueStr(ctx, error, "message", text,
                                  JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE) < 0) {
        JS_FreeValue(ctx, error);
        return JS_EXCEPTION;
    }
    return JS_Throw(ctx, error);
}

/* Reads the (name, json) arguments shared by both host-call primitives. */
static int host_call_arguments(JSContext *ctx, int argc, JSValueConst *argv, const char *who,
                               const char **name, size_t *name_len,
                               const char **args, size_t *args_len)
{
    if (argc < 2 || !JS_IsString(argv[0]) || !JS_IsString(argv[1])) {
        JS_ThrowTypeError(ctx, "%s(name, json): both arguments must be strings", who);
        return -1;
    }
    *name = to_utf8(ctx, name_len, argv[0]);
    if (!*name)
        return -1;
    *args = to_utf8(ctx, args_len, argv[1]);
    if (!*args) {
        JS_FreeCString(ctx, *name);
        return -1;
    }
    return 0;
}

/* __hostCallSync(name, json) -> JSON text, or throws Error(message). */
static JSValue shim_host_call_sync(JSContext *ctx, JSValueConst this_val, int argc,
                                   JSValueConst *argv)
{
    const char *name, *args;
    size_t name_len, args_len;
    int32_t status;
    JSValue result;

    (void)this_val;
    if (host_call_arguments(ctx, argc, argv, "__hostCallSync", &name, &name_len, &args, &args_len) < 0)
        return JS_EXCEPTION;
    g_reply = NULL;
    g_reply_len = 0;
    status = host_call_sync(name, name_len, args, args_len);
    JS_FreeCString(ctx, name);
    JS_FreeCString(ctx, args);
    if (status == 0 && g_reply)
        result = JS_NewStringLen(ctx, g_reply, g_reply_len);
    else if (status == 1 && g_reply)
        result = throw_error_with_message(ctx, g_reply, g_reply_len);
    else if (status == 2)
        result = JS_ThrowOutOfMemory(ctx);
    else
        shim_panic("call_sync: bad status or missing reply", 38);
    free(g_reply);
    g_reply = NULL;
    g_reply_len = 0;
    return result;
}

/* __hostCallAsync(name, json) -> promise of JSON text, rejected with Error(message). */
static JSValue shim_host_call_async(JSContext *ctx, JSValueConst this_val, int argc,
                                    JSValueConst *argv)
{
    const char *name, *args;
    size_t name_len, args_len;
    JSValue promise, functions[2];
    int32_t call_id;

    (void)this_val;
    if (g_next_call_id >= MAX_CALL_ID)
        return JS_ThrowInternalError(ctx, "too many host calls");
    if (host_call_arguments(ctx, argc, argv, "__hostCallAsync", &name, &name_len, &args, &args_len) < 0)
        return JS_EXCEPTION;
    promise = JS_NewPromiseCapability(ctx, functions);
    if (JS_IsException(promise))
        goto fail;
    call_id = g_next_call_id;
    if (JS_SetPropertyUint32(ctx, g_pending, 2 * (uint32_t)call_id, functions[0]) < 0) {
        JS_FreeValue(ctx, functions[1]);
        JS_FreeValue(ctx, promise);
        goto fail;
    }
    if (JS_SetPropertyUint32(ctx, g_pending, 2 * (uint32_t)call_id + 1, functions[1]) < 0) {
        JSAtom key = JS_NewAtomUInt32(ctx, 2 * (uint32_t)call_id);
        JS_DeleteProperty(ctx, g_pending, key, 0);
        JS_FreeAtom(ctx, key);
        JS_FreeValue(ctx, promise);
        goto fail;
    }
    g_next_call_id++;
    host_call_async(call_id, name, name_len, args, args_len);
    JS_FreeCString(ctx, name);
    JS_FreeCString(ctx, args);
    return promise;
fail:
    JS_FreeCString(ctx, name);
    JS_FreeCString(ctx, args);
    return JS_EXCEPTION;
}

static int define_function(JSContext *ctx, JSValueConst obj, const char *name, JSValue function)
{
    if (JS_IsException(function))
        return -1;
    return JS_DefinePropertyValueStr(ctx, obj, name, function,
                                     JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE) < 0 ? -1 : 0;
}

static int install_globals(JSContext *ctx)
{
    static const char *const levels[4] = { "log", "info", "warn", "error" };
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue console = JS_NewObject(ctx);
    JSValue math = JS_GetPropertyStr(ctx, global, "Math");
    JSValue string_ctor = JS_GetPropertyStr(ctx, global, "String");
    JSValue string_proto = JS_GetPropertyStr(ctx, string_ctor, "prototype");
    int failed = 0;
    int i;

    g_to_well_formed = JS_GetPropertyStr(ctx, string_proto, "toWellFormed");
    g_pending = JS_NewObjectProto(ctx, JS_NULL);
    failed |= !JS_IsFunction(ctx, g_to_well_formed);
    failed |= JS_IsException(g_pending) || JS_IsException(console) || !JS_IsObject(math);
    for (i = 0; i < 4 && !failed; i++) {
        failed |= define_function(ctx, console, levels[i],
                                  JS_NewCFunctionMagic(ctx, shim_console, levels[i], 0,
                                                       JS_CFUNC_generic_magic, i)) < 0;
    }
    if (!failed) {
        failed |= define_function(ctx, math, "random",
                                  JS_NewCFunction(ctx, shim_math_random, "random", 0)) < 0;
        failed |= define_function(ctx, global, "__hostCallSync",
                                  JS_NewCFunction(ctx, shim_host_call_sync, "__hostCallSync", 2)) < 0;
        failed |= define_function(ctx, global, "__hostCallAsync",
                                  JS_NewCFunction(ctx, shim_host_call_async, "__hostCallAsync", 2)) < 0;
        failed |= JS_DefinePropertyValueStr(ctx, global, "console", JS_DupValue(ctx, console),
                                            JS_PROP_WRITABLE | JS_PROP_CONFIGURABLE) < 0;
    }
    JS_FreeValue(ctx, string_proto);
    JS_FreeValue(ctx, string_ctor);
    JS_FreeValue(ctx, math);
    JS_FreeValue(ctx, console);
    JS_FreeValue(ctx, global);
    return failed ? -1 : 0;
}

/* ------------------------------------------------------------------ */
/* Exports                                                             */
/* ------------------------------------------------------------------ */

/* Buffer for text the host passes in. Returns 0 when memory is exhausted. */
SHIM_EXPORT(qjs_alloc) void *qjs_alloc(size_t size)
{
    void *ptr = malloc(size ? size : 1);
    if (!ptr)
        note_out_of_memory();
    return ptr;
}

SHIM_EXPORT(qjs_free) void qjs_free(void *ptr)
{
    free(ptr);
}

/* Called by the host from inside call_sync to get the reply buffer. */
SHIM_EXPORT(qjs_reply_alloc) char *qjs_reply_alloc(size_t size)
{
    free(g_reply);
    g_reply = malloc(size ? size : 1);
    g_reply_len = g_reply ? size : 0;
    if (!g_reply)
        note_out_of_memory();
    return g_reply;
}

/* Largest stack limit qjs_init accepts: the linked shadow stack less the headroom. */
SHIM_EXPORT(qjs_max_stack_limit) uint32_t qjs_max_stack_limit(void)
{
    uintptr_t linked = (uintptr_t)&__stack_high - (uintptr_t)&__stack_low;
    return linked > STACK_HEADROOM ? (uint32_t)(linked - STACK_HEADROOM) : 0;
}

/* Creates the runtime and the context. QJS_NO_JSON on success. */
SHIM_EXPORT(qjs_init) int32_t qjs_init(uint32_t memory_limit, uint32_t stack_limit)
{
    uint64_t max_pages;

    if (g_rt)
        return QJS_MISUSE;
    if (stack_limit == 0 || stack_limit > qjs_max_stack_limit())
        return QJS_BAD_STACK_LIMIT;
    max_pages = (uint64_t)__builtin_wasm_memory_size(0) +
                ((uint64_t)memory_limit + WASM_PAGE_SIZE - 1) / WASM_PAGE_SIZE;
    g_max_pages = max_pages > 65536 ? 65536 : (size_t)max_pages;
    g_main_promise = JS_UNDEFINED;
    g_pending = JS_UNDEFINED;
    g_to_well_formed = JS_UNDEFINED;

    g_rt = JS_NewRuntime2(&shim_malloc_functions, NULL);
    if (!g_rt)
        return QJS_OUT_OF_MEMORY;
    JS_SetMemoryLimit(g_rt, memory_limit);
    JS_SetMaxStackSize(g_rt, stack_limit);
    JS_SetInterruptHandler(g_rt, shim_interrupt_handler, NULL);
    g_ctx = JS_NewContext(g_rt);
    if (!g_ctx)
        return QJS_OUT_OF_MEMORY;
    if (install_globals(g_ctx) < 0)
        return QJS_OUT_OF_MEMORY;
    return QJS_NO_JSON;
}

/* Evaluates `code` (code[code_len] must be 0) as a global script.
   mode 0: the completion value is the result.
   mode 1: the completion value must be a promise; it becomes the main promise. */
SHIM_EXPORT(qjs_eval) int32_t qjs_eval(const char *code, size_t code_len, const char *file_name,
                                       int32_t mode)
{
    JSContext *ctx = g_ctx;
    JSValue value;

    if (!ctx || (mode != 0 && mode != 1) || (mode == 1 && g_has_main))
        return QJS_MISUSE;
    enter();
    value = JS_Eval(ctx, code, code_len, file_name, JS_EVAL_TYPE_GLOBAL);
    if (JS_IsException(value))
        return classify_thrown(ctx, JS_GetException(ctx));
    if (mode == 0)
        return finish_value(ctx, value);
    if ((int)JS_PromiseState(ctx, value) < 0) {
        JS_FreeValue(ctx, value);
        return g_interrupted ? QJS_INTERRUPTED : QJS_NOT_A_PROMISE;
    }
    g_main_promise = value;
    g_has_main = 1;
    return g_interrupted ? QJS_INTERRUPTED : QJS_NO_JSON;
}

SHIM_EXPORT(qjs_main_state) int32_t qjs_main_state(void)
{
    JSContext *ctx = g_ctx;

    if (!ctx || !g_has_main)
        return QJS_MISUSE;
    enter();
    if (g_interrupted)
        return QJS_INTERRUPTED;
    switch ((int)JS_PromiseState(ctx, g_main_promise)) {
    case JS_PROMISE_PENDING:
        return QJS_PENDING;
    case JS_PROMISE_FULFILLED:
        return finish_value(ctx, JS_PromiseResult(ctx, g_main_promise));
    case JS_PROMISE_REJECTED:
        return classify_thrown(ctx, JS_PromiseResult(ctx, g_main_promise));
    default:
        return QJS_MISUSE;
    }
}

/* Settles the guest promise of an async host call. kind 0: resolve with the
   text as a string; kind 1: reject with Error(text). QJS_NO_JSON on success. */
SHIM_EXPORT(qjs_settle) int32_t qjs_settle(int32_t call_id, int32_t kind, const char *text,
                                           size_t len)
{
    JSContext *ctx = g_ctx;
    JSValue functions[2], value, ret;
    int which = kind == 0 ? 0 : 1;
    int i;

    if (!ctx || (kind != 0 && kind != 1))
        return QJS_MISUSE;
    enter();
    if (g_interrupted)
        return QJS_INTERRUPTED;
    if (call_id <= 0 || call_id >= MAX_CALL_ID)
        return QJS_UNKNOWN_CALL;
    for (i = 0; i < 2; i++) {
        uint32_t index = 2 * (uint32_t)call_id + (uint32_t)i;
        JSAtom key = JS_NewAtomUInt32(ctx, index);
        functions[i] = JS_GetPropertyUint32(ctx, g_pending, index);
        JS_DeleteProperty(ctx, g_pending, key, 0);
        JS_FreeAtom(ctx, key);
    }
    if (!JS_IsFunction(ctx, functions[0]) || !JS_IsFunction(ctx, functions[1])) {
        JS_FreeValue(ctx, functions[0]);
        JS_FreeValue(ctx, functions[1]);
        return QJS_UNKNOWN_CALL;
    }
    if (kind == 0) {
        value = JS_NewStringLen(ctx, text, len);
    } else {
        throw_error_with_message(ctx, text, len);
        value = JS_EXCEPTION;
    }
    if (JS_IsException(value)) {
        /* For kind 1 this is the error to deliver. For kind 0 the string
           could not be created: the guest gets that failure instead. */
        value = JS_GetException(ctx);
        which = 1;
    }
    ret = JS_Call(ctx, functions[which], JS_UNDEFINED, 1, (JSValueConst *)&value);
    if (JS_IsException(ret))
        drop_exception(ctx);
    JS_FreeValue(ctx, ret);
    JS_FreeValue(ctx, value);
    JS_FreeValue(ctx, functions[0]);
    JS_FreeValue(ctx, functions[1]);
    return g_oom ? QJS_OUT_OF_MEMORY : QJS_NO_JSON;
}

/* Runs promise jobs until none is left (QJS_NO_JSON), the host interrupts,
   or a job fails. The host is polled before every job. */
SHIM_EXPORT(qjs_run_jobs) int32_t qjs_run_jobs(void)
{
    JSContext *job_ctx;
    int ret;

    if (!g_ctx)
        return QJS_MISUSE;
    enter();
    for (;;) {
        if (g_interrupted)
            return QJS_INTERRUPTED;
        if (!JS_IsJobPending(g_rt))
            return QJS_NO_JSON;
        if (shim_interrupt_handler(g_rt, NULL))
            return QJS_INTERRUPTED;
        ret = JS_ExecutePendingJob(g_rt, &job_ctx);
        if (ret < 0)
            return classify_thrown(g_ctx, JS_GetException(g_ctx));
    }
}

SHIM_EXPORT(qjs_result_ptr) const char *qjs_result_ptr(void)
{
    return g_result;
}

SHIM_EXPORT(qjs_result_len) size_t qjs_result_len(void)
{
    return g_result_len;
}

/* Bytes the engine has allocated, as counted against the memory limit. */
SHIM_EXPORT(qjs_memory_used) size_t qjs_memory_used(void)
{
    return g_malloc_state ? g_malloc_state->malloc_size : 0;
}
