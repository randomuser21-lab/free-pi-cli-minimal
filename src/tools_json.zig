// tools_json.zig — tool argument JSON helpers. Split from tools.zig.
const std = @import("std");

pub fn jstr(v: std.json.Value, key: []const u8) ?[]const u8 {
    if (v != .object) return null;
    const val = v.object.get(key) orelse return null;
    if (val != .string) return null;
    return val.string;
}

/// 取整数字段:接受 JSON integer,以及模型常误发的 float/字符串数字。
pub fn jint(v: std.json.Value, key: []const u8) ?i64 {
    if (v != .object) return null;
    const val = v.object.get(key) orelse return null;
    return switch (val) {
        .integer => |i| i,
        .float => |f| @intFromFloat(f),
        .string => |s| std.fmt.parseInt(i64, s, 10) catch null,
        else => null,
    };
}

/// 取数字字段:接受 JSON integer/float,以及数字字符串。
pub fn jnum(v: std.json.Value, key: []const u8) ?f64 {
    if (v != .object) return null;
    const val = v.object.get(key) orelse return null;
    return switch (val) {
        .integer => |i| @floatFromInt(i),
        .float => |f| f,
        .number_string => |s| std.fmt.parseFloat(f64, s) catch null,
        .string => |s| std.fmt.parseFloat(f64, std.mem.trim(u8, s, " \t\r\n")) catch null,
        else => null,
    };
}

/// 取布尔字段:接受 JSON bool,以及模型常误发的 "true"/"false" 字符串。
pub fn jbool(v: std.json.Value, key: []const u8) ?bool {
    if (v != .object) return null;
    const val = v.object.get(key) orelse return null;
    return switch (val) {
        .bool => |b| b,
        .string => |s| if (std.mem.eql(u8, s, "true")) true else if (std.mem.eql(u8, s, "false")) false else null,
        else => null,
    };
}

pub fn parseArgs(arena: std.mem.Allocator, args: []const u8) !std.json.Value {
    const root = std.json.parseFromSliceLeaky(std.json.Value, arena, args, .{}) catch return error.BadArgs;
    return root;
}

pub const Alias = struct {
    from: []const u8,
    to: []const u8,
};

/// Oppi/Pi argument aliases: move `from` to `to` when `to` is absent, then drop `from`.
pub fn alias(arena: std.mem.Allocator, v: std.json.Value, aliases: []const Alias) !std.json.Value {
    if (v != .object) return v;
    var out: std.json.ObjectMap = .{};
    var it = v.object.iterator();
    while (it.next()) |kv| {
        try out.put(arena, kv.key_ptr.*, kv.value_ptr.*);
    }
    for (aliases) |a| {
        if (out.get(a.from)) |val| {
            if (out.get(a.to) == null) try out.put(arena, a.to, val);
            _ = out.swapRemove(a.from);
        }
    }
    return .{ .object = out };
}

pub const Param = struct {
    name: []const u8,
    type_name: []const u8,
};

/// Oppi's requireArgs: missing required arguments fail with every parameter listed.
/// Returns null when all required arguments are present.
pub fn requireArgs(
    arena: std.mem.Allocator,
    tool: []const u8,
    v: std.json.Value,
    params: []const Param,
    required: []const []const u8,
) !?[]const u8 {
    if (v != .object) return null;
    var missing = std.array_list.Managed([]const u8).init(arena);
    for (required) |name| {
        if (v.object.get(name) == null) try missing.append(name);
    }
    if (missing.items.len == 0) return null;
    var unknown = std.array_list.Managed([]const u8).init(arena);
    var it = v.object.iterator();
    while (it.next()) |kv| {
        var known = false;
        for (params) |p| {
            if (std.mem.eql(u8, p.name, kv.key_ptr.*)) {
                known = true;
                break;
            }
        }
        if (!known) try unknown.append(kv.key_ptr.*);
    }
    var w = std.Io.Writer.Allocating.init(arena);
    defer w.deinit();
    const out = &w.writer;
    try out.print("{s}: missing required argument ", .{tool});
    for (missing.items, 0..) |m, i| {
        if (i > 0) try out.writeAll(", ");
        try out.print("\"{s}\"", .{m});
    }
    try out.writeByte('.');
    if (unknown.items.len > 0) {
        try out.writeAll(" Unknown argument ");
        for (unknown.items, 0..) |u, i| {
            if (i > 0) try out.writeAll(", ");
            try out.print("\"{s}\"", .{u});
        }
        try out.writeByte('.');
    }
    try out.print(" {s} takes: ", .{tool});
    for (params, 0..) |p, i| {
        if (i > 0) try out.writeAll(", ");
        var is_req = false;
        for (required) |r| {
            if (std.mem.eql(u8, r, p.name)) {
                is_req = true;
                break;
            }
        }
        try out.print("{s} ({s}, {s})", .{ p.name, p.type_name, if (is_req) "required" else "optional" });
    }
    try out.writeByte('.');
    return try w.toOwnedSlice();
}
