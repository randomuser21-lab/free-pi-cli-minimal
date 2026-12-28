const std = @import("std");
const builtin = @import("builtin");
const style = @import("style.zig");
const credits = @import("credits.zig");
const secret = @import("secret.zig");

pub const GRAVITY_CONTEXT_HEADER = "x-gravity-context";
pub const AD_TOKEN_HEADER = "x-freepi-ad-token";
pub const GRAVITY_CONTEXT_MAX_BYTES = 8192;
pub const AD_CONTEXT_HEADER = "x-ad-context";
pub const AD_CONTEXT_MAX_CHARS = 1000;
pub const AD_CONTEXT_OPT_OUT = "none";
pub const TURN_HEADER = "x-turn-id";
pub const REQUEST_TIMEOUT_MS = 6_500;
pub const IMP_TIMEOUT_MS = 3_000;

pub const AdSlot = enum {
    banner,
    @"inline",
    pub fn name(self: AdSlot) []const u8 {
        return switch (self) {
            .banner => "banner",
            .@"inline" => "inline",
        };
    }
};

pub const AdTrigger = enum {
    launch,
    user_message,
    turn_end,
    pub fn name(self: AdTrigger) []const u8 {
        return switch (self) {
            .launch => "launch",
            .user_message => "user_message",
            .turn_end => "turn_end",
        };
    }
};

pub const AdSource = enum { own, gravity };

pub const AdNextResponse = struct {
    ad_id: []const u8,
    click_token: []const u8,
    creative: style.AdCreative,
    click_url: []const u8,
    source: AdSource = .own,
    imp_url: ?[]const u8 = null,
};

pub const EarnReward = struct {
    label: []const u8 = "",
    model_id: []const u8 = "",
    model_name: []const u8 = "",
    ends_at: ?[]const u8 = null,
    expires_at: ?[]const u8 = null,
    remaining_micros: []const u8 = "0",
    tokens_about: ?i64 = null,
};

pub const ReturnBonus = struct {
    show_card: bool = false,
    credits_back: bool = false,
};

pub const MeResponse = struct {
    handle: []const u8 = "",
    consent_version: ?[]const u8 = null,
    /// Optional: old servers and partial fixtures may omit it. Missing must not
    /// be treated as 0 (which would falsely infer `daily_cap`).
    remaining_usd_today: ?f64 = null,
    credit_usd: ?f64 = null,
    notice: ?[]const u8 = null,
    buy_url: ?[]const u8 = null,
    allowance_credits: ?i64 = null,
    remaining_credits_today: ?i64 = null,
    refill_at: ?[]const u8 = null,
    refill_at_epoch: ?i64 = null,
    lane: ?[]const u8 = null,
    bonus_credits: ?i64 = null,
    premium_credits: ?i64 = null,
    premium_expiring_credits: ?i64 = null,
    premium_expires_at: ?[]const u8 = null,
    premium_expires_at_epoch: ?i64 = null,
    regular_wallet_credits: ?i64 = null,
    premium_get_line: ?[]const u8 = null,
    credit_tiers: bool = false,
    guest: bool = false,
    visible_allowance: bool = false,
    earn_reward: ?EarnReward = null,
    return_bonus: ?ReturnBonus = null,
};

fn getValue(v: std.json.Value, key: []const u8) ?std.json.Value {
    if (v != .object) return null;
    return v.object.get(key);
}

fn strField(v: std.json.Value, key: []const u8) ?[]const u8 {
    const x = getValue(v, key) orelse return null;
    return if (x == .string) x.string else null;
}

fn f64Field(v: std.json.Value, key: []const u8) ?f64 {
    const x = getValue(v, key) orelse return null;
    return switch (x) {
        .float => |f| f,
        .integer => |i| @floatFromInt(i),
        .number_string => |s| std.fmt.parseFloat(f64, s) catch null,
        else => null,
    };
}

fn i64Field(v: std.json.Value, key: []const u8) ?i64 {
    const x = getValue(v, key) orelse return null;
    return switch (x) {
        .integer => |i| i,
        .float => |f| @intFromFloat(f),
        .number_string => |s| std.fmt.parseInt(i64, s, 10) catch null,
        else => null,
    };
}

fn boolField(v: std.json.Value, key: []const u8) ?bool {
    const x = getValue(v, key) orelse return null;
    return if (x == .bool) x.bool else null;
}

