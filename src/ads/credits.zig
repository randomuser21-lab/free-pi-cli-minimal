const std = @import("std");

pub const CREDITS_PER_USD: f64 = 10_000;
pub const MICROS_PER_CREDIT: i64 = 100;

pub const SLOW_LANE_NOTICE =
    "You're out of free credits for today. You can keep working on our spare capacity while it lasts, or add credits at freepi.ai/buy to keep going at full speed.";
pub const SLOW_LANE_METER_LINE = "running on spare capacity";

/// USD (number) -> whole credits, display only.
pub fn usdToCredits(usd: f64) i64 {
    return @intFromFloat(@floor(usd * CREDITS_PER_USD + 0.5));
}

/// Format an integer with en-US thousands separators.
pub fn formatIntComma(alloc: std.mem.Allocator, value: i64) ![]u8 {
    const neg = value < 0;
    // Avoid overflow on minInt(i64): -(minInt + 1) + 1.
    const digits: u64 = if (neg)
        @as(u64, @intCast(-(value + 1))) + 1
    else
        @as(u64, @intCast(value));
    var buf: [32]u8 = undefined;
    const raw = std.fmt.bufPrint(&buf, "{d}", .{digits}) catch unreachable;
    var out = std.ArrayList(u8).empty;
    errdefer out.deinit(alloc);
    if (neg) try out.append(alloc, '-');
    for (raw, 0..) |c, i| {
        if (i != 0 and (raw.len - i) % 3 == 0) try out.append(alloc, ',');
        try out.append(alloc, c);
    }
    return out.toOwnedSlice(alloc);
}

// ---- Date helpers (UTC + America/New_York DST) ----------------------------

fn daysFromCivil(y_in: i64, m: i64, d: i64) i64 {
    const y = y_in - (if (m <= 2) @as(i64, 1) else 0);
    const era = @divFloor(y, 400);
    const yoe = y - era * 400;
    const doy = @divFloor(153 * (m + (if (m > 2) @as(i64, -3) else 9)) + 2, 5) + d - 1;
    const doe = yoe * 365 + @divFloor(yoe, 4) - @divFloor(yoe, 100) + doy;
    return era * 146097 + doe - 719468;
}

const Civil = struct { y: i64, m: i64, d: i64 };
fn civilFromDays(z_in: i64) Civil {
    const z = z_in + 719468;
    const era = @divFloor(z, 146097);
    const doe = z - era * 146097;
    const yoe = @divFloor(doe - @divFloor(doe, 1460) + @divFloor(doe, 36524) - @divFloor(doe, 146096), 365);
    const y = yoe + era * 400;
    const doy = doe - (365 * yoe + @divFloor(yoe, 4) - @divFloor(yoe, 100));
    const mp = @divFloor(5 * doy + 2, 153);
    const d = doy - @divFloor(153 * mp + 2, 5) + 1;
    const m = if (mp < 10) mp + 3 else mp - 9;
    return .{ .y = y + (if (m <= 2) @as(i64, 1) else 0), .m = m, .d = d };
}

/// Days since epoch for the nth Sunday (1-based) of a month.
fn nthSundayDays(y: i64, m: i64, nth: i64) i64 {
    const first = daysFromCivil(y, m, 1);
    // 1970-01-01 was Thursday (4). Sunday = 0.
    const dow = @mod(first + 4, 7);
    const offset = @mod(7 - dow, 7);
    return first + offset + (nth - 1) * 7;
}

fn nyOffsetSeconds(epoch_s: i64) i64 {
    const day = @divFloor(epoch_s, 86400);
    const c = civilFromDays(day);
    const start = nthSundayDays(c.y, 3, 2) * 86400 + 7 * 3600;
    const end = nthSundayDays(c.y, 11, 1) * 86400 + 6 * 3600;
    return if (epoch_s >= start and epoch_s < end) -4 * 3600 else -5 * 3600;
}

