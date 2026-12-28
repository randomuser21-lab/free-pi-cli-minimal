// tools_bash.zig — bash / pipes / Oppi-compatible shell execution. Split from tools.zig.
const std = @import("std");
const util = @import("util.zig");
const activity = @import("activity.zig");
const tjson = @import("tools_json.zig");
const tpath = @import("tools_path.zig");

const parseArgs = tjson.parseArgs;
const jstr = tjson.jstr;
const alias = tjson.alias;
const requireArgs = tjson.requireArgs;

const MAX_TIMEOUT_S: f64 = 24 * 3600;
const KILL_GRACE_MS: i64 = 2000;

pub const Result = struct {
    content: []const u8,
    is_error: bool = false,
};

/// 双管道抽水状态。`err_buf` 为 null 时 stderr 混入 `buf` 并加 `[stderr]` 前缀
/// (bash 工具:用户要看到交错的输出);非 null 时分流
/// (task 工具:stdout 是子 agent 的答复,stderr 是诊断,混一起没法区分)。
pub const PipeState = struct {
    buf: *std.array_list.Managed(u8),
    err_buf: ?*std.array_list.Managed(u8) = null,
    out_fd: std.posix.fd_t,
    err_fd: std.posix.fd_t,
    out_eof: bool = false,
    err_eof: bool = false,
    /// 缓冲保留的字节上限(只留尾部)。0 = 不限。
    keep_bytes: usize = 0,
    /// 实际流过的总字节数(含已丢弃的)。截断提示要报真实总量。
    total_out: usize = 0,
    total_err: usize = 0,
    /// 超 keep 才建。全文落到磁盘,内存仍只留尾。
    spill_path: ?[]const u8 = null,
    spill: ?std.Io.File = null,
    spilled: bool = false,
};

fn openSpill(state: *PipeState) void {
    const path = state.spill_path orelse return;
    if (state.spill != null) return;
    if (std.fs.path.dirname(path)) |dir| {
        std.Io.Dir.cwd().createDirPath(util.io, dir) catch |err| {
            util.debugCatch("bash.spill.mkdir", err);
            return;
        };
    }
    const f = std.Io.Dir.cwd().createFile(util.io, path, .{ .exclusive = true, .permissions = @enumFromInt(0o600) }) catch |err| {
        util.debugCatch("bash.spill.create", err);
        return;
    };
    state.spill = f;
    state.spilled = true;
}

fn spillWrite(state: *PipeState, data: []const u8) void {
    const f = if (state.spill) |*file| file else return;
    var wbuf: [4096]u8 = undefined;
    var w = f.writer(util.io, &wbuf);
    const end = f.length(util.io) catch 0;
    w.seekTo(end) catch |err| {
        util.debugCatch("bash.spill.seek", err);
        return;
    };
    w.interface.writeAll(data) catch |err| {
        util.debugCatch("bash.spill", err);
        return;
    };
    w.flush() catch |err| util.debugCatch("bash.spill.flush", err);
}

fn spillChunk(state: *PipeState, existing: []const u8, data: []const u8) void {
    if (state.spill_path == null or state.keep_bytes == 0) return;
    if (state.spill == null) {
        if (existing.len + data.len <= state.keep_bytes) return;
        openSpill(state);
        if (state.spill == null) return;
        spillWrite(state, existing);
    }
    spillWrite(state, data);
}

fn closeSpill(state: *PipeState) void {
    if (state.spill) |*f| {
        f.close(util.io);
        state.spill = null;
    }
}

/// 追加并把 list 压回 `keep` 字节以内(丢头留尾)。
pub fn appendCapped(list: *std.array_list.Managed(u8), data: []const u8, keep: usize) !void {
    try list.appendSlice(data);
    if (keep == 0 or list.items.len <= keep) return;
    if (list.items.len < keep * 2) return;
    const drop = list.items.len - keep;
    std.mem.copyForwards(u8, list.items[0..keep], list.items[drop..]);
    list.shrinkRetainingCapacity(keep);
}

fn drainPipe(state: *PipeState, fd: std.posix.fd_t, is_err: bool) !void {
    var chunk: [8192]u8 = undefined;
    while (true) {
        const n = std.posix.read(fd, &chunk) catch |err| switch (err) {
            error.WouldBlock => break,
            else => return err,
        };
        if (n == 0) {
            if (is_err) {
                state.err_eof = true;
            } else {
                state.out_eof = true;
            }
            break;
        }
        if (is_err) {
            state.total_err += n;
            if (state.err_buf) |eb| {
                spillChunk(state, eb.items, chunk[0..n]);
                try appendCapped(eb, chunk[0..n], state.keep_bytes);
                continue;
            }
            spillChunk(state, state.buf.items, "\x1b[2m[stderr]\x1b[0m ");
            try appendCapped(state.buf, "\x1b[2m[stderr]\x1b[0m ", state.keep_bytes);
        } else {
            state.total_out += n;
        }
        spillChunk(state, state.buf.items, chunk[0..n]);
        try appendCapped(state.buf, chunk[0..n], state.keep_bytes);
        if (is_err) {
            spillChunk(state, state.buf.items, "\n");
            try appendCapped(state.buf, "\n", state.keep_bytes);
        }
    }
}

