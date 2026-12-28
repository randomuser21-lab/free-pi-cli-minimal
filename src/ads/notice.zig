const std = @import("std");
const api = @import("api.zig");
const credits = @import("credits.zig");

// ---- Upgrade / restart notices --------------------------------------------

pub const UPGRADE_NOTICE_MARKER = ": freepi_notice";
pub const UPGRADE_NOTICE_TEXT = "Freepi is restarting — short delay. Your request will continue automatically.";
pub const UNREACHABLE_NOTICE = "Can't reach Freepi right now. It may be restarting, or your connection may be down. Retrying automatically.";
pub const RECONNECTED_NOTICE = "Reconnected to Freepi.";
pub const SLOW_HEADERS_MS = 16000;
pub const UPGRADE_NOTICE_DEDUPE_MS = 60_000;

pub fn slowServerHint(alloc: std.mem.Allocator, seconds: u32) ![]u8 {
    return std.fmt.allocPrint(alloc, "Still waiting for Freepi's first response ({d}s). Nothing has failed yet; your request is still running.", .{seconds});
}

fn isControlSpace(cp: u21) bool {
    return cp <= 0x1f or (cp >= 0x7f and cp <= 0x9f);
}

/// The header is untrusted text: strip control characters, cap length, and
/// add the retry sentence if the server omitted it.
pub fn switchNoticeText(alloc: std.mem.Allocator, raw: []const u8) ![]u8 {
    var cleaned = std.ArrayList(u8).empty;
    defer cleaned.deinit(alloc);
    var i: usize = 0;
    while (i < raw.len) {
        const len = std.unicode.utf8ByteSequenceLength(raw[i]) catch {
            try cleaned.append(alloc, ' ');
            i += 1;
            continue;
        };
        if (i + len > raw.len) {
            try cleaned.append(alloc, ' ');
            i += 1;
            continue;
        }
        const cp = std.unicode.utf8Decode(raw[i .. i + len]) catch {
            try cleaned.append(alloc, ' ');
            i += 1;
            continue;
        };
        if (isControlSpace(cp)) {
            try cleaned.append(alloc, ' ');
        } else {
            try cleaned.appendSlice(alloc, raw[i .. i + len]);
        }
        i += len;
    }
    var text = std.mem.trim(u8, cleaned.items, " ");
    // Cap to 200 UTF-16 code units, matching JS String.prototype.slice(0, 200).
    var units: usize = 0;
    var cut_end: usize = 0;
    while (cut_end < text.len) {
        const len = std.unicode.utf8ByteSequenceLength(text[cut_end]) catch 1;
        const safe_len = if (cut_end + len <= text.len) len else 1;
        const cp = std.unicode.utf8Decode(text[cut_end .. cut_end + safe_len]) catch 0xFFFD;
        const cu: usize = if (cp > 0xFFFF) 2 else 1;
        if (units + cu > 200) break;
        units += cu;
        cut_end += safe_len;
    }
    if (cut_end < text.len) text = std.mem.trim(u8, text[0..cut_end], " ");
    if (text.len == 0) return alloc.dupe(u8, "");
    // /again in a little while/i
    if (containsIgnoreCase(text, "again in a little while")) return alloc.dupe(u8, text);
    var from: []const u8 = "your model";
    if (std.mem.indexOf(u8, text, "capacity for ")) |idx| {
        const rest = text[idx + "capacity for ".len ..];
        if (std.mem.indexOf(u8, rest, ". Switched you to ")) |end| {
            from = rest[0..end];
        }
    }
    return std.fmt.allocPrint(alloc, "{s} Try {s} again in a little while.", .{ text, from });
}

fn containsIgnoreCase(haystack: []const u8, needle: []const u8) bool {
    if (needle.len == 0) return true;
    if (haystack.len < needle.len) return false;
    var i: usize = 0;
    while (i + needle.len <= haystack.len) : (i += 1) {
        if (std.ascii.eqlIgnoreCase(haystack[i .. i + needle.len], needle)) return true;
    }
    return false;
}