/// Parse an ISO-8601 date/date-time into UTC epoch seconds.
pub fn parseIso8601(iso: []const u8) ?i64 {
    if (iso.len < 10) return null;
    const y = std.fmt.parseInt(i64, iso[0..4], 10) catch return null;
    if (iso[4] != '-') return null;
    const mo = std.fmt.parseInt(i64, iso[5..7], 10) catch return null;
    if (iso[7] != '-') return null;
    const d = std.fmt.parseInt(i64, iso[8..10], 10) catch return null;
    const max_day: i64 = switch (mo) {
        1, 3, 5, 7, 8, 10, 12 => 31,
        4, 6, 9, 11 => 30,
        2 => if ((@mod(y, 4) == 0 and @mod(y, 100) != 0) or @mod(y, 400) == 0) 29 else 28,
        else => return null,
    };
    if (d < 1 or d > max_day) return null;
    var secs = daysFromCivil(y, mo, d) * 86400;
    var i: usize = 10;
    if (i < iso.len and (iso[i] == 'T' or iso[i] == 't' or iso[i] == ' ')) {
        i += 1;
        if (i + 8 > iso.len) return null;
        const hh = std.fmt.parseInt(i64, iso[i .. i + 2], 10) catch return null;
        const mm = std.fmt.parseInt(i64, iso[i + 3 .. i + 5], 10) catch return null;
        const ss = std.fmt.parseInt(i64, iso[i + 6 .. i + 8], 10) catch return null;
        secs += hh * 3600 + mm * 60 + ss;
        i += 8;
        if (i < iso.len and iso[i] == '.') {
            i += 1;
            while (i < iso.len and std.ascii.isDigit(iso[i])) i += 1;
        }
        if (i < iso.len and (iso[i] == 'Z' or iso[i] == 'z')) {
            i += 1;
        } else if (i < iso.len and (iso[i] == '+' or iso[i] == '-')) {
            const sign: i64 = if (iso[i] == '-') -1 else 1;
            i += 1;
            if (i + 5 > iso.len) return null;
            const oh = std.fmt.parseInt(i64, iso[i .. i + 2], 10) catch return null;
            const om = std.fmt.parseInt(i64, iso[i + 3 .. i + 5], 10) catch return null;
            secs -= sign * (oh * 3600 + om * 60);
        }
    }
    // Reject trailing garbage after an otherwise valid timestamp.
    const trimmed = std.mem.trim(u8, iso[i..], " \t\r\n");
    if (trimmed.len != 0) return null;
    return secs;
}

fn formatTimeOfDay(alloc: std.mem.Allocator, epoch_s: i64, offset_s: i64, suffix: []const u8) ![]u8 {
    const local = epoch_s + offset_s;
    const sod = @mod(local, 86400);
    const hour24 = @divFloor(sod, 3600);
    const minute = @divFloor(@mod(sod, 3600), 60);
    const ampm = if (hour24 < 12) "AM" else "PM";
    var hour12 = @mod(hour24, 12);
    if (hour12 == 0) hour12 = 12;
    return std.fmt.allocPrint(alloc, "{d}:{d:0>2} {s} {s}", .{ @as(u64, @intCast(hour12)), @as(u64, @intCast(minute)), ampm, suffix });
}

/// Refill time in ET ("8:00 PM ET"), DST-aware for America/New_York.
pub fn formatRefillEt(alloc: std.mem.Allocator, epoch_s: i64) ![]u8 {
    return formatTimeOfDay(alloc, epoch_s, nyOffsetSeconds(epoch_s), "ET");
}

fn pacificOffsetSeconds(epoch_s: i64) i64 {
    const day = @divFloor(epoch_s, 86400);
    const c = civilFromDays(day);
    const start = nthSundayDays(c.y, 3, 2) * 86400 + 10 * 3600;
    const end = nthSundayDays(c.y, 11, 1) * 86400 + 9 * 3600;
    return if (epoch_s >= start and epoch_s < end) -7 * 3600 else -8 * 3600;
}