fn dupeField(alloc: std.mem.Allocator, v: std.json.Value, key: []const u8) !?[]const u8 {
    const s = strField(v, key) orelse return null;
    return try alloc.dupe(u8, s);
}

/// Parse a 200 /ads/next body. Returns null on schema mismatch.
pub fn parseAdNext(alloc: std.mem.Allocator, body: []const u8) !?AdNextResponse {
    const parsed = std.json.parseFromSlice(std.json.Value, alloc, body, .{}) catch return null;
    defer parsed.deinit();
    const root = parsed.value;
    if (root != .object) return null;
    const ad_id = strField(root, "ad_id") orelse return null;
    const click_token = strField(root, "click_token") orelse return null;
    const click_url = strField(root, "click_url") orelse return null;
    const creative_val = getValue(root, "creative") orelse return null;
    if (creative_val != .object) return null;
    const headline = strField(creative_val, "headline") orelse return null;
    const cbody = strField(creative_val, "body") orelse return null;
    const cta = strField(creative_val, "cta") orelse return null;
    const accent = strField(creative_val, "accent") orelse return null;
    var source: AdSource = .own;
    if (strField(root, "source")) |s| {
        if (std.mem.eql(u8, s, "gravity")) {
            source = .gravity;
        } else if (!std.mem.eql(u8, s, "own")) {
            return null;
        }
    }
    const imp = try dupeField(alloc, root, "imp_url");
    return .{
        .ad_id = try alloc.dupe(u8, ad_id),
        .click_token = try alloc.dupe(u8, click_token),
        .creative = .{
            .headline = try alloc.dupe(u8, headline),
            .body = try alloc.dupe(u8, cbody),
            .cta = try alloc.dupe(u8, cta),
            .accent = try alloc.dupe(u8, accent),
        },
        .click_url = try alloc.dupe(u8, click_url),
        .source = source,
        .imp_url = imp,
    };
}

/// Parse a GET /me body permissively (every field optional, like the TS partial schema).
pub fn parseMe(alloc: std.mem.Allocator, body: []const u8) !?MeResponse {
    const parsed = std.json.parseFromSlice(std.json.Value, alloc, body, .{}) catch return null;
    defer parsed.deinit();
    const root = parsed.value;
    if (root != .object) return null;
    var me = MeResponse{};
    if (try dupeField(alloc, root, "handle")) |h| me.handle = h;
    me.consent_version = try dupeField(alloc, root, "consent_version");
    me.remaining_usd_today = f64Field(root, "remaining_usd_today");
    me.credit_usd = f64Field(root, "credit_usd");
    me.notice = try dupeField(alloc, root, "notice");
    me.buy_url = try dupeField(alloc, root, "buy_url");
    me.allowance_credits = i64Field(root, "allowance_credits");
    me.remaining_credits_today = i64Field(root, "remaining_credits_today");
    me.refill_at = try dupeField(alloc, root, "refill_at");
    if (me.refill_at) |iso| me.refill_at_epoch = credits.parseIso8601(iso);
    me.lane = try dupeField(alloc, root, "lane");
    me.bonus_credits = i64Field(root, "bonus_credits");
    me.premium_credits = i64Field(root, "premium_credits");
    me.premium_expiring_credits = i64Field(root, "premium_expiring_credits");
    me.premium_expires_at = try dupeField(alloc, root, "premium_expires_at");
    if (me.premium_expires_at) |iso| me.premium_expires_at_epoch = credits.parseIso8601(iso);
    me.regular_wallet_credits = i64Field(root, "regular_wallet_credits");
    me.premium_get_line = try dupeField(alloc, root, "premium_get_line");
    me.credit_tiers = boolField(root, "credit_tiers") orelse false;
    me.guest = boolField(root, "guest") orelse false;
    me.visible_allowance = boolField(root, "visible_allowance") orelse false;
    if (getValue(root, "return_bonus")) |rb| {
        if (rb == .object) {
            me.return_bonus = .{
                .show_card = boolField(rb, "show_card") orelse false,
                .credits_back = boolField(rb, "credits_back") orelse false,
            };
        } else if (rb != .null) {
            return null;
        }
    }
    if (getValue(root, "earn_reward")) |rv| {
        if (rv == .object) {
            var reward = EarnReward{};
            if (try dupeField(alloc, rv, "label")) |s| reward.label = s;
            if (try dupeField(alloc, rv, "model_id")) |s| reward.model_id = s;
            if (try dupeField(alloc, rv, "model_name")) |s| reward.model_name = s;
            reward.ends_at = try dupeField(alloc, rv, "ends_at");
            reward.expires_at = try dupeField(alloc, rv, "expires_at");
            if (try dupeField(alloc, rv, "remaining_micros")) |s| reward.remaining_micros = s;
            reward.tokens_about = i64Field(rv, "tokens_about");
            me.earn_reward = reward;
        } else if (rv != .null) {
            return null;
        }
    }
    return me;
}