/// 抽干子进程的两个管道直到双 EOF 或超时。返回是否超时。
/// 调用方负责 spawn、close、wait/kill —— 这里只管搬字节。
pub fn pumpPipes(state: *PipeState, timeout_ms: i64, act: activity.Handle) !bool {
    const fds = [_]std.posix.pollfd{
        .{ .fd = state.out_fd, .events = std.posix.POLL.IN, .revents = 0 },
        .{ .fd = state.err_fd, .events = std.posix.POLL.IN, .revents = 0 },
    };
    const start = std.Io.Clock.now(.awake, util.io).nanoseconds;
    while (true) {
        if (state.out_eof and state.err_eof) return false;
        if (act.cancelled() and !act.isDetached()) return true;
        if (!act.isDetached() and std.Io.Clock.now(.awake, util.io).nanoseconds - start > timeout_ms * std.time.ns_per_ms) return true;
        act.progress(state.buf.items.len);
        var pfds = fds;
        const n = std.posix.poll(&pfds, 100) catch |err| switch (err) {
            error.SystemResources => {
                try drainPipe(state, state.out_fd, false);
                try drainPipe(state, state.err_fd, true);
                if (state.out_eof and state.err_eof) return false;
                _ = std.Io.sleep(util.io, .{ .nanoseconds = 50 * std.time.ns_per_ms }, .awake) catch {};
                continue;
            },
            else => return err,
        };
        if (n == 0) {
            if (act.isDetached()) continue;
            if (std.Io.Clock.now(.awake, util.io).nanoseconds - start > timeout_ms * std.time.ns_per_ms) return true;
            continue;
        }
        for (&pfds) |*p| {
            if (p.revents & (std.posix.POLL.IN | std.posix.POLL.HUP | std.posix.POLL.ERR) == 0) continue;
            if (p.fd == state.out_fd) {
                try drainPipe(state, state.out_fd, false);
            } else if (p.fd == state.err_fd) {
                try drainPipe(state, state.err_fd, true);
            }
        }
    }
}

/// 杀掉以 `pid` 为组长的整个进程组。
pub fn killGroup(pid: std.posix.pid_t) void {
    std.posix.kill(-pid, std.posix.SIG.TERM) catch |err| util.debugCatch("kill.term", err);
    _ = std.Io.sleep(util.io, .{ .nanoseconds = 100 * std.time.ns_per_ms }, .awake) catch {};
    std.posix.kill(-pid, std.posix.SIG.KILL) catch |err| util.debugCatch("kill.kill", err);
}

/// 只杀 activity 表里登记过的 pid,避免误伤无关进程。
pub fn killTracked(pid: std.posix.pid_t) bool {
    if (!activity.hasPid(@intCast(pid))) return false;
    killGroup(pid);
    return true;
}

// ---------------------------------------------------------------------------------------------
// Oppi settings and output shaping
// ---------------------------------------------------------------------------------------------

fn parsePositiveNumber(raw: []const u8) ?f64 {
    const s = std.mem.trim(u8, raw, " \t\r\n");
    if (s.len == 0) return null;
    const v = std.fmt.parseFloat(f64, s) catch return null;
    if (!std.math.isFinite(v) or v <= 0) return null;
    return v;
}

pub fn defaultTimeoutS() f64 {
    if (util.getEnv("OPPI_BASH_TIMEOUT")) |raw| {
        if (parsePositiveNumber(raw)) |v| return v;
    }
    return 300;
}

pub fn maxOutputChars() usize {
    if (util.getEnv("OPPI_MAX_OUTPUT_CHARS")) |raw| {
        if (parsePositiveNumber(raw)) |v| {
            if (v >= 1) {
                if (v >= @as(f64, @floatFromInt(std.math.maxInt(usize)))) return std.math.maxInt(usize);
                return @intFromFloat(v);
            }
            return 1;
        }
    }
    return 12_000;
}

pub fn outputDir(arena: std.mem.Allocator) []const u8 {
    if (util.getEnv("OPPI_OUTPUT_DIR")) |d| {
        if (d.len > 0) return d;
    }
    _ = arena;
    return "/tmp/oppi-output";
}

pub fn formatSeconds(arena: std.mem.Allocator, s: f64) ![]const u8 {
    if (s < 60) return std.fmt.allocPrint(arena, "{d:.1}s", .{s});
    const mins: i64 = @intFromFloat(@floor(s / 60));
    const secs: i64 = @intFromFloat(@round(s - @as(f64, @floatFromInt(mins)) * 60));
    const pad: []const u8 = if (secs < 10) "0" else "";
    return std.fmt.allocPrint(arena, "{d}m{s}{d}s", .{ mins, pad, secs });
}

/// Keep what a terminal would show: text after the last carriage return on each line (progress bars).
pub fn collapseCarriageReturns(arena: std.mem.Allocator, text: []const u8) ![]const u8 {
    if (std.mem.indexOfScalar(u8, text, '\r') == null) return text;
    var normalized = std.array_list.Managed(u8).init(arena);
    var i: usize = 0;
    while (i < text.len) : (i += 1) {
        if (text[i] == '\r' and i + 1 < text.len and text[i + 1] == '\n') continue;
        try normalized.append(text[i]);
    }
    var out = std.array_list.Managed(u8).init(arena);
    var lines = std.mem.splitScalar(u8, normalized.items, '\n');
    var first = true;
    while (lines.next()) |line| {
        if (!first) try out.append('\n');
        first = false;
        var parts = std.mem.splitScalar(u8, line, '\r');
        var last: []const u8 = "";
        while (parts.next()) |p| {
            if (p.len > 0) last = p;
        }
        try out.appendSlice(last);
    }
    return out.toOwnedSlice();
}

pub fn countLines(text: []const u8) usize {
    if (text.len == 0) return 0;
    var n: usize = 1;
    for (text) |c| {
        if (c == '\n') n += 1;
    }
    if (text[text.len - 1] == '\n') n -= 1;
    return n;
}

fn charCount(text: []const u8) usize {
    var n: usize = 0;
    var i: usize = 0;
    while (i < text.len) {
        const len = std.unicode.utf8ByteSequenceLength(text[i]) catch 1;
        i += @min(len, text.len - i);
        n += 1;
    }
    return n;
}