/// UTC offset for the zones this standalone module understands. Unknown
/// zones fall back to UTC (no tzdb dependency in the ads module).
pub fn offsetForZone(epoch_s: i64, tz: ?[]const u8) i64 {
    const zone = tz orelse "UTC";
    if (std.mem.eql(u8, zone, "America/New_York")) return nyOffsetSeconds(epoch_s);
    if (std.mem.eql(u8, zone, "America/Los_Angeles")) return pacificOffsetSeconds(epoch_s);
    if (std.mem.eql(u8, zone, "UTC") or std.mem.eql(u8, zone, "GMT") or std.mem.eql(u8, zone, "Etc/UTC")) return 0;
    return 0;
}

/// "8:00 PM PDT"-style local refill time. Supports "America/New_York"
/// (with EDT/EST), "America/Los_Angeles", and UTC/GMT; unknown zones fall
/// back to UTC. Callers that know the host zone pass it explicitly.
pub fn formatRefillLocal(alloc: std.mem.Allocator, epoch_s: i64, time_zone: ?[]const u8) ![]u8 {
    const tz = time_zone orelse "UTC";
    if (std.mem.eql(u8, tz, "America/New_York")) {
        const off = nyOffsetSeconds(epoch_s);
        return formatTimeOfDay(alloc, epoch_s, off, if (off == -4 * 3600) "EDT" else "EST");
    }
    if (std.mem.eql(u8, tz, "America/Los_Angeles")) {
        const off = pacificOffsetSeconds(epoch_s);
        return formatTimeOfDay(alloc, epoch_s, off, if (off == -7 * 3600) "PDT" else "PST");
    }
    return formatTimeOfDay(alloc, epoch_s, 0, "UTC");
}

/// Next UTC calendar-day boundary after `now`.
pub fn nextUtcMidnight(now_s: i64) i64 {
    return (@divFloor(now_s, 86400) + 1) * 86400;
}

// ---- Visible allowance strings -------------------------------------------

pub fn formatVisibleAllowanceLine(
    alloc: std.mem.Allocator,
    remaining: i64,
    refill_at: ?i64,
    guest: bool,
    time_zone: ?[]const u8,
) ![]u8 {
    const left = try formatIntComma(alloc, remaining);
    if (guest) return std.fmt.allocPrint(alloc, "{s} credits left · sign in for a daily allowance", .{left});
    if (refill_at) |r| {
        const when = try formatRefillLocal(alloc, r, time_zone);
        return std.fmt.allocPrint(alloc, "{s} credits left today · resets {s}", .{ left, when });
    }
    return std.fmt.allocPrint(alloc, "{s} credits left today", .{left});
}

pub fn formatVisibleAllowanceStatus(
    alloc: std.mem.Allocator,
    remaining: i64,
    bonus_credits: ?i64,
    refill_at: ?i64,
    guest: bool,
    time_zone: ?[]const u8,
) ![]u8 {
    const left = try formatIntComma(alloc, remaining);
    const base = if (bonus_credits) |b| blk: {
        if (b > 0) {
            const bonus = try formatIntComma(alloc, b);
            break :blk try std.fmt.allocPrint(alloc, "{s} free credits, {s} Premium credits", .{ left, bonus });
        }
        break :blk try std.fmt.allocPrint(alloc, "{s} free credits", .{left});
    } else try std.fmt.allocPrint(alloc, "{s} free credits", .{left});
    if (guest) return base;
    if (refill_at) |r| {
        const when = try formatRefillLocal(alloc, r, time_zone);
        return std.fmt.allocPrint(alloc, "{s} · Free credits reset at {s}", .{ base, when });
    }
    return base;
}

