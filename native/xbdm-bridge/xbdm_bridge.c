/*
 * xbdm-bridge -- 32-bit helper that loads the host debug library from an
 * XDK 5849 install and exposes it to the VS Code debug adapter as JSON
 * lines on stdio (one request per line, one response per line, plus
 * unsolicited {"notification": "..."} lines from the kit).
 *
 * This file is ordinary C (C99 library use, variables declared at the top
 * of each block) so it builds with old compilers, including the MSVC that
 * ships alongside the 5849 SDK:
 *
 *   cl /W3 /I"%XDK%\include" /Fe:xbdm-bridge.exe xbdm_bridge.c
 *
 * and with the Wine toolchain:
 *
 *   winegcc -m32 -I<sdk>\include xbdm_bridge.c -o xbdm-bridge.exe
 *
 * The exe must be 32-bit, like the dll it loads.
 *
 * The host library is xboxdbg.dll (XDK\xbox\bin\xboxdbg.dll, import lib
 * XDK\lib\xboxdbg.lib, header XDK\include\XboxDbg.h). xbdm.dll is the
 * kit-side debug monitor module; it is not a host library. All function
 * signatures below are taken verbatim from XboxDbg.h in the 5849 SDK:
 *
 *   connect:    DmSetXboxName + DmOpenConnection
 *               + DmOpenNotificationSession + DmNotify (per DM_* type)
 *   commands:   DmSendCommand (monitor text verbs, see wireCommands.ts)
 *   execution:  DmStop / DmGo / DmHaltThread / DmContinueThread /
 *               DmSuspendThread / DmResumeThread / DmSetBreakpoint /
 *               DmRemoveBreakpoint / DmSetInitialBreakpoint
 *   state:      DmGetThreadList / DmGetThreadContext / DmSetThreadContext
 *               DmWalkLoadedModules / DmWalkModuleSections
 *   memory:     DmGetMemory / DmSetMemory (4-arg forms, with byte counts)
 *   launch:     DmReboot(DMBOOT_WARM|DMBOOT_WAIT), then in the 15 s
 *               window DmSetTitle + DmSetInitialBreakpoint, then DmGo
 *   symbols:    DmSetSymbolSearchPath / DmLoadSymbolsForModule(Ex) with
 *               DmFindPdbSignature, DmGetSymbolFromAddress,
 *               DmGetSourceLineFromAddress (PDB support lives in this dll)
 *
 * Era scope: only what the 5849 XDK ships is used here.
 */

#define WIN32_LEAN_AND_MEAN
#include <windows.h>

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdarg.h>

/* ------------------------------------------------------------------ */
/* snprintf: MSVC of the SDK era calls it _snprintf and does not      */
/* always NUL-terminate. Wrap it so the rest of the file is portable. */
/* ------------------------------------------------------------------ */
static int safe_snprintf(char *buf, size_t size, const char *fmt, ...)
{
    int n;
    va_list ap;
    if (size == 0) {
        return 0;
    }
    va_start(ap, fmt);
#ifdef _MSC_VER
    n = _vsnprintf(buf, size, fmt, ap);
#else
    n = vsnprintf(buf, size, fmt, ap);
#endif
    va_end(ap);
    buf[size - 1] = '\0';
    return n;
}

/* ------------------------------------------------------------------ */
/* xboxdbg.dll surface -- signatures copied from XboxDbg.h (5849).    */
/* If XboxDbg.h is on the include path it is used directly; otherwise */
/* the declarations below stand in for the parts this file reads.     */
/* ------------------------------------------------------------------ */
#if defined(__has_include)
#  if __has_include("XboxDbg.h")
#    include "XboxDbg.h"
#    define BRIDGE_HAVE_XBOXDBG_H 1
#  endif
#endif
#ifndef BRIDGE_HAVE_XBOXDBG_H

#define DM_BREAK 1
#define DM_DEBUGSTR 2
#define DM_EXEC 3
#define DM_SINGLESTEP 4
#define DM_MODLOAD 5
#define DM_MODUNLOAD 6
#define DM_CREATETHREAD 7
#define DM_DESTROYTHREAD 8
#define DM_EXCEPTION 9
#define DM_ASSERT 12
#define DM_DATABREAK 13
#define DM_RIP 14
#define DM_SECTIONLOAD 16
#define DM_SECTIONUNLOAD 17
#define DM_NOTIFICATIONMASK 0xffffff
#define DM_STOPTHREAD 0x80000000
#define DMN_EXEC_STOP 0
#define DM_PERSISTENT 1
#define DMBOOT_WAIT 1
#define DMBOOT_WARM 2
#define DMBOOT_STOP 8

typedef struct _DMN_BREAK { PVOID Address; DWORD ThreadId; } DMN_BREAK, *PDMN_BREAK;
typedef struct _DMN_DATABREAK { PVOID Address; DWORD ThreadId; DWORD BreakType; PVOID DataAddress; } DMN_DATABREAK, *PDMN_DATABREAK;
typedef struct _DMN_DEBUGSTR { DWORD ThreadId; DWORD Length; LPCSTR String; } DMN_DEBUGSTR, *PDMN_DEBUGSTR;
typedef struct _DMN_MODLOAD {
    char Name[MAX_PATH]; PVOID BaseAddress; ULONG Size; ULONG TimeStamp; ULONG CheckSum; ULONG Flags;
} DMN_MODLOAD, *PDMN_MODLOAD;
typedef struct _DMN_SECTIONLOAD {
    char Name[MAX_PATH]; PVOID BaseAddress; ULONG Size; USHORT Index; USHORT Flags;
} DMN_SECTIONLOAD, *PDMN_SECTIONLOAD;
typedef struct _DMN_CREATETHREAD { DWORD ThreadId; PVOID StartAddress; } DMN_CREATETHREAD, *PDMN_CREATETHREAD;
typedef struct _DMN_EXCEPTION {
    DWORD ThreadId; DWORD Code; PVOID Address; DWORD Flags; DWORD Information[2];
} DMN_EXCEPTION, *PDMN_EXCEPTION;
typedef struct _DM_PDB_SIGNATURE {
    DWORD Signature;
    union {
        struct { DWORD Offset; ULONG Sig6; ULONG Age6; } nb10;
        struct { GUID Guid; DWORD Age7; } rsds;
    } u;
} DM_PDB_SIGNATURE, *PDM_PDB_SIGNATURE;

typedef struct _DM_CONNECTION *PDM_CONNECTION;
typedef struct _DMN_SESSION *PDMN_SESSION;
typedef struct _DM_WALK_MODULES *PDM_WALK_MODULES;
typedef struct _DM_WALK_MODSECT *PDM_WALK_MODSECT;
typedef DWORD (__stdcall *PDM_NOTIFY_FUNCTION)(ULONG dwNotification, DWORD dwParam);

#endif /* !BRIDGE_HAVE_XBOXDBG_H */

/* Function-pointer types (HRESULT __stdcall, per DMHRAPI in the header). */
typedef HRESULT (__stdcall *DmSetXboxNameFn)(LPCSTR);
typedef HRESULT (__stdcall *DmOpenConnectionFn)(PDM_CONNECTION *);
typedef HRESULT (__stdcall *DmCloseConnectionFn)(PDM_CONNECTION);
typedef HRESULT (__stdcall *DmSendCommandFn)(PDM_CONNECTION, LPCSTR, LPSTR, LPDWORD);
typedef HRESULT (__stdcall *DmOpenNotificationSessionFn)(DWORD, PDMN_SESSION *);
typedef HRESULT (__stdcall *DmCloseNotificationSessionFn)(PDMN_SESSION);
typedef HRESULT (__stdcall *DmNotifyFn)(PDMN_SESSION, DWORD, PDM_NOTIFY_FUNCTION);
typedef HRESULT (__stdcall *DmStopFn)(void);
typedef HRESULT (__stdcall *DmGoFn)(void);
typedef HRESULT (__stdcall *DmHaltThreadFn)(DWORD);
typedef HRESULT (__stdcall *DmContinueThreadFn)(DWORD, BOOL);
typedef HRESULT (__stdcall *DmSuspendThreadFn)(DWORD);
typedef HRESULT (__stdcall *DmResumeThreadFn)(DWORD);
typedef HRESULT (__stdcall *DmSetBreakpointFn)(PVOID);
typedef HRESULT (__stdcall *DmRemoveBreakpointFn)(PVOID);
typedef HRESULT (__stdcall *DmSetInitialBreakpointFn)(void);
typedef HRESULT (__stdcall *DmIsBreakpointFn)(PVOID, LPDWORD);
typedef HRESULT (__stdcall *DmGetThreadListFn)(LPDWORD, LPDWORD);
typedef HRESULT (__stdcall *DmGetThreadContextFn)(DWORD, PCONTEXT);
typedef HRESULT (__stdcall *DmSetThreadContextFn)(DWORD, PCONTEXT);
typedef HRESULT (__stdcall *DmWalkLoadedModulesFn)(PDM_WALK_MODULES *, PDMN_MODLOAD);
typedef HRESULT (__stdcall *DmCloseLoadedModulesFn)(PDM_WALK_MODULES);
typedef HRESULT (__stdcall *DmWalkModuleSectionsFn)(PDM_WALK_MODSECT *, LPCSTR, PDMN_SECTIONLOAD);
typedef HRESULT (__stdcall *DmCloseModuleSectionsFn)(PDM_WALK_MODSECT);
typedef HRESULT (__stdcall *DmGetMemoryFn)(LPCVOID, DWORD, LPVOID, LPDWORD);
typedef HRESULT (__stdcall *DmSetMemoryFn)(LPVOID, DWORD, LPCVOID, LPDWORD);
typedef HRESULT (__stdcall *DmSetTitleFn)(LPCSTR, LPCSTR, LPCSTR);
typedef HRESULT (__stdcall *DmRebootFn)(DWORD);
typedef HRESULT (__stdcall *DmSetSymbolSearchPathFn)(LPCTSTR);
typedef HRESULT (__stdcall *DmLoadSymbolsForModuleFn)(const char *, ULONG_PTR, SIZE_T, ULONG);
typedef HRESULT (__stdcall *DmLoadSymbolsForModuleExFn)(const char *, ULONG_PTR, SIZE_T, ULONG, const DM_PDB_SIGNATURE *);
typedef HRESULT (__stdcall *DmFindPdbSignatureFn)(ULONG_PTR, PDM_PDB_SIGNATURE);
typedef HRESULT (__stdcall *DmGetSymbolFromAddressFn)(ULONG_PTR, char *, SIZE_T, PULONG);
typedef HRESULT (__stdcall *DmGetSourceLineFromAddressFn)(ULONG_PTR, char *, SIZE_T, PULONG);
typedef HRESULT (__stdcall *DmTranslateErrorFn)(HRESULT, LPSTR, int);

