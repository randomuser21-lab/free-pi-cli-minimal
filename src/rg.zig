// rg.zig — chemin rapide grep via ripgrep (port de free-pi-cli/src/fast-grep.ts).
// Retourne null pour laisser l'implémentation Zig prendre le relais (rg absent, erreur, etc.).
const std = @import("std");
const util = @import("util.zig");

const GREP_MAX_LINE = 500;
const MAX_STDOUT = 4 * 1024 * 1024;

fn envDisabled() bool {
    if (util.getEnv("FREEPI_FAST_GREP")) |raw| {
        const flag = std.mem.trim(u8, raw, " \t\r\n");
        if (std.ascii.eqlIgnoreCase(flag, "0") or std.ascii.eqlIgnoreCase(flag, "false") or
            std.ascii.eqlIgnoreCase(flag, "no") or std.ascii.eqlIgnoreCase(flag, "off")) return true;
    }
    return false;
}

fn appendTruncatedLine(w: *std.Io.Writer, line: []const u8) !void {
    if (line.len > GREP_MAX_LINE) {
        try w.writeAll(line[0..GREP_MAX_LINE]);
        try w.writeAll("... [truncated]");
    } else {
        try w.writeAll(line);
    }
}

/// Cherche avec rg (format NUL). Retourne le texte complet ou null si fallback.
pub fn grepFast(
    arena: std.mem.Allocator,
    root: []const u8,
    pattern: []const u8,
    glob: ?[]const u8,
    ignore_case: bool,
    literal: bool,
    limit: usize,
) !?[]u8 {
    if (envDisabled()) return null;

    const rg_bin = util.managedToolPath(arena, "rg");
    var argv = std.array_list.Managed([]const u8).init(arena);
    try argv.appendSlice(&.{ rg_bin, "--line-number", "--color=never", "--hidden", "--with-filename", "--null" });
    if (ignore_case) try argv.append("--ignore-case");
    if (literal) try argv.append("--fixed-strings");
    if (glob) |g| {
        try argv.append("--glob");
        try argv.append(g);
    }
    try argv.append("--");
    try argv.append(pattern);
    try argv.append(root);

    var child = std.process.spawn(util.io, .{
        .argv = argv.items,
        .stdin = .ignore,
        .stdout = .pipe,
        .stderr = .ignore,
    }) catch return null;
    var out = std.array_list.Managed(u8).init(arena);
    defer out.deinit();
    if (child.stdout) |f| {
        var rbuf: [4096]u8 = undefined;
        var reader = f.reader(util.io, &rbuf);
        var chunk: [8192]u8 = undefined;
        while (out.items.len < MAX_STDOUT) {
            const n = reader.interface.readSliceShort(&chunk) catch break;
            if (n == 0) break;
            const take = @min(n, MAX_STDOUT - out.items.len);
            try out.appendSlice(chunk[0..take]);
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
    if (code != 0 and code != 1) return null;

    var aw = std.Io.Writer.Allocating.init(arena);
    defer aw.deinit();
    var hits: usize = 0;
    var cursor: usize = 0;
    const data = out.items;
    while (cursor < data.len and hits < limit) {
        const nul = std.mem.indexOfScalarPos(u8, data, cursor, 0) orelse break;
        var path = data[cursor..nul];
        // retire une éventuelle ligne d'avertissement binaire avant le chemin
        if (std.mem.lastIndexOfScalar(u8, path, '\n')) |nl| {
            path = path[nl + 1 ..];
        }
        const nl = std.mem.indexOfScalarPos(u8, data, nul + 1, '\n') orelse data.len;
        const rest = data[nul + 1 .. nl];
        cursor = if (nl < data.len) nl + 1 else data.len;
        const colon = std.mem.indexOfScalar(u8, rest, ':') orelse continue;
        if (colon == 0) continue;
        const line_no = std.fmt.parseInt(u32, rest[0..colon], 10) catch continue;
        const line_text = std.mem.trimEnd(u8, rest[colon + 1 ..], "\r");
        try aw.writer.print("{s}:{d}: ", .{ path, line_no });
        try appendTruncatedLine(&aw.writer, line_text);
        try aw.writer.writeByte('\n');
        hits += 1;
    }
    if (hits == 0) return try std.fmt.allocPrint(arena, "no matches for '{s}' in {s}", .{ pattern, root });
    if (hits >= limit) {
        try aw.writer.print("...[stopped at {d} matches; narrow the pattern or raise limit]...\n", .{limit});
    }
    return try aw.toOwnedSlice();
}

test "rg fast grep finds a known file" {
    const t = std.testing;
    try util.testInit();
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const out = try grepFast(arena.allocator(), "src", "You are oppi", null, false, false, 10);
    if (out == null) return error.SkipZigTest;
    try t.expect(std.mem.indexOf(u8, out.?, "system_prompt.zig") != null);
}