/// Dependencies for one API request.
pub const Deps = struct {
    base_url: []const u8,
    token: []const u8,
    session_id: ?[]const u8 = null,
    client_version: ?[]const u8 = null,
    turn_id: ?[]const u8 = null,
    gravity_context: ?[]const u8 = null,
    client_timezone: ?[]const u8 = null,
    client_locale: ?[]const u8 = null,
};

fn osName() []const u8 {
    return switch (builtin.os.tag) {
        .linux => "linux",
        .macos => "darwin",
        .windows => "win32",
        else => @tagName(builtin.os.tag),
    };
}

fn archName() []const u8 {
    return switch (builtin.cpu.arch) {
        .aarch64 => "arm64",
        .x86_64 => "x64",
        else => @tagName(builtin.cpu.arch),
    };
}

/// Build the header list for GET /ads/next. Values are allocated in `alloc`.
pub fn buildAdNextHeaders(
    alloc: std.mem.Allocator,
    deps: Deps,
    trigger: ?AdTrigger,
    ad_context: ?[]const u8,
) ![]std.http.Header {
    var headers = std.ArrayList(std.http.Header).empty;
    errdefer headers.deinit(alloc);
    const auth = try std.fmt.allocPrint(alloc, "Bearer {s}", .{deps.token});
    try headers.append(alloc, .{ .name = "authorization", .value = auth });
    try headers.append(alloc, .{ .name = "content-type", .value = "application/json" });
    if (deps.session_id) |sid| try headers.append(alloc, .{ .name = "x-session-id", .value = sid });
    if (deps.turn_id) |tid| try headers.append(alloc, .{ .name = TURN_HEADER, .value = tid });
    if (deps.client_version) |cv| try headers.append(alloc, .{ .name = "x-client-version", .value = cv });
    try headers.append(alloc, .{ .name = "x-client-os", .value = osName() });
    try headers.append(alloc, .{ .name = "x-client-arch", .value = archName() });
    try headers.append(alloc, .{ .name = "x-ad-layout", .value = "2" });
    if (deps.client_timezone) |tz| try headers.append(alloc, .{ .name = "x-client-timezone", .value = tz });
    if (deps.client_locale) |loc| try headers.append(alloc, .{ .name = "x-client-locale", .value = loc });
    if (deps.gravity_context) |g| {
        if (g.len > 0 and g.len <= GRAVITY_CONTEXT_MAX_BYTES) {
            try headers.append(alloc, .{ .name = GRAVITY_CONTEXT_HEADER, .value = g });
        }
    }
    if (trigger) |t| try headers.append(alloc, .{ .name = "x-ad-trigger", .value = t.name() });
    if (ad_context) |ctx_value| try headers.append(alloc, .{ .name = AD_CONTEXT_HEADER, .value = ctx_value });
    return headers.toOwnedSlice(alloc);
}

/// Build headers for an authenticated JSON request (impression, /me, telemetry).
pub fn buildAuthedHeaders(
    alloc: std.mem.Allocator,
    deps: Deps,
    with_session: bool,
) ![]std.http.Header {
    var headers = std.ArrayList(std.http.Header).empty;
    errdefer headers.deinit(alloc);
    const auth = try std.fmt.allocPrint(alloc, "Bearer {s}", .{deps.token});
    try headers.append(alloc, .{ .name = "authorization", .value = auth });
    try headers.append(alloc, .{ .name = "content-type", .value = "application/json" });
    if (with_session) {
        if (deps.session_id) |sid| try headers.append(alloc, .{ .name = "x-session-id", .value = sid });
    }
    return headers.toOwnedSlice(alloc);
}

