const std = @import("std");
const api = @import("api.zig");
const style = @import("style.zig");
const credits = @import("credits.zig");
const errors = @import("errors.zig");
const width_mod = @import("width.zig");

pub const METER_WIDGET_ID = "freepi-meter";
pub const METER_STATUS_KEY = "freepi-credits";
pub const LOW_CREDIT_FRACTION = 0.1;
pub const CONFIRM_TURNS = 3;
const BUY_LINK_TEXT = "freepi.ai/buy";
const GOLD = "\x1b[1;38;5;220m";
const GOLD_OFF = "\x1b[22;39m";

pub fn creditAddedMessage(alloc: std.mem.Allocator, added_usd: f64) ![]u8 {
    const n = try credits.formatIntComma(alloc, credits.usdToCredits(added_usd));
    return std.fmt.allocPrint(alloc, "{s} credits added to your balance.", .{n});
}

fn buyMore(alloc: std.mem.Allocator, buy_url: ?[]const u8) ![]u8 {
    const raw = buy_url orelse return alloc.dupe(u8, "");
    if (raw.len == 0) return alloc.dupe(u8, "");
    const url = try style.sanitizeText(alloc, raw);
    if (url.len == 0) return alloc.dupe(u8, "");
    const linked = try style.osc8(alloc, BUY_LINK_TEXT, url, null);
    return std.fmt.allocPrint(alloc, " · Buy more: {s}", .{linked});
}

/// Footer line for an active earn reward, or null when nothing to show.
pub fn formatRewardStatus(
    alloc: std.mem.Allocator,
    reward: ?api.EarnReward,
    now_s: i64,
    columns: usize,
    no_color: bool,
) !?[]u8 {
    const r = reward orelse return null;
    if (r.model_name.len == 0) return null;
    const model = try style.sanitizeText(alloc, r.model_name);
    var tail: []u8 = undefined;
    if (r.tokens_about) |tokens| {
        const n = try credits.formatIntComma(alloc, tokens);
        tail = try std.fmt.allocPrint(alloc, "about {s} tokens left", .{n});
    } else if (r.ends_at) |ends| {
        const end_s = credits.parseIso8601(ends) orelse return null;
        const secs = end_s - now_s;
        if (!(secs > 0)) return null;
        const mins = @divFloor(secs + 59, 60);
        const n = try credits.formatIntComma(alloc, mins);
        tail = try std.fmt.allocPrint(alloc, "{s} min left", .{n});
    } else {
        tail = try std.fmt.allocPrint(alloc, "starts with your next {s} message", .{model});
    }
    const raw = try std.fmt.allocPrint(alloc, "★ REWARD MODE · {s} · {s}", .{ model, tail });
    const text = try width_mod.truncateToWidth(alloc, raw, @max(@as(usize, 1), columns), "…");
    if (no_color) return text;
    return try std.fmt.allocPrint(alloc, "{s}{s}{s}", .{ GOLD, text, GOLD_OFF });
}

fn statusForCredits(
    alloc: std.mem.Allocator,
    me: *const api.MeResponse,
    left: i64,
    bought_str: []const u8,
    refill: ?i64,
    time_zone: ?[]const u8,
) ![]u8 {
    const tiered = me.credit_tiers and me.premium_credits != null;
    if (tiered) {
        return credits.formatTieredFooter(alloc, .{
            .remaining = left,
            .regular_wallet = me.regular_wallet_credits,
            .premium = me.premium_credits.?,
            .expiring = me.premium_expiring_credits,
            .expires_at = me.premium_expires_at_epoch,
            .refill_at = refill,
            .time_zone = time_zone,
        });
    }
    if (me.visible_allowance) {
        return credits.formatVisibleAllowanceStatus(alloc, left, me.bonus_credits, refill, me.guest, time_zone);
    }
    const n = try credits.formatIntComma(alloc, left);
    const wait = if (me.lane != null and std.mem.eql(u8, me.lane.?, "wait")) " · waiting for capacity" else "";
    return std.fmt.allocPrint(alloc, "{s} free credits{s}{s}", .{ n, bought_str, wait });
}

pub const MeterOutput = struct {
    status: ?[]u8 = null,
    widget: ?[][]u8 = null,
    /// True when the caller must clear the footer status/widget (failed /me after an account switch).
    clear: bool = false,
};