fn charToByte(text: []const u8, char_idx: usize) usize {
    var n: usize = 0;
    var i: usize = 0;
    while (i < text.len and n < char_idx) {
        const len = std.unicode.utf8ByteSequenceLength(text[i]) catch 1;
        i += @min(len, text.len - i);
        n += 1;
    }
    return i;
}

fn lastNewlineCharIndex(text: []const u8, max_char_idx: usize) ?usize {
    var n: usize = 0;
    var i: usize = 0;
    var found: ?usize = null;
    while (i < text.len and n <= max_char_idx) {
        const len = std.unicode.utf8ByteSequenceLength(text[i]) catch 1;
        if (text[i] == '\n') found = n;
        i += @min(len, text.len - i);
        n += 1;
    }
    return found;
}

fn firstNewlineCharIndex(text: []const u8, min_char_idx: usize) ?usize {
    var n: usize = 0;
    var i: usize = 0;
    while (i < text.len) {
        const len = std.unicode.utf8ByteSequenceLength(text[i]) catch 1;
        if (n >= min_char_idx and text[i] == '\n') return n;
        i += @min(len, text.len - i);
        n += 1;
    }
    return null;
}

/// Cut `text` to about `limit` chars, keeping 1/3 head and 2/3 tail on line boundaries, with a marker
/// in the middle. `fullPath` is where the complete output is saved.
pub fn truncateMiddle(arena: std.mem.Allocator, text: []const u8, limit: usize, full_path: ?[]const u8) ![]const u8 {
    const total_chars = charCount(text);
    if (total_chars <= limit) return text;
    const head_budget = limit / 3;
    const tail_budget = limit - head_budget;
    var head_end: usize = head_budget;
    if (lastNewlineCharIndex(text, head_budget)) |nl| {
        if (nl < head_budget / 2) {
            head_end = head_budget;
        } else {
            head_end = nl + 1;
        }
    }
    const min_tail_start = total_chars - tail_budget;
    var tail_start: usize = min_tail_start;
    if (firstNewlineCharIndex(text, min_tail_start)) |nl| {
        if (nl - min_tail_start > tail_budget / 2) {
            tail_start = min_tail_start;
        } else {
            tail_start = nl + 1;
        }
    }
    const head_byte_end = charToByte(text, head_end);
    const tail_byte_start = charToByte(text, tail_start);
    const head = text[0..head_byte_end];
    const tail = text[tail_byte_start..];
    const first_omitted = countLines(head) + (if (head.len == 0 or head[head.len - 1] == '\n') @as(usize, 1) else 0);
    const total_lines = countLines(text);
    const tail_starts_nl = tail.len > 0 and tail[0] == '\n';
    const prev_is_nl = if (tail_start > 0) blk: {
        const prev_byte = charToByte(text, tail_start - 1);
        break :blk text[prev_byte] == '\n';
    } else false;
    const last_omitted = total_lines - countLines(tail) + (if (tail_starts_nl or prev_is_nl) @as(usize, 0) else 1);
    const omitted_chars = tail_start - head_end;
    const where = if (full_path) |fp|
        try std.fmt.allocPrint(arena, " Full output ({d} lines): {s}. Search it with grep -n PATTERN {s}, or print a range with sed -n 'START,ENDp' {s}.", .{ total_lines, fp, fp, fp })
    else
        "";
    const marker = try std.fmt.allocPrint(arena, "{s}[... {d} chars omitted (lines {d}-{d} of {d}).{s} ...]\n", .{
        if (head.len > 0 and head[head.len - 1] == '\n') "" else "\n",
        omitted_chars,
        first_omitted,
        @max(first_omitted, last_omitted),
        total_lines,
        where,
    });
    return std.fmt.allocPrint(arena, "{s}{s}{s}", .{ head, marker, tail });
}

// ---------------------------------------------------------------------------------------------
// Process group helpers (Linux /proc; matches Oppi's background-job survival)
// ---------------------------------------------------------------------------------------------

fn signalPid(pid: std.posix.pid_t, sig: std.posix.SIG) void {
    std.posix.kill(pid, sig) catch {};
}

fn signalGroup(pgid: std.posix.pid_t, sig: std.posix.SIG) void {
    std.posix.kill(-pgid, sig) catch {};
}

fn groupMembers(arena: std.mem.Allocator, pgid: std.posix.pid_t) ![]std.posix.pid_t {
    var out = std.array_list.Managed(std.posix.pid_t).init(arena);
    var dir = std.Io.Dir.cwd().openDir(util.io, "/proc", .{ .iterate = true }) catch return out.toOwnedSlice();
    defer dir.close(util.io);
    var it = dir.iterate();
    while (it.next(util.io) catch null) |entry| {
        if (entry.kind != .directory) continue;
        var numeric = entry.name.len > 0;
        for (entry.name) |c| {
            if (!std.ascii.isDigit(c)) {
                numeric = false;
                break;
            }
        }
        if (!numeric) continue;
        const pid = std.fmt.parseInt(std.posix.pid_t, entry.name, 10) catch continue;
        const stat_path = try std.fmt.allocPrint(arena, "/proc/{s}/stat", .{entry.name});
        const stat = std.Io.Dir.cwd().readFileAlloc(util.io, stat_path, arena, .limited(4096)) catch continue;
        const close_paren = std.mem.lastIndexOfScalar(u8, stat, ')') orelse continue;
        if (close_paren + 2 >= stat.len) continue;
        const rest = stat[close_paren + 2 ..];
        var fields = std.mem.splitScalar(u8, rest, ' ');
        _ = fields.next() orelse continue; // state
        _ = fields.next() orelse continue; // ppid
        const pgrp_s = fields.next() orelse continue;
        const pgrp = std.fmt.parseInt(std.posix.pid_t, pgrp_s, 10) catch continue;
        if (pgrp == pgid) try out.append(pid);
    }
    return out.toOwnedSlice();
}