pub fn formatLowAllowanceWarning(
    alloc: std.mem.Allocator,
    remaining: i64,
    refill_at: ?i64,
    guest: bool,
    suffix: []const u8,
    time_zone: ?[]const u8,
) ![]u8 {
    const left = try formatIntComma(alloc, remaining);
    if (guest) return std.fmt.allocPrint(alloc, "Low on credits: {s} left{s}", .{ left, suffix });
    if (refill_at) |r| {
        const when = try formatRefillLocal(alloc, r, time_zone);
        return std.fmt.allocPrint(alloc, "Low on credits: {s} left today · resets {s}{s}", .{ left, when, suffix });
    }
    return std.fmt.allocPrint(alloc, "Low on credits: {s} left today{s}", .{ left, suffix });
}

pub const LimitFields = struct {
    limit: []const u8,
    retry_after_seconds: ?i64 = null,
    clears_at: ?i64 = null,
    remaining_credits_today: i64 = 0,
    allowance_credits: ?i64 = null,
    lane: ?[]const u8 = null,
    hourly_ceiling: ?i64 = null,
};

pub const LimitNoticeOpts = struct {
    local_time: bool = false,
    time_zone: ?[]const u8 = null,
    copy_style: []const u8 = "control",
};

pub fn formatLimitNotice(alloc: std.mem.Allocator, fields: LimitFields, opts: LimitNoticeOpts) ![]u8 {
    const slow = fields.lane != null and std.mem.eql(u8, fields.lane.?, "slow") and
        std.mem.eql(u8, fields.limit, "hourly_ceiling") and fields.hourly_ceiling != null;

    var when_buf: ?[]u8 = null;
    if (fields.retry_after_seconds) |retry| {
        if (retry > 0) {
            const clears_date = fields.clears_at;
            const use_clock = opts.local_time and clears_date != null and retry >= 90 * 60;
            if (use_clock) {
                const c = clears_date.?;
                const off: i64 = offsetForZone(c, opts.time_zone);
                const local = c + off;
                const sod = @mod(local, 86400);
                const hour24 = @divFloor(sod, 3600);
                const minute = @divFloor(@mod(sod, 3600), 60);
                const ampm = if (hour24 < 12) "AM" else "PM";
                var hour12 = @mod(hour24, 12);
                if (hour12 == 0) hour12 = 12;
                when_buf = try std.fmt.allocPrint(alloc, "at {d}:{d:0>2} {s}", .{ @as(u64, @intCast(hour12)), @as(u64, @intCast(minute)), ampm });
            } else {
                const mins = @max(@as(i64, 1), @divFloor(retry + 59, 60));
                when_buf = try std.fmt.allocPrint(alloc, "in {d} min", .{mins});
            }
        }
    }

    const is_treatment = std.mem.eql(u8, opts.copy_style, "treatment");
    const is_refill_clock = std.mem.eql(u8, fields.limit, "daily_cap") or
        std.mem.eql(u8, fields.limit, "global_cap") or
        std.mem.eql(u8, fields.limit, "queue_wait");
    var resets_buf: []u8 = try alloc.dupe(u8, "");
    if (is_treatment and is_refill_clock) {
        if (fields.clears_at) |c| {
            const et = try formatRefillEt(alloc, c);
            resets_buf = try std.fmt.allocPrint(alloc, " Resets {s}.", .{et});
        }
    }

    if (slow) {
        return alloc.dupe(u8, "Our spare capacity is busy right now. Try again in a little while, or add credits at freepi.ai/buy to keep going at full speed.");
    }

    if (std.mem.eql(u8, fields.limit, "guest_allowance")) {
        if (fields.remaining_credits_today > 0) return alloc.dupe(u8, "Guest access is busy right now.");
        return alloc.dupe(u8, "Your guest trial is used up.");
    }

    const refill_or_buy = struct {
        fn call(a: std.mem.Allocator, lead: []const u8, when: ?[]const u8, resets: []const u8) ![]u8 {
            if (when) |w| {
                return std.fmt.allocPrint(a, "{s} Credits refill {s}, or add credits at freepi.ai/buy.{s}", .{ lead, w, resets });
            }
            return std.fmt.allocPrint(a, "{s} Add credits at freepi.ai/buy.{s}", .{ lead, resets });
        }
    }.call;

    if (std.mem.eql(u8, fields.limit, "daily_cap")) {
        return refill_or_buy(alloc, "You've used today's free credits.", when_buf, resets_buf);
    }
    if (std.mem.eql(u8, fields.limit, "rolling_cap")) {
        if (when_buf) |w| return std.fmt.allocPrint(alloc, "You've reached your usage limit for now. Back {s}.", .{w});
        return alloc.dupe(u8, "You've reached your usage limit for now.");
    }
    if (std.mem.eql(u8, fields.limit, "queue_wait")) {
        if (when_buf) |w| {
            return std.fmt.allocPrint(alloc, "Freepi is busy right now. Try again {s}, or add credits at freepi.ai/buy.{s}", .{ w, resets_buf });
        }
        return std.fmt.allocPrint(alloc, "Freepi is busy right now. Try again soon, or add credits at freepi.ai/buy.{s}", .{resets_buf});
    }
    if (std.mem.eql(u8, fields.limit, "global_cap")) {
        if (when_buf) |w| {
            return std.fmt.allocPrint(alloc, "Freepi has reached its shared daily limit; this isn't your limit. Back {s}.{s}", .{ w, resets_buf });
        }
        return std.fmt.allocPrint(alloc, "Freepi has reached its shared daily limit; this isn't your limit.{s}", .{resets_buf});
    }

    const label = if (std.mem.eql(u8, fields.limit, "hourly_ceiling"))
        "hourly limit"
    else if (std.mem.eql(u8, fields.limit, "concurrent"))
        "one request at a time"
    else if (std.mem.eql(u8, fields.limit, "concurrent_session"))
        "another session is active"
    else
        try std.mem.replaceOwned(u8, alloc, fields.limit, "_", " ");
    const left = try formatIntComma(alloc, fields.remaining_credits_today);
    if (when_buf) |w| {
        return std.fmt.allocPrint(alloc, "{s}, back {s}, {s} credits left today", .{ label, w, left });
    }
    return std.fmt.allocPrint(alloc, "{s}, {s} credits left today", .{ label, left });
}