pub const MeterState = struct {
    last_credit_usd: ?f64 = null,
    has_last_credit: bool = false,
    last_token_buf: [256]u8 = undefined,
    last_token_len: usize = 0,
    has_last_token: bool = false,
    confirm_added_usd: f64 = 0,
    confirm_turns_left: usize = 0,
    /// Optional IANA zone (or fixed offset) for refill/premium local-time strings.
    /// Null falls back to UTC because the standalone module carries no tzdb.
    time_zone: ?[]const u8 = null,

    pub fn reset(self: *MeterState) void {
        self.* = .{};
    }

    fn tokenMatches(self: *MeterState, token: ?[]const u8) bool {
        if (!self.has_last_token) return token == null;
        const t = token orelse return false;
        return std.mem.eql(u8, self.last_token_buf[0..self.last_token_len], t);
    }

    fn rememberToken(self: *MeterState, token: ?[]const u8) void {
        if (token) |t| {
            const n = @min(t.len, self.last_token_buf.len);
            @memcpy(self.last_token_buf[0..n], t[0..n]);
            self.last_token_len = n;
            self.has_last_token = true;
        } else {
            self.last_token_len = 0;
            self.has_last_token = false;
        }
    }

    /// Apply one /me response. `token` is the identity the response belongs to.
    pub fn apply(
        self: *MeterState,
        alloc: std.mem.Allocator,
        me: ?api.MeResponse,
        now_s: i64,
        columns: usize,
        no_color: bool,
        token: ?[]const u8,
        theme: style.Theme,
    ) !MeterOutput {
        const m = me orelse {
            // A failed /me keeps the previous UI only for the same account.
            // After a login switch the caller must clear status and widget so
            // the old balance/buy link is not shown.
            return .{ .clear = !self.tokenMatches(token) };
        };

        var out = MeterOutput{};
        const reward = try formatRewardStatus(alloc, m.earn_reward, now_s, columns, no_color);
        if (reward) |r| out.status = r;

        const credit = m.credit_usd;
        if (!self.tokenMatches(token)) {
            self.rememberToken(token);
            self.has_last_credit = false;
            self.last_credit_usd = null;
            self.confirm_turns_left = 0;
        }
        const added: f64 = if (credit != null and self.has_last_credit and self.last_credit_usd != null)
            credit.? - self.last_credit_usd.?
        else
            0;
        if (credit) |c| {
            self.last_credit_usd = c;
            self.has_last_credit = true;
        }
        if (added > 0) {
            self.confirm_added_usd = added;
            self.confirm_turns_left = CONFIRM_TURNS;
        }
        if (self.confirm_turns_left > 0) {
            self.confirm_turns_left -= 1;
            const msg = try creditAddedMessage(alloc, self.confirm_added_usd);
            const styled = try theme.fg(alloc, "accent", msg);
            const lines = try alloc.alloc([]u8, 1);
            lines[0] = styled;
            out.widget = lines;
            if (out.status == null and m.remaining_credits_today != null and m.allowance_credits != null) {
                const left = m.remaining_credits_today.?;
                const bought = if (m.bonus_credits) |b| blk: {
                    if (b > 0) {
                        const bn = try credits.formatIntComma(alloc, b);
                        break :blk try std.fmt.allocPrint(alloc, ", {s} Premium credits", .{bn});
                    }
                    break :blk "";
                } else "";
                const status = try statusForCredits(alloc, &m, left, bought, m.refill_at_epoch, self.time_zone);
                const muted = try theme.fg(alloc, "muted", status);
                out.status = muted;
            }
            return out;
        }
        self.confirm_turns_left = 0;

        const notice = if (m.notice) |raw| std.mem.trim(u8, try style.sanitizeText(alloc, raw), " \t") else "";
        if (notice.len > 0) {
            const styled = try theme.fg(alloc, "accent", notice);
            const lines = try alloc.alloc([]u8, 1);
            lines[0] = styled;
            out.widget = lines;
            return out;
        }

        if (m.lane != null and std.mem.eql(u8, m.lane.?, "fallback")) {
            const tiered = m.credit_tiers and m.premium_credits != null;
            const fallback_status = if (tiered) blk: {
                const pn = try credits.formatIntComma(alloc, m.premium_credits.?);
                break :blk try std.fmt.allocPrint(alloc, "0 credits · {s}   {s} premium credits", .{ credits.SLOW_LANE_METER_LINE, pn });
            } else try std.fmt.allocPrint(alloc, "0 credits · {s}", .{credits.SLOW_LANE_METER_LINE});
            if (reward == null) out.status = try theme.fg(alloc, "muted", fallback_status);
            const more = try buyMore(alloc, m.buy_url);
            const msg = try std.fmt.allocPrint(alloc, "{s}{s}", .{ credits.SLOW_LANE_NOTICE, more });
            const line = try style.renderWarningLine(alloc, msg, theme);
            const lines = try alloc.alloc([]u8, 1);
            lines[0] = line;
            out.widget = lines;
            return out;
        }

        if (m.remaining_credits_today != null and m.allowance_credits != null) {
            const left = m.remaining_credits_today.?;
            const allowance = m.allowance_credits.?;
            const bought = if (m.bonus_credits) |b| blk: {
                if (b > 0) {
                    const bn = try credits.formatIntComma(alloc, b);
                    break :blk try std.fmt.allocPrint(alloc, ", {s} Premium credits", .{bn});
                }
                break :blk "";
            } else "";
            const status = try statusForCredits(alloc, &m, left, bought, m.refill_at_epoch, self.time_zone);
            const muted = try theme.fg(alloc, "muted", status);
            out.status = muted;
            if (reward != null) out.status = reward;

            const low = left > 0 and @as(f64, @floatFromInt(left)) <= @as(f64, @floatFromInt(allowance)) * LOW_CREDIT_FRACTION;
            const more = try buyMore(alloc, m.buy_url);
            const warning = if (m.visible_allowance)
                try credits.formatLowAllowanceWarning(alloc, left, m.refill_at_epoch, m.guest, more, self.time_zone)
            else blk: {
                const n = try credits.formatIntComma(alloc, left);
                break :blk try std.fmt.allocPrint(alloc, "Low on credits: {s} left today{s}", .{ n, more });
            };
            const expiry = if (m.credit_tiers and m.premium_expiring_credits != null and m.premium_expires_at_epoch != null)
                try credits.premiumExpiryWarning(alloc, m.premium_expiring_credits.?, m.premium_expires_at_epoch.?, now_s, self.time_zone)
            else
                null;
            if (expiry) |e| {
                const line = try style.renderWarningLine(alloc, e, theme);
                const lines = try alloc.alloc([]u8, 1);
                lines[0] = line;
                out.widget = lines;
            } else if (low) {
                const line = try style.renderWarningLine(alloc, warning, theme);
                const lines = try alloc.alloc([]u8, 1);
                lines[0] = line;
                out.widget = lines;
            }
            return out;
        }

        const err_code = if (m.remaining_usd_today) |rem| errors.inferErrorFromRemainingBudget(rem) else null;
        if (err_code) |code| {
            if (errors.mapErrorCode(code)) |msg| {
                const line = try style.renderErrorLine(alloc, msg, theme);
                const lines = try alloc.alloc([]u8, 1);
                lines[0] = line;
                out.widget = lines;
            }
        }
        return out;
    }

    /// Convenience alias requested by the module API (same as apply).
    pub fn record(
        self: *MeterState,
        alloc: std.mem.Allocator,
        me: ?api.MeResponse,
        now_s: i64,
        columns: usize,
        no_color: bool,
        token: ?[]const u8,
        theme: style.Theme,
    ) !MeterOutput {
        return self.apply(alloc, me, now_s, columns, no_color, token, theme);
    }
};

