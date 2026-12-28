// tools_write.zig — Oppi/Pi-compatible write. Split from tools.zig.
const std = @import("std");
const util = @import("util.zig");
const tjson = @import("tools_json.zig");
const tpath = @import("tools_path.zig");

const parseArgs = tjson.parseArgs;
const jstr = tjson.jstr;
const alias = tjson.alias;
const requireArgs = tjson.requireArgs;
const resolvePath = tpath.resolvePath;
const diskWrite = tpath.diskWrite;
const diskMkdir = tpath.diskMkdir;

pub const Result = struct {
    content: []const u8,
    is_error: bool = false,
};

fn countLines(text: []const u8) usize {
    if (text.len == 0) return 0;
    var n: usize = 1;
    for (text) |c| {
        if (c == '\n') n += 1;
    }
    if (text[text.len - 1] == '\n') n -= 1;
    return n;
}

pub fn toolWrite(arena: std.mem.Allocator, args: []const u8) !Result {
    var v = parseArgs(arena, args) catch return .{ .content = "write: invalid JSON arguments", .is_error = true };
    v = try alias(arena, v, &.{
        .{ .from = "file_path", .to = "path" },
        .{ .from = "filePath", .to = "path" },
        .{ .from = "filename", .to = "path" },
        .{ .from = "file", .to = "path" },
        .{ .from = "absolute_path", .to = "path" },
        .{ .from = "contents", .to = "content" },
        .{ .from = "text", .to = "content" },
        .{ .from = "data", .to = "content" },
    });
    if (try requireArgs(arena, "write", v, &.{
        .{ .name = "path", .type_name = "string" },
        .{ .name = "content", .type_name = "string" },
    }, &.{ "path", "content" })) |msg| {
        return .{ .content = msg, .is_error = true };
    }
    const original_path = jstr(v, "path") orelse return .{ .content = "write: \"path\" must be a string.", .is_error = true };
    const content = jstr(v, "content") orelse return .{ .content = "write: \"content\" must be a string.", .is_error = true };
    const path = resolvePath(arena, original_path);
    if (std.fs.path.dirname(path)) |d| {
        if (d.len > 0) diskMkdir(d);
    }
    diskWrite(path, content) catch |err| {
        return .{ .content = try std.fmt.allocPrint(arena, "error writing {s}: {s}", .{ path, @errorName(err) }), .is_error = true };
    };
    @import("fff.zig").invalidate();
    const lines = countLines(content);
    return .{ .content = try std.fmt.allocPrint(arena, "Wrote {s} ({d} line{s}, {d} bytes).", .{
        original_path,
        lines,
        if (lines == 1) "" else "s",
        content.len,
    }) };
}

test "write reports lines and bytes" {
    const t = std.testing;
    try util.testInit();
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const cwd_abs = try std.process.currentPathAlloc(util.io, a);
    const root = try std.fmt.allocPrint(a, "{s}/.zig-cache/tmp/{s}", .{ cwd_abs, tmp.sub_path });
    tpath.setRoot(root);
    defer tpath.clearRoot();
    const r = try toolWrite(a, "{\"path\":\"new/f.txt\",\"content\":\"a\\nb\\n\"}");
    try t.expect(!r.is_error);
    try t.expectEqualStrings("Wrote new/f.txt (2 lines, 4 bytes).", r.content);
    const got = try std.Io.Dir.cwd().readFileAlloc(util.io, try util.joinPath(a, root, "new/f.txt"), a, .limited(64));
    try t.expectEqualStrings("a\nb\n", got);
}

test "write accepts aliases and reports missing arguments" {
    const t = std.testing;
    try util.testInit();
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const cwd_abs = try std.process.currentPathAlloc(util.io, a);
    const root = try std.fmt.allocPrint(a, "{s}/.zig-cache/tmp/{s}", .{ cwd_abs, tmp.sub_path });
    tpath.setRoot(root);
    defer tpath.clearRoot();
    const r = try toolWrite(a, "{\"file_path\":\"x.txt\",\"contents\":\"hi\"}");
    try t.expect(!r.is_error);
    try t.expectEqualStrings("Wrote x.txt (1 line, 2 bytes).", r.content);
    const bad = try toolWrite(a, "{\"path\":\"x.txt\"}");
    try t.expect(bad.is_error);
    try t.expect(std.mem.indexOf(u8, bad.content, "write: missing required argument \"content\"") != null);
    try t.expect(std.mem.indexOf(u8, bad.content, "content (string, required)") != null);
}

test "write is not confined to the workspace root" {
    const t = std.testing;
    try util.testInit();
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const cwd_abs = try std.process.currentPathAlloc(util.io, a);
    const base = try std.fmt.allocPrint(a, "{s}/.zig-cache/tmp/{s}", .{ cwd_abs, tmp.sub_path });
    const root = try util.joinPath(a, base, "root");
    const outside = try util.joinPath(a, base, "outside.txt");
    try std.Io.Dir.cwd().createDirPath(util.io, root);
    tpath.setRoot(root);
    defer tpath.clearRoot();
    const r = try toolWrite(a, try std.fmt.allocPrint(a, "{{\"path\":\"{s}\",\"content\":\"outside\"}}", .{outside}));
    try t.expect(!r.is_error);
    const got = try std.Io.Dir.cwd().readFileAlloc(util.io, outside, a, .limited(64));
    try t.expectEqualStrings("outside", got);
}