/// Switch/outage notice state. A different switch shows; a repeat does not; a
/// normal response resets. Methods return the message to notify, if any.
pub const NoticeState = struct {
    down: bool = false,
    last_switch_buf: [256]u8 = undefined,
    last_switch_len: usize = 0,
    last_switch_valid: bool = false,

    pub fn markDown(self: *NoticeState) void {
        self.down = true;
    }

    pub fn switched(self: *NoticeState, alloc: std.mem.Allocator, header: ?[]const u8) !?[]u8 {
        const text = if (header) |h| try switchNoticeText(alloc, h) else try alloc.dupe(u8, "");
        const prev = if (self.last_switch_valid) self.last_switch_buf[0..self.last_switch_len] else "";
        if (text.len > 0 and !std.mem.eql(u8, text, prev)) {
            if (self.down) {
                self.down = false;
                try self.storeLast(text);
                return try std.fmt.allocPrint(alloc, "{s} {s}", .{ RECONNECTED_NOTICE, text });
            }
            try self.storeLast(text);
            return text;
        }
        try self.storeLast(text);
        return null;
    }

    fn storeLast(self: *NoticeState, text: []const u8) !void {
        const n = @min(text.len, self.last_switch_buf.len);
        @memcpy(self.last_switch_buf[0..n], text[0..n]);
        self.last_switch_len = n;
        self.last_switch_valid = true;
    }

    pub fn recovered(self: *NoticeState, alloc: std.mem.Allocator) !?[]u8 {
        if (!self.down) return null;
        self.down = false;
        return try alloc.dupe(u8, RECONNECTED_NOTICE);
    }
};

pub const DedupeState = struct {
    const CAP = 8;
    const MAX_MSG = 256;
    const Entry = struct {
        buf: [MAX_MSG]u8 = undefined,
        len: usize = 0,
        at_ms: i64 = std.math.minInt(i64),
        valid: bool = false,
    };

    entries: [CAP]Entry = [_]Entry{.{}} ** CAP,

    pub fn shouldShow(self: *DedupeState, message: []const u8, now_ms: i64) bool {
        var oldest_idx: usize = 0;
        var oldest_at: i64 = std.math.maxInt(i64);
        const n = @min(message.len, MAX_MSG);
        for (&self.entries, 0..) |*e, idx| {
            if (!e.valid) {
                oldest_idx = idx;
                oldest_at = std.math.minInt(i64);
                break;
            }
            if (e.len == n and std.mem.eql(u8, e.buf[0..e.len], message[0..n])) {
                if (now_ms - e.at_ms < UPGRADE_NOTICE_DEDUPE_MS) return false;
                e.at_ms = now_ms;
                return true;
            }
            if (e.at_ms < oldest_at) {
                oldest_at = e.at_ms;
                oldest_idx = idx;
            }
        }
        const slot = &self.entries[oldest_idx];
        @memcpy(slot.buf[0..n], message[0..n]);
        slot.len = n;
        slot.at_ms = now_ms;
        slot.valid = true;
        return true;
    }
};

/// True when both URLs share origin and pathname (the completions endpoint).
pub fn isCompletionsCall(input_url: []const u8, completions_url: []const u8) bool {
    const got = splitUrl(input_url) orelse return false;
    const want = splitUrl(completions_url) orelse return false;
    if (!std.ascii.eqlIgnoreCase(got.scheme, want.scheme)) return false;
    if (!std.ascii.eqlIgnoreCase(got.host, want.host)) return false;
    if (effectivePort(got) != effectivePort(want)) return false;
    return std.mem.eql(u8, got.path, want.path);
}

const UrlParts = struct {
    scheme: []const u8,
    host: []const u8,
    port: ?[]const u8,
    path: []const u8,
};

fn effectivePort(p: UrlParts) u16 {
    if (p.port) |raw| {
        return std.fmt.parseInt(u16, raw, 10) catch 0;
    }
    if (std.ascii.eqlIgnoreCase(p.scheme, "https")) return 443;
    if (std.ascii.eqlIgnoreCase(p.scheme, "http")) return 80;
    return 0;
}

