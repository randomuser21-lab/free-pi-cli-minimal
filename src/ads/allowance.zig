//! Visible allowance counter snapshot (port of reference/allowance-counter.ts).
//! Display-only: numbers come from GET /me; no extra server call.

const std = @import("std");
const api = @import("api.zig");
const credits = @import("credits.zig");

pub const AllowanceSnapshot = struct {
    remaining: i64,
    allowance: i64,
    refill_at_epoch: ?i64 = null,
    lane: ?[]const u8 = null,
    guest: bool = false,
    visible: bool = false,
    premium: ?i64 = null,
    regular_wallet: ?i64 = null,
    get_line: ?[]const u8 = null,
};

fn validLane(raw: ?[]const u8) ?[]const u8 {
    const lane = raw orelse return null;
    if (std.mem.eql(u8, lane, "standard") or std.mem.eql(u8, lane, "fallback") or std.mem.eql(u8, lane, "wait")) return lane;
    return null;
}

pub fn snapshotFromMe(me: api.MeResponse) ?AllowanceSnapshot {
    const remaining = me.remaining_credits_today orelse return null;
    const allowance = me.allowance_credits orelse return null;
    const tiered = me.credit_tiers and me.premium_credits != null;
    return .{
        .remaining = remaining,
        .allowance = allowance,
        .refill_at_epoch = me.refill_at_epoch orelse (if (me.refill_at) |iso| credits.parseIso8601(iso) else null),
        .lane = validLane(me.lane),
        .guest = me.guest,
        .visible = me.visible_allowance,
        .premium = if (tiered) me.premium_credits else null,
        .regular_wallet = if (tiered) me.regular_wallet_credits else null,
        .get_line = if (tiered) me.premium_get_line else null,
    };
}

/// Module-level cache mirroring the TS singleton, but scoped so callers can
/// reset it per session.
pub const AllowanceCache = struct {
    cached: ?AllowanceSnapshot = null,

    pub fn reset(self: *AllowanceCache) void {
        self.cached = null;
    }

    /// Missing remaining/allowance fields leave the previous snapshot intact.
    pub fn update(self: *AllowanceCache, me: ?api.MeResponse) ?AllowanceSnapshot {
        const m = me orelse return self.cached;
        const next = snapshotFromMe(m) orelse return self.cached;
        self.cached = next;
        return self.cached;
    }
};

fn formatFallbackAllowanceLine(
    alloc: std.mem.Allocator,
    snapshot: AllowanceSnapshot,
    time_zone: ?[]const u8,
) ![]u8 {
    if (snapshot.refill_at_epoch) |r| {
        const when = try credits.formatRefillLocal(alloc, r, time_zone);
        return std.fmt.allocPrint(alloc, "0 credits left today · {s} · resets {s}", .{ credits.SLOW_LANE_METER_LINE, when });
    }
    return std.fmt.allocPrint(alloc, "0 credits left today · {s}", .{credits.SLOW_LANE_METER_LINE});
}

pub fn allowanceLine(
    alloc: std.mem.Allocator,
    snapshot: ?AllowanceSnapshot,
    time_zone: ?[]const u8,
) !?[]u8 {
    if (snapshot) |snap| {
        if (!snap.guest and snap.premium != null) {
            const total = snap.remaining + (snap.regular_wallet orelse 0);
            if (snap.lane != null and std.mem.eql(u8, snap.lane.?, "fallback") and total == 0) {
                const pn = try credits.formatIntComma(alloc, snap.premium.?);
                const head = try std.fmt.allocPrint(alloc, "0 credits · {s} · {s} premium credits", .{ credits.SLOW_LANE_METER_LINE, pn });
                if (snap.get_line) |line| {
                    return try std.fmt.allocPrint(alloc, "{s}\nGet premium credits: {s}", .{ head, line });
                }
                return head;
            }
            return try credits.formatTieredModelStatus(alloc, snap.remaining, snap.regular_wallet, snap.premium.?, snap.get_line);
        }
        if (!snap.visible) return null;
        if (snap.lane != null and std.mem.eql(u8, snap.lane.?, "fallback") and !snap.guest and snap.remaining == 0) {
            return try formatFallbackAllowanceLine(alloc, snap, time_zone);
        }
        return try credits.formatVisibleAllowanceLine(alloc, snap.remaining, snap.refill_at_epoch, snap.guest, time_zone);
    }
    return null;
}

test "allowance cache and lines" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();

    var cache = AllowanceCache{};
    const me = api.MeResponse{
        .remaining_credits_today = 400,
        .allowance_credits = 1000,
        .refill_at_epoch = credits.parseIso8601("2026-11-03T00:00:00Z"),
        .visible_allowance = true,
    };
    const snap = cache.update(me).?;
    try std.testing.expectEqual(@as(i64, 400), snap.remaining);
    try std.testing.expectEqualStrings(
        "400 credits left today · resets 12:00 AM UTC",
        (try allowanceLine(a, cache.cached, null)).?,
    );

    // Missing allowance fields leave the cached snapshot intact.
    const partial = api.MeResponse{ .credit_usd = 2 };
    try std.testing.expect(cache.update(partial) != null);
    cache.reset();
    try std.testing.expect(cache.update(partial) == null);

    const tiered = AllowanceSnapshot{
        .remaining = 0,
        .allowance = 100,
        .lane = "fallback",
        .premium = 5000,
        .get_line = "Earn or buy",
    };
    try std.testing.expectEqualStrings(
        "0 credits · running on spare capacity · 5,000 premium credits\nGet premium credits: Earn or buy",
        (try allowanceLine(a, tiered, null)).?,
    );
    const hidden = AllowanceSnapshot{ .remaining = 100, .allowance = 100, .visible = false };
    try std.testing.expect((try allowanceLine(a, hidden, null)) == null);
}