// ---- Credit tiers ---------------------------------------------------------

fn formatMonthDay(alloc: std.mem.Allocator, epoch_s: i64, time_zone: ?[]const u8) ![]u8 {
    const off = offsetForZone(epoch_s, time_zone);
    const c = civilFromDays(@divFloor(epoch_s + off, 86400));
    const months = [_][]const u8{ "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec" };
    return std.fmt.allocPrint(alloc, "{s} {d}", .{ months[@intCast(c.m - 1)], c.d });
}

pub const TieredFooterInput = struct {
    remaining: i64,
    regular_wallet: ?i64 = null,
    premium: i64,
    expiring: ?i64 = null,
    expires_at: ?i64 = null,
    refill_at: ?i64 = null,
    time_zone: ?[]const u8 = null,
};

pub fn formatTieredFooter(alloc: std.mem.Allocator, input: TieredFooterInput) ![]u8 {
    const total = input.remaining + (input.regular_wallet orelse 0);
    const left = try formatIntComma(alloc, total);
    const left_part = if (input.refill_at) |r| blk: {
        const when = try formatRefillLocal(alloc, r, input.time_zone);
        break :blk try std.fmt.allocPrint(alloc, "{s} credits · resets {s}", .{ left, when });
    } else try std.fmt.allocPrint(alloc, "{s} credits", .{left});
    const prem_num = try formatIntComma(alloc, input.premium);
    var prem = try std.fmt.allocPrint(alloc, "{s} premium credits", .{prem_num});
    if (input.expiring) |exp| {
        if (exp > 0 and input.expires_at != null) {
            const when = try formatMonthDay(alloc, input.expires_at.?, input.time_zone);
            if (exp >= input.premium) {
                prem = try std.fmt.allocPrint(alloc, "{s} (expire {s})", .{ prem, when });
            } else {
                const exp_num = try formatIntComma(alloc, exp);
                prem = try std.fmt.allocPrint(alloc, "{s} ({s} expire {s})", .{ prem, exp_num, when });
            }
        }
    }
    return std.fmt.allocPrint(alloc, "{s}   {s}", .{ left_part, prem });
}