fn splitUrl(url: []const u8) ?UrlParts {
    const scheme_end = std.mem.indexOf(u8, url, "://") orelse return null;
    const after_scheme = scheme_end + 3;
    const authority_end = std.mem.indexOfAnyPos(u8, url, after_scheme, "/?#") orelse url.len;
    var authority = url[after_scheme..authority_end];
    if (std.mem.lastIndexOfScalar(u8, authority, '@')) |at| authority = authority[at + 1 ..];
    var host = authority;
    var port: ?[]const u8 = null;
    if (authority.len > 0 and authority[0] == '[') {
        // Bracketed IPv6 literal: [addr] or [addr]:port.
        if (std.mem.indexOfScalar(u8, authority, ']')) |close| {
            host = authority[0 .. close + 1];
            if (close + 1 < authority.len and authority[close + 1] == ':') {
                port = authority[close + 2 ..];
            }
        }
    } else if (std.mem.lastIndexOfScalar(u8, authority, ':')) |colon| {
        host = authority[0..colon];
        port = authority[colon + 1 ..];
    }
    const path_start = authority_end;
    const path_end = std.mem.indexOfAnyPos(u8, url, path_start, "?#") orelse url.len;
    return .{
        .scheme = url[0..scheme_end],
        .host = host,
        .port = port,
        .path = url[path_start..path_end],
    };
}

/// True for a proxy 502/503/504 that has no free-pi JSON error body.
pub fn isUnreachableResponse(status: u16, content_type: ?[]const u8) bool {
    if (status != 502 and status != 503 and status != 504) return false;
    const ct = content_type orelse return true;
    return !containsIgnoreCase(ct, "json");
}

/// Incremental SSE scanner for the server's `: freepi_notice` comment line.
/// A marker mid-line (model text) never triggers.
pub const UpgradeNoticeScanner = struct {
    matched: usize = 0,
    line_start: bool = true,
    seen: bool = false,

    /// Feed a chunk; returns true the first time the marker is seen.
    pub fn feed(self: *UpgradeNoticeScanner, chunk: []const u8) bool {
        if (self.seen) return true;
        const marker = UPGRADE_NOTICE_MARKER;
        for (chunk) |c| {
            if (self.matched == 0) {
                if (self.line_start and c == marker[0]) {
                    self.matched = 1;
                    self.line_start = false;
                } else {
                    self.line_start = (c == '\n');
                }
                continue;
            }
            if (c == marker[self.matched]) {
                self.matched += 1;
                if (self.matched == marker.len) {
                    self.seen = true;
                    return true;
                }
                self.line_start = false;
            } else {
                self.matched = 0;
                self.line_start = (c == '\n');
                if (c == marker[0] and self.line_start) {
                    self.matched = 1;
                    self.line_start = false;
                }
            }
        }
        return false;
    }
};

// ---- Refill card -----------------------------------------------------------

const LOW_ALLOWANCE_NUMERATOR: i64 = 1;
const LOW_ALLOWANCE_DENOMINATOR: i64 = 5;
pub const STATS_TIMEOUT_MS = 2000;

pub const RefillCardStats = struct {
    remaining_credits_today: i64,
    allowance_credits: i64,
    refill_at: ?[]const u8 = null,
    show_card: bool = false,
    credits_back: bool = false,
    guest: bool = false,
};

pub fn sessionCreditsUsed(start_remaining: f64, end_remaining: f64) i64 {
    if (!std.math.isFinite(start_remaining) or !std.math.isFinite(end_remaining)) return 0;
    const s: i64 = @intFromFloat(@floor(start_remaining + 0.5));
    const e: i64 = @intFromFloat(@floor(end_remaining + 0.5));
    return @max(@as(i64, 0), s - e);
}

pub fn allowanceIsLow(remaining: f64, allowance: f64) bool {
    if (!std.math.isFinite(remaining) or !std.math.isFinite(allowance) or allowance <= 0) return false;
    return remaining * @as(f64, @floatFromInt(LOW_ALLOWANCE_DENOMINATOR)) <= allowance * @as(f64, @floatFromInt(LOW_ALLOWANCE_NUMERATOR));
}