typedef struct _DmApi {
    HMODULE dll;
    PDM_CONNECTION connection;
    PDMN_SESSION session;
    DmSetXboxNameFn SetXboxName;
    DmOpenConnectionFn OpenConnection;
    DmCloseConnectionFn CloseConnection;
    DmSendCommandFn SendCommand;
    DmOpenNotificationSessionFn OpenNotificationSession;
    DmCloseNotificationSessionFn CloseNotificationSession;
    DmNotifyFn Notify;
    DmStopFn Stop;
    DmGoFn Go;
    DmHaltThreadFn HaltThread;
    DmContinueThreadFn ContinueThread;
    DmSuspendThreadFn SuspendThread;
    DmResumeThreadFn ResumeThread;
    DmSetBreakpointFn SetBreakpoint;
    DmRemoveBreakpointFn RemoveBreakpoint;
    DmSetInitialBreakpointFn SetInitialBreakpoint;
    DmIsBreakpointFn IsBreakpoint;
    DmGetThreadListFn GetThreadList;
    DmGetThreadContextFn GetThreadContext;
    DmSetThreadContextFn SetThreadContext;
    DmWalkLoadedModulesFn WalkLoadedModules;
    DmCloseLoadedModulesFn CloseLoadedModules;
    DmWalkModuleSectionsFn WalkModuleSections;
    DmCloseModuleSectionsFn CloseModuleSections;
    DmGetMemoryFn GetMemory;
    DmSetMemoryFn SetMemory;
    DmSetTitleFn SetTitle;
    DmRebootFn Reboot;
    DmSetSymbolSearchPathFn SetSymbolSearchPath;
    DmLoadSymbolsForModuleFn LoadSymbolsForModule;
    DmLoadSymbolsForModuleExFn LoadSymbolsForModuleEx;
    DmFindPdbSignatureFn FindPdbSignature;
    DmGetSymbolFromAddressFn GetSymbolFromAddress;
    DmGetSourceLineFromAddressFn GetSourceLineFromAddress;
    DmTranslateErrorFn TranslateError;
} DmApi;

#define MAX_BREAKPOINTS 8192

static DmApi g_dm;
static CRITICAL_SECTION g_outLock;
static unsigned long g_breakpoints[MAX_BREAKPOINTS];
static int g_breakpointCount = 0;

static void HrText(HRESULT hr, char *buf, size_t size)
{
    if (g_dm.TranslateError && SUCCEEDED(g_dm.TranslateError(hr, buf, (int)size))) {
        return;
    }
    safe_snprintf(buf, size, "HRESULT 0x%08lx", (unsigned long)hr);
}

/* ------------------------------------------------------------------ */
/* Growable string buffer (growable char buffer).                */
/* ------------------------------------------------------------------ */
typedef struct _StrBuf {
    char *data;
    size_t len;
    size_t cap;
} StrBuf;

static void SbInit(StrBuf *sb)
{
    sb->cap = 256;
    sb->len = 0;
    sb->data = (char *)malloc(sb->cap);
    if (sb->data) {
        sb->data[0] = '\0';
    } else {
        sb->cap = 0;
    }
}

static void SbFree(StrBuf *sb)
{
    free(sb->data);
    sb->data = NULL;
    sb->len = 0;
    sb->cap = 0;
}

static void SbAppendN(StrBuf *sb, const char *text, size_t n)
{
    char *grown;
    size_t need;
    if (!sb->data) {
        return;
    }
    need = sb->len + n + 1;
    if (need > sb->cap) {
        while (sb->cap < need) {
            sb->cap *= 2;
        }
        grown = (char *)realloc(sb->data, sb->cap);
        if (!grown) {
            return;
        }
        sb->data = grown;
    }
    memcpy(sb->data + sb->len, text, n);
    sb->len += n;
    sb->data[sb->len] = '\0';
}

static void SbAppend(StrBuf *sb, const char *text)
{
    SbAppendN(sb, text, strlen(text));
}

static void SbAppendFmt(StrBuf *sb, const char *fmt, ...)
{
    char tmp[1024];
    va_list ap;
    va_start(ap, fmt);
#ifdef _MSC_VER
    _vsnprintf(tmp, sizeof(tmp), fmt, ap);
#else
    vsnprintf(tmp, sizeof(tmp), fmt, ap);
#endif
    va_end(ap);
    tmp[sizeof(tmp) - 1] = '\0';
    SbAppend(sb, tmp);
}

/* ------------------------------------------------------------------ */
/* Minimal JSON helpers. The adapter sends flat objects:              */
/* {"id":N,"method":"...","params":{...}}. Keys are found anywhere    */
/* in the line, which is sufficient for this flat protocol.           */
/* ------------------------------------------------------------------ */
static void JsonEscapeTo(StrBuf *out, const char *text)
{
    const char *p;
    for (p = text; *p; p++) {
        if (*p == '"' || *p == '\\') {
            char esc[2];
            esc[0] = '\\';
            esc[1] = *p;
            SbAppendN(out, esc, 2);
        } else if (*p == '\n') {
            SbAppend(out, "\\n");
        } else if (*p == '\r') {
            SbAppend(out, "\\r");
        } else if (*p == '\t') {
            SbAppend(out, "\\t");
        } else if ((unsigned char)*p < 0x20) {
            char esc[8];
            safe_snprintf(esc, sizeof(esc), "\\u%04x", (unsigned char)*p);
            SbAppend(out, esc);
        } else {
            SbAppendN(out, p, 1);
        }
    }
}

/* Find "key" then the ':' after it. Returns NULL when absent. */
static const char *JsonFindValue(const char *json, const char *key)
{
    char needle[128];
    const char *pos;
    safe_snprintf(needle, sizeof(needle), "\"%s\"", key);
    pos = strstr(json, needle);
    if (!pos) {
        return NULL;
    }
    pos = strchr(pos + strlen(needle), ':');
    if (!pos) {
        return NULL;
    }
    pos++;
    while (*pos == ' ' || *pos == '\t') {
        pos++;
    }
    return pos;
}

static int JsonGetString(const char *json, const char *key, char *out, size_t outSize)
{
    const char *pos;
    size_t w;
    pos = JsonFindValue(json, key);
    if (!pos || *pos != '"') {
        return 0;
    }
    pos++;
    w = 0;
    while (*pos && *pos != '"') {
        char c;
        c = *pos;
        if (c == '\\' && pos[1]) {
            pos++;
            c = *pos;
            if (c == 'n') { c = '\n'; }
            else if (c == 'r') { c = '\r'; }
            else if (c == 't') { c = '\t'; }
        }
        if (w + 1 < outSize) {
            out[w++] = c;
        }
        pos++;
    }
    if (outSize > 0) {
        out[w] = '\0';
    }
    return 1;
}

static int JsonGetLong(const char *json, const char *key, long *out)
{
    const char *pos;
    pos = JsonFindValue(json, key);
    if (!pos) {
        return 0;
    }
    /* 64-bit parse, not strtol: bases above 2 GB (e.g. kernel-space
     * module addresses) must keep their bit pattern instead of clamping
     * to LONG_MAX, which used to anchor dbghelp symbols at 0x7fffffff.
     * Era MSVC calls this _strtoui64. */
#ifdef _MSC_VER
    *out = (long)_strtoui64(pos, NULL, 0);
#else
    *out = (long)strtoull(pos, NULL, 0);
#endif
    return 1;
}

static int JsonGetBool(const char *json, const char *key)
{
    const char *pos;
    pos = JsonFindValue(json, key);
    if (!pos) {
        return 0;
    }
    return strncmp(pos, "true", 4) == 0;
}

/* ------------------------------------------------------------------ */
/* Stdio output. Notification callbacks run on an xboxdbg.dll thread, */
/* so every line goes through the lock.                               */
/* ------------------------------------------------------------------ */
static void WriteLine(const char *line)
{
    EnterCriticalSection(&g_outLock);
    fputs(line, stdout);
    fputc('\n', stdout);
    fflush(stdout);
    LeaveCriticalSection(&g_outLock);
}

static void Reply(long id, const char *resultJson)
{
    StrBuf sb;
    SbInit(&sb);
    SbAppendFmt(&sb, "{\"id\":%ld,\"result\":", id);
    SbAppend(&sb, resultJson);
    SbAppend(&sb, "}");
    WriteLine(sb.data ? sb.data : "{}");
    SbFree(&sb);
}

static void ReplyError(long id, const char *message)
{
    StrBuf sb;
    SbInit(&sb);
    SbAppendFmt(&sb, "{\"id\":%ld,\"error\":\"", id);
    JsonEscapeTo(&sb, message);
    SbAppend(&sb, "\"}");
    WriteLine(sb.data ? sb.data : "{}");
    SbFree(&sb);
}

static void NotifyOut(const char *canonicalText)
{
    StrBuf sb;
    SbInit(&sb);
    SbAppend(&sb, "{\"notification\":\"");
    JsonEscapeTo(&sb, canonicalText);
    SbAppend(&sb, "\"}");
    WriteLine(sb.data ? sb.data : "{}");
    SbFree(&sb);
}

/* ------------------------------------------------------------------ */
/* Base64 (DmGetMemory/DmSetMemory payloads cross stdio as base64).   */
/* ------------------------------------------------------------------ */
static const char kBase64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static void Base64EncodeTo(StrBuf *out, const unsigned char *data, size_t len)
{
    size_t i;
    for (i = 0; i < len; i += 3) {
        unsigned int v;
        char quad[5];
        v = ((unsigned int)data[i]) << 16;
        if (i + 1 < len) { v |= ((unsigned int)data[i + 1]) << 8; }
        if (i + 2 < len) { v |= data[i + 2]; }
        quad[0] = kBase64[(v >> 18) & 63];
        quad[1] = kBase64[(v >> 12) & 63];
        quad[2] = (i + 1 < len) ? kBase64[(v >> 6) & 63] : '=';
        quad[3] = (i + 2 < len) ? kBase64[v & 63] : '=';
        quad[4] = '\0';
        SbAppend(out, quad);
    }
}

/* Caller frees the returned buffer. Returns NULL on allocation failure. */
static unsigned char *Base64Decode(const char *text, size_t *outLen)
{
    int table[256];
    unsigned char *out;
    size_t cap;
    size_t len;
    const char *p;
    int i;
    unsigned int v;
    int bits;
    for (i = 0; i < 256; i++) {
        table[i] = -1;
    }
    for (i = 0; i < 64; i++) {
        table[(unsigned char)kBase64[i]] = i;
    }
    cap = strlen(text) + 4;
    out = (unsigned char *)malloc(cap);
    if (!out) {
        *outLen = 0;
        return NULL;
    }
    len = 0;
    v = 0;
    bits = -8;
    for (p = text; *p; p++) {
        int digit;
        digit = table[(unsigned char)*p];
        if (digit < 0) {
            continue;
        }
        v = (v << 6) | (unsigned int)digit;
        bits += 6;
        if (bits >= 0) {
            out[len++] = (unsigned char)((v >> bits) & 0xFF);
            bits -= 8;
        }
    }
    *outLen = len;
    return out;
}