/// A process the shell started with `&`: a non-interactive shell runs asynchronous commands with
/// SIGINT ignored, and an ignored signal stays ignored across exec.
fn isBackgroundJob(arena: std.mem.Allocator, pid: std.posix.pid_t) bool {
    const path = std.fmt.allocPrint(arena, "/proc/{d}/status", .{pid}) catch return false;
    const status = std.Io.Dir.cwd().readFileAlloc(util.io, path, arena, .limited(64 * 1024)) catch return false;
    const idx = std.mem.indexOf(u8, status, "SigIgn:") orelse return false;
    var i = idx + "SigIgn:".len;
    while (i < status.len and (status[i] == ' ' or status[i] == '\t')) i += 1;
    const start = i;
    while (i < status.len and status[i] != '\n' and status[i] != '\r' and status[i] != ' ') i += 1;
    if (i <= start) return false;
    const mask = std.fmt.parseInt(u64, status[start..i], 16) catch return false;
    return (mask & 2) != 0;
}

/// Stop the foreground part of a command: SIGINT to the group (background jobs ignore it), then
/// SIGKILL what is left of the foreground, then the shell itself.
fn stopForeground(arena: std.mem.Allocator, pgid: std.posix.pid_t, done: *std.atomic.Value(bool)) void {
    signalGroup(pgid, .INT);
    const deadline = std.Io.Clock.now(.awake, util.io).nanoseconds + KILL_GRACE_MS * std.time.ns_per_ms;
    while (!done.load(.acquire) and std.Io.Clock.now(.awake, util.io).nanoseconds < deadline) {
        _ = std.Io.sleep(util.io, .{ .nanoseconds = 50 * std.time.ns_per_ms }, .awake) catch {};
    }
    const members = groupMembers(arena, pgid) catch &.{};
    for (members) |pid| {
        if (!isBackgroundJob(arena, pid)) signalPid(pid, .KILL);
    }
    signalPid(pgid, .KILL);
}

const WaitCtx = struct {
    child: *std.process.Child,
    done: std.atomic.Value(bool) = .init(false),
    term: std.process.Child.Term = .{ .exited = 1 },
};

fn waitChildThread(ctx: *WaitCtx) void {
    ctx.term = ctx.child.wait(util.io) catch .{ .exited = 1 };
    ctx.done.store(true, .release);
}

fn signalName(arena: std.mem.Allocator, sig: std.posix.SIG) ![]const u8 {
    return std.fmt.allocPrint(arena, "SIG{s}", .{@tagName(sig)});
}

fn formatRawValue(arena: std.mem.Allocator, val: std.json.Value) ![]const u8 {
    return switch (val) {
        .null => "null",
        .bool => |b| if (b) "true" else "false",
        .integer => |i| try std.fmt.allocPrint(arena, "{d}", .{i}),
        .float => |f| try std.fmt.allocPrint(arena, "{d}", .{f}),
        .number_string => |s| s,
        .string => |s| s,
        .array => "[object Array]",
        .object => "[object Object]",
    };
}

fn parseTimeout(arena: std.mem.Allocator, v: std.json.Value) !union(enum) { ok: f64, invalid: []const u8 } {
    const val = v.object.get("timeout") orelse return .{ .ok = @min(defaultTimeoutS(), MAX_TIMEOUT_S) };
    var requested: f64 = undefined;
    switch (val) {
        .integer => |i| requested = @floatFromInt(i),
        .float => |f| requested = f,
        .number_string => |s| {
            requested = std.fmt.parseFloat(f64, s) catch return .{ .invalid = s };
        },
        .string => |s| {
            // Oppi's prepareArguments only converts /^\d+(\.\d+)?$/ strings.
            var i: usize = 0;
            while (i < s.len and std.ascii.isDigit(s[i])) i += 1;
            if (i == 0) return .{ .invalid = s };
            if (i < s.len) {
                if (s[i] != '.') return .{ .invalid = s };
                i += 1;
                const frac_start = i;
                while (i < s.len and std.ascii.isDigit(s[i])) i += 1;
                if (i == frac_start or i != s.len) return .{ .invalid = s };
            }
            requested = std.fmt.parseFloat(f64, s) catch return .{ .invalid = s };
        },
        else => return .{ .invalid = try formatRawValue(arena, val) },
    }
    if (!std.math.isFinite(requested) or requested <= 0) {
        return .{ .invalid = try formatRawValue(arena, val) };
    }
    return .{ .ok = @min(requested, MAX_TIMEOUT_S) };
}

fn fullOutputPath(arena: std.mem.Allocator, output_file: []const u8) ![]const u8 {
    if (std.mem.endsWith(u8, output_file, ".log")) {
        return std.fmt.allocPrint(arena, "{s}.full.log", .{output_file[0 .. output_file.len - 4]});
    }
    return std.fmt.allocPrint(arena, "{s}.full.log", .{output_file});
}

var run_counter: std.atomic.Value(u64) = .init(0);