pub fn formatRefillCard(
    alloc: std.mem.Allocator,
    used: ?i64,
    allowance: i64,
    refill_at: i64,
    time_zone: ?[]const u8,
) ![]u8 {
    const refill = try credits.formatRefillLocal(alloc, refill_at, time_zone);
    const an = try credits.formatIntComma(alloc, allowance);
    const head = if (used) |u| blk: {
        const un = try credits.formatIntComma(alloc, u);
        break :blk try std.fmt.allocPrint(alloc, "You used {s} credits this session.\n", .{un});
    } else try alloc.dupe(u8, "");
    return std.fmt.allocPrint(alloc, "{s}{s} free credits refill at {s}.\nCome back tomorrow for a one-time bonus.", .{ head, an, refill });
}

fn refillAtFromIso(iso: ?[]const u8, now_s: i64) i64 {
    if (iso) |s| {
        if (credits.parseIso8601(s)) |parsed| return parsed;
    }
    return credits.nextUtcMidnight(now_s);
}

pub fn refillStatsFromMe(me: api.MeResponse) ?RefillCardStats {
    const remaining = me.remaining_credits_today orelse return null;
    const allowance = me.allowance_credits orelse return null;
    return .{
        .remaining_credits_today = remaining,
        .allowance_credits = allowance,
        .refill_at = me.refill_at,
        .show_card = if (me.return_bonus) |rb| rb.show_card else false,
        .credits_back = if (me.return_bonus) |rb| rb.credits_back else false,
        .guest = me.guest,
    };
}

pub const RefillCardSession = struct {
    show: bool = false,
    start_remaining: ?i64 = null,
    allowance: ?i64 = null,
    refill_at: ?[]const u8 = null,
    shown: bool = false,
};

pub fn sessionFromStats(stats: ?RefillCardStats) RefillCardSession {
    const s = stats orelse return .{};
    if (s.guest or !s.show_card) return .{};
    return .{
        .show = true,
        .start_remaining = s.remaining_credits_today,
        .allowance = s.allowance_credits,
        .refill_at = s.refill_at,
        .shown = false,
    };
}

pub fn formatCreditsBackNudge(
    alloc: std.mem.Allocator,
    stats: RefillCardStats,
    now_s: i64,
    time_zone: ?[]const u8,
) !?[]u8 {
    if (stats.guest or !stats.credits_back) return null;
    const refill = try credits.formatRefillLocal(alloc, refillAtFromIso(stats.refill_at, now_s), time_zone);
    const an = try credits.formatIntComma(alloc, stats.allowance_credits);
    return try std.fmt.allocPrint(alloc, "Your credits are back. {s} free credits refill at {s}.", .{ an, refill });
}

pub fn formatLowAllowanceCard(
    alloc: std.mem.Allocator,
    session: *const RefillCardSession,
    remaining: f64,
    now_s: i64,
    time_zone: ?[]const u8,
) !?[]u8 {
    if (!session.show or session.shown) return null;
    const allowance = session.allowance orelse return null;
    if (!allowanceIsLow(remaining, @floatFromInt(allowance))) return null;
    const used = if (session.start_remaining) |start| sessionCreditsUsed(@floatFromInt(start), remaining) else null;
    return try formatRefillCard(alloc, used, allowance, refillAtFromIso(session.refill_at, now_s), time_zone);
}

pub fn formatExitRefillCard(
    alloc: std.mem.Allocator,
    session: *const RefillCardSession,
    end: ?RefillCardStats,
    now_s: i64,
    time_zone: ?[]const u8,
) !?[]u8 {
    if (!session.show or session.shown) return null;
    const allowance = if (end) |e| e.allowance_credits else (session.allowance orelse return null);
    const used = if (session.start_remaining != null and end != null)
        sessionCreditsUsed(@floatFromInt(session.start_remaining.?), @floatFromInt(end.?.remaining_credits_today))
    else
        null;
    const refill_iso = if (end) |e| (e.refill_at orelse session.refill_at) else session.refill_at;
    return try formatRefillCard(alloc, used, allowance, refillAtFromIso(refill_iso, now_s), time_zone);
}