fn appendJsonString(out: *std.ArrayList(u8), alloc: std.mem.Allocator, s: []const u8) !void {
    try out.append(alloc, '"');
    for (s) |c| {
        switch (c) {
            '"' => try out.appendSlice(alloc, "\\\""),
            '\\' => try out.appendSlice(alloc, "\\\\"),
            '\n' => try out.appendSlice(alloc, "\\n"),
            '\r' => try out.appendSlice(alloc, "\\r"),
            '\t' => try out.appendSlice(alloc, "\\t"),
            else => {
                if (c < 0x20) {
                    const esc = try std.fmt.allocPrint(alloc, "\\u{x:0>4}", .{c});
                    try out.appendSlice(alloc, esc);
                } else {
                    try out.append(alloc, c);
                }
            },
        }
    }
    try out.append(alloc, '"');
}

fn codepointLenAt(text: []const u8, i: usize) usize {
    const len = std.unicode.utf8ByteSequenceLength(text[i]) catch return 1;
    if (i + len > text.len) return 1;
    _ = std.unicode.utf8Decode(text[i .. i + len]) catch return 1;
    return len;
}

/// Cap at AD_CONTEXT_MAX_CHARS Unicode codepoints without splitting UTF-8,
/// dropping a partial trailing word when the cap lands mid-word.
fn cutContextText(alloc: std.mem.Allocator, text: []const u8) ![]u8 {
    const trimmed = std.mem.trim(u8, text, " \t\r\n");
    if (trimmed.len == 0) return alloc.dupe(u8, "");
    var count: usize = 0;
    var end: usize = 0;
    while (end < trimmed.len and count < AD_CONTEXT_MAX_CHARS) {
        end += codepointLenAt(trimmed, end);
        count += 1;
    }
    if (end >= trimmed.len) return alloc.dupe(u8, trimmed);
    var s = trimmed[0..end];
    const next_len = codepointLenAt(trimmed, end);
    const next_cp = std.unicode.utf8Decode(trimmed[end .. end + next_len]) catch 0;
    if (!isWhitespaceCp(next_cp)) {
        if (std.mem.lastIndexOfAny(u8, s, " \t\r\n")) |idx| s = s[0..idx];
    }
    return alloc.dupe(u8, std.mem.trimEnd(u8, s, " \t\r\n"));
}

fn isWhitespaceCp(cp: u21) bool {
    return cp == ' ' or cp == '\t' or cp == '\r' or cp == '\n';
}

fn halfSlice(text: []const u8) []const u8 {
    var count: usize = 0;
    var i: usize = 0;
    while (i < text.len) : (count += 1) i += codepointLenAt(text, i);
    const target = count / 2;
    if (target == 0) return text[0..0];
    var used: usize = 0;
    i = 0;
    while (i < text.len and used < target) : (used += 1) i += codepointLenAt(text, i);
    return text[0..i];
}

pub const Redactor = struct {
    ctx: ?*anyopaque = null,
    func: *const fn (ctx: ?*anyopaque, alloc: std.mem.Allocator, text: []const u8) anyerror![]u8,
};

fn prepareContextText(alloc: std.mem.Allocator, text: []const u8, redactor: Redactor) !?[]u8 {
    if (std.mem.trim(u8, text, " \t\r\n").len == 0) return null;
    const redacted = try redactor.func(redactor.ctx, alloc, text);
    const cut = try cutContextText(alloc, redacted);
    if (cut.len == 0) return null;
    return cut;
}

fn redactDefault(_: ?*anyopaque, alloc: std.mem.Allocator, text: []const u8) anyerror![]u8 {
    return secret.redactSecrets(alloc, text);
}

/// Base64url JSON of the latest user/assistant pair, capped so headers stay small.
/// Secrets are always redacted before the 1000-character cap.
pub fn encodeAdContext(
    alloc: std.mem.Allocator,
    user_text: ?[]const u8,
    assistant_text: ?[]const u8,
    gravity_context_len: usize,
) !?[]u8 {
    return encodeAdContextWith(alloc, user_text, assistant_text, gravity_context_len, .{ .func = redactDefault });
}