/* ------------------------------------------------------------------ */
/* Notification handler (called on an xboxdbg.dll thread). Converts   */
/* the typed DM_* structs from XboxDbg.h into the canonical text      */
/* lines the adapter's parser understands. See DmNotify.              */
/* ------------------------------------------------------------------ */
static DWORD __stdcall OnNotify(ULONG dwNotification, DWORD dwParam)
{
    char buf[1024];
    /* DM_STOPTHREAD is OR'd into dwNotification when the thread has
     * stopped (DmNotify remarks); strip it or every break/step/exception
     * notification is silently dropped. */
    switch (dwNotification & DM_NOTIFICATIONMASK) {
    case DM_BREAK: {
        PDMN_BREAK p = (PDMN_BREAK)(ULONG_PTR)dwParam;
        safe_snprintf(buf, sizeof(buf), "execution stopped thread=0x%08lx addr=0x%08lx breakpoint",
                      (unsigned long)p->ThreadId, (unsigned long)(ULONG_PTR)p->Address);
        NotifyOut(buf);
        break;
    }
    case DM_SINGLESTEP: {
        PDMN_BREAK p = (PDMN_BREAK)(ULONG_PTR)dwParam;
        safe_snprintf(buf, sizeof(buf), "execution stopped thread=0x%08lx addr=0x%08lx single step",
                      (unsigned long)p->ThreadId, (unsigned long)(ULONG_PTR)p->Address);
        NotifyOut(buf);
        break;
    }
    case DM_DATABREAK: {
        PDMN_DATABREAK p = (PDMN_DATABREAK)(ULONG_PTR)dwParam;
        safe_snprintf(buf, sizeof(buf), "execution stopped thread=0x%08lx addr=0x%08lx data breakpoint",
                      (unsigned long)p->ThreadId, (unsigned long)(ULONG_PTR)p->Address);
        NotifyOut(buf);
        break;
    }
    case DM_EXCEPTION: {
        PDMN_EXCEPTION p = (PDMN_EXCEPTION)(ULONG_PTR)dwParam;
        safe_snprintf(buf, sizeof(buf), "execution stopped thread=0x%08lx addr=0x%08lx exception code=0x%08lx",
                      (unsigned long)p->ThreadId, (unsigned long)(ULONG_PTR)p->Address,
                      (unsigned long)p->Code);
        NotifyOut(buf);
        break;
    }
    case DM_MODLOAD: {
        PDMN_MODLOAD p = (PDMN_MODLOAD)(ULONG_PTR)dwParam;
        safe_snprintf(buf, sizeof(buf), "mod load name=\"%s\" base=0x%08lx size=0x%08lx",
                      p->Name, (unsigned long)(ULONG_PTR)p->BaseAddress, (unsigned long)p->Size);
        NotifyOut(buf);
        break;
    }
    case DM_MODUNLOAD: {
        PDMN_MODLOAD p = (PDMN_MODLOAD)(ULONG_PTR)dwParam;
        safe_snprintf(buf, sizeof(buf), "mod unload name=\"%s\" base=0x%08lx",
                      p->Name, (unsigned long)(ULONG_PTR)p->BaseAddress);
        NotifyOut(buf);
        break;
    }
    case DM_CREATETHREAD: {
        PDMN_CREATETHREAD p = (PDMN_CREATETHREAD)(ULONG_PTR)dwParam;
        safe_snprintf(buf, sizeof(buf), "create thread thread=0x%08lx", (unsigned long)p->ThreadId);
        NotifyOut(buf);
        break;
    }
    case DM_DESTROYTHREAD: {
        /* The help is explicit: dwParam contains the thread ID itself,
         * not a pointer. Dereferencing it crashes this callback. */
        safe_snprintf(buf, sizeof(buf), "thread exited thread=0x%08lx", (unsigned long)dwParam);
        NotifyOut(buf);
        break;
    }
    case DM_EXEC: {
        /* dwParam is a DMN_EXEC_* value, not a pointer. */
        safe_snprintf(buf, sizeof(buf), "execution state value=0x%08lx", (unsigned long)dwParam);
        NotifyOut(buf);
        break;
    }
    case DM_ASSERT: {
        PDMN_DEBUGSTR p = (PDMN_DEBUGSTR)(ULONG_PTR)dwParam;
        safe_snprintf(buf, sizeof(buf), "assert thread=0x%08lx", (unsigned long)p->ThreadId);
        NotifyOut(buf);
        break;
    }
    case DM_DEBUGSTR: {
        PDMN_DEBUGSTR p = (PDMN_DEBUGSTR)(ULONG_PTR)dwParam;
        StrBuf sb;
        SbInit(&sb);
        SbAppend(&sb, "{\"output\":\"");
        {
            char *copy;
            copy = (char *)malloc((size_t)p->Length + 1);
            if (copy) {
                memcpy(copy, p->String, p->Length);
                copy[p->Length] = '\0';
                JsonEscapeTo(&sb, copy);
                free(copy);
            }
        }
        SbAppend(&sb, "\"}");
        WriteLine(sb.data ? sb.data : "{}");
        SbFree(&sb);
        break;
    }
    default:
        break;
    }
    return 0;
}

static int LoadDm(const char *dllPath, char *error, size_t errorSize)
{
    memset(&g_dm, 0, sizeof(g_dm));
    g_dm.dll = LoadLibraryA(dllPath);
    if (!g_dm.dll) {
        safe_snprintf(error, errorSize,
                      "LoadLibrary(%s) failed (error %lu). xboxdbg.dll is 32-bit: build this bridge as x86, "
                      "and check the path (it lives in XDK\\xbox\\bin).",
                      dllPath, (unsigned long)GetLastError());
        return 0;
    }
#define RESOLVE(name) g_dm.name = (Dm##name##Fn)GetProcAddress(g_dm.dll, "Dm" #name)
    RESOLVE(SetXboxName); RESOLVE(OpenConnection); RESOLVE(CloseConnection);
    RESOLVE(SendCommand); RESOLVE(OpenNotificationSession); RESOLVE(CloseNotificationSession);
    RESOLVE(Notify); RESOLVE(Stop); RESOLVE(Go); RESOLVE(HaltThread); RESOLVE(ContinueThread);
    RESOLVE(SuspendThread); RESOLVE(ResumeThread); RESOLVE(SetBreakpoint); RESOLVE(RemoveBreakpoint);
    RESOLVE(SetInitialBreakpoint); RESOLVE(IsBreakpoint); RESOLVE(GetThreadList); RESOLVE(GetThreadContext);
    RESOLVE(SetThreadContext); RESOLVE(WalkLoadedModules); RESOLVE(CloseLoadedModules);
    RESOLVE(WalkModuleSections); RESOLVE(CloseModuleSections); RESOLVE(GetMemory); RESOLVE(SetMemory);
    RESOLVE(SetTitle); RESOLVE(Reboot); RESOLVE(SetSymbolSearchPath); RESOLVE(LoadSymbolsForModule);
    RESOLVE(LoadSymbolsForModuleEx); RESOLVE(FindPdbSignature); RESOLVE(GetSymbolFromAddress);
    RESOLVE(GetSourceLineFromAddress);
    g_dm.TranslateError = (DmTranslateErrorFn)GetProcAddress(g_dm.dll, "DmTranslateErrorA");
#undef RESOLVE
    if (!g_dm.OpenConnection || !g_dm.SendCommand || !g_dm.GetMemory || !g_dm.SetMemory) {
        safe_snprintf(error, errorSize,
                      "xboxdbg.dll loaded but core Dm* exports are missing; this does not look like the 5849 host library.");
        return 0;
    }
    return 1;
}

static int RequireConnected(long id)
{
    if (!g_dm.connection) {
        ReplyError(id, "Not connected. Send connect first (DmOpenConnection).");
        return 0;
    }
    return 1;
}

/*
 * (Re)open the notification session and register OnNotify for every
 * DM_* type we surface. DM_PERSISTENT (XboxDbg.h) is meant to keep
 * handlers alive across a reboot, but we re-register after a launch
 * reboot anyway: a session whose connection died with the old boot
 * must not silently swallow the DM_BREAK from the initial breakpoint.
 */
static void RegisterNotifications(void)
{
    static const DWORD types[] = { DM_BREAK, DM_SINGLESTEP, DM_DATABREAK, DM_EXCEPTION,
                                   DM_MODLOAD, DM_MODUNLOAD, DM_CREATETHREAD, DM_DESTROYTHREAD,
                                   DM_DEBUGSTR, DM_SECTIONLOAD, DM_SECTIONUNLOAD, DM_EXEC, DM_ASSERT };
    size_t i;
    if (!g_dm.OpenNotificationSession || !g_dm.Notify) {
        return;
    }
    if (g_dm.session) {
        if (g_dm.CloseNotificationSession) {
            g_dm.CloseNotificationSession(g_dm.session);
        }
        g_dm.session = NULL;
    }
    if (FAILED(g_dm.OpenNotificationSession(DM_PERSISTENT, &g_dm.session))) {
        g_dm.session = NULL;
        WriteLine("{\"output\":\"[bridge] DmOpenNotificationSession failed; breakpoint/step notifications will not arrive.\"}");
        return;
    }
    for (i = 0; i < sizeof(types) / sizeof(types[0]); i++) {
        g_dm.Notify(g_dm.session, types[i], OnNotify);
    }
}

static void HandleConnect(long id, const char *request, const char *argXbox, const char *argDll)
{
    char dllPath[1024];
    char xbox[512];
    char error[1024];
    char hrBuf[512];
    HRESULT hr;
    if (!JsonGetString(request, "dllPath", dllPath, sizeof(dllPath))) {
        safe_snprintf(dllPath, sizeof(dllPath), "%s", argDll);
    }
    if (!JsonGetString(request, "xbox", xbox, sizeof(xbox))) {
        safe_snprintf(xbox, sizeof(xbox), "%s", argXbox);
    }
    if (!g_dm.dll && !LoadDm(dllPath, error, sizeof(error))) {
        ReplyError(id, error);
        return;
    }
    if (g_dm.SetXboxName && xbox[0]) {
        hr = g_dm.SetXboxName(xbox);
        if (FAILED(hr)) {
            HrText(hr, hrBuf, sizeof(hrBuf));
            safe_snprintf(error, sizeof(error), "DmSetXboxName(%s) failed: %s", xbox, hrBuf);
            ReplyError(id, error);
            return;
        }
    }
    hr = g_dm.OpenConnection(&g_dm.connection);
    if (FAILED(hr)) {
        HrText(hr, hrBuf, sizeof(hrBuf));
        safe_snprintf(error, sizeof(error), "DmOpenConnection failed: %s", hrBuf);
        ReplyError(id, error);
        return;
    }
    RegisterNotifications();
    Reply(id, "{}");
}