/// True when a refusal's allowance differs from the allowance the card quotes.
pub fn suppressCardOnAllowanceMismatch(session: *RefillCardSession, refusal_allowance: ?i64) bool {
    if (!session.show or refusal_allowance == null or refusal_allowance == session.allowance) return false;
    session.show = false;
    return true;
}

pub fn fetchRefillStats(
    alloc: std.mem.Allocator,
    http: *api.HttpClient,
    base_url: []const u8,
    jwt: []const u8,
) !?RefillCardStats {
    const url = try std.fmt.allocPrint(alloc, "{s}/me", .{base_url});
    const auth = try std.fmt.allocPrint(alloc, "Bearer {s}", .{jwt});
    const headers = [_]std.http.Header{.{ .name = "authorization", .value = auth }};
    const res = http.getWithTimeout(url, &headers, STATS_TIMEOUT_MS) catch return null;
    if (res.status < 200 or res.status >= 300) return null;
    const me = (parseMeForStats(alloc, res.body) catch return null) orelse return null;
    return me;
}

fn parseMeForStats(alloc: std.mem.Allocator, body: []const u8) !?RefillCardStats {
    const me = (try api.parseMe(alloc, body)) orelse return null;
    return refillStatsFromMe(me);
}

pub fn reportRefillCardShown(
    alloc: std.mem.Allocator,
    http: *api.HttpClient,
    base_url: []const u8,
    jwt: []const u8,
) void {
    const url = std.fmt.allocPrint(alloc, "{s}/telemetry/return-bonus", .{base_url}) catch return;
    const auth = std.fmt.allocPrint(alloc, "Bearer {s}", .{jwt}) catch return;
    const headers = [_]std.http.Header{
        .{ .name = "authorization", .value = auth },
        .{ .name = "content-type", .value = "application/json" },
    };
    _ = http.postWithTimeout(url, &headers, "{\"type\":\"card_shown\"}", STATS_TIMEOUT_MS) catch return;
}

test "switchNoticeText cleans controls, caps and appends retry copy" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try std.testing.expectEqualStrings(
        "Freepi switched capacity for Opus. Switched you to Sonnet. Try Opus again in a little while.",
        try switchNoticeText(a, "  Freepi switched capacity for Opus. Switched you to Sonnet. "),
    );
    try std.testing.expectEqualStrings(
        "Already says again in a little while.",
        try switchNoticeText(a, "Already says again in a little while."),
    );
    const capped = try switchNoticeText(a, "x" ** 300);
    try std.testing.expect(capped.len <= 250);
    try std.testing.expect(std.mem.endsWith(u8, capped, "again in a little while."));
}

test "notice state combines reconnect with pending outage" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var st = NoticeState{};
    st.markDown();
    const msg = (try st.switched(a, "Capacity for Mistral. Switched you to Llama.")).?;
    try std.testing.expect(std.mem.startsWith(u8, msg, RECONNECTED_NOTICE));
    try std.testing.expect(!st.down);
    try std.testing.expect((try st.switched(a, "Capacity for Mistral. Switched you to Llama.")) == null);
    st.markDown();
    try std.testing.expectEqualStrings(RECONNECTED_NOTICE, (try st.recovered(a)).?);
    try std.testing.expect((try st.recovered(a)) == null);
}

test "dedupe window suppresses repeats" {
    var d = DedupeState{};
    try std.testing.expect(d.shouldShow("hello", 1000));
    try std.testing.expect(!d.shouldShow("hello", 2000));
    try std.testing.expect(d.shouldShow("hello", 62_000));
    try std.testing.expect(d.shouldShow("other", 62_001));
}

test "completions URL comparison" {
    try std.testing.expect(isCompletionsCall("https://api.freepi.ai/v1/chat/completions?x=1", "https://api.freepi.ai/v1/chat/completions"));
    try std.testing.expect(!isCompletionsCall("https://evil.ai/v1/chat/completions", "https://api.freepi.ai/v1/chat/completions"));
    try std.testing.expect(!isCompletionsCall("https://api.freepi.ai/v1/models", "https://api.freepi.ai/v1/chat/completions"));
}

