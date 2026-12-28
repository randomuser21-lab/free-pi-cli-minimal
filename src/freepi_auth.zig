// freepi_auth.zig — auth FreePi (device flow GitHub, consentement, guest, /me, logout).
const std = @import("std");
const util = @import("util.zig");
const httpc = @import("httpc.zig");
const browser = @import("browser.zig");

pub const DEFAULT_BASE_URL = "https://api.freepi.ai";
pub const CONSENT_VERSION = "5";

pub const CONSENT_TEXT =
    \\Freepi is free. In exchange, we show you ads (delivered with our partner Gravity, which receives ad interaction data) and may train on your data.
    \\If you want to use Freepi, you accept that. If you don't, don't use it.
    \\You must be at least 13 in the US, 16 in the EEA/UK, or 18 elsewhere.
    \\Terms: https://freepi.ai/terms   Privacy: https://freepi.ai/privacy
;

pub const NON_INTERACTIVE_CONSENT_TEXT =
    "Freepi first-run consent needs an interactive terminal (stdin is not a TTY). " ++
    "Run `free-pi-cli` in a terminal once to review and accept; " ++
    "after that, non-interactive runs work.";

pub const CONSENT_PROMPT = "Accept? [y/N] ";

pub const Credentials = struct {
    token: []const u8,
    issuer: ?[]const u8 = null,
};

pub const Me = struct {
    handle: ?[]const u8 = null,
    consent_version: ?[]const u8 = null,
    guest: bool = false,
    remaining_credits_today: ?i64 = null,
    allowance_credits: ?i64 = null,
    raw: []const u8 = "",
};

pub const Device = struct {
    session_id: []const u8,
    user_code: []const u8,
    verification_uri: []const u8,
    verification_uri_complete: ?[]const u8 = null,
    interval: u32 = 5,
    expires_in: u32 = 900,
    poll_secret: ?[]const u8 = null,
};

pub const Guest = struct {
    token: []const u8,
    allowance_usd: []const u8 = "",
    remaining_usd: []const u8 = "",
    claim_code: ?[]const u8 = null,
};

pub const AuthError = error{
    Network,
    UnexpectedReply,
    LoginDenied,
    DeviceCodeExpired,
    LoginTimeout,
    ConsentRequired,
    Unauthorized,
    UpgradeRequired,
    GuestUnavailable,
    RegionUnavailable,
    NotSignedIn,
};

pub fn baseUrl(alloc: std.mem.Allocator) []const u8 {
    const raw = util.getEnv("FREEPI_BASE_URL") orelse DEFAULT_BASE_URL;
    const trimmed = std.mem.trimEnd(u8, raw, "/");
    return alloc.dupe(u8, trimmed) catch DEFAULT_BASE_URL;
}

pub fn agentDir(alloc: std.mem.Allocator) ![]u8 {
    if (util.getEnv("FREEPI_AGENT_DIR")) |d| {
        if (d.len > 0) return alloc.dupe(u8, d);
    }
    const home = util.getEnv("HOME") orelse return error.NoHome;
    return std.fmt.allocPrint(alloc, "{s}/.free-pi/agent", .{home});
}

pub fn credentialsPath(alloc: std.mem.Allocator) ![]u8 {
    const dir = try agentDir(alloc);
    return std.fmt.allocPrint(alloc, "{s}/credentials.json", .{dir});
}

pub fn normalizeOrigin(alloc: std.mem.Allocator, url: []const u8) ?[]u8 {
    const scheme_end = std.mem.indexOf(u8, url, "://") orelse return null;
    const scheme = url[0..scheme_end];
    if (!std.ascii.eqlIgnoreCase(scheme, "https") and !std.ascii.eqlIgnoreCase(scheme, "http")) return null;
    const rest = url[scheme_end + 3 ..];
    const host_end = std.mem.indexOfAny(u8, rest, "/?#") orelse rest.len;
    if (host_end == 0) return null;
    return alloc.dupe(u8, url[0 .. scheme_end + 3 + host_end]) catch null;
}