/// bash: {command, timeout?} → run bash -c in a fresh shell, output to a file, Oppi result shaping.
pub fn substBraceArgs(arena: std.mem.Allocator, tmpl: []const u8, args_json: []const u8) ![]const u8 {
    if (std.mem.indexOfScalar(u8, tmpl, '{') == null) return tmpl;
    const parsed = std.json.parseFromSliceLeaky(std.json.Value, arena, args_json, .{}) catch return error.BadArgs;
    if (parsed != .object) return error.BadArgs;
    var out = std.array_list.Managed(u8).init(arena);
    var i: usize = 0;
    while (i < tmpl.len) {
        if (tmpl[i] == '{') {
            const end = std.mem.indexOfScalarPos(u8, tmpl, i + 1, '}') orelse {
                try out.append(tmpl[i]);
                i += 1;
                continue;
            };
            const key = tmpl[i + 1 .. end];
            const v = parsed.object.get(key) orelse return error.MissingArg;
            const raw = switch (v) {
                .string => |s| s,
                .integer => |n| try std.fmt.allocPrint(arena, "{d}", .{n}),
                .float => |f| try std.fmt.allocPrint(arena, "{d}", .{f}),
                .bool => |b| if (b) "true" else "false",
                else => return error.BadArgs,
            };
            try out.append('\'');
            for (raw) |c| {
                if (c == '\'') try out.appendSlice("'\"'\"'") else try out.append(c);
            }
            try out.append('\'');
            i = end + 1;
        } else {
            try out.append(tmpl[i]);
            i += 1;
        }
    }
    return out.toOwnedSlice();
}

/// 跑包声明的 shell 工具。`{key}` 从 args JSON 取值并单引号转义。
pub fn runPkgCommand(arena: std.mem.Allocator, command: []const u8, args: []const u8) !Result {
    const expanded = substBraceArgs(arena, command, args) catch |e| {
        return .{ .content = try std.fmt.allocPrint(arena, "pkg tool args: {s}", .{@errorName(e)}), .is_error = true };
    };
    const quoted = util.jsonString(arena, expanded) catch return .{ .content = "pkg tool encode", .is_error = true };
    const wrapped = try std.fmt.allocPrint(arena, "{{\"command\":{s},\"timeout\":30}}", .{quoted});
    return toolBash(arena, wrapped);
}

pub fn pkgToolStub(_: std.mem.Allocator, _: []const u8) !Result {
    return .{ .content = "pkg tool missing payload", .is_error = true };
}