test "creditAddedMessage uses rounded credits" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try std.testing.expectEqualStrings("1,500 credits added to your balance.", try creditAddedMessage(a, 0.15));
}

test "purchase confirmation ignores login switch but reports real increase" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var state = MeterState{};
    var me = api.MeResponse{ .remaining_usd_today = 1, .credit_usd = 0 };
    const o1 = try state.apply(a, me, 0, 80, true, "guest-jwt", style.plain_theme);
    try std.testing.expect(o1.widget == null);

    me.credit_usd = 150;
    const o2 = try state.apply(a, me, 0, 80, true, "github-jwt", style.plain_theme);
    try std.testing.expect(o2.widget == null);

    me.credit_usd = 300;
    const o3 = try state.apply(a, me, 0, 80, true, "github-jwt", style.plain_theme);
    try std.testing.expect(o3.widget != null);
    try std.testing.expect(std.mem.indexOf(u8, o3.widget.?[0], "credits added") != null);
}

test "reward status formats minutes, tokens and unstarted pass" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const now = credits.parseIso8601("2026-11-02T12:00:00Z").?;
    var r = api.EarnReward{
        .label = "x",
        .model_id = "m",
        .model_name = "Opus 5.5",
        .expires_at = "2026-11-03T12:00:00Z",
        .remaining_micros = "500000",
        .ends_at = "2026-11-02T12:42:00Z",
    };
    try std.testing.expectEqualStrings("★ REWARD MODE · Opus 5.5 · 42 min left", (try formatRewardStatus(a, r, now, 80, true)).?);
    r.tokens_about = 31000;
    try std.testing.expectEqualStrings("★ REWARD MODE · Opus 5.5 · about 31,000 tokens left", (try formatRewardStatus(a, r, now, 80, true)).?);
    r.tokens_about = null;
    r.ends_at = null;
    try std.testing.expectEqualStrings("★ REWARD MODE · Opus 5.5 · starts with your next Opus 5.5 message", (try formatRewardStatus(a, r, now, 80, true)).?);
    r.ends_at = "2026-11-02T11:59:00Z";
    try std.testing.expect((try formatRewardStatus(a, r, now, 80, true)) == null);
}