pub fn loadCredentials(alloc: std.mem.Allocator) !?Credentials {
    const path = try credentialsPath(alloc);
    const content = std.Io.Dir.cwd().readFileAlloc(util.io, path, alloc, .limited(256 * 1024)) catch return null;
    const parsed = std.json.parseFromSlice(std.json.Value, alloc, content, .{}) catch return null;
    if (parsed.value != .object) return null;
    const tok_val = parsed.value.object.get("token") orelse return null;
    if (tok_val != .string or tok_val.string.len == 0) return null;
    var issuer: ?[]const u8 = null;
    if (parsed.value.object.get("issuer")) |iv| {
        if (iv == .string) issuer = normalizeOrigin(alloc, iv.string);
    }
    return .{ .token = tok_val.string, .issuer = issuer };
}

pub fn loadJwt(alloc: std.mem.Allocator) !?[]u8 {
    const c = try loadCredentials(alloc);
    return if (c) |cr| try alloc.dupe(u8, cr.token) else null;
}

pub fn saveJwt(alloc: std.mem.Allocator, token: []const u8, issuer: ?[]const u8) !void {
    const dir = try agentDir(alloc);
    std.Io.Dir.cwd().createDirPath(util.io, dir) catch |err| util.debugCatch("freepi_auth.mkdir", err);
    const path = try credentialsPath(alloc);
    const tok_json = try util.jsonString(alloc, token);
    var body: []u8 = undefined;
    if (issuer) |raw| {
        const origin = normalizeOrigin(alloc, raw) orelse raw;
        const org_json = try util.jsonString(alloc, origin);
        body = try std.fmt.allocPrint(alloc, "{{\"token\":{s},\"issuer\":{s}}}", .{ tok_json, org_json });
    } else {
        body = try std.fmt.allocPrint(alloc, "{{\"token\":{s}}}", .{tok_json});
    }
    // Écriture atomique en 0600 (même si le fichier existait déjà en 0644).
    const tmp = try std.fmt.allocPrint(alloc, "{s}.tmp", .{path});
    defer alloc.free(tmp);
    errdefer std.Io.Dir.cwd().deleteFile(util.io, tmp) catch {};
    {
        var f = try std.Io.Dir.cwd().createFile(util.io, tmp, .{ .truncate = true, .permissions = @enumFromInt(0o600) });
        defer f.close(util.io);
        f.setPermissions(util.io, @enumFromInt(0o600)) catch {};
        try f.writeStreamingAll(util.io, body);
    }
    try std.Io.Dir.rename(std.Io.Dir.cwd(), tmp, std.Io.Dir.cwd(), path, util.io);
    if (std.Io.Dir.cwd().openFile(util.io, path, .{ .mode = .read_write })) |f| {
        defer f.close(util.io);
        f.setPermissions(util.io, @enumFromInt(0o600)) catch {};
    } else |_| {}
}

pub fn clearCredentials(alloc: std.mem.Allocator) !bool {
    const path = try credentialsPath(alloc);
    std.Io.Dir.cwd().deleteFile(util.io, path) catch |e| switch (e) {
        error.FileNotFound => return false,
        else => return e,
    };
    return true;
}

pub fn consentPath(alloc: std.mem.Allocator) ![]u8 {
    const dir = try agentDir(alloc);
    return std.fmt.allocPrint(alloc, "{s}/consent.json", .{dir});
}

pub fn hasConsentReceipt(alloc: std.mem.Allocator) bool {
    const path = consentPath(alloc) catch return false;
    const content = std.Io.Dir.cwd().readFileAlloc(util.io, path, alloc, .limited(16 * 1024)) catch return false;
    const parsed = std.json.parseFromSlice(std.json.Value, alloc, content, .{}) catch return false;
    if (parsed.value != .object) return false;
    const v = parsed.value.object.get("version") orelse return false;
    return v == .string and std.mem.eql(u8, v.string, CONSENT_VERSION);
}

pub fn saveConsentReceipt(alloc: std.mem.Allocator) !void {
    const dir = try agentDir(alloc);
    std.Io.Dir.cwd().createDirPath(util.io, dir) catch |err| util.debugCatch("freepi_auth.consent.mkdir", err);
    const path = try consentPath(alloc);
    var f = try std.Io.Dir.cwd().createFile(util.io, path, .{ .truncate = true, .permissions = @enumFromInt(0o600) });
    defer f.close(util.io);
    try f.writeStreamingAll(util.io, "{\"version\":\"" ++ CONSENT_VERSION ++ "\"}");
}

