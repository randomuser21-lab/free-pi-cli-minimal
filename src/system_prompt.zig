// system_prompt.zig — Oppi system prompt (exact port of extension/oppi.ts systemPrompt).
const std = @import("std");
const util = @import("util.zig");
const bash = @import("tools_bash.zig");

pub const Options = struct {
    cwd: []const u8,
    context_files: []const util.ContextFile = &.{},
};

fn posixPath(alloc: std.mem.Allocator, path: []const u8) ![]const u8 {
    var out = std.array_list.Managed(u8).init(alloc);
    for (path) |c| try out.append(if (c == '\\') '/' else c);
    return out.toOwnedSlice();
}

pub fn build(alloc: std.mem.Allocator, opts: Options) ![]u8 {
    const cwd = try posixPath(alloc, opts.cwd);
    const timeout_s = bash.defaultTimeoutS();
    const max_chars = bash.maxOutputChars();
    var parts = std.array_list.Managed([]const u8).init(alloc);
    try parts.append(try std.fmt.allocPrint(alloc,
        \\You are oppi, an autonomous coding agent working in a terminal. No one will answer questions: work until the task is fully done, verify the result, then reply with a short summary.
        \\
        \\Tools: bash, read, edit, write.
        \\- bash: each call runs in a fresh shell in {s} (cd does not carry over). A command is stopped after {d}s unless you pass a larger timeout (seconds). Output over {d} chars keeps its start and end; the full output is saved to a file.
        \\- Start servers and long jobs in the background: nohup CMD > /tmp/NAME.log 2>&1 & . They keep running after the call returns and after you finish.
        \\- read: view a file (offset/limit for long ones) or an image.
        \\- edit: exact-text replacements in one file; put several changes to a file in one call.
        \\- write: create or overwrite a file.
        \\
        \\Use the facts the task and its files give you (dates, versions, paths, data) over your own assumptions.
    , .{ cwd, timeout_s, max_chars }));
    for (opts.context_files) |file| {
        try parts.append(try std.fmt.allocPrint(alloc, "Instructions from {s}:\n{s}", .{ file.path, file.content }));
    }
    try parts.append(try std.fmt.allocPrint(alloc, "Working directory: {s}", .{cwd}));
    return std.mem.join(alloc, "\n\n", parts.items);
}

test "build matches oppi prompt" {
    const t = std.testing;
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const files = [_]util.ContextFile{.{ .path = "/tmp/x/AGENTS.md", .content = "hello" }};
    const p = try build(a, .{ .cwd = "/tmp/x", .context_files = &files });
    try t.expect(std.mem.startsWith(u8, p, "You are oppi, an autonomous coding agent working in a terminal."));
    try t.expect(std.mem.indexOf(u8, p, "Tools: bash, read, edit, write.") != null);
    try t.expect(std.mem.indexOf(u8, p, "- bash: each call runs in a fresh shell in /tmp/x (cd does not carry over). A command is stopped after 300s") != null);
    try t.expect(std.mem.indexOf(u8, p, "Output over 12000 chars keeps its start and end") != null);
    try t.expect(std.mem.indexOf(u8, p, "Instructions from /tmp/x/AGENTS.md:\nhello") != null);
    try t.expect(std.mem.endsWith(u8, p, "Working directory: /tmp/x"));
    try t.expect(std.mem.indexOf(u8, p, "<tools>") == null);
    try t.expect(std.mem.indexOf(u8, p, "## Working rules") == null);
}

test "env overrides timeout and max chars in prompt" {
    const t = std.testing;
    try util.testInit();
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const old_t = if (util.getEnv("OPPI_BASH_TIMEOUT")) |v| try a.dupe(u8, v) else null;
    const old_m = if (util.getEnv("OPPI_MAX_OUTPUT_CHARS")) |v| try a.dupe(u8, v) else null;
    defer {
        if (old_t) |v| util.environ_map.?.put("OPPI_BASH_TIMEOUT", v) catch {} else _ = util.environ_map.?.swapRemove("OPPI_BASH_TIMEOUT");
        if (old_m) |v| util.environ_map.?.put("OPPI_MAX_OUTPUT_CHARS", v) catch {} else _ = util.environ_map.?.swapRemove("OPPI_MAX_OUTPUT_CHARS");
    }
    try util.environ_map.?.put("OPPI_BASH_TIMEOUT", "5.5");
    try util.environ_map.?.put("OPPI_MAX_OUTPUT_CHARS", "250");
    const p = try build(a, .{ .cwd = "/tmp/x" });
    try t.expect(std.mem.indexOf(u8, p, "A command is stopped after 5.5s") != null);
    try t.expect(std.mem.indexOf(u8, p, "Output over 250 chars") != null);
}

test "build matches the full Oppi prompt byte for byte" {
    const t = std.testing;
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const expected =
        \\You are oppi, an autonomous coding agent working in a terminal. No one will answer questions: work until the task is fully done, verify the result, then reply with a short summary.
        \\
        \\Tools: bash, read, edit, write.
        \\- bash: each call runs in a fresh shell in /tmp/x (cd does not carry over). A command is stopped after 300s unless you pass a larger timeout (seconds). Output over 12000 chars keeps its start and end; the full output is saved to a file.
        \\- Start servers and long jobs in the background: nohup CMD > /tmp/NAME.log 2>&1 & . They keep running after the call returns and after you finish.
        \\- read: view a file (offset/limit for long ones) or an image.
        \\- edit: exact-text replacements in one file; put several changes to a file in one call.
        \\- write: create or overwrite a file.
        \\
        \\Use the facts the task and its files give you (dates, versions, paths, data) over your own assumptions.
        \\
        \\Working directory: /tmp/x
    ;
    const p = try build(a, .{ .cwd = "/tmp/x" });
    try t.expectEqualStrings(expected, p);
    const files = [_]util.ContextFile{.{ .path = "/tmp/x/AGENTS.md", .content = "hello" }};
    const with_ctx = try build(a, .{ .cwd = "/tmp/x", .context_files = &files });
    const expected_ctx = try std.fmt.allocPrint(a, "{s}\n\nInstructions from /tmp/x/AGENTS.md:\nhello\n\nWorking directory: /tmp/x", .{expected[0 .. expected.len - "\n\nWorking directory: /tmp/x".len]});
    try t.expectEqualStrings(expected_ctx, with_ctx);
    const win = try build(a, .{ .cwd = "C:\\work" });
    try t.expect(std.mem.indexOf(u8, win, "fresh shell in C:/work") != null);
}