pub fn formatTieredModelStatus(alloc: std.mem.Allocator, remaining: i64, regular_wallet: ?i64, premium: i64, get_line: ?[]const u8) ![]u8 {
    const total = try formatIntComma(alloc, remaining + (regular_wallet orelse 0));
    const prem = try formatIntComma(alloc, premium);
    const head = try std.fmt.allocPrint(alloc, "{s} credits · {s} premium credits", .{ total, prem });
    if (get_line) |line| return std.fmt.allocPrint(alloc, "{s}\nGet premium credits: {s}", .{ head, line });
    return head;
}

fn etDateString(alloc: std.mem.Allocator, epoch_s: i64, tz: []const u8) ![]u8 {
    const off = offsetForZone(epoch_s, tz);
    const c = civilFromDays(@divFloor(epoch_s + off, 86400));
    return std.fmt.allocPrint(alloc, "{d:0>4}-{d:0>2}-{d:0>2}", .{ c.y, c.m, c.d });
}

/// "5,000 premium credits expire today at 8:00 PM ET" when expiring later today.
pub fn premiumExpiryWarning(
    alloc: std.mem.Allocator,
    expiring: i64,
    expires_at: i64,
    now: i64,
    time_zone: ?[]const u8,
) !?[]u8 {
    if (expiring <= 0) return null;
    if (!(expires_at > now)) return null;
    const tz = time_zone orelse "America/New_York";
    const a = try etDateString(alloc, expires_at, tz);
    const b = try etDateString(alloc, now, tz);
    if (!std.mem.eql(u8, a, b)) return null;
    const n = try formatIntComma(alloc, expiring);
    const et = try formatTimeOfDay(alloc, expires_at, offsetForZone(expires_at, tz), "ET");
    return try std.fmt.allocPrint(alloc, "{s} premium credits expire today at {s}", .{ n, et });
}

test "integer comma formatting" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try std.testing.expectEqualStrings("0", try formatIntComma(a, 0));
    try std.testing.expectEqualStrings("1,234", try formatIntComma(a, 1234));
    try std.testing.expectEqualStrings("12,400", try formatIntComma(a, 12400));
    try std.testing.expectEqualStrings("1,234,567", try formatIntComma(a, 1234567));
}

test "usdToCredits" {
    try std.testing.expectEqual(@as(i64, 50000), usdToCredits(5));
    try std.testing.expectEqual(@as(i64, 150000), usdToCredits(15.0));
    try std.testing.expectEqual(@as(i64, 10000), usdToCredits(1));
}

test "iso parsing and refill ET formatting" {
    const ts = parseIso8601("2026-11-03T00:00:00Z").?;
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try std.testing.expectEqualStrings("8:00 PM ET", try formatRefillEt(a, parseIso8601("2026-07-03T00:00:00Z").?));
    try std.testing.expectEqualStrings("7:00 PM ET", try formatRefillEt(a, ts));
    try std.testing.expectEqualStrings("8:00 PM EDT", try formatRefillLocal(a, parseIso8601("2026-07-01T00:00:00Z").?, "America/New_York"));
    try std.testing.expectEqualStrings("7:00 PM EST", try formatRefillLocal(a, parseIso8601("2026-01-15T00:00:00Z").?, "America/New_York"));
}

test "visible allowance lines" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const refill = parseIso8601("2026-11-03T00:00:00Z").?;
    try std.testing.expectEqualStrings(
        "12,400 credits left today · resets 12:00 AM UTC",
        try formatVisibleAllowanceLine(a, 12400, refill, false, null),
    );
    try std.testing.expectEqualStrings(
        "400 credits left · sign in for a daily allowance",
        try formatVisibleAllowanceLine(a, 400, null, true, null),
    );
    try std.testing.expectEqualStrings(
        "12,400 free credits, 2,000 Premium credits",
        try formatVisibleAllowanceStatus(a, 12400, 2000, null, false, null),
    );
}