pub fn parseConsentAnswer(answer: []const u8) bool {
    const t = std.mem.trim(u8, answer, " \t\r\n");
    if (t.len == 0) return false;
    if (t[0] != 'y' and t[0] != 'Y') return false;
    const rest = t[1..];
    return rest.len == 0 or std.ascii.eqlIgnoreCase(rest, "es");
}

fn readLine(buf: []u8) []const u8 {
    var n: usize = 0;
    while (n < buf.len) {
        var ch: [1]u8 = undefined;
        const k = std.posix.read(std.posix.STDIN_FILENO, &ch) catch break;
        if (k == 0) break;
        if (ch[0] == '\n') break;
        buf[n] = ch[0];
        n += 1;
    }
    return std.mem.trim(u8, buf[0..n], " \t\r");
}

pub fn promptConsent(alloc: std.mem.Allocator) bool {
    _ = alloc;
    if (!util.stdinIsTty()) {
        std.debug.print("{s}\n", .{NON_INTERACTIVE_CONSENT_TEXT});
        return false;
    }
    std.debug.print("\n{s}\n{s}", .{ CONSENT_TEXT, CONSENT_PROMPT });
    var buf: [32]u8 = undefined;
    const line = readLine(&buf);
    return parseConsentAnswer(line);
}

// ---- HTTP ----

const Resp = struct { status: u16, body: []u8 };

fn doReq(alloc: std.mem.Allocator, method: std.http.Method, url: []const u8, auth: ?[]const u8, body: []const u8) !Resp {
    var headers = std.array_list.Managed(httpc.Header).init(alloc);
    if (auth) |tok| {
        try headers.append(.{ .name = "authorization", .value = try std.fmt.allocPrint(alloc, "Bearer {s}", .{tok}) });
    }
    var st = httpc.Stream.initWith(alloc, url, headers.items, body, method) catch return AuthError.Network;
    defer st.deinit();
    const status = st.status();
    // 204/304/1xx n'ont pas de corps: ne pas bloquer en lecture.
    if (status == 204 or status == 304 or (status >= 100 and status < 200)) {
        return .{ .status = status, .body = try alloc.dupe(u8, "") };
    }
    var aw = std.Io.Writer.Allocating.init(alloc);
    errdefer aw.deinit();
    var tmp: [4096]u8 = undefined;
    while (true) {
        const n = st.reader.readSliceShort(&tmp) catch break;
        if (n == 0) break;
        try aw.writer.writeAll(tmp[0..n]);
    }
    return .{ .status = status, .body = try aw.toOwnedSlice() };
}

fn jsonStr(alloc: std.mem.Allocator, s: []const u8) ![]u8 {
    return util.jsonString(alloc, s);
}

fn deviceReport(alloc: std.mem.Allocator) ![]u8 {
    var aw = std.Io.Writer.Allocating.init(alloc);
    defer aw.deinit();
    var first = true;
    if (util.getEnv("TZ")) |tz| {
        if (tz.len > 0 and tz[0] != ':') {
            try aw.writer.print("\"timezone\":{s}", .{try jsonStr(alloc, tz)});
            first = false;
        }
    }
    if (util.getEnv("LANG")) |lang| {
        const l = if (std.mem.indexOfScalar(u8, lang, '.')) |d| lang[0..d] else lang;
        if (l.len > 0) {
            if (!first) try aw.writer.writeByte(',');
            try aw.writer.print("\"locale\":{s}", .{try jsonStr(alloc, l)});
        }
    }
    return aw.toOwnedSlice();
}

fn failureText(alloc: std.mem.Allocator, status: u16, body: []const u8) ![]u8 {
    if (std.json.parseFromSlice(std.json.Value, alloc, body, .{})) |parsed| {
        if (parsed.value == .object) {
            if (parsed.value.object.get("message")) |m| {
                if (m == .string and m.string.len > 0) return alloc.dupe(u8, m.string);
            }
            if (parsed.value.object.get("error")) |m| {
                if (m == .string and m.string.len > 0) return alloc.dupe(u8, m.string);
            }
        }
    } else |_| {}
    return std.fmt.allocPrint(alloc, "Freepi request failed (HTTP {d})", .{status});
}