/// Same as encodeAdContext, with an explicit redactor applied before the
/// 1000-character cap (matching the TS `deps.adContext.redact` contract).
pub fn encodeAdContextWith(
    alloc: std.mem.Allocator,
    user_text: ?[]const u8,
    assistant_text: ?[]const u8,
    gravity_context_len: usize,
    redactor: Redactor,
) !?[]u8 {
    const user_owned: ?[]u8 = if (user_text) |u| try prepareContextText(alloc, u, redactor) else null;
    const assistant_owned: ?[]u8 = if (assistant_text) |a| try prepareContextText(alloc, a, redactor) else null;
    var user: ?[]const u8 = if (user_owned) |u| u else null;
    var assistant: ?[]const u8 = if (assistant_owned) |a| a else null;
    if (user == null and assistant == null) return null;

    // Bun rejects headers over 16 KB: leave 2.5 KB for everything else and
    // cap this header at 4 KB, then halve texts until the encoded payload fits.
    const weight: isize = @intCast(@min(gravity_context_len, 1 << 20));
    const budget: isize = 16 * 1024 - 2500 - weight;
    const limit_i: isize = @min(@as(isize, 4096), budget);
    if (limit_i < 600) return null;
    const limit: usize = @intCast(limit_i);

    const enc = std.base64.url_safe_no_pad.Encoder;
    while (true) {
        var out = std.ArrayList(u8).empty;
        defer out.deinit(alloc);
        try out.append(alloc, '{');
        var first = true;
        if (user) |u| {
            if (u.len > 0) {
                first = false;
                try out.appendSlice(alloc, "\"user\":");
                try appendJsonString(&out, alloc, u);
            }
        }
        if (assistant) |a| {
            if (a.len > 0) {
                if (!first) try out.append(alloc, ',');
                first = false;
                try out.appendSlice(alloc, "\"assistant\":");
                try appendJsonString(&out, alloc, a);
            }
        }
        if (first) return null;
        try out.append(alloc, '}');

        const size = enc.calcSize(out.items.len);
        const buf = try alloc.alloc(u8, size);
        _ = enc.encode(buf, out.items);
        if (buf.len <= limit) return buf;

        var changed = false;
        if (user) |u| {
            const h = halfSlice(u);
            if (h.len < u.len) {
                user = if (h.len > 0) h else null;
                changed = true;
            }
        }
        if (assistant) |a| {
            const h = halfSlice(a);
            if (h.len < a.len) {
                assistant = if (h.len > 0) h else null;
                changed = true;
            }
        }
        if (!changed) return null;
    }
}

pub const Response = struct {
    status: u16,
    body: []u8,
};

pub const HttpError = anyerror;