/* ------------------------------------------------------------------ */
/* dbghelp reverse lookups. xboxdbg.dll answers address -> name/line  */
/* only; name/line -> address (what setting a breakpoint needs) lives */
/* in the title's .pdb, read here with dbghelp (the SDK ships one in  */
/* XDK\xbox\bin; under Wine the builtin dbghelp reads MSF 7.0 PDBs).   */
/* Structs are the minimal dbghelp layouts, declared locally so this  */
/* file does not depend on a dbghelp.h being installed.               */
/* ------------------------------------------------------------------ */
typedef struct _BRIDGE_LINE64 {
    DWORD SizeOfStruct;
    PVOID Key;
    DWORD LineNumber;
    char *FileName;
    DWORD64 Address;
} BRIDGE_LINE64;

typedef struct _BRIDGE_SYMBOL_INFO {
    ULONG SizeOfStruct;
    ULONG TypeIndex;
    ULONG64 Reserved[2];
    ULONG Index;
    ULONG Size;
    ULONG64 ModBase;
    ULONG Flags;
    ULONG64 Value;
    ULONG64 Address;
    ULONG Register;
    ULONG Scope;
    ULONG Tag;
    ULONG NameLen;
    ULONG MaxNameLen;
    char Name[1];
} BRIDGE_SYMBOL_INFO;

typedef BOOL (__stdcall *SetDllDirectoryFn)(const char *);
typedef BOOL (__stdcall *SymInitializeFn)(HANDLE, const char *, BOOL);
typedef DWORD (__stdcall *SymSetOptionsFn)(DWORD);
typedef DWORD64 (__stdcall *SymLoadModuleExFn)(HANDLE, HANDLE, const char *, const char *, DWORD64, DWORD, void *, DWORD);
typedef BOOL (__stdcall *SymFromNameFn)(HANDLE, const char *, BRIDGE_SYMBOL_INFO *);
typedef BOOL (__stdcall *SymFromAddr64Fn)(HANDLE, DWORD64, DWORD64 *, BRIDGE_SYMBOL_INFO *);
/* Era dbghelp (SDK) has SymFromAddr with the older IMAGEHLP_SYMBOL layout. */
typedef struct _BRIDGE_SYMBOL_OLD {
    DWORD SizeOfStruct;
    DWORD Address;
    DWORD Size;
    DWORD Flags;
    DWORD MaxNameLength;
    char Name[1];
} BRIDGE_SYMBOL_OLD;
typedef BOOL (__stdcall *SymFromAddrFn)(HANDLE, DWORD, DWORD *, BRIDGE_SYMBOL_OLD *);
typedef BOOL (__stdcall *SymGetLineFromAddr64Fn)(HANDLE, DWORD64, DWORD *, BRIDGE_LINE64 *);
typedef BOOL (__stdcall *SymGetLineFromName64Fn)(HANDLE, const char *, const char *, DWORD, LONG *, BRIDGE_LINE64 *);
typedef BOOL (__stdcall *SymUnloadModule64Fn)(HANDLE, DWORD64);
typedef BOOL (__stdcall *SymCleanupFn)(HANDLE);
typedef struct _BRIDGE_STACK_FRAME {
    DWORD64 InstructionOffset;
    DWORD64 ReturnOffset;
    DWORD64 FrameOffset;
    DWORD64 StackOffset;
    DWORD64 BackingStoreOffset;
    DWORD64 FuncTableEntry;
    DWORD64 Params[4];
    DWORD64 Reserved[5];
    BOOL Virtual;
    DWORD Reserved2;
} BRIDGE_STACK_FRAME;
typedef BOOL (__stdcall *SymEnumSymbolsForAddrFn)(HANDLE, DWORD64, void *, void *);
typedef BOOL (__stdcall *SymSetContextFn)(HANDLE, BRIDGE_STACK_FRAME *, void *);
typedef BOOL (__stdcall *SymEnumSymbolsFn)(HANDLE, DWORD64, const char *, void *, void *);
typedef BOOL (__stdcall *SymGetTypeInfoFn)(HANDLE, DWORD64, ULONG, int, void *);
/* IMAGEHLP_SYMBOL_TYPE_INFO values (dbghelp.h order). */
#define BRIDGE_TI_GET_SYMNAME 1
#define BRIDGE_TI_GET_LENGTH 2
#define BRIDGE_TI_GET_TYPE 3
#define BRIDGE_TI_GET_BASETYPE 5
#define BRIDGE_TI_FINDCHILDREN 7
#define BRIDGE_TI_GET_OFFSET 10
#define BRIDGE_TI_GET_CHILDRENCOUNT 13

#define BRIDGE_SYMOPT_UNDNAME 0x00000002
#define BRIDGE_SYMOPT_LOAD_LINES 0x00000010

static HMODULE g_dbghelpDll = NULL;
static char g_dbghelpPath[2048] = "";
static SymInitializeFn g_SymInitialize = NULL;
static SymSetOptionsFn g_SymSetOptions = NULL;
static SymLoadModuleExFn g_SymLoadModuleEx = NULL;
static SymFromNameFn g_SymFromName = NULL;
static SymFromAddr64Fn g_SymFromAddr64 = NULL;
static SymFromAddrFn g_SymFromAddr = NULL;
static SymGetLineFromAddr64Fn g_SymGetLineFromAddr64 = NULL;
static SymUnloadModule64Fn g_SymUnloadModule64 = NULL;
static SymCleanupFn g_SymCleanup = NULL;
static char g_symImageLoadedPath[2048] = "";
static DWORD g_symImageSize = 0;
static int g_contextUsed = 0;
static SymEnumSymbolsForAddrFn g_SymEnumSymbolsForAddr = NULL;
static SymSetContextFn g_SymSetContext = NULL;
static SymEnumSymbolsFn g_SymEnumSymbols = NULL;
static SymGetTypeInfoFn g_SymGetTypeInfo = NULL;
static DWORD64 g_symImageBase = 0;
static int g_symImageLoaded = 0;
static SymGetLineFromName64Fn g_SymGetLineFromName64 = NULL;
static int g_dbghelpReady = 0;

static int EnsureDbgHelp(char *error, size_t errorSize)
{
    if (g_dbghelpReady) {
        return 1;
    }
    if (!g_dbghelpDll) {
        if (g_dbghelpPath[0]) {
            /* Load the SDK's dbghelp by full path. Its dependencies live
             * next to it, which the loader does not search for an
             * explicit-path load -- point SetDllDirectory at its folder
             * first (also makes Wine pick the native dll). */
            HMODULE kernel32;
            SetDllDirectoryFn setDllDir;
            kernel32 = GetModuleHandleA("kernel32.dll");
            setDllDir = kernel32 ? (SetDllDirectoryFn)GetProcAddress(kernel32, "SetDllDirectoryA") : NULL;
            if (setDllDir) {
                char dir[2048];
                const char *slash;
                safe_snprintf(dir, sizeof(dir), "%s", g_dbghelpPath);
                slash = strrchr(dir, '\\');
                if (slash) {
                    *(char *)slash = '\0';
                    setDllDir(dir);
                }
            }
        }
        g_dbghelpDll = LoadLibraryA(g_dbghelpPath[0] ? g_dbghelpPath : "dbghelp.dll");
        if (!g_dbghelpDll && g_dbghelpPath[0]) {
            /* Fall back to the loader's own search (exe dir, system). */
            g_dbghelpDll = LoadLibraryA("dbghelp.dll");
        }
        if (!g_dbghelpDll) {
            safe_snprintf(error, errorSize, "dbghelp.dll could not be loaded (error %lu).",
                          (unsigned long)GetLastError());
            return 0;
        }
        g_SymInitialize = (SymInitializeFn)GetProcAddress(g_dbghelpDll, "SymInitialize");
        g_SymSetOptions = (SymSetOptionsFn)GetProcAddress(g_dbghelpDll, "SymSetOptions");
        g_SymLoadModuleEx = (SymLoadModuleExFn)GetProcAddress(g_dbghelpDll, "SymLoadModuleEx");
        g_SymFromName = (SymFromNameFn)GetProcAddress(g_dbghelpDll, "SymFromName");
        g_SymFromAddr64 = (SymFromAddr64Fn)GetProcAddress(g_dbghelpDll, "SymFromAddr64");
        g_SymFromAddr = (SymFromAddrFn)GetProcAddress(g_dbghelpDll, "SymFromAddr");
        g_SymGetLineFromAddr64 = (SymGetLineFromAddr64Fn)GetProcAddress(g_dbghelpDll, "SymGetLineFromAddr64");
        g_SymUnloadModule64 = (SymUnloadModule64Fn)GetProcAddress(g_dbghelpDll, "SymUnloadModule64");
        g_SymCleanup = (SymCleanupFn)GetProcAddress(g_dbghelpDll, "SymCleanup");
        g_SymEnumSymbolsForAddr = (SymEnumSymbolsForAddrFn)GetProcAddress(g_dbghelpDll, "SymEnumSymbolsForAddr");
        g_SymSetContext = (SymSetContextFn)GetProcAddress(g_dbghelpDll, "SymSetContext");
        g_SymEnumSymbols = (SymEnumSymbolsFn)GetProcAddress(g_dbghelpDll, "SymEnumSymbols");
        g_SymGetTypeInfo = (SymGetTypeInfoFn)GetProcAddress(g_dbghelpDll, "SymGetTypeInfo");
        g_SymGetLineFromName64 = (SymGetLineFromName64Fn)GetProcAddress(g_dbghelpDll, "SymGetLineFromName64");
    }
    if (!g_SymInitialize || !g_SymLoadModuleEx || !g_SymGetLineFromName64) {
        safe_snprintf(error, errorSize, "This dbghelp.dll lacks SymInitialize/SymLoadModuleEx/SymGetLineFromName64.");
        return 0;
    }
    if (g_SymSetOptions) {
        g_SymSetOptions(BRIDGE_SYMOPT_LOAD_LINES | BRIDGE_SYMOPT_UNDNAME);
    }
    if (!g_SymInitialize(GetCurrentProcess(), NULL, FALSE)) {
        safe_snprintf(error, errorSize, "SymInitialize failed (error %lu).", (unsigned long)GetLastError());
        return 0;
    }
    g_dbghelpReady = 1;
    return 1;
}

static const char *BaseNameOf(const char *path)
{
    const char *slash;
    const char *backslash;
    slash = strrchr(path, '/');
    backslash = strrchr(path, '\\');
    if (backslash && (!slash || backslash > slash)) {
        return backslash + 1;
    }
    if (slash) {
        return slash + 1;
    }
    return path;
}

/* Frame-local enumeration collector (dbghelp callback). */
static StrBuf *g_enumOut = NULL;
static int g_enumCount = 0;