test "refill card maths and formatting" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try std.testing.expectEqual(@as(i64, 150), sessionCreditsUsed(1000.4, 850.4));
    try std.testing.expectEqual(@as(i64, 0), sessionCreditsUsed(100, 200));
    try std.testing.expect(allowanceIsLow(200, 1000));
    try std.testing.expect(!allowanceIsLow(201, 1000));
    try std.testing.expect(!allowanceIsLow(0, 0));

    const refill = credits.parseIso8601("2026-07-03T00:00:00Z").?;
    const card = try formatRefillCard(a, 150, 1000, refill, null);
    try std.testing.expectEqualStrings(
        "You used 150 credits this session.\n1,000 free credits refill at 12:00 AM UTC.\nCome back tomorrow for a one-time bonus.",
        card,
    );
}

test "refill session helpers and mismatch suppression" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const stats = RefillCardStats{
        .remaining_credits_today = 1000,
        .allowance_credits = 1000,
        .refill_at = "2026-07-03T00:00:00Z",
        .show_card = true,
        .credits_back = true,
    };
    var session = sessionFromStats(stats);
    try std.testing.expect(session.show);
    const now = credits.parseIso8601("2026-07-02T10:00:00Z").?;
    const low = (try formatLowAllowanceCard(a, &session, 200, now, null)).?;
    try std.testing.expect(std.mem.indexOf(u8, low, "You used 800 credits this session.") != null);
    const nudge = (try formatCreditsBackNudge(a, stats, now, null)).?;
    try std.testing.expect(std.mem.startsWith(u8, nudge, "Your credits are back. 1,000 free credits refill at"));
    try std.testing.expect(suppressCardOnAllowanceMismatch(&session, 500));
    try std.testing.expect(!session.show);
}

test "multi-message dedupe, URL ports and upgrade scanner" {
    var d = DedupeState{};
    try std.testing.expect(d.shouldShow("a", 1000));
    try std.testing.expect(d.shouldShow("b", 1000));
    try std.testing.expect(!d.shouldShow("a", 2000));
    try std.testing.expect(!d.shouldShow("b", 2000));
    try std.testing.expect(d.shouldShow("a", 62_000));

    try std.testing.expect(isCompletionsCall("https://api.freepi.ai:443/v1/chat/completions", "https://API.freepi.ai/v1/chat/completions"));
    try std.testing.expect(!isCompletionsCall("https://api.freepi.ai:444/v1/chat/completions", "https://api.freepi.ai/v1/chat/completions"));

    var scan = UpgradeNoticeScanner{};
    try std.testing.expect(!scan.feed("hello : freepi_notice model text"));
    try std.testing.expect(!scan.feed("\n: freepi_"));
    try std.testing.expect(scan.feed("notice deploy\n"));
    try std.testing.expect(isUnreachableResponse(503, "text/html"));
    try std.testing.expect(!isUnreachableResponse(503, "application/json"));
}


test "refill stats read return_bonus from MeResponse and ipv6 urls compare" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const me = api.MeResponse{
        .remaining_credits_today = 10,
        .allowance_credits = 100,
        .return_bonus = .{ .show_card = true, .credits_back = true },
    };
    const stats = refillStatsFromMe(me).?;
    try std.testing.expect(stats.show_card and stats.credits_back);
    try std.testing.expect(isCompletionsCall("https://[::1]:443/v1/chat/completions", "https://[::1]/v1/chat/completions"));
    try std.testing.expect(!isCompletionsCall("https://[::1]:444/v1/chat/completions", "https://[::1]/v1/chat/completions"));
    const cap = try switchNoticeText(a, "\u{1F600}" ** 120);
    try std.testing.expect(std.unicode.utf8ValidateSlice(cap));
    try std.testing.expect(std.mem.startsWith(u8, cap, "\u{1F600}"));
    try std.testing.expect(std.mem.endsWith(u8, cap, "again in a little while."));
}