/// Minimal std.http client wrapper. No redirects are followed so the account JWT
/// is never forwarded to another host.
pub const HttpClient = struct {
    alloc: std.mem.Allocator,
    io: std.Io,
    timeout_ms: u32 = REQUEST_TIMEOUT_MS,

    pub fn init(alloc: std.mem.Allocator, io: std.Io) HttpClient {
        return .{ .alloc = alloc, .io = io };
    }

    const RequestArgs = struct {
        alloc: std.mem.Allocator,
        io: std.Io,
        method: std.http.Method,
        url: []const u8,
        headers: []const std.http.Header,
        payload: ?[]const u8,
        timeout_ms: u32,
    };

    fn sleepTimer(io: std.Io, timeout_ms: u32) void {
        const duration = std.Io.Duration.fromMilliseconds(@intCast(timeout_ms));
        std.Io.sleep(io, duration, .awake) catch {};
    }

    fn runRequest(args: RequestArgs) anyerror!Response {
        const uri = try std.Uri.parse(args.url);
        const protocol = std.http.Client.Protocol.fromUri(uri) orelse return error.UnsupportedUriScheme;
        var client: std.http.Client = .{ .allocator = args.alloc, .io = args.io };
        defer client.deinit();

        var host_buf: [std.Io.net.HostName.max_len]u8 = undefined;
        const host_name = try uri.getHost(&host_buf);
        const port = uri.port orelse (if (protocol == .tls) @as(u16, 443) else @as(u16, 80));
        const timeout: std.Io.Timeout = if (args.timeout_ms == 0)
            .none
        else
            .{ .duration = .{ .raw = std.Io.Duration.fromMilliseconds(@intCast(args.timeout_ms)), .clock = .awake } };
        const connection = try client.connectTcpOptions(.{
            .host = host_name,
            .port = port,
            .protocol = protocol,
            .timeout = timeout,
        });
        var req = try client.request(args.method, uri, .{
            .redirect_behavior = .not_allowed,
            .keep_alive = false,
            .extra_headers = args.headers,
            .connection = connection,
        });
        defer req.deinit();

        if (args.payload) |p| {
            req.transfer_encoding = .{ .content_length = p.len };
            var body = try req.sendBodyUnflushed(&.{});
            try body.writer.writeAll(p);
            try body.end();
            try req.connection.?.flush();
        } else {
            try req.sendBodiless();
        }

        var aw = std.Io.Writer.Allocating.init(args.alloc);
        defer aw.deinit();
        var response = try req.receiveHead(&.{});
        const decompress_buffer: []u8 = switch (response.head.content_encoding) {
            .identity => &.{},
            .zstd => try args.alloc.alloc(u8, std.compress.zstd.default_window_len),
            .deflate, .gzip => try args.alloc.alloc(u8, std.compress.flate.max_window_len),
            .compress => return error.UnsupportedCompressionMethod,
        };
        defer if (decompress_buffer.len > 0) args.alloc.free(decompress_buffer);
        var transfer_buffer: [64]u8 = undefined;
        var decompress: std.http.Decompress = undefined;
        const reader = response.readerDecompressing(&transfer_buffer, &decompress, decompress_buffer);
        _ = try reader.streamRemaining(&aw.writer);
        return .{
            .status = @intFromEnum(response.head.status),
            .body = try aw.toOwnedSlice(),
        };
    }

    /// One-shot request. `timeout_ms` (when non-zero) bounds the whole request
    /// — connect, send, headers and body — not just the TCP connect. Redirects
    /// are never followed so the account JWT cannot leak to another host.
    pub fn requestWithTimeout(
        self: *HttpClient,
        method: std.http.Method,
        url: []const u8,
        headers: []const std.http.Header,
        payload: ?[]const u8,
        timeout_ms: u32,
    ) !Response {
        const args = RequestArgs{
            .alloc = self.alloc,
            .io = self.io,
            .method = method,
            .url = url,
            .headers = headers,
            .payload = payload,
            .timeout_ms = timeout_ms,
        };
        if (timeout_ms == 0) return runRequest(args);

        const Outcome = union(enum) {
            response: anyerror!Response,
            timeout: void,
        };
        var storage: [2]Outcome = undefined;
        var sel = std.Io.Select(Outcome).init(self.io, &storage);
        // Le minuteur aussi en concurrent : avec 1 cœur, un `async` exécute
        // le sleep avant même de lancer la requête.
        sel.concurrent(.timeout, sleepTimer, .{ self.io, timeout_ms }) catch {
            sel.cancelDiscard();
            return runRequest(args);
        };
        sel.concurrent(.response, runRequest, .{args}) catch {
            // No concurrency provider: fall back to the connect-timeout only path.
            sel.cancelDiscard();
            return runRequest(args);
        };
        const winner = try sel.await();
        switch (winner) {
            .response => |res| {
                sel.cancelDiscard();
                return res;
            },
            .timeout => {
                while (sel.cancel()) |late| {
                    switch (late) {
                        .response => |r| {
                            if (r) |resp| self.alloc.free(resp.body) else |_| {}
                        },
                        .timeout => {},
                    }
                }
                return error.RequestTimeout;
            },
        }
    }

    pub fn request(
        self: *HttpClient,
        method: std.http.Method,
        url: []const u8,
        headers: []const std.http.Header,
        payload: ?[]const u8,
    ) !Response {
        return self.requestWithTimeout(method, url, headers, payload, self.timeout_ms);
    }

    pub fn get(self: *HttpClient, url: []const u8, headers: []const std.http.Header) !Response {
        return self.request(.GET, url, headers, null);
    }

    pub fn getWithTimeout(self: *HttpClient, url: []const u8, headers: []const std.http.Header, timeout_ms: u32) !Response {
        return self.requestWithTimeout(.GET, url, headers, null, timeout_ms);
    }

    pub fn post(self: *HttpClient, url: []const u8, headers: []const std.http.Header, payload: []const u8) !Response {
        return self.request(.POST, url, headers, payload);
    }

    pub fn postWithTimeout(self: *HttpClient, url: []const u8, headers: []const std.http.Header, payload: []const u8, timeout_ms: u32) !Response {
        return self.requestWithTimeout(.POST, url, headers, payload, timeout_ms);
    }
};

