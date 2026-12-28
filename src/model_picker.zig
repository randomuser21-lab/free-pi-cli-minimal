// model_picker.zig — classement/affichage des modèles (port de free-pi-cli/src/model-picker.ts).
const std = @import("std");
const cfg = @import("config.zig");

pub const Entry = struct {
    id: []const u8,
    display_name: ?[]const u8 = null,
    access: cfg.Access = .unknown,
    usage_x: ?[]const u8 = null,
    healthy: ?bool = null,
};

pub fn rankOf(e: Entry) u8 {
    return switch (e.access) {
        .free_unlimited => 0,
        .free => 1,
        .premium_only => 2,
        .unknown => 3,
    };
}

/// ordre: groupe (free_unlimited, free, premium_only, autre), puis défaut, puis nom.
pub fn lessThan(_: void, a: Entry, b: Entry, default_id: []const u8) bool {
    const ra = rankOf(a);
    const rb = rankOf(b);
    if (ra != rb) return ra < rb;
    const ad = std.mem.eql(u8, a.id, default_id);
    const bd = std.mem.eql(u8, b.id, default_id);
    if (ad != bd) return ad;
    const an = a.display_name orelse a.id;
    const bn = b.display_name orelse b.id;
    return std.mem.order(u8, an, bn) == .lt;
}

pub fn badge(e: Entry) []const u8 {
    return switch (e.access) {
        .free_unlimited => "Free Unlimited",
        .free => "Free Daily Allowance",
        .premium_only => "Credit-only",
        .unknown => "",
    };
}

pub fn usageSentence(alloc: std.mem.Allocator, e: Entry) !?[]u8 {
    if (e.access == .free_unlimited) return try alloc.dupe(u8, "Free; keeps working on spare capacity after your daily credits run out");
    const ux = e.usage_x orelse {
        if (e.access == .premium_only) return try alloc.dupe(u8, "Requires purchases or bonus credits (not covered by free daily allowance)");
        return null;
    };
    const f = std.fmt.parseFloat(f64, ux) catch {
        if (std.mem.startsWith(u8, ux, "<")) {
            return try std.fmt.allocPrint(alloc, "Uses {s}x the credits, so your credits last longer", .{ux});
        }
        return null;
    };
    if (f >= 0.95 and f <= 1.05) return try alloc.dupe(u8, "Uses the standard amount of credits");
    if (f < 1) return try std.fmt.allocPrint(alloc, "Uses {s}x the credits, so your credits last longer", .{ux});
    return try std.fmt.allocPrint(alloc, "Uses {s}x the credits, so it costs more", .{ux});
}

pub fn formatRow(alloc: std.mem.Allocator, e: Entry, selected: bool, current: bool) ![]u8 {
    var w = std.Io.Writer.Allocating.init(alloc);
    defer w.deinit();
    const out = &w.writer;
    try out.writeAll(if (selected) "→ " else "  ");
    try out.writeAll(if (current) "✓ " else "  ");
    if (e.access == .free_unlimited) try out.writeAll("🔥 ");
    try out.writeAll(e.display_name orelse e.id);
    const b = badge(e);
    if (b.len > 0) {
        try out.print("  [{s}]", .{b});
        if (e.access != .free_unlimited) {
            if (e.usage_x) |u| try out.print("  ~{s}x", .{u});
        }
    }
    return try w.toOwnedSlice();
}

pub fn formatDetail(alloc: std.mem.Allocator, e: Entry) !?[]u8 {
    const sentence = try usageSentence(alloc, e);
    if (sentence == null) return null;
    const base = e.display_name orelse e.id;
    return try std.fmt.allocPrint(alloc, "  Model Name: {s} · {s}", .{ base, sentence.? });
}

test "order puts free_unlimited first then default" {
    const t = std.testing;
    var entries = [_]Entry{
        .{ .id = "premium/x", .access = .premium_only },
        .{ .id = "free/y", .access = .free },
        .{ .id = "unl/z", .access = .free_unlimited },
        .{ .id = "unl/a", .access = .free_unlimited },
    };
    const def: []const u8 = "unl/a";
    std.mem.sort(Entry, &entries, def, struct {
        fn cmp(ctx: []const u8, a: Entry, b: Entry) bool {
            return lessThan({}, a, b, ctx);
        }
    }.cmp);
    try t.expectEqualStrings("unl/a", entries[0].id);
    try t.expectEqualStrings("unl/z", entries[1].id);
    try t.expectEqualStrings("free/y", entries[2].id);
    try t.expectEqualStrings("premium/x", entries[3].id);
}

test "usage sentence" {
    const t = std.testing;
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const s1 = (try usageSentence(a, .{ .id = "x", .usage_x = "0.2" })).?;
    try t.expect(std.mem.indexOf(u8, s1, "0.2x") != null);
    const s2 = (try usageSentence(a, .{ .id = "x", .usage_x = "1" })).?;
    try t.expect(std.mem.indexOf(u8, s2, "standard") != null);
}