pub fn toolBash(arena: std.mem.Allocator, args: []const u8) !Result {
    var v = parseArgs(arena, args) catch return .{ .content = "bash: invalid JSON arguments", .is_error = true };
    v = try alias(arena, v, &.{
        .{ .from = "cmd", .to = "command" },
        .{ .from = "script", .to = "command" },
        .{ .from = "timeout_seconds", .to = "timeout" },
        .{ .from = "timeoutSeconds", .to = "timeout" },
        .{ .from = "timeout_sec", .to = "timeout" },
    });
    if (try requireArgs(arena, "bash", v, &.{
        .{ .name = "command", .type_name = "string" },
        .{ .name = "timeout", .type_name = "seconds" },
    }, &.{"command"})) |msg| {
        return .{ .content = msg, .is_error = true };
    }
    const command = jstr(v, "command") orelse return .{ .content = "bash: \"command\" must be a string.", .is_error = true };
    const timeout_s = switch (try parseTimeout(arena, v)) {
        .ok => |t| t,
        .invalid => |raw| return .{
            .content = try std.fmt.allocPrint(arena, "Invalid timeout {s}: give a positive number of seconds (default {d}, max {d}).", .{ raw, defaultTimeoutS(), MAX_TIMEOUT_S }),
            .is_error = true,
        },
    };
    const cwd = tpath.absWorkspace(arena);
    if (std.Io.Dir.cwd().statFile(util.io, cwd, .{})) |_| {} else |_| {
        return .{ .content = try std.fmt.allocPrint(arena, "Working directory does not exist: {s}", .{cwd}), .is_error = true };
    }
    const out_dir = outputDir(arena);
    std.Io.Dir.cwd().createDirPath(util.io, out_dir) catch |err| {
        return .{ .content = try std.fmt.allocPrint(arena, "error: cannot create output directory {s}: {s}", .{ out_dir, @errorName(err) }), .is_error = true };
    };
    const counter = run_counter.fetchAdd(1, .monotonic) + 1;
    const output_file = try util.joinPath(arena, out_dir, try std.fmt.allocPrint(arena, "run-{d}-{d}.log", .{ std.os.linux.getpid(), counter }));
    var file = std.Io.Dir.cwd().createFile(util.io, output_file, .{ .truncate = true }) catch |err| {
        return .{ .content = try std.fmt.allocPrint(arena, "error: cannot create output file {s}: {s}", .{ output_file, @errorName(err) }), .is_error = true };
    };
    var file_open = true;
    defer if (file_open) file.close(util.io);

    const argv = &[_][]const u8{ "bash", "-c", command };
    var child = std.process.spawn(util.io, .{
        .argv = argv,
        .cwd = .{ .path = cwd },
        .stdin = .ignore,
        .stdout = .{ .file = file },
        .stderr = .{ .file = file },
        .pgid = 0,
        .environ_map = util.environ_map,
    }) catch |err| {
        file.close(util.io);
        file_open = false;
        std.Io.Dir.cwd().deleteFile(util.io, output_file) catch {};
        return .{ .content = try std.fmt.allocPrint(arena, "error: cannot start bash: {s}", .{@errorName(err)}), .is_error = true };
    };
    file.close(util.io);
    file_open = false;
    const pid = child.id orelse return .{ .content = "error: bash did not start", .is_error = true };
    const timeout_ms: i64 = @intFromFloat(timeout_s * 1000.0);
    const act = activity.begin(.tool, "bash", command, timeout_ms);
    defer act.release();
    act.setPid(@intCast(pid));

    var wctx = WaitCtx{ .child = &child };
    const th = std.Thread.spawn(.{}, waitChildThread, .{&wctx}) catch {
        signalGroup(pid, .KILL);
        child.kill(util.io);
        std.Io.Dir.cwd().deleteFile(util.io, output_file) catch {};
        return .{ .content = "error: cannot start bash waiter", .is_error = true };
    };
    const start_ns = std.Io.Clock.now(.awake, util.io).nanoseconds;
    var timed_out = false;
    var aborted = false;
    while (!wctx.done.load(.acquire)) {
        if (act.cancelled() and !act.isDetached()) {
            aborted = true;
            signalGroup(pid, .KILL);
            break;
        }
        const elapsed_ns = std.Io.Clock.now(.awake, util.io).nanoseconds - start_ns;
        const elapsed_s = @as(f64, @floatFromInt(elapsed_ns)) / @as(f64, std.time.ns_per_s);
        if (!act.isDetached() and elapsed_s >= timeout_s) {
            timed_out = true;
            stopForeground(arena, pid, &wctx.done);
            break;
        }
        if (std.Io.Dir.cwd().statFile(util.io, output_file, .{})) |st| {
            act.progress(st.size);
        } else |_| {}
        _ = std.Io.sleep(util.io, .{ .nanoseconds = 50 * std.time.ns_per_ms }, .awake) catch {};
    }
    th.join();
    const end_ns = std.Io.Clock.now(.awake, util.io).nanoseconds;
    const seconds = @as(f64, @floatFromInt(end_ns - start_ns)) / @as(f64, std.time.ns_per_s);
    const term = wctx.term;

    var raw_output: []const u8 = "";
    if (std.Io.Dir.cwd().statFile(util.io, output_file, .{})) |st| {
        const size: usize = @intCast(st.size);
        const buf = try arena.alloc(u8, size);
        if (std.Io.Dir.cwd().openFile(util.io, output_file, .{ .mode = .read_only })) |f| {
            defer f.close(util.io);
            const got = f.readPositionalAll(util.io, buf, 0) catch 0;
            raw_output = buf[0..got];
        } else |_| {}
    } else |_| {}

    const collapsed = try collapseCarriageReturns(arena, raw_output);
    const limit = maxOutputChars();
    var full_path: ?[]const u8 = null;
    if (charCount(collapsed) > limit) {
        const fp = try fullOutputPath(arena, output_file);
        std.Io.Dir.cwd().copyFile(output_file, std.Io.Dir.cwd(), fp, util.io, .{}) catch |err| {
            util.debugCatch("bash.full.copy", err);
        };
        full_path = fp;
    }
    std.Io.Dir.cwd().deleteFile(util.io, output_file) catch {};
    const output = try truncateMiddle(arena, collapsed, limit, full_path);

    var exit_code: ?u8 = null;
    var sig_name: ?[]const u8 = null;
    switch (term) {
        .exited => |c| exit_code = c,
        .signal => |s| sig_name = try signalName(arena, s),
        else => {},
    }

    var notes = std.array_list.Managed([]const u8).init(arena);
    if (aborted) {
        try notes.append("[command aborted]");
    } else if (timed_out) {
        try notes.append(try std.fmt.allocPrint(arena, "[timed out after {s}: the command was stopped; background jobs it started are still running. If it needs longer, run it again with a larger timeout (seconds), or in the background (nohup CMD > /tmp/NAME.log 2>&1 &) and check the log.]", .{try formatSeconds(arena, timeout_s)}));
    } else if (exit_code == null) {
        try notes.append(try std.fmt.allocPrint(arena, "[killed by {s}]", .{sig_name orelse "SIGUNKNOWN"}));
    } else if (exit_code.? != 0) {
        try notes.append(try std.fmt.allocPrint(arena, "[exit code {d}]", .{exit_code.?}));
    }
    if (!timed_out and seconds >= 30) {
        try notes.append(try std.fmt.allocPrint(arena, "[took {s}]", .{try formatSeconds(arena, seconds)}));
    }
    const trimmed = std.mem.trim(u8, output, " \t\r\n");
    var body: []const u8 = undefined;
    if (trimmed.len == 0) {
        body = "(no output)";
    } else {
        var end = output.len;
        while (end > 0 and output[end - 1] == '\n') end -= 1;
        body = output[0..end];
    }
    var text: []const u8 = body;
    if (notes.items.len > 0) {
        var w = std.Io.Writer.Allocating.init(arena);
        defer w.deinit();
        try w.writer.writeAll(body);
        try w.writer.writeByte('\n');
        for (notes.items, 0..) |note, i| {
            if (i > 0) try w.writer.writeByte(' ');
            try w.writer.writeAll(note);
        }
        text = try w.toOwnedSlice();
    }
    @import("fff.zig").invalidate();
    const is_error = aborted or timed_out or exit_code == null or exit_code.? != 0;
    return .{ .content = text, .is_error = is_error };
}

test "collapseCarriageReturns keeps text after last CR" {
    const t = std.testing;
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try t.expectEqualStrings("downloading 200%\nfinished\n", try collapseCarriageReturns(a, "\rdownloading 100%\rdownloading 200%\nfinished\n"));
    try t.expectEqualStrings("a\nb\n", try collapseCarriageReturns(a, "a\r\nb\r\n"));
}

test "truncateMiddle keeps 1/3 head and 2/3 tail with marker" {
    const t = std.testing;
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const text = "HEAD\n" ++ ("x" ** 100) ++ "\nTAIL\n";
    const out = try truncateMiddle(a, text, 30, "/tmp/full.log");
    try t.expect(std.mem.indexOf(u8, out, "chars omitted") != null);
    try t.expect(std.mem.indexOf(u8, out, "/tmp/full.log") != null);
    try t.expect(std.mem.startsWith(u8, out, "HEAD"));
    try t.expect(std.mem.endsWith(u8, out, "TAIL\n"));
}

test "bash runs and returns output without exit-code note on success" {
    const t = std.testing;
    try util.testInit();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const r = try toolBash(a, "{\"command\":\"printf 'hello\\\\n'\"}");
    try t.expect(!r.is_error);
    try t.expectEqualStrings("hello", r.content);
}