/// GET /ads/next?slot=<slot>. 204 and any failure resolve to null.
pub fn fetchAdNext(
    alloc: std.mem.Allocator,
    http: *HttpClient,
    deps: Deps,
    slot: AdSlot,
    trigger: ?AdTrigger,
    ad_context: ?[]const u8,
) !?AdNextResponse {
    const url = try std.fmt.allocPrint(alloc, "{s}/ads/next?slot={s}", .{ deps.base_url, slot.name() });
    const headers = buildAdNextHeaders(alloc, deps, trigger, ad_context) catch return null;
    const res = http.get(url, headers) catch return null;
    if (res.status == 204 or res.status < 200 or res.status >= 300) return null;
    return parseAdNext(alloc, res.body) catch null;
}

/// POST /ads/impression (best effort).
pub fn postImpression(
    alloc: std.mem.Allocator,
    http: *HttpClient,
    deps: Deps,
    ad_id: []const u8,
    click_token: []const u8,
    imp_fired: bool,
) void {
    const url = std.fmt.allocPrint(alloc, "{s}/ads/impression", .{deps.base_url}) catch return;
    const headers = buildAuthedHeaders(alloc, deps, true) catch return;
    var body_list = std.ArrayList(u8).empty;
    body_list.appendSlice(alloc, "{\"ad_id\":") catch return;
    appendJsonString(&body_list, alloc, ad_id) catch return;
    body_list.appendSlice(alloc, ",\"click_token\":") catch return;
    appendJsonString(&body_list, alloc, click_token) catch return;
    if (imp_fired) body_list.appendSlice(alloc, ",\"imp_fired\":true") catch return;
    body_list.append(alloc, '}') catch return;
    const body = body_list.toOwnedSlice(alloc) catch return;
    _ = http.post(url, headers, body) catch return;
}

/// GET /me (any failure resolves to null).
pub fn fetchMe(
    alloc: std.mem.Allocator,
    http: *HttpClient,
    deps: Deps,
) !?MeResponse {
    const url = try std.fmt.allocPrint(alloc, "{s}/me", .{deps.base_url});
    const headers = buildAuthedHeaders(alloc, deps, false) catch return null;
    const res = http.get(url, headers) catch return null;
    if (res.status < 200 or res.status >= 300) return null;
    return parseMe(alloc, res.body) catch null;
}

test {
    std.testing.refAllDecls(@This());
}

test "parseAdNext parses gravity ad" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const body =
        \\{"ad_id":"ad-1","click_token":"tok-1","click_url":"https://api.freepi.ai/c/tok-1",
        \\"creative":{"headline":"Try it","body":"The best","cta":"Learn more","accent":"#ff00ff"},
        \\"source":"gravity","imp_url":"https://x.trygravity.ai/pixel"}
    ;
    const ad = (try parseAdNext(a, body)).?;
    try std.testing.expectEqualStrings("ad-1", ad.ad_id);
    try std.testing.expectEqualStrings("Try it", ad.creative.headline);
    try std.testing.expectEqual(AdSource.gravity, ad.source);
    try std.testing.expectEqualStrings("https://x.trygravity.ai/pixel", ad.imp_url.?);
}

test "parseAdNext rejects malformed bodies" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try std.testing.expect((try parseAdNext(a, "{}")) == null);
    try std.testing.expect((try parseAdNext(a, "not json")) == null);
}

test "parseMe permissive fields" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const body =
        \\{"handle":"alice","remaining_usd_today":0.5,"credit_usd":2.5,
        \\"remaining_credits_today":900,"allowance_credits":1000,
        \\"refill_at":"2026-11-03T00:00:00Z","guest":true,"visible_allowance":true}
    ;
    const me = (try parseMe(a, body)).?;
    try std.testing.expectEqualStrings("alice", me.handle);
    try std.testing.expectEqual(@as(f64, 2.5), me.credit_usd.?);
    try std.testing.expectEqual(@as(i64, 900), me.remaining_credits_today.?);
    try std.testing.expect(me.guest);
    try std.testing.expect(me.visible_allowance);
    try std.testing.expect(me.refill_at_epoch != null);
}