fn bodyCode(alloc: std.mem.Allocator, body: []const u8) ?[]const u8 {
    const parsed = std.json.parseFromSlice(std.json.Value, alloc, body, .{}) catch return null;
    if (parsed.value != .object) return null;
    const v = parsed.value.object.get("code") orelse return null;
    if (v != .string) return null;
    return v.string;
}

fn sleepMs(ms: u64) void {
    std.Io.sleep(util.io, .{ .nanoseconds = @intCast(ms * std.time.ns_per_ms) }, .awake) catch {};
}

pub fn startDeviceFlow(alloc: std.mem.Allocator, base: []const u8) !Device {
    const url = try std.fmt.allocPrint(alloc, "{s}/auth/github/device", .{base});
    const r = try doReq(alloc, .POST, url, null, "{\"poll_secret\":true}");
    if (r.status < 200 or r.status >= 300) return AuthError.UnexpectedReply;
    const parsed = std.json.parseFromSlice(std.json.Value, alloc, r.body, .{}) catch return AuthError.UnexpectedReply;
    if (parsed.value != .object) return AuthError.UnexpectedReply;
    const o = parsed.value.object;
    const sid = o.get("session_id") orelse return AuthError.UnexpectedReply;
    const code = o.get("user_code") orelse return AuthError.UnexpectedReply;
    const uri = o.get("verification_uri") orelse return AuthError.UnexpectedReply;
    if (sid != .string or code != .string or uri != .string) return AuthError.UnexpectedReply;
    var d = Device{ .session_id = sid.string, .user_code = code.string, .verification_uri = uri.string };
    if (o.get("interval")) |iv| {
        if (iv == .integer and iv.integer > 0) d.interval = @intCast(@min(iv.integer, 300));
    }
    if (o.get("expires_in")) |ev| {
        if (ev == .integer and ev.integer > 0) d.expires_in = @intCast(@min(ev.integer, 3600));
    }
    if (o.get("verification_uri_complete")) |cv| {
        if (cv == .string) d.verification_uri_complete = cv.string;
    }
    if (o.get("poll_secret")) |pv| {
        if (pv == .string) d.poll_secret = pv.string;
    }
    return d;
}

pub fn submitConsent(alloc: std.mem.Allocator, base: []const u8, session_id: []const u8) !void {
    const url = try std.fmt.allocPrint(alloc, "{s}/auth/consent", .{base});
    const body = try std.fmt.allocPrint(alloc, "{{\"session_id\":{s},\"consent_version\":\"{s}\"}}", .{ try jsonStr(alloc, session_id), CONSENT_VERSION });
    const r = try doReq(alloc, .POST, url, null, body);
    if (r.status < 200 or r.status >= 300) return AuthError.UnexpectedReply;
}

pub const PollOpts = struct {
    deadline_ms: i64 = 900_000,
    quiet: bool = false,
};