test "meter shows low-credit warning and fallback lane" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var state = MeterState{};
    var me = api.MeResponse{
        .remaining_usd_today = 1,
        .credit_usd = 0,
        .remaining_credits_today = 50,
        .allowance_credits = 1000,
        .refill_at_epoch = credits.parseIso8601("2026-11-03T00:00:00Z"),
        .buy_url = "https://freepi.ai/buy?tok=1",
        .lane = "standard",
    };
    const o = try state.apply(a, me, 0, 80, true, "t", style.plain_theme);
    try std.testing.expect(o.status != null);
    try std.testing.expect(o.widget != null);
    try std.testing.expect(std.mem.indexOf(u8, o.widget.?[0], "Low on credits: 50 left today") != null);

    var state2 = MeterState{};
    me.lane = "fallback";
    const o2 = try state2.apply(a, me, 0, 80, true, "t2", style.plain_theme);
    try std.testing.expect(std.mem.indexOf(u8, o2.widget.?[0], "spare capacity") != null);
    try std.testing.expect(std.mem.indexOf(u8, o2.status.?, "running on spare capacity") != null);
}

test "meter maps daily cap error and server notice" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var state = MeterState{};
    const me = api.MeResponse{ .remaining_usd_today = 0, .credit_usd = 0 };
    const o = try state.apply(a, me, 0, 80, true, "t", style.plain_theme);
    try std.testing.expect(o.widget != null);
    try std.testing.expect(std.mem.indexOf(u8, o.widget.?[0], "out of free credits today") != null);

    const notice_me = api.MeResponse{ .remaining_usd_today = 1, .credit_usd = 0, .notice = "Welcome back: 2,000 bonus credits added." };
    const o2 = try state.apply(a, notice_me, 0, 80, true, "t", style.plain_theme);
    try std.testing.expect(std.mem.indexOf(u8, o2.widget.?[0], "Welcome back") != null);
}

test "failed me signals clear only after an account switch" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var state = MeterState{};
    const failed_first = try state.apply(a, null, 0, 80, true, "tok-a", style.plain_theme);
    try std.testing.expect(failed_first.clear);

    const me = api.MeResponse{ .remaining_usd_today = 1, .credit_usd = 0 };
    _ = try state.apply(a, me, 0, 80, true, "tok-a", style.plain_theme);
    const same_token = try state.apply(a, null, 0, 80, true, "tok-a", style.plain_theme);
    try std.testing.expect(!same_token.clear);
    const switched = try state.apply(a, null, 0, 80, true, "tok-b", style.plain_theme);
    try std.testing.expect(switched.clear);
}

test "fallback lane keeps active reward status" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var state = MeterState{};
    const me = api.MeResponse{
        .remaining_usd_today = 0,
        .credit_usd = 0,
        .lane = "fallback",
        .earn_reward = .{
            .label = "x",
            .model_id = "m",
            .model_name = "Opus 5.5",
            .expires_at = "2026-11-03T12:00:00Z",
            .remaining_micros = "1",
        },
    };
    const o = try state.apply(a, me, credits.parseIso8601("2026-11-02T12:00:00Z").?, 80, true, "t", style.plain_theme);
    try std.testing.expect(std.mem.startsWith(u8, o.status.?, "\xe2\x98\x85 REWARD MODE"));
    try std.testing.expect(o.widget != null);
}

test "partial me without remaining_usd_today shows no daily-cap error" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var state = MeterState{};
    const me = api.MeResponse{ .credit_usd = 2.5 };
    const o = try state.apply(a, me, 0, 80, true, "t", style.plain_theme);
    try std.testing.expect(o.widget == null);
    try std.testing.expect(o.status == null);
}