test "bash aliases and missing argument error" {
    const t = std.testing;
    try util.testInit();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const r = try toolBash(a, "{\"cmd\":\"printf ok\"}");
    try t.expect(!r.is_error);
    try t.expectEqualStrings("ok", r.content);
    const bad = try toolBash(a, "{}");
    try t.expect(bad.is_error);
    try t.expect(std.mem.indexOf(u8, bad.content, "bash: missing required argument \"command\"") != null);
    try t.expect(std.mem.indexOf(u8, bad.content, "command (string, required)") != null);
}

test "bash inherits the full environment" {
    const t = std.testing;
    try util.testInit();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const key = "OPPI_TEST_SECRET_TOKEN";
    const old = if (util.getEnv(key)) |v| try a.dupe(u8, v) else null;
    defer {
        if (old) |v| util.environ_map.?.put(key, v) catch {} else _ = util.environ_map.?.swapRemove(key);
    }
    try util.environ_map.?.put(key, "visible-to-bash");
    const r = try toolBash(a, "{\"command\":\"printf %s \\\"$OPPI_TEST_SECRET_TOKEN\\\"\"}");
    try t.expect(!r.is_error);
    try t.expectEqualStrings("visible-to-bash", r.content);
}

fn testEnvSet(key: []const u8, val: []const u8) void {
    util.environ_map.?.put(key, val) catch {};
}

fn testEnvClear(key: []const u8) void {
    _ = util.environ_map.?.swapRemove(key);
}

fn testProcAlive(arena: std.mem.Allocator, pid: std.posix.pid_t) bool {
    const path = std.fmt.allocPrint(arena, "/proc/{d}", .{pid}) catch return false;
    _ = std.Io.Dir.cwd().statFile(util.io, path, .{}) catch return false;
    return true;
}

test "formatSeconds matches Oppi" {
    const t = std.testing;
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try t.expectEqualStrings("0.5s", try formatSeconds(a, 0.5));
    try t.expectEqualStrings("3.0s", try formatSeconds(a, 3.0));
    try t.expectEqualStrings("1m05s", try formatSeconds(a, 65.4));
    try t.expectEqualStrings("2m05s", try formatSeconds(a, 125.0));
}

test "bash timeout validation and aliases" {
    const t = std.testing;
    try util.testInit();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const bad = try toolBash(a, "{\"command\":\"echo hi\",\"timeout\":0}");
    try t.expect(bad.is_error);
    try t.expectEqualStrings("Invalid timeout 0: give a positive number of seconds (default 300, max 86400).", bad.content);
    const bad2 = try toolBash(a, "{\"command\":\"echo hi\",\"timeout\":\"abc\"}");
    try t.expect(bad2.is_error);
    try t.expectEqualStrings("Invalid timeout abc: give a positive number of seconds (default 300, max 86400).", bad2.content);
    const bad3 = try toolBash(a, "{\"command\":\"echo hi\",\"timeout\":\".5\"}");
    try t.expect(bad3.is_error);
    try t.expectEqualStrings("Invalid timeout .5: give a positive number of seconds (default 300, max 86400).", bad3.content);
    const bad4 = try toolBash(a, "{\"command\":\"echo hi\",\"timeout\":\"5.\"}");
    try t.expect(bad4.is_error);
    try t.expectEqualStrings("Invalid timeout 5.: give a positive number of seconds (default 300, max 86400).", bad4.content);
    const ok = try toolBash(a, "{\"command\":\"printf ok\",\"timeout\":\"5\"}");
    try t.expect(!ok.is_error);
    try t.expectEqualStrings("ok", ok.content);
    const ok2 = try toolBash(a, "{\"cmd\":\"printf ok2\",\"timeoutSeconds\":10}");
    try t.expect(!ok2.is_error);
    try t.expectEqualStrings("ok2", ok2.content);
}

test "bash exit code and signal notes" {
    const t = std.testing;
    try util.testInit();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const r = try toolBash(a, "{\"command\":\"exit 3\"}");
    try t.expect(r.is_error);
    try t.expectEqualStrings("(no output)\n[exit code 3]", r.content);
    const sig = try toolBash(a, "{\"command\":\"kill -9 $$\"}");
    try t.expect(sig.is_error);
    try t.expect(std.mem.indexOf(u8, sig.content, "[killed by SIGKILL]") != null);
}

test "bash missing working directory" {
    const t = std.testing;
    try util.testInit();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    tpath.setRoot("/nonexistent-oppi-test-dir");
    defer tpath.clearRoot();
    const r = try toolBash(a, "{\"command\":\"echo hi\"}");
    try t.expect(r.is_error);
    try t.expectEqualStrings("Working directory does not exist: /nonexistent-oppi-test-dir", r.content);
}