/// Poll /auth/token jusqu'à obtention du JWT.
pub fn pollForToken(alloc: std.mem.Allocator, base: []const u8, device: Device, opts: PollOpts) ![]u8 {
    const url = try std.fmt.allocPrint(alloc, "{s}/auth/token", .{base});
    const report = try deviceReport(alloc);
    const started: i64 = @intCast(@divTrunc(std.Io.Clock.now(.awake, util.io).nanoseconds, std.time.ns_per_ms));
    var wait_s: u32 = @max(device.interval, 1);
    var consecutive: usize = 0;
    while (true) {
        const now: i64 = @intCast(@divTrunc(std.Io.Clock.now(.awake, util.io).nanoseconds, std.time.ns_per_ms));
        if (now - started > opts.deadline_ms or now - started > @as(i64, @intCast(device.expires_in)) * 1000) return AuthError.LoginTimeout;
        var body_aw = std.Io.Writer.Allocating.init(alloc);
        defer body_aw.deinit();
        try body_aw.writer.print("{{\"session_id\":{s}", .{try jsonStr(alloc, device.session_id)});
        if (device.poll_secret) |ps| try body_aw.writer.print(",\"poll_secret\":{s}", .{try jsonStr(alloc, ps)});
        if (report.len > 0) try body_aw.writer.print(",{s}", .{report});
        try body_aw.writer.writeByte('}');
        const resp = doReq(alloc, .POST, url, null, body_aw.written()) catch {
            consecutive += 1;
            if (consecutive >= 6) return AuthError.Network;
            sleepMs(@max(wait_s, 5) * 1000);
            continue;
        };
        if (resp.status >= 200 and resp.status < 300) {
            consecutive = 0;
            const parsed = std.json.parseFromSlice(std.json.Value, alloc, resp.body, .{}) catch return AuthError.UnexpectedReply;
            if (parsed.value == .object) {
                const o = parsed.value.object;
                if (o.get("token")) |tv| {
                    if (tv == .string and tv.string.len > 0) return try alloc.dupe(u8, tv.string);
                }
                if (o.get("code")) |cv| {
                    if (cv == .string and std.mem.eql(u8, cv.string, "consent_required")) return AuthError.ConsentRequired;
                }
                if (o.get("retry_after")) |rv| {
                    if (rv == .integer and rv.integer > 0) {
                        const ra: u32 = @intCast(@min(rv.integer, 300));
                        if (ra > wait_s) wait_s = ra;
                    }
                }
            }
            sleepMs(@as(u64, wait_s) * 1000);
            continue;
        }
        const code = bodyCode(alloc, resp.body);
        if (code) |c| {
            if (std.mem.eql(u8, c, "denied") or std.mem.eql(u8, c, "access_denied")) return AuthError.LoginDenied;
            if (std.mem.eql(u8, c, "expired")) return AuthError.DeviceCodeExpired;
            if (std.mem.eql(u8, c, "consent_required")) return AuthError.ConsentRequired;
            if (std.mem.eql(u8, c, "upgrade_required")) return AuthError.UpgradeRequired;
        }
        if (std.mem.eql(u8, resp.body, "{\"message\":\"expired_token\"}") or std.mem.indexOf(u8, resp.body, "expired_token") != null) return AuthError.DeviceCodeExpired;
        if (resp.status == 403) return AuthError.LoginDenied;
        if (resp.status == 410) return AuthError.LoginTimeout;
        if (resp.status >= 500 or resp.status == 429) {
            consecutive += 1;
            if (consecutive >= 6) return AuthError.Network;
            sleepMs(@max(wait_s, 5) * 1000);
            continue;
        }
        return AuthError.UnexpectedReply;
    }
}

pub fn fetchMe(alloc: std.mem.Allocator, base: []const u8, jwt: []const u8) !Me {
    const url = try std.fmt.allocPrint(alloc, "{s}/me", .{base});
    const r = try doReq(alloc, .GET, url, jwt, &.{});
    if (r.status == 401) return AuthError.Unauthorized;
    if (r.status == 426) return AuthError.UpgradeRequired;
    if (r.status < 200 or r.status >= 300) return AuthError.UnexpectedReply;
    var me = Me{ .raw = r.body };
    const parsed = std.json.parseFromSlice(std.json.Value, alloc, r.body, .{}) catch return me;
    if (parsed.value != .object) return me;
    const o = parsed.value.object;
    if (o.get("handle")) |hv| {
        if (hv == .string) me.handle = hv.string;
    }
    if (o.get("consent_version")) |cv| {
        if (cv == .string) me.consent_version = cv.string;
    }
    if (o.get("guest")) |gv| {
        if (gv == .bool) me.guest = gv.bool;
    }
    if (o.get("remaining_credits_today")) |rv| {
        if (rv == .integer) me.remaining_credits_today = rv.integer;
    }
    if (o.get("allowance_credits")) |av| {
        if (av == .integer) me.allowance_credits = av.integer;
    }
    return me;
}

pub fn submitUserConsent(alloc: std.mem.Allocator, base: []const u8, jwt: []const u8) !void {
    const url = try std.fmt.allocPrint(alloc, "{s}/me/consent", .{base});
    const r = try doReq(alloc, .POST, url, jwt, "{\"consent_version\":\"" ++ CONSENT_VERSION ++ "\"}");
    if (r.status == 401) return AuthError.Unauthorized;
    if (r.status == 426) return AuthError.UpgradeRequired;
    if (r.status < 200 or r.status >= 300) return AuthError.UnexpectedReply;
}

