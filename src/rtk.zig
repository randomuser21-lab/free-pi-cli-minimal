// rtk.zig — Réécriture des commandes bash via `rtk rewrite` (port de free-pi-cli/src/rtk.ts).
// Fail-open : toute erreur/absence de rtk laisse la commande inchangée.
const std = @import("std");
const util = @import("util.zig");

const MAX_OUT = 128 * 1024;
const MAX_CACHE = 200;

const Entry = struct { key: []u8, val: ?[]u8 };
var cache: [MAX_CACHE]?Entry = [_]?Entry{null} ** MAX_CACHE;
var cache_next: usize = 0;
var cache_lock: std.Io.Mutex = .init;

fn envDisabled() bool {
    if (util.getEnv("RTK_DISABLED")) |v| {
        if (std.mem.eql(u8, v, "1")) return true;
    }
    if (util.getEnv("FREEPI_RTK")) |raw| {
        const flag = std.mem.trim(u8, raw, " \t\r\n");
        if (std.ascii.eqlIgnoreCase(flag, "0") or std.ascii.eqlIgnoreCase(flag, "false") or
            std.ascii.eqlIgnoreCase(flag, "no") or std.ascii.eqlIgnoreCase(flag, "off")) return true;
    }
    return false;
}

pub fn enabled() bool {
    return !envDisabled();
}

fn isRedirectWhitespace(c: u8) bool {
    return c == ' ' or c == '\t';
}
fn isRedirectStop(c: u8) bool {
    return isRedirectWhitespace(c) or c == ';' or c == '|' or c == '&' or c == '<' or c == '>' or c == '(' or c == ')';
}

/// Vrai si la commande contient une redirection de sortie non neutralisée.
pub fn hasOutputRedirect(command: []const u8) bool {
    var quote: u8 = 0;
    var i: usize = 0;
    while (i < command.len) : (i += 1) {
        const ch = command[i];
        if (quote == '\'') {
            if (ch == '\'') quote = 0;
            continue;
        }
        if (quote == '"') {
            if (ch == '\\') {
                i += 1;
            } else if (ch == '"') quote = 0;
            continue;
        }
        if (ch == '\\') {
            i += 1;
            continue;
        }
        if (ch == '\'' or ch == '"') {
            quote = ch;
            continue;
        }
        if (ch == '>') {
            var j = i + 1;
            if (j < command.len and command[j] == '>') j += 1;
            if (j < command.len and command[j] == '|') j += 1;
            while (j < command.len and isRedirectWhitespace(command[j])) j += 1;
            // fd duplication 2>&1 / >&2
            if (j < command.len and command[j] == '&' and j + 1 < command.len and
                (std.ascii.isDigit(command[j + 1]) or command[j + 1] == '-'))
            {
                i = j + 1;
                while (i + 1 < command.len and std.ascii.isDigit(command[i + 1])) i += 1;
                continue;
            }
            if (j < command.len and command[j] == '&') j += 1;
            const start = j;
            while (j < command.len and !isRedirectStop(command[j])) j += 1;
            const target = command[start..j];
            if (std.mem.eql(u8, target, "/dev/null") or std.mem.eql(u8, target, "/dev/stderr") or
                std.mem.eql(u8, target, "/dev/stdout") or std.mem.eql(u8, target, "-"))
            {
                i = if (j > 0) j - 1 else 0;
                continue;
            }
            return true;
        }
    }
    return false;
}

fn cacheGet(alloc: std.mem.Allocator, key: []const u8) ?[]u8 {
    cache_lock.lockUncancelable(util.io);
    defer cache_lock.unlock(util.io);
    for (cache) |maybe| {
        if (maybe) |e| {
            if (std.mem.eql(u8, e.key, key)) {
                if (e.val) |v| return alloc.dupe(u8, v) catch null;
                return null;
            }
        }
    }
    return null;
}

fn cacheHas(key: []const u8) bool {
    cache_lock.lockUncancelable(util.io);
    defer cache_lock.unlock(util.io);
    for (cache) |maybe| {
        if (maybe) |e| {
            if (std.mem.eql(u8, e.key, key)) return true;
        }
    }
    return false;
}

fn cacheSet(key: []const u8, val: ?[]const u8) void {
    const a = std.heap.page_allocator;
    const k = a.dupe(u8, key) catch return;
    const v: ?[]u8 = if (val) |s| (a.dupe(u8, s) catch return) else null;
    cache_lock.lockUncancelable(util.io);
    defer cache_lock.unlock(util.io);
    if (cache[cache_next]) |old| {
        a.free(old.key);
        if (old.val) |ov| a.free(ov);
    }
    cache[cache_next] = .{ .key = k, .val = v };
    cache_next = (cache_next + 1) % MAX_CACHE;
}

/// Demande à rtk de réécrire une commande. Retourne null si inchangée/refusée/échec.
pub fn rewrite(alloc: std.mem.Allocator, command: []const u8) ?[]u8 {
    if (!enabled()) return null;
    const trimmed = std.mem.trim(u8, command, " \t\r\n");
    if (trimmed.len == 0) return null;
    if (std.mem.startsWith(u8, command, "rtk ")) return null;
    if (std.mem.indexOfScalar(u8, command, 0) != null) return null;
    if (std.mem.indexOf(u8, command, "<<") != null) return null;
    if (std.mem.indexOf(u8, command, ".free-pi") != null) return null;
    if (hasOutputRedirect(command)) return null;

    if (cacheHas(command)) return cacheGet(alloc, command);

    const rtk_bin = util.managedToolPath(alloc, "rtk");
    const argv = [_][]const u8{ rtk_bin, "rewrite", "--", command };
    var child = std.process.spawn(util.io, .{
        .argv = &argv,
        .stdin = .ignore,
        .stdout = .pipe,
        .stderr = .ignore,
    }) catch return null;
    var out = std.array_list.Managed(u8).init(alloc);
    defer out.deinit();
    if (child.stdout) |f| {
        var rbuf: [4096]u8 = undefined;
        var reader = f.reader(util.io, &rbuf);
        var chunk: [8192]u8 = undefined;
        while (out.items.len < MAX_OUT) {
            const n = reader.interface.readSliceShort(&chunk) catch break;
            if (n == 0) break;
            const take = @min(n, MAX_OUT - out.items.len);
            out.appendSlice(chunk[0..take]) catch break;
            if (take < n) break;
        }
        child.stdout = null;
        f.close(util.io);
    }
    const term = child.wait(util.io) catch return null;
    const code: i32 = switch (term) {
        .exited => |c| @intCast(c),
        else => -1,
    };
    if (code != 0 and code != 3) {
        cacheSet(command, null);
        return null;
    }
    const rewritten = std.mem.trim(u8, out.items, " \t\r\n");
    if (rewritten.len == 0 or std.mem.eql(u8, rewritten, command)) {
        cacheSet(command, null);
        return null;
    }
    const result = alloc.dupe(u8, rewritten) catch return null;
    cacheSet(command, result);
    return result;
}

test "hasOutputRedirect" {
    const t = std.testing;
    try t.expect(!hasOutputRedirect("echo hi"));
    try t.expect(hasOutputRedirect("echo hi > out.txt"));
    try t.expect(hasOutputRedirect("echo hi >> out.txt"));
    try t.expect(!hasOutputRedirect("echo hi 2>&1"));
    try t.expect(!hasOutputRedirect("echo hi > /dev/null"));
    try t.expect(!hasOutputRedirect("echo 'a > b'"));
    try t.expect(!hasOutputRedirect("echo \"a > b\""));
}