test "limit notices match reference copy" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const clears = parseIso8601("2026-11-03T00:00:00Z").?;
    const daily = try formatLimitNotice(a, .{ .limit = "daily_cap", .retry_after_seconds = 45 * 60, .clears_at = clears, .remaining_credits_today = 0 }, .{});
    try std.testing.expectEqualStrings("You've used today's free credits. Credits refill in 45 min, or add credits at freepi.ai/buy.", daily);

    const slow = try formatLimitNotice(a, .{ .limit = "hourly_ceiling", .lane = "slow", .hourly_ceiling = 5, .remaining_credits_today = 0 }, .{});
    try std.testing.expect(std.mem.startsWith(u8, slow, "Our spare capacity is busy right now."));

    const guest_empty = try formatLimitNotice(a, .{ .limit = "guest_allowance", .remaining_credits_today = 0 }, .{});
    try std.testing.expectEqualStrings("Your guest trial is used up.", guest_empty);

    const hourly = try formatLimitNotice(a, .{ .limit = "hourly_ceiling", .retry_after_seconds = 180, .remaining_credits_today = 1200 }, .{});
    try std.testing.expectEqualStrings("hourly limit, back in 3 min, 1,200 credits left today", hourly);

    const treatment = try formatLimitNotice(a, .{ .limit = "daily_cap", .retry_after_seconds = 3600, .clears_at = clears, .remaining_credits_today = 0 }, .{ .copy_style = "treatment" });
    try std.testing.expect(std.mem.endsWith(u8, treatment, " Resets 7:00 PM ET."));
}

test "credit tiers and expiry warning" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const refill = parseIso8601("2026-11-16T00:00:00Z").?;
    const footer = try formatTieredFooter(a, .{
        .remaining = 12400,
        .premium = 8000,
        .expiring = 5000,
        .expires_at = parseIso8601("2026-11-16T20:00:00Z"),
        .refill_at = null,
    });
    try std.testing.expectEqualStrings("12,400 credits   8,000 premium credits (5,000 expire Nov 16)", footer);
    _ = refill;

    const now = parseIso8601("2026-11-16T12:00:00Z").?;
    const warn = try premiumExpiryWarning(a, 5000, parseIso8601("2026-11-16T23:00:00Z").?, now, null);
    try std.testing.expectEqualStrings("5,000 premium credits expire today at 6:00 PM ET", warn.?);
}

test "time zone offsets and unknown limit label" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const summer = parseIso8601("2026-07-01T00:00:00Z").?;
    try std.testing.expectEqualStrings("5:00 PM PDT", try formatRefillLocal(a, summer, "America/Los_Angeles"));
    try std.testing.expectEqualStrings("8:00 PM EDT", try formatRefillLocal(a, summer, "America/New_York"));
    const unknown = try formatLimitNotice(a, .{ .limit = "some_new_limit", .remaining_credits_today = 5 }, .{});
    try std.testing.expectEqualStrings("some new limit, 5 credits left today", unknown);
}


test "minInt comma formatting, invalid dates and Pacific local clock" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try std.testing.expectEqualStrings("-9,223,372,036,854,775,808", try formatIntComma(a, std.math.minInt(i64)));
    try std.testing.expect(parseIso8601("2026-02-31T00:00:00Z") == null);
    try std.testing.expect(parseIso8601("2026-11-03T00:00:00Z junk") == null);
    const clears = parseIso8601("2026-11-03T03:00:00Z").?;
    const notice = try formatLimitNotice(
        a,
        .{ .limit = "daily_cap", .retry_after_seconds = 5400, .clears_at = clears, .remaining_credits_today = 0 },
        .{ .local_time = true, .time_zone = "America/Los_Angeles" },
    );
    try std.testing.expect(std.mem.indexOf(u8, notice, "Credits refill at 7:00 PM") != null);
}