pub fn startGuestSession(alloc: std.mem.Allocator, base: []const u8) !Guest {
    const url = try std.fmt.allocPrint(alloc, "{s}/auth/guest", .{base});
    const report = try deviceReport(alloc);
    const body = if (report.len > 0)
        try std.fmt.allocPrint(alloc, "{{\"consent_version\":\"{s}\",{s}}}", .{ CONSENT_VERSION, report })
    else
        try std.fmt.allocPrint(alloc, "{{\"consent_version\":\"{s}\"}}", .{CONSENT_VERSION});
    const r = try doReq(alloc, .POST, url, null, body);
    if (r.status == 403) {
        const code = bodyCode(alloc, r.body);
        if (code) |c| {
            if (std.mem.eql(u8, c, "region_unavailable")) return AuthError.RegionUnavailable;
        }
        return AuthError.GuestUnavailable;
    }
    if (r.status < 200 or r.status >= 300) return AuthError.UnexpectedReply;
    const parsed = std.json.parseFromSlice(std.json.Value, alloc, r.body, .{}) catch return AuthError.UnexpectedReply;
    if (parsed.value != .object) return AuthError.UnexpectedReply;
    const o = parsed.value.object;
    const tok = o.get("token") orelse return AuthError.UnexpectedReply;
    if (tok != .string) return AuthError.UnexpectedReply;
    var g = Guest{ .token = tok.string };
    if (o.get("allowance_usd")) |v| {
        if (v == .string) g.allowance_usd = v.string;
    }
    if (o.get("remaining_usd")) |v| {
        if (v == .string) g.remaining_usd = v.string;
    }
    if (o.get("claim_code")) |v| {
        if (v == .string) g.claim_code = v.string;
    }
    return g;
}

pub fn isGuestJwt(alloc: std.mem.Allocator, jwt: []const u8) bool {
    const dot = std.mem.indexOfScalar(u8, jwt, '.') orelse return false;
    const rest = jwt[dot + 1 ..];
    const dot2 = std.mem.indexOfScalar(u8, rest, '.') orelse rest.len;
    const payload_b64 = rest[0..dot2];
    const dec = std.base64.url_safe_no_pad.Decoder;
    const n = dec.calcSizeForSlice(payload_b64) catch return false;
    const buf = alloc.alloc(u8, n) catch return false;
    dec.decode(buf, payload_b64) catch return false;
    const parsed = std.json.parseFromSlice(std.json.Value, alloc, buf, .{}) catch return false;
    if (parsed.value != .object) return false;
    const g = parsed.value.object.get("guest") orelse return false;
    return g == .bool and g.bool;
}

/// POST /auth/logout-all. Retourne "revoked", "failed", "issuer-mismatch", "issuer-unknown", "skipped".
pub fn revokeRemote(alloc: std.mem.Allocator, creds: Credentials, base: []const u8) []const u8 {
    if (isGuestJwt(alloc, creds.token)) return "skipped";
    const issuer = creds.issuer orelse return "issuer-unknown";
    const target = normalizeOrigin(alloc, base) orelse return "issuer-unknown";
    if (!std.mem.eql(u8, issuer, target)) return "issuer-mismatch";
    const url = std.fmt.allocPrint(alloc, "{s}/auth/logout-all", .{issuer}) catch return "failed";
    const r = doReq(alloc, .POST, url, creds.token, &.{}) catch return "failed";
    return if (r.status == 204) "revoked" else "failed";
}

pub fn logout(alloc: std.mem.Allocator) !void {
    const base = baseUrl(alloc);
    const creds = try loadCredentials(alloc);
    var remote: []const u8 = "skipped";
    if (creds) |c| remote = revokeRemote(alloc, c, base);
    const cleared = clearCredentials(alloc) catch false;
    const order = std.mem.eql(u8, remote, "revoked");
    if (creds == null) {
        std.debug.print("Already logged out — no stored sign-in token.\n", .{});
        return;
    }
    if (!cleared) {
        std.debug.print("Could not remove stored credentials.\n", .{});
    } else if (order) {
        std.debug.print("Logged out: removed credentials and signed you out everywhere.\n", .{});
    } else if (std.mem.eql(u8, remote, "failed")) {
        std.debug.print("Logged out locally, but Freepi could not confirm remote sign-out.\n", .{});
    } else {
        std.debug.print("Logged out locally. The next run signs in again.\n", .{});
    }
}