test "ad next headers include identity and layout" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const deps = Deps{
        .base_url = "https://api.test",
        .token = "jwt",
        .session_id = "s1",
        .client_version = "1.2.3",
        .turn_id = "turn-1",
        .gravity_context = "gctx",
    };
    const headers = try buildAdNextHeaders(a, deps, .user_message, "none");
    var has_auth = false;
    var has_layout = false;
    var has_trigger = false;
    var has_ctx = false;
    for (headers) |h| {
        if (std.mem.eql(u8, h.name, "authorization")) {
            has_auth = std.mem.eql(u8, h.value, "Bearer jwt");
        } else if (std.mem.eql(u8, h.name, "x-ad-layout")) {
            has_layout = std.mem.eql(u8, h.value, "2");
        } else if (std.mem.eql(u8, h.name, "x-ad-trigger")) {
            has_trigger = std.mem.eql(u8, h.value, "user_message");
        } else if (std.mem.eql(u8, h.name, AD_CONTEXT_HEADER)) {
            has_ctx = std.mem.eql(u8, h.value, "none");
        }
    }
    try std.testing.expect(has_auth and has_layout and has_trigger and has_ctx);
}

test "encodeAdContext base64url JSON" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const encoded = (try encodeAdContext(a, "hello", "world", 0)).?;
    const dec_size = std.base64.url_safe_no_pad.Decoder.calcSizeForSlice(encoded) catch unreachable;
    const decoded = try a.alloc(u8, dec_size);
    std.base64.url_safe_no_pad.Decoder.decode(decoded, encoded) catch unreachable;
    try std.testing.expectEqualStrings("{\"user\":\"hello\",\"assistant\":\"world\"}", decoded);
    try std.testing.expect((try encodeAdContext(a, null, null, 0)) == null);
}

test "encodeAdContext cuts at codepoints and redacts" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const Redact = struct {
        fn run(_: ?*anyopaque, alloc: std.mem.Allocator, text: []const u8) ![]u8 {
            return std.mem.replaceOwned(u8, alloc, text, "SECRET", "[redacted]");
        }
    };
    const redactor = Redactor{ .func = Redact.run };
    const long = "x" ** 1500 ++ "界界界";
    const enc = (try encodeAdContextWith(a, long, "ok", 0, redactor)).?;
    const dec_size = std.base64.url_safe_no_pad.Decoder.calcSizeForSlice(enc) catch unreachable;
    const dec = try a.alloc(u8, dec_size);
    std.base64.url_safe_no_pad.Decoder.decode(dec, enc) catch unreachable;
    try std.testing.expect(std.mem.indexOf(u8, dec, "\"user\":\"") != null);
    try std.testing.expect(std.unicode.utf8ValidateSlice(dec));
    const secret_enc = (try encodeAdContextWith(a, "my SECRET token", null, 0, redactor)).?;
    const ssize = std.base64.url_safe_no_pad.Decoder.calcSizeForSlice(secret_enc) catch unreachable;
    const sdec = try a.alloc(u8, ssize);
    std.base64.url_safe_no_pad.Decoder.decode(sdec, secret_enc) catch unreachable;
    try std.testing.expect(std.mem.indexOf(u8, sdec, "SECRET") == null);
    try std.testing.expect(std.mem.indexOf(u8, sdec, "[redacted]") != null);
}


test "parseMe keeps missing remaining_usd_today unset and reads return_bonus" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const me = (try parseMe(a, "{\"credit_usd\":2,\"return_bonus\":{\"show_card\":true,\"credits_back\":true}}")).?;
    try std.testing.expect(me.remaining_usd_today == null);
    try std.testing.expect(me.return_bonus.?.show_card);
    try std.testing.expect(me.return_bonus.?.credits_back);
    const me2 = (try parseMe(a, "{\"remaining_usd_today\":0}")).?;
    try std.testing.expectEqual(@as(f64, 0), me2.remaining_usd_today.?);
}

test "parseAdNext rejects unknown source" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const body =
        \\{"ad_id":"ad-1","click_token":"tok","click_url":"https://x/c",
        \\"creative":{"headline":"h","body":"b","cta":"c","accent":"#fff"},"source":"other"}
    ;
    try std.testing.expect((try parseAdNext(a, body)) == null);
}