static BOOL __stdcall EnumLocalsCallback(BRIDGE_SYMBOL_INFO *sym, ULONG symbolSize, void *userContext)
{
    (void)symbolSize;
    (void)userContext;
    if (!g_enumOut) {
        return FALSE;
    }
    if (g_enumCount > 0) {
        SbAppend(g_enumOut, ",");
    }
    SbAppend(g_enumOut, "{\"name\":\"");
    JsonEscapeTo(g_enumOut, sym->Name);
    SbAppendFmt(g_enumOut, "\",\"offset\":%ld,\"register\":%lu,\"flags\":%lu,\"size\":%lu,\"typeIndex\":%lu}",
                (long)(int)sym->Address, (unsigned long)sym->Register,
                (unsigned long)sym->Flags, (unsigned long)sym->Size, (unsigned long)sym->TypeIndex);
    g_enumCount++;
    return TRUE;
}

/*
 * Era launch sequence (DmSetTitle / DmReboot / DmSetInitialBreakpoint
 * remarks in XboxDbg.h and the SDK help):
 *
 *   1. DmReboot(DMBOOT_WARM | DMBOOT_WAIT) -- after the reboot completes
 *      the system waits 15 seconds before launching the default title.
 *      The debug connection drops while the kit reboots.
 *   2. Reopen the connection (the DmSetXboxName target is retained by
 *      the dll; the DM_PERSISTENT notification session survives).
 *   3. Inside that window only: DmSetTitle picks the title, and
 *      DmSetInitialBreakpoint stops it before its first thread runs.
 *      Calling either outside the window does nothing -- which is why
 *      a plain SetTitle + warm reboot boots the XDK launcher instead.
 *   4. DmGo launches the title now instead of after the 15 seconds.
 *      With the initial breakpoint set, a DM_BREAK arrives and the
 *      title stays stopped until the debugger continues its thread.
 */
static void HandleLaunchTitle(long id, const char *request)
{
    char dir[1024];
    char title[512];
    char hrBuf[512];
    char error[1024];
    HRESULT hr;
    int stopOnEntry;
    int attempt;

    JsonGetString(request, "dir", dir, sizeof(dir));
    JsonGetString(request, "title", title, sizeof(title));
    stopOnEntry = JsonGetBool(request, "stopOnEntry");

    hr = g_dm.Reboot(DMBOOT_WARM | DMBOOT_WAIT);
    /* The kit starts rebooting at once; the call itself may report a
     * dropped connection. That is expected, not a launch failure. */
    (void)hr;

    if (g_dm.connection) {
        g_dm.CloseConnection(g_dm.connection);
        g_dm.connection = NULL;
    }
    Sleep(1500);
    hr = E_FAIL;
    for (attempt = 0; attempt < 60; attempt++) {
        hr = g_dm.OpenConnection(&g_dm.connection);
        if (SUCCEEDED(hr)) {
            break;
        }
        g_dm.connection = NULL;
        Sleep(250);
    }
    if (FAILED(hr)) {
        HrText(hr, hrBuf, sizeof(hrBuf));
        safe_snprintf(error, sizeof(error),
                      "Kit did not answer after reboot; the title was not set. Last error: %s", hrBuf);
        ReplyError(id, error);
        return;
    }

    /* The connection is new; make sure notifications flow on it too,
     * before the title can hit its initial breakpoint. */
    RegisterNotifications();

    hr = g_dm.SetTitle(dir, title, NULL);
    if (FAILED(hr)) {
        HrText(hr, hrBuf, sizeof(hrBuf));
        safe_snprintf(error, sizeof(error),
                      "DmSetTitle(%s%s) failed inside the DMBOOT_WAIT window: %s", dir, title, hrBuf);
        ReplyError(id, error);
        return;
    }
    if (stopOnEntry && g_dm.SetInitialBreakpoint) {
        /* Only meaningful inside this same window. Best effort: a
         * failure here just means the title runs until a breakpoint. */
        g_dm.SetInitialBreakpoint();
    }
    hr = g_dm.Go();
    if (FAILED(hr)) {
        HrText(hr, hrBuf, sizeof(hrBuf));
        safe_snprintf(error, sizeof(error), "DmGo (launch title) failed: %s", hrBuf);
        ReplyError(id, error);
        return;
    }
    Reply(id, "{}");
}

static void HandleContext(long id, const char *request, int isSet)
{
    long tid;
    /* The context lives in deliberately oversized scratch (a bare
     * CONTEXT is ~716 bytes): if the dll's context record is ever
     * larger than the host header's struct, the excess lands in slack
     * instead of smashing this frame. */
    union {
        CONTEXT ctx;
        BYTE bytes[4096];
    } block;
#define ctx block.ctx
    HRESULT hr;
    char hrBuf[512];
    char error[1024];
    tid = 0;
    JsonGetLong(request, "threadId", &tid);
    memset(block.bytes, 0, sizeof(block.bytes));
    ctx.ContextFlags = CONTEXT_FULL | CONTEXT_DEBUG_REGISTERS;
    hr = g_dm.GetThreadContext((DWORD)tid, &ctx);
    if (FAILED(hr)) {
        HrText(hr, hrBuf, sizeof(hrBuf));
        safe_snprintf(error, sizeof(error), "DmGetThreadContext failed: %s", hrBuf);
        ReplyError(id, error);
        return;
    }
    if (isSet) {
        /* Apply only fields present in the request's registers object. */
        struct Field { const char *name; DWORD *slot; };
        struct Field fields[18];
        size_t i;
        size_t n;
        n = 0;
        fields[n].name = "\"eax\""; fields[n].slot = &ctx.Eax; n++;
        fields[n].name = "\"ebx\""; fields[n].slot = &ctx.Ebx; n++;
        fields[n].name = "\"ecx\""; fields[n].slot = &ctx.Ecx; n++;
        fields[n].name = "\"edx\""; fields[n].slot = &ctx.Edx; n++;
        fields[n].name = "\"esi\""; fields[n].slot = &ctx.Esi; n++;
        fields[n].name = "\"edi\""; fields[n].slot = &ctx.Edi; n++;
        fields[n].name = "\"ebp\""; fields[n].slot = &ctx.Ebp; n++;
        fields[n].name = "\"esp\""; fields[n].slot = &ctx.Esp; n++;
        fields[n].name = "\"eip\""; fields[n].slot = &ctx.Eip; n++;
        fields[n].name = "\"eflags\""; fields[n].slot = &ctx.EFlags; n++;
        fields[n].name = "\"dr0\""; fields[n].slot = &ctx.Dr0; n++;
        fields[n].name = "\"dr1\""; fields[n].slot = &ctx.Dr1; n++;
        fields[n].name = "\"dr2\""; fields[n].slot = &ctx.Dr2; n++;
        fields[n].name = "\"dr3\""; fields[n].slot = &ctx.Dr3; n++;
        fields[n].name = "\"dr6\""; fields[n].slot = &ctx.Dr6; n++;
        fields[n].name = "\"dr7\""; fields[n].slot = &ctx.Dr7; n++;
        for (i = 0; i < n; i++) {
            const char *pos;
            pos = strstr(request, fields[i].name);
            if (!pos) {
                continue;
            }
            pos = strchr(pos, ':');
            if (!pos) {
                continue;
            }
            *fields[i].slot = (DWORD)strtoul(pos + 1, NULL, 0);
        }
        hr = g_dm.SetThreadContext((DWORD)tid, &ctx);
        if (FAILED(hr)) {
            HrText(hr, hrBuf, sizeof(hrBuf));
            safe_snprintf(error, sizeof(error), "DmSetThreadContext failed: %s", hrBuf);
            ReplyError(id, error);
            return;
        }
        Reply(id, "{}");
        return;
    }
    {
        char buf[2048];
        safe_snprintf(buf, sizeof(buf),
            "{\"registers\":{\"eip\":%lu,\"esp\":%lu,\"ebp\":%lu,\"eax\":%lu,\"ebx\":%lu,\"ecx\":%lu,"
            "\"edx\":%lu,\"esi\":%lu,\"edi\":%lu,\"eflags\":%lu,\"cs\":%lu,\"ds\":%lu,\"es\":%lu,\"fs\":%lu,"
            "\"gs\":%lu,\"ss\":%lu,\"dr0\":%lu,\"dr1\":%lu,\"dr2\":%lu,\"dr3\":%lu,\"dr6\":%lu,\"dr7\":%lu}}",
            (unsigned long)ctx.Eip, (unsigned long)ctx.Esp, (unsigned long)ctx.Ebp,
            (unsigned long)ctx.Eax, (unsigned long)ctx.Ebx, (unsigned long)ctx.Ecx,
            (unsigned long)ctx.Edx, (unsigned long)ctx.Esi, (unsigned long)ctx.Edi,
            (unsigned long)ctx.EFlags, (unsigned long)ctx.SegCs, (unsigned long)ctx.SegDs,
            (unsigned long)ctx.SegEs, (unsigned long)ctx.SegFs, (unsigned long)ctx.SegGs,
            (unsigned long)ctx.SegSs, (unsigned long)ctx.Dr0, (unsigned long)ctx.Dr1,
            (unsigned long)ctx.Dr2, (unsigned long)ctx.Dr3, (unsigned long)ctx.Dr6, (unsigned long)ctx.Dr7);
        Reply(id, buf);
    }
}

#undef ctx

/* One-method dispatch helper for the HRESULT-only execution verbs. */
static int ReplyHr(long id, HRESULT hr)
{
    char hrBuf[512];
    char error[1024];
    if (SUCCEEDED(hr)) {
        Reply(id, "{}");
        return 1;
    }
    HrText(hr, hrBuf, sizeof(hrBuf));
    safe_snprintf(error, sizeof(error), "%s", hrBuf);
    ReplyError(id, error);
    return 0;
}