test "bash long output keeps head/tail and saves full log" {
    const t = std.testing;
    try util.testInit();
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const cwd_abs = try std.process.currentPathAlloc(util.io, a);
    const root = try std.fmt.allocPrint(a, "{s}/.zig-cache/tmp/{s}", .{ cwd_abs, tmp.sub_path });
    const out_dir = try util.joinPath(a, root, "out");
    tpath.setRoot(root);
    defer tpath.clearRoot();
    testEnvSet("OPPI_OUTPUT_DIR", out_dir);
    testEnvSet("OPPI_MAX_OUTPUT_CHARS", "200");
    defer testEnvClear("OPPI_OUTPUT_DIR");
    defer testEnvClear("OPPI_MAX_OUTPUT_CHARS");
    const r = try toolBash(a, "{\"command\":\"printf 'FIRST: error\\\\n'; seq 1 200; printf 'LAST: Traceback\\\\n'; exit 2\"}");
    try t.expect(r.is_error);
    try t.expect(std.mem.indexOf(u8, r.content, "FIRST: error") != null);
    try t.expect(std.mem.indexOf(u8, r.content, "LAST: Traceback") != null);
    try t.expect(std.mem.indexOf(u8, r.content, "chars omitted") != null);
    try t.expect(std.mem.indexOf(u8, r.content, "Full output") != null);
    try t.expect(std.mem.indexOf(u8, r.content, ".full.log") != null);
    try t.expect(std.mem.indexOf(u8, r.content, "grep -n PATTERN") != null);
    try t.expect(std.mem.indexOf(u8, r.content, "sed -n 'START,ENDp'") != null);
    try t.expect(std.mem.indexOf(u8, r.content, "[exit code 2]") != null);
    var dir = try std.Io.Dir.cwd().openDir(util.io, out_dir, .{ .iterate = true });
    defer dir.close(util.io);
    var it = dir.iterate();
    var found_full = false;
    while (try it.next(util.io)) |entry| {
        if (std.mem.endsWith(u8, entry.name, ".full.log")) {
            found_full = true;
            const full = try std.Io.Dir.cwd().readFileAlloc(util.io, try util.joinPath(a, out_dir, entry.name), a, .limited(1024 * 1024));
            try t.expect(std.mem.indexOf(u8, full, "FIRST: error") != null);
            try t.expect(std.mem.indexOf(u8, full, "LAST: Traceback") != null);
            try t.expect(std.mem.indexOf(u8, full, "200") != null);
        }
    }
    try t.expect(found_full);
}

test "bash timeout keeps background job alive" {
    const t = std.testing;
    try util.testInit();
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const cwd_abs = try std.process.currentPathAlloc(util.io, a);
    const root = try std.fmt.allocPrint(a, "{s}/.zig-cache/tmp/{s}", .{ cwd_abs, tmp.sub_path });
    const out_dir = try util.joinPath(a, root, "out");
    tpath.setRoot(root);
    defer tpath.clearRoot();
    testEnvSet("OPPI_OUTPUT_DIR", out_dir);
    defer testEnvClear("OPPI_OUTPUT_DIR");
    const r = try toolBash(a, "{\"command\":\"nohup sleep 5 >/dev/null 2>&1 & echo $! > bg.pid; sleep 5\",\"timeout\":0.3}");
    try t.expect(r.is_error);
    try t.expect(std.mem.indexOf(u8, r.content, "[timed out after 0.3s: the command was stopped; background jobs it started are still running.") != null);
    const pid_text = try std.Io.Dir.cwd().readFileAlloc(util.io, try util.joinPath(a, root, "bg.pid"), a, .limited(64));
    const pid = try std.fmt.parseInt(std.posix.pid_t, std.mem.trim(u8, pid_text, " \t\r\n"), 10);
    try t.expect(testProcAlive(a, pid));
    std.posix.kill(pid, .KILL) catch {};
}

test "bash background job survives after call returns" {
    const t = std.testing;
    try util.testInit();
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const cwd_abs = try std.process.currentPathAlloc(util.io, a);
    const root = try std.fmt.allocPrint(a, "{s}/.zig-cache/tmp/{s}", .{ cwd_abs, tmp.sub_path });
    const out_dir = try util.joinPath(a, root, "out");
    tpath.setRoot(root);
    defer tpath.clearRoot();
    testEnvSet("OPPI_OUTPUT_DIR", out_dir);
    defer testEnvClear("OPPI_OUTPUT_DIR");
    const r = try toolBash(a, "{\"command\":\"sleep 5 & echo $! > bg.pid\"}");
    try t.expect(!r.is_error);
    const pid_text = try std.Io.Dir.cwd().readFileAlloc(util.io, try util.joinPath(a, root, "bg.pid"), a, .limited(64));
    const pid = try std.fmt.parseInt(std.posix.pid_t, std.mem.trim(u8, pid_text, " \t\r\n"), 10);
    try t.expect(testProcAlive(a, pid));
    std.posix.kill(pid, .KILL) catch {};
}

test "bash default timeout honors OPPI_BASH_TIMEOUT" {
    const t = std.testing;
    try util.testInit();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const old_t = if (util.getEnv("OPPI_BASH_TIMEOUT")) |v| try a.dupe(u8, v) else null;
    defer {
        if (old_t) |v| util.environ_map.?.put("OPPI_BASH_TIMEOUT", v) catch {} else _ = util.environ_map.?.swapRemove("OPPI_BASH_TIMEOUT");
    }
    testEnvSet("OPPI_BASH_TIMEOUT", "0.2");
    const r = try toolBash(a, "{\"command\":\"sleep 5\"}");
    try t.expect(r.is_error);
    try t.expect(std.mem.indexOf(u8, r.content, "[timed out after 0.2s: the command was stopped; background jobs it started are still running.") != null);
}

test "truncateMiddle matches Oppi marker byte for byte" {
    const t = std.testing;
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const text = "HEAD\n" ++ ("x" ** 100) ++ "\nTAIL\n";
    const expected = "HEAD\nxxxxx\n[... 81 chars omitted (lines 2-2 of 3). Full output (3 lines): /tmp/full.log. Search it with grep -n PATTERN /tmp/full.log, or print a range with sed -n 'START,ENDp' /tmp/full.log. ...]\nxxxxxxxxxxxxxx\nTAIL\n";
    try t.expectEqualStrings(expected, try truncateMiddle(a, text, 30, "/tmp/full.log"));
    const long_line = "x" ** 100;
    const expected2 = "xxxxxxxxxx\n[... 70 chars omitted (lines 1-1 of 1). Full output (1 lines): /tmp/f.log. Search it with grep -n PATTERN /tmp/f.log, or print a range with sed -n 'START,ENDp' /tmp/f.log. ...]\nxxxxxxxxxxxxxxxxxxxx";
    try t.expectEqualStrings(expected2, try truncateMiddle(a, long_line, 30, "/tmp/f.log"));
}