/// Flux complet `piz login free-pi`.
pub fn runLogin(alloc: std.mem.Allocator) !void {
    const base = baseUrl(alloc);
    const interactive = util.stdinIsTty();
    if (!hasConsentReceipt(alloc)) {
        if (!interactive) {
            std.debug.print("{s}\n", .{NON_INTERACTIVE_CONSENT_TEXT});
            return AuthError.ConsentRequired;
        }
        if (!promptConsent(alloc)) {
            std.debug.print("Declined. Freepi needs consent to run.\n", .{});
            return;
        }
        try saveConsentReceipt(alloc);
    }
    const dev = try startDeviceFlow(alloc, base);
    std.debug.print("\nSign in with GitHub:\n  Open: {s}\n  Code: {s}\n\n", .{ dev.verification_uri_complete orelse dev.verification_uri, dev.user_code });
    _ = browser.openBrowser(alloc, dev.verification_uri_complete orelse dev.verification_uri);
    try submitConsent(alloc, base, dev.session_id);
    std.debug.print("Waiting for authorization…\n", .{});
    const token = try pollForToken(alloc, base, dev, .{});
    try saveJwt(alloc, token, base);
    const me = fetchMe(alloc, base, token) catch Me{};
    if (me.handle) |h| {
        std.debug.print("Signed in as {s}.\n", .{h});
    } else {
        std.debug.print("Signed in.\n", .{});
    }
}

/// Premier lancement FreePi : consentement (TTY) puis session invité.
/// Retourne le JWT existant ou celui de la nouvelle session invité ; null si
/// l'utilisateur refuse, si stdin n'est pas un TTY sans consentement, ou si
/// le serveur refuse l'invité (l'utilisateur peut alors lancer `login free-pi`).
pub fn ensureSession(alloc: std.mem.Allocator) !?[]u8 {
    const base = baseUrl(alloc);
    if (try loadJwt(alloc)) |jwt| return jwt;
    if (!hasConsentReceipt(alloc)) {
        if (!util.stdinIsTty()) {
            std.debug.print("{s}\n", .{NON_INTERACTIVE_CONSENT_TEXT});
            return null;
        }
        if (!promptConsent(alloc)) {
            std.debug.print("Declined. Freepi needs consent to run.\n", .{});
            return null;
        }
        try saveConsentReceipt(alloc);
    }
    const g = startGuestSession(alloc, base) catch |e| {
        switch (e) {
            AuthError.RegionUnavailable => std.debug.print("Freepi is not available in your region.\n", .{}),
            AuthError.GuestUnavailable => std.debug.print("Guest session unavailable — run `free-pi-cli login free-pi` to sign in.\n", .{}),
            else => std.debug.print("Could not start a guest session ({s}) — run `free-pi-cli login free-pi` to sign in.\n", .{@errorName(e)}),
        }
        return null;
    };
    try saveJwt(alloc, g.token, base);
    return try alloc.dupe(u8, g.token);
}

test "parseConsentAnswer" {
    try std.testing.expect(parseConsentAnswer("y"));
    try std.testing.expect(parseConsentAnswer("YES"));
    try std.testing.expect(!parseConsentAnswer("n"));
    try std.testing.expect(!parseConsentAnswer(""));
    try std.testing.expect(!parseConsentAnswer("yellow"));
}

test "normalizeOrigin" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try std.testing.expectEqualStrings("https://api.freepi.ai", normalizeOrigin(a, "https://api.freepi.ai/foo?x=1").?);
    try std.testing.expect(normalizeOrigin(a, "file:///etc/passwd") == null);
}

test "save/load credentials in temp dir" {
    const t = std.testing;
    try util.testInit();
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    const cwd_abs = try std.process.currentPathAlloc(util.io, a);
    const dir = try std.fmt.allocPrint(a, "{s}/.zig-cache/tmp/{s}", .{ cwd_abs, tmp.sub_path });
    try util.environ_map.?.put("FREEPI_AGENT_DIR", dir);
    defer util.environ_map.?.put("FREEPI_AGENT_DIR", "") catch {};
    try saveJwt(a, "tok123", "https://api.freepi.ai");
    const c = (try loadCredentials(a)).?;
    try t.expectEqualStrings("tok123", c.token);
    try t.expectEqualStrings("https://api.freepi.ai", c.issuer.?);
    try saveConsentReceipt(a);
    try t.expect(hasConsentReceipt(a));
    try t.expect(try clearCredentials(a));
}