int main(int argc, char **argv)
{
    char argXbox[512];
    char argDll[1024];
    static char line[32768];
    int i;

    InitializeCriticalSection(&g_outLock);
    WriteLine("{\"output\":\"xbdm-bridge build " __DATE__ " " __TIME__ " (XboxDbg.h Dm* bridge)\"}");
    argXbox[0] = '\0';
    safe_snprintf(argDll, sizeof(argDll), "%s", "xboxdbg.dll");
    for (i = 1; i + 1 < argc; i += 2) {
        if (strcmp(argv[i], "--xbox") == 0) {
            safe_snprintf(argXbox, sizeof(argXbox), "%s", argv[i + 1]);
        } else if (strcmp(argv[i], "--dll") == 0) {
            safe_snprintf(argDll, sizeof(argDll), "%s", argv[i + 1]);
        } else if (strcmp(argv[i], "--dbghelp") == 0) {
            safe_snprintf(g_dbghelpPath, sizeof(g_dbghelpPath), "%s", argv[i + 1]);
        }
    }

    while (fgets(line, sizeof(line), stdin)) {
        /* Static, not stack: if any Dm/dbghelp handler ever writes past
         * its own frame, the request parser's buffers are not next door. */
        static char method[128];
        char *request;
        long id;
        long threadId;
        long address;
        char hrBuf[512];
        char error[1024];
        HRESULT hr;

        request = line;
        id = 0;
        JsonGetLong(request, "id", &id);
        if (!JsonGetString(request, "method", method, sizeof(method))) {
            continue;
        }
        threadId = 0;
        address = 0;
        JsonGetLong(request, "threadId", &threadId);
        JsonGetLong(request, "address", &address);

        if (strcmp(method, "connect") == 0) {
            HandleConnect(id, request, argXbox, argDll);
            continue;
        }
        if (strcmp(method, "disconnect") == 0) {
            if (g_dm.Notify && g_dm.session) {
                g_dm.Notify(g_dm.session, 0 /* DM_NONE */, NULL);
            }
            if (g_dm.CloseNotificationSession && g_dm.session) {
                g_dm.CloseNotificationSession(g_dm.session);
            }
            if (g_dm.CloseConnection && g_dm.connection) {
                g_dm.CloseConnection(g_dm.connection);
            }
            g_dm.session = NULL;
            g_dm.connection = NULL;
            Reply(id, "{}");
            continue;
        }
        /* dbghelp lookups read the local .pdb; they need no kit connection. */
        if (strcmp(method, "loadSymbolImage") != 0 && strcmp(method, "addressOfLine") != 0 &&
            strcmp(method, "addressOfFunction") != 0 && strcmp(method, "symbolFromAddressDbg") != 0 && strcmp(method, "getFrameLocals") != 0 && strcmp(method, "getTypeInfo") != 0 && strcmp(method, "getTypeChildren") != 0 && !RequireConnected(id)) {
            continue;
        }

        if (strcmp(method, "monitorCommand") == 0) {
            char command[4096];
            static char respBuf[65536];
            DWORD respSize;
            StrBuf sb;
            JsonGetString(request, "command", command, sizeof(command));
            respSize = sizeof(respBuf);
            hr = g_dm.SendCommand(g_dm.connection, command, respBuf, &respSize);
            if (FAILED(hr)) {
                HrText(hr, hrBuf, sizeof(hrBuf));
                safe_snprintf(error, sizeof(error), "DmSendCommand(\"%s\") failed: %s", command, hrBuf);
                ReplyError(id, error);
                continue;
            }
            respBuf[sizeof(respBuf) - 1] = '\0';
            SbInit(&sb);
            SbAppend(&sb, "{\"text\":\"");
            JsonEscapeTo(&sb, respBuf);
            SbAppend(&sb, "\"}");
            Reply(id, sb.data ? sb.data : "{}");
            SbFree(&sb);
        } else if (strcmp(method, "stopAll") == 0) {
            ReplyHr(id, g_dm.Stop());
        } else if (strcmp(method, "goAll") == 0) {
            ReplyHr(id, g_dm.Go());
        } else if (strcmp(method, "continueThread") == 0) {
            ReplyHr(id, g_dm.ContinueThread((DWORD)threadId, FALSE));
        } else if (strcmp(method, "suspendThread") == 0) {
            ReplyHr(id, g_dm.SuspendThread((DWORD)threadId));
        } else if (strcmp(method, "resumeThread") == 0) {
            ReplyHr(id, g_dm.ResumeThread((DWORD)threadId));
        } else if (strcmp(method, "haltThread") == 0) {
            ReplyHr(id, g_dm.HaltThread((DWORD)threadId));
        } else if (strcmp(method, "setBreakpoint") == 0) {
            hr = g_dm.SetBreakpoint((PVOID)(ULONG_PTR)address);
            if (SUCCEEDED(hr) && g_breakpointCount < MAX_BREAKPOINTS) {
                g_breakpoints[g_breakpointCount++] = (unsigned long)address;
            }
            ReplyHr(id, hr);
        } else if (strcmp(method, "isBreakpoint") == 0) {
            DWORD bpType;
            char result[96];
            bpType = 0;
            hr = g_dm.IsBreakpoint ? g_dm.IsBreakpoint((PVOID)(ULONG_PTR)address, &bpType) : E_FAIL;
            safe_snprintf(result, sizeof(result), "{\"present\":%s,\"type\":%lu}",
                          (SUCCEEDED(hr) && bpType != 0) ? "true" : "false", (unsigned long)bpType);
            Reply(id, result);
        } else if (strcmp(method, "clearBreakpoint") == 0) {
            ReplyHr(id, g_dm.RemoveBreakpoint((PVOID)(ULONG_PTR)address));
        } else if (strcmp(method, "clearAllBreakpoints") == 0) {
            int bi;
            for (bi = 0; bi < g_breakpointCount; bi++) {
                g_dm.RemoveBreakpoint((PVOID)(ULONG_PTR)g_breakpoints[bi]);
            }
            g_breakpointCount = 0;
            Reply(id, "{}");
        } else if (strcmp(method, "getThreads") == 0) {
            /* DmGetThreadList (SDK help): pcThreads contains the array
             * size on input (max 256); it is NOT a count query. The old
             * two-call version passed size 0 first and got 0 threads
             * forever. */
            DWORD ids[256];
            DWORD count;
            DWORD ti;
            StrBuf sb;
            count = 256;
            hr = g_dm.GetThreadList(ids, &count);
            if (FAILED(hr)) {
                ReplyHr(id, hr);
                continue;
            }
            if (count > 256) {
                count = 256;
            }
            SbInit(&sb);
            SbAppend(&sb, "[");
            for (ti = 0; ti < count; ti++) {
                SbAppendFmt(&sb, "%s{\"id\":%lu,\"rawId\":\"0x%08lx\"}",
                            ti ? "," : "", (unsigned long)ids[ti], (unsigned long)ids[ti]);
            }
            SbAppend(&sb, "]");
            Reply(id, sb.data ? sb.data : "[]");
            SbFree(&sb);
        } else if (strcmp(method, "getContext") == 0) {
            HandleContext(id, request, 0);
        } else if (strcmp(method, "setContext") == 0) {
            HandleContext(id, request, 1);
        } else if (strcmp(method, "getModules") == 0) {
            PDM_WALK_MODULES walk;
            DMN_MODLOAD info;
            StrBuf sb;
            int first;
            walk = NULL;
            first = 1;
            memset(&info, 0, sizeof(info));
            SbInit(&sb);
            SbAppend(&sb, "[");
            while (SUCCEEDED(g_dm.WalkLoadedModules(&walk, &info))) {
                StrBuf nameEsc;
                SbInit(&nameEsc);
                JsonEscapeTo(&nameEsc, info.Name);
                SbAppendFmt(&sb, "%s{\"name\":\"%s\",\"baseAddress\":%lu,\"size\":%lu,\"timestamp\":%lu,\"checksum\":%lu}",
                            first ? "" : ",", nameEsc.data ? nameEsc.data : "",
                            (unsigned long)(ULONG_PTR)info.BaseAddress, (unsigned long)info.Size,
                            (unsigned long)info.TimeStamp, (unsigned long)info.CheckSum);
                SbFree(&nameEsc);
                first = 0;
                memset(&info, 0, sizeof(info));
            }
            if (walk) {
                g_dm.CloseLoadedModules(walk);
            }
            SbAppend(&sb, "]");
            Reply(id, sb.data ? sb.data : "[]");
            SbFree(&sb);
        } else if (strcmp(method, "getModuleSections") == 0) {
            char moduleName[512];
            PDM_WALK_MODSECT walk;
            DMN_SECTIONLOAD info;
            StrBuf sb;
            int first;
            JsonGetString(request, "moduleName", moduleName, sizeof(moduleName));
            walk = NULL;
            first = 1;
            memset(&info, 0, sizeof(info));
            SbInit(&sb);
            SbAppend(&sb, "[");
            while (SUCCEEDED(g_dm.WalkModuleSections(&walk, moduleName, &info))) {
                StrBuf nameEsc;
                SbInit(&nameEsc);
                JsonEscapeTo(&nameEsc, info.Name);
                SbAppendFmt(&sb, "%s{\"name\":\"%s\",\"baseAddress\":%lu,\"size\":%lu}",
                            first ? "" : ",", nameEsc.data ? nameEsc.data : "",
                            (unsigned long)(ULONG_PTR)info.BaseAddress, (unsigned long)info.Size);
                SbFree(&nameEsc);
                first = 0;
                memset(&info, 0, sizeof(info));
            }
            if (walk) {
                g_dm.CloseModuleSections(walk);
            }
            SbAppend(&sb, "]");
            Reply(id, sb.data ? sb.data : "[]");
            SbFree(&sb);
        } else if (strcmp(method, "readMemory") == 0) {
            long length;
            unsigned char *data;
            DWORD ret;
            StrBuf sb;
            length = 0;
            JsonGetLong(request, "length", &length);
            data = (unsigned char *)malloc((size_t)(length > 0 ? length : 1));
            if (!data) {
                ReplyError(id, "Out of memory.");
                continue;
            }
            ret = 0;
            hr = g_dm.GetMemory((LPCVOID)(ULONG_PTR)address, (DWORD)length, data, &ret);
            if (FAILED(hr)) {
                free(data);
                HrText(hr, hrBuf, sizeof(hrBuf));
                safe_snprintf(error, sizeof(error), "DmGetMemory failed: %s", hrBuf);
                ReplyError(id, error);
                continue;
            }
            SbInit(&sb);
            SbAppend(&sb, "{\"base64\":\"");
            Base64EncodeTo(&sb, data, ret);
            SbAppend(&sb, "\"}");
            Reply(id, sb.data ? sb.data : "{}");
            SbFree(&sb);
            free(data);
        } else if (strcmp(method, "writeMemory") == 0) {
            char b64[32768];
            unsigned char *data;
            size_t dataLen;
            DWORD ret;
            JsonGetString(request, "base64", b64, sizeof(b64));
            dataLen = 0;
            data = Base64Decode(b64, &dataLen);
            if (!data) {
                ReplyError(id, "Out of memory.");
                continue;
            }
            ret = 0;
            hr = g_dm.SetMemory((LPVOID)(ULONG_PTR)address, (DWORD)dataLen, data, &ret);
            free(data);
            if (FAILED(hr)) {
                HrText(hr, hrBuf, sizeof(hrBuf));
                safe_snprintf(error, sizeof(error), "DmSetMemory failed: %s", hrBuf);
                ReplyError(id, error);
                continue;
            }
            Reply(id, "{}");
        } else if (strcmp(method, "launchTitle") == 0) {
            HandleLaunchTitle(id, request);
        } else if (strcmp(method, "setSymbolSearchPath") == 0) {
            char symPath[4096];
            JsonGetString(request, "path", symPath, sizeof(symPath));
            ReplyHr(id, g_dm.SetSymbolSearchPath(symPath));
        } else if (strcmp(method, "loadSymbols") == 0) {
            char name[512];
            long base;
            long size;
            long timestamp;
            DM_PDB_SIGNATURE sig;
            JsonGetString(request, "moduleName", name, sizeof(name));
            base = 0; size = 0; timestamp = 0;
            JsonGetLong(request, "baseAddress", &base);
            JsonGetLong(request, "size", &size);
            JsonGetLong(request, "timestamp", &timestamp);
            memset(&sig, 0, sizeof(sig));
            hr = E_FAIL;
            if (g_dm.FindPdbSignature && g_dm.LoadSymbolsForModuleEx &&
                SUCCEEDED(g_dm.FindPdbSignature((ULONG_PTR)base, &sig))) {
                hr = g_dm.LoadSymbolsForModuleEx(name, (ULONG_PTR)base, (SIZE_T)size, (ULONG)timestamp, &sig);
            } else if (g_dm.LoadSymbolsForModule) {
                hr = g_dm.LoadSymbolsForModule(name, (ULONG_PTR)base, (SIZE_T)size, (ULONG)timestamp);
            }
            if (FAILED(hr)) {
                HrText(hr, hrBuf, sizeof(hrBuf));
                safe_snprintf(error, sizeof(error), "DmLoadSymbolsForModule failed: %s", hrBuf);
                ReplyError(id, error);
                continue;
            }
            Reply(id, "{}");
        } else if (strcmp(method, "loadSymbolImage") == 0) {
            char imagePath[2048];
            long base;
            long size;
            DWORD64 loaded;
            JsonGetString(request, "imagePath", imagePath, sizeof(imagePath));
            base = 0; size = 0;
            JsonGetLong(request, "baseAddress", &base);
            JsonGetLong(request, "size", &size);
            if (!EnsureDbgHelp(error, sizeof(error))) {
                ReplyError(id, error);
                continue;
            }
            /* dbghelp anchors a module's symbols at its FIRST load
             * base; loading again at another base reports success but
             * keeps answering in the first space. If the kit module
             * base changed (or an earlier load used a wrong one),
             * unload before reloading. */
            if (g_symImageLoaded && g_SymUnloadModule64 && g_symImageBase != (DWORD64)(ULONG_PTR)base) {
                g_SymUnloadModule64(GetCurrentProcess(), g_symImageBase);
                g_symImageLoaded = 0;
            }
            loaded = 0;
            {
                /* dbghelp loads PE images. Attempt order: same-stem
                 * .exe, the path as given, then the same-stem .pdb. */
                char attempts[3][2048];
                int attemptCount;
                int a;
                size_t stemLen;
                attemptCount = 0;
                stemLen = strlen(imagePath);
                if (stemLen > 4) {
                    const char *ext;
                    ext = imagePath + stemLen - 4;
                    if (strcmp(ext, ".xbe") == 0 || strcmp(ext, ".pdb") == 0 || strcmp(ext, ".exe") == 0) {
                        /* .exe first: dbghelp half-loads an .xbe (symbols
                         * but no line info). The linker .exe names the
                         * .pdb and carries full line data. */
                        safe_snprintf(attempts[attemptCount], 2048, "%s", imagePath);
                        safe_snprintf(attempts[attemptCount] + (stemLen - 4), 2048 - (stemLen - 4), "%s", ".exe");
                        attemptCount++;
                    }
                }
                safe_snprintf(attempts[attemptCount++], 2048, "%s", imagePath);
                if (stemLen > 4) {
                    const char *ext;
                    ext = imagePath + stemLen - 4;
                    if (strcmp(ext, ".xbe") == 0 || strcmp(ext, ".exe") == 0) {
                        safe_snprintf(attempts[attemptCount], 2048, "%s", imagePath);
                        safe_snprintf(attempts[attemptCount] + (stemLen - 4), 2048 - (stemLen - 4), "%s", ".pdb");
                        attemptCount++;
                    }
                }
                for (a = 0; a < attemptCount && !loaded; a++) {
                    loaded = g_SymLoadModuleEx(GetCurrentProcess(), NULL, attempts[a], NULL,
                                                 (DWORD64)(ULONG_PTR)base, (DWORD)size, NULL, 0);
                    if (loaded) {
                        safe_snprintf(g_symImageLoadedPath, sizeof(g_symImageLoadedPath), "%s", attempts[a]);
                        g_symImageSize = (DWORD)size;
                    }
                }
                if (!loaded) {
                    safe_snprintf(error, sizeof(error),
                                  "SymLoadModuleEx failed for %s (and same-stem .exe/.pdb) with error %lu. "
                                  "Build keeps the linker .exe next to the .xbe, or link the title with /MAPINFO:LINES instead.",
                                  imagePath, (unsigned long)GetLastError());
                    ReplyError(id, error);
                    continue;
                }
            }
            {
                /* Track the base we loaded at (SymLoadModuleEx's own
                 * return is unreliable once a module is registered).
                 * The adapter translates answers out of this space. */
                char result[128];
                g_symImageBase = (DWORD64)(ULONG_PTR)base;
                g_symImageLoaded = 1;
                safe_snprintf(result, sizeof(result), "{\"loadedBase\":%lu,\"reportedBase\":%lu}",
                              (unsigned long)g_symImageBase, (unsigned long)loaded);
                Reply(id, result);
            }
        } else if (strcmp(method, "addressOfLine") == 0) {
            char file[2048];
            long lineWanted;
            BRIDGE_LINE64 lineInfo;
            LONG displacement;
            BOOL ok;
            JsonGetString(request, "file", file, sizeof(file));
            lineWanted = 0;
            JsonGetLong(request, "line", &lineWanted);
            if (!EnsureDbgHelp(error, sizeof(error))) {
                ReplyError(id, error);
                continue;
            }
            memset(&lineInfo, 0, sizeof(lineInfo));
            lineInfo.SizeOfStruct = sizeof(lineInfo);
            displacement = 0;
            ok = g_SymGetLineFromName64(GetCurrentProcess(), NULL, file, (DWORD)lineWanted,
                                        &displacement, &lineInfo);
            if (!ok) {
                /* PDB paths are Win32 build-machine paths; the debugger
                 * sends host paths. Retry with just the file name. */
                const char *baseName;
                baseName = BaseNameOf(file);
                if (baseName != file) {
                    memset(&lineInfo, 0, sizeof(lineInfo));
                    lineInfo.SizeOfStruct = sizeof(lineInfo);
                    ok = g_SymGetLineFromName64(GetCurrentProcess(), NULL, baseName, (DWORD)lineWanted,
                                                &displacement, &lineInfo);
                }
            }
            if (!ok) {
                safe_snprintf(error, sizeof(error), "No code at %s:%ld in the loaded PDB (error %lu).",
                              file, lineWanted, (unsigned long)GetLastError());
                ReplyError(id, error);
                continue;
            }
            {
                StrBuf sb;
                SbInit(&sb);
                SbAppendFmt(&sb, "{\"address\":%lu}", (unsigned long)(ULONG_PTR)lineInfo.Address);
                Reply(id, sb.data ? sb.data : "{}");
                SbFree(&sb);
            }
        } else if (strcmp(method, "addressOfFunction") == 0) {
            char name[1024];
            char storage[sizeof(BRIDGE_SYMBOL_INFO) + 1024];
            BRIDGE_SYMBOL_INFO *sym;
            JsonGetString(request, "name", name, sizeof(name));
            if (!EnsureDbgHelp(error, sizeof(error))) {
                ReplyError(id, error);
                continue;
            }
            if (!g_SymFromName) {
                ReplyError(id, "This dbghelp.dll lacks SymFromName.");
                continue;
            }
            memset(storage, 0, sizeof(storage));
            sym = (BRIDGE_SYMBOL_INFO *)storage;
            sym->SizeOfStruct = sizeof(BRIDGE_SYMBOL_INFO);
            sym->MaxNameLen = 1024;
            if (!g_SymFromName(GetCurrentProcess(), name, sym)) {
                safe_snprintf(error, sizeof(error), "Function '%s' not found in the loaded PDB (error %lu).",
                              name, (unsigned long)GetLastError());
                ReplyError(id, error);
                continue;
            }
            {
                StrBuf sb;
                SbInit(&sb);
                SbAppendFmt(&sb, "{\"address\":%lu}", (unsigned long)(ULONG_PTR)sym->Address);
                Reply(id, sb.data ? sb.data : "{}");
                SbFree(&sb);
            }
        } else if (strcmp(method, "getFrameLocals") == 0) {
            StrBuf sb;
            BOOL ok;
            if (!EnsureDbgHelp(error, sizeof(error))) {
                ReplyError(id, error);
                continue;
            }
            SbInit(&sb);
            SbAppend(&sb, "{\"locals\":[");
            g_enumOut = &sb;
            g_enumCount = 0;
            {
                long framePointer;
                const char *source;
                framePointer = 0;
                JsonGetLong(request, "framePointer", &framePointer);
                source = "none";
                ok = FALSE;
                /* Era PDB scopes enumerate reliably only with an explicit
                 * frame context (instruction + frame pointer). The
                 * module-wide enumeration fallback is deliberately NOT
                 * used: it returns thousands of unrelated symbols. */
                if (g_contextUsed && g_SymCleanup && g_symImageLoadedPath[0]) {
                    /* SymSetContext succeeds only once per dbghelp
                     * session in this era dll (a second call fails, and
                     * resetting with a NULL frame crashes it). Cycle the
                     * whole symbol session and reload the image instead;
                     * verified to enumerate repeatedly. */
                    g_SymCleanup(GetCurrentProcess());
                    if (g_SymSetOptions) {
                        g_SymSetOptions(BRIDGE_SYMOPT_LOAD_LINES | BRIDGE_SYMOPT_UNDNAME);
                    }
                    g_SymInitialize(GetCurrentProcess(), NULL, FALSE);
                    g_SymLoadModuleEx(GetCurrentProcess(), NULL, g_symImageLoadedPath, NULL,
                                      g_symImageBase, g_symImageSize, NULL, 0);
                    g_contextUsed = 0;
                }
                if (g_SymSetContext && g_SymEnumSymbols && framePointer) {
                    BRIDGE_STACK_FRAME stackFrame;
                    memset(&stackFrame, 0, sizeof(stackFrame));
                    stackFrame.InstructionOffset = (DWORD64)(ULONG_PTR)address;
                    stackFrame.FrameOffset = (DWORD64)(ULONG_PTR)framePointer;
                    if (g_SymSetContext(GetCurrentProcess(), &stackFrame, NULL)) {
                        ok = g_SymEnumSymbols(GetCurrentProcess(), 0, NULL, (void *)EnumLocalsCallback, NULL);
                        if (g_enumCount > 0) {
                            source = "setContext";
                            g_contextUsed = 1;
                        }
                    }
                }
                if (g_enumCount == 0 && g_SymEnumSymbolsForAddr) {
                    ok = g_SymEnumSymbolsForAddr(GetCurrentProcess(), (DWORD64)(ULONG_PTR)address,
                                                 (void *)EnumLocalsCallback, NULL);
                    if (g_enumCount > 0) {
                        source = "forAddr";
                    }
                }
                (void)ok;
                SbAppend(&sb, "]");
                SbAppendFmt(&sb, ",\"__source\":\"%s\"", source);
            }
            g_enumOut = NULL;
            SbAppend(&sb, "}");
            Reply(id, sb.data ? sb.data : "{}");
            SbFree(&sb);
        } else if (strcmp(method, "getTypeInfo") == 0) {
            long typeIndex;
            wchar_t *typeName;
            DWORD64 typeLength;
            ULONG baseType;
            char nameBuf[512];
            StrBuf sb;
            typeIndex = 0;
            JsonGetLong(request, "typeIndex", &typeIndex);
            if (!EnsureDbgHelp(error, sizeof(error))) {
                ReplyError(id, error);
                continue;
            }
            if (!g_SymGetTypeInfo) {
                ReplyError(id, "This dbghelp.dll lacks SymGetTypeInfo.");
                continue;
            }
            typeName = NULL;
            typeLength = 0;
            baseType = 0;
            nameBuf[0] = '\0';
            if (g_SymGetTypeInfo(GetCurrentProcess(), g_symImageBase, (ULONG)typeIndex, BRIDGE_TI_GET_SYMNAME, &typeName) && typeName) {
                WideCharToMultiByte(CP_ACP, 0, typeName, -1, nameBuf, sizeof(nameBuf), NULL, NULL);
                LocalFree(typeName);
            }
            {
                ULONG typeId;
                typeId = 0;
                g_SymGetTypeInfo(GetCurrentProcess(), g_symImageBase, (ULONG)typeIndex, BRIDGE_TI_GET_TYPE, &typeId);
                g_SymGetTypeInfo(GetCurrentProcess(), g_symImageBase, (ULONG)typeIndex, BRIDGE_TI_GET_LENGTH, &typeLength);
                g_SymGetTypeInfo(GetCurrentProcess(), g_symImageBase, (ULONG)typeIndex, BRIDGE_TI_GET_BASETYPE, &baseType);
                SbInit(&sb);
                SbAppend(&sb, "{\"name\":\"");
                JsonEscapeTo(&sb, nameBuf);
                SbAppendFmt(&sb, "\",\"baseType\":%lu,\"length\":%lu,\"typeId\":%lu}",
                            (unsigned long)baseType, (unsigned long)typeLength, (unsigned long)typeId);
            }
            Reply(id, sb.data ? sb.data : "{}");
            SbFree(&sb);
        } else if (strcmp(method, "getTypeChildren") == 0) {
            long typeIndex;
            ULONG childCount;
            char *paramsBuf;
            StrBuf sb;
            typeIndex = 0;
            JsonGetLong(request, "typeIndex", &typeIndex);
            if (!EnsureDbgHelp(error, sizeof(error))) {
                ReplyError(id, error);
                continue;
            }
            if (!g_SymGetTypeInfo) {
                ReplyError(id, "This dbghelp.dll lacks SymGetTypeInfo.");
                continue;
            }
            childCount = 0;
            g_SymGetTypeInfo(GetCurrentProcess(), g_symImageBase, (ULONG)typeIndex, BRIDGE_TI_GET_CHILDRENCOUNT, &childCount);
            if (childCount == 0 || childCount > 4096) {
                Reply(id, "[]");
                continue;
            }
            paramsBuf = (char *)malloc(sizeof(ULONG) * 2 + sizeof(ULONG) * childCount);
            if (!paramsBuf) {
                ReplyError(id, "Out of memory.");
                continue;
            }
            {
                ULONG *findParams;
                ULONG ci;
                findParams = (ULONG *)paramsBuf;
                findParams[0] = childCount;
                findParams[1] = 0;
                g_SymGetTypeInfo(GetCurrentProcess(), g_symImageBase, (ULONG)typeIndex, BRIDGE_TI_FINDCHILDREN, findParams);
                SbInit(&sb);
                SbAppend(&sb, "[");
                for (ci = 0; ci < childCount; ci++) {
                    ULONG childId;
                    wchar_t *childName;
                    char childNameBuf[256];
                    ULONG childOffset;
                    ULONG childType;
                    DWORD64 childLength;
                    childId = findParams[2 + ci];
                    childName = NULL;
                    childNameBuf[0] = '\0';
                    childOffset = 0;
                    childType = 0;
                    childLength = 0;
                    if (g_SymGetTypeInfo(GetCurrentProcess(), g_symImageBase, childId, BRIDGE_TI_GET_SYMNAME, &childName) && childName) {
                        WideCharToMultiByte(CP_ACP, 0, childName, -1, childNameBuf, sizeof(childNameBuf), NULL, NULL);
                        LocalFree(childName);
                    }
                    g_SymGetTypeInfo(GetCurrentProcess(), g_symImageBase, childId, BRIDGE_TI_GET_OFFSET, &childOffset);
                    g_SymGetTypeInfo(GetCurrentProcess(), g_symImageBase, childId, BRIDGE_TI_GET_TYPE, &childType);
                    g_SymGetTypeInfo(GetCurrentProcess(), g_symImageBase, childId, BRIDGE_TI_GET_LENGTH, &childLength);
                    if (ci) {
                        SbAppend(&sb, ",");
                    }
                    SbAppend(&sb, "{\"name\":\"");
                    JsonEscapeTo(&sb, childNameBuf);
                    SbAppendFmt(&sb, "\",\"offset\":%lu,\"typeIndex\":%lu,\"length\":%lu}",
                                (unsigned long)childOffset, (unsigned long)childType, (unsigned long)childLength);
                }
                SbAppend(&sb, "]");
            }
            free(paramsBuf);
            Reply(id, sb.data ? sb.data : "[]");
            SbFree(&sb);
        } else if (strcmp(method, "symbolFromAddressDbg") == 0) {
            char storage[sizeof(BRIDGE_SYMBOL_INFO) + 1024];
            BRIDGE_SYMBOL_INFO *sym;
            DWORD64 disp64;
            StrBuf sb;
            if (!EnsureDbgHelp(error, sizeof(error))) {
                ReplyError(id, error);
                continue;
            }
            memset(storage, 0, sizeof(storage));
            sym = (BRIDGE_SYMBOL_INFO *)storage;
            sym->SizeOfStruct = sizeof(BRIDGE_SYMBOL_INFO);
            sym->MaxNameLen = 1024;
            disp64 = 0;
            {
                int nameOk;
                nameOk = 0;
                if (g_SymFromAddr64) {
                    nameOk = g_SymFromAddr64(GetCurrentProcess(), (DWORD64)(ULONG_PTR)address, &disp64, sym) ? 1 : 0;
                }
                if (!nameOk && g_SymFromAddr) {
                char oldStorage[sizeof(BRIDGE_SYMBOL_OLD) + 1024];
                BRIDGE_SYMBOL_OLD *oldSym;
                DWORD disp32;
                memset(oldStorage, 0, sizeof(oldStorage));
                oldSym = (BRIDGE_SYMBOL_OLD *)oldStorage;
                oldSym->SizeOfStruct = sizeof(BRIDGE_SYMBOL_OLD);
                oldSym->MaxNameLength = 1024;
                disp32 = 0;
                    if (g_SymFromAddr(GetCurrentProcess(), (DWORD)address, &disp32, oldSym)) {
                        safe_snprintf(sym->Name, 1024, "%s", oldSym->Name);
                        disp64 = disp32;
                        nameOk = 1;
                    }
                }
                if (!nameOk) {
                    /* Name unknown; still try for a line below. */
                    safe_snprintf(sym->Name, 1024, "%s", "");
                    disp64 = 0;
                }
            }
            SbInit(&sb);
            SbAppend(&sb, "{\"name\":\"");
            JsonEscapeTo(&sb, sym->Name);
            SbAppendFmt(&sb, "\",\"displacement\":%lu", (unsigned long)disp64);
            if (g_SymGetLineFromAddr64) {
                BRIDGE_LINE64 lineInfo;
                DWORD disp32;
                memset(&lineInfo, 0, sizeof(lineInfo));
                lineInfo.SizeOfStruct = sizeof(lineInfo);
                disp32 = 0;
                if (g_SymGetLineFromAddr64(GetCurrentProcess(), (DWORD64)(ULONG_PTR)address, &disp32, &lineInfo)) {
                    SbAppend(&sb, ",\"file\":\"");
                    JsonEscapeTo(&sb, lineInfo.FileName ? lineInfo.FileName : "");
                    SbAppendFmt(&sb, "\",\"line\":%lu", (unsigned long)lineInfo.LineNumber);
                }
            }
            SbAppend(&sb, "}");
            if (sym->Name[0] == '\0' && strstr(sb.data ? sb.data : "", "\"file\"") == NULL) {
                ReplyError(id, "No symbol or line at this address in the PDB.");
            } else {
                Reply(id, sb.data ? sb.data : "{}");
            }
            SbFree(&sb);
        } else if (strcmp(method, "symbolFromAddress") == 0) {
            char name[1024];
            ULONG disp;
            StrBuf sb;
            disp = 0;
            hr = g_dm.GetSymbolFromAddress((ULONG_PTR)address, name, sizeof(name), &disp);
            if (FAILED(hr)) {
                HrText(hr, hrBuf, sizeof(hrBuf));
                safe_snprintf(error, sizeof(error), "DmGetSymbolFromAddress failed: %s", hrBuf);
                ReplyError(id, error);
                continue;
            }
            name[sizeof(name) - 1] = '\0';
            SbInit(&sb);
            SbAppend(&sb, "{\"name\":\"");
            JsonEscapeTo(&sb, name);
            SbAppendFmt(&sb, "\",\"displacement\":%lu", (unsigned long)disp);
            if (g_dm.GetSourceLineFromAddress) {
                char file[1024];
                ULONG lineNum;
                lineNum = 0;
                if (SUCCEEDED(g_dm.GetSourceLineFromAddress((ULONG_PTR)address, file, sizeof(file), &lineNum))) {
                    file[sizeof(file) - 1] = '\0';
                    SbAppend(&sb, ",\"file\":\"");
                    JsonEscapeTo(&sb, file);
                    SbAppendFmt(&sb, "\",\"line\":%lu", (unsigned long)lineNum);
                }
            }
            SbAppend(&sb, "}");
            Reply(id, sb.data ? sb.data : "{}");
            SbFree(&sb);
        } else {
            /* Echo the raw line (sanitized, truncated) so a corrupted
             * request is diagnosable from the adapter trace instead of
             * showing up as an inexplicable garbage method name. */
            char rawEcho[200];
            size_t ri;
            for (ri = 0; ri < sizeof(rawEcho) - 1 && request[ri] && request[ri] != '\n' && request[ri] != '\r'; ri++) {
                rawEcho[ri] = (request[ri] >= 32 && request[ri] < 127) ? request[ri] : '.';
            }
            rawEcho[ri] = '\0';
            safe_snprintf(error, sizeof(error), "Unknown bridge method '%s'. Raw line: %s", method, rawEcho);
            ReplyError(id, error);
        }
    }
    return 0;
}

