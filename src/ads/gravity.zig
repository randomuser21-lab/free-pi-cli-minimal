const std = @import("std");
const builtin = @import("builtin");
const api = @import("api.zig");
const config_mod = @import("config.zig");

/// Public identifier of our Gravity pixel (not a secret).
pub const GRAVITY_PIXEL_ID = "6cd74804-0541-4d9b-899d-d7fceb465b6f";
pub const GRAVITY_CONTEXT_MAX_BYTES = api.GRAVITY_CONTEXT_MAX_BYTES;

pub fn gravityPixelDisabled(env: ?*const std.process.Environ.Map) bool {
    return config_mod.gravityPixelDisabled(env);
}

fn hexEncode(alloc: std.mem.Allocator, bytes: []const u8) ![]u8 {
    const hex = "0123456789abcdef";
    const out = try alloc.alloc(u8, bytes.len * 2);
    for (bytes, 0..) |b, i| {
        out[i * 2] = hex[b >> 4];
        out[i * 2 + 1] = hex[b & 0x0f];
    }
    return out;
}

pub fn sha256Hex(alloc: std.mem.Allocator, text: []const u8) ![]u8 {
    var digest: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(text, &digest, .{});
    return hexEncode(alloc, &digest);
}

fn decodeBase64Url(alloc: std.mem.Allocator, encoded: []const u8) ![]u8 {
    const dec = std.base64.url_safe_no_pad.Decoder;
    const size = dec.calcSizeForSlice(encoded) catch {
        // Fall back to padded decoder for tokens that include '='.
        const padded = try alloc.alloc(u8, encoded.len + (4 - encoded.len % 4) % 4);
        defer alloc.free(padded);
        @memcpy(padded[0..encoded.len], encoded);
        for (encoded.len..padded.len) |i| padded[i] = '=';
        const psize = std.base64.url_safe.Decoder.calcSizeForSlice(padded) catch return error.InvalidEncoding;
        const buf = try alloc.alloc(u8, psize);
        errdefer alloc.free(buf);
        std.base64.url_safe.Decoder.decode(buf, padded) catch return error.InvalidEncoding;
        return buf;
    };
    const buf = try alloc.alloc(u8, size);
    errdefer alloc.free(buf);
    dec.decode(buf, encoded) catch return error.InvalidEncoding;
    return buf;
}

/// `sub` of the session JWT = our user id. Unverified decode, only used to
/// derive the same sha256 id the server sends Gravity.
pub fn userIdFromJwt(alloc: std.mem.Allocator, jwt: []const u8) !?[]u8 {
    var parts = std.mem.splitScalar(u8, jwt, '.');
    _ = parts.next() orelse return null;
    const payload_b64 = parts.next() orelse return null;
    if (payload_b64.len == 0) return null;
    const decoded = decodeBase64Url(alloc, payload_b64) catch return null;
    defer alloc.free(decoded);
    const parsed = std.json.parseFromSlice(std.json.Value, alloc, decoded, .{}) catch return null;
    defer parsed.deinit();
    if (parsed.value != .object) return null;
    const sub = parsed.value.object.get("sub") orelse return null;
    if (sub != .string) return null;
    return try alloc.dupe(u8, sub.string);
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
                    try out.appendSlice(alloc, "\\u00");
                    const hex = "0123456789abcdef";
                    try out.append(alloc, hex[c >> 4]);
                    try out.append(alloc, hex[c & 0x0f]);
                } else {
                    try out.append(alloc, c);
                }
            },
        }
    }
    try out.append(alloc, '"');
}

fn base64UrlEncode(alloc: std.mem.Allocator, raw: []const u8) ![]u8 {
    const enc = std.base64.url_safe_no_pad.Encoder;
    const size = enc.calcSize(raw.len);
    const buf = try alloc.alloc(u8, size);
    _ = enc.encode(buf, raw);
    return buf;
}

pub const GravityDevice = struct {
    ua: []const u8 = "",
    os: []const u8 = "other",
    os_version: ?[]const u8 = null,
    browser: []const u8 = "cli",
    device_type: []const u8 = "desktop",
    timezone: ?[]const u8 = null,
    locale: ?[]const u8 = null,
    language: []const u8 = "en",
    platform: ?[]const u8 = null,
    arch: ?[]const u8 = null,
    screen_width: usize = 80,
    screen_height: usize = 24,
    viewport_width: usize = 80,
    viewport_height: usize = 24,
    runtime: []const u8 = "",
    term_program: ?[]const u8 = null,
    term: ?[]const u8 = null,
    colorterm: ?[]const u8 = null,
    is_ci: bool = false,
};

pub const GravityContextInput = struct {
    session_id: []const u8,
    user_id: []const u8,
    gruid: ?[]const u8 = null,
    grclid: ?[]const u8 = null,
    graid: ?[]const u8 = null,
    device: ?GravityDevice = null,
};

fn appendDeviceJson(out: *std.ArrayList(u8), alloc: std.mem.Allocator, d: GravityDevice) !void {
    try out.appendSlice(alloc, "{\"ua\":");
    try appendJsonString(out, alloc, d.ua);
    try out.appendSlice(alloc, ",\"os\":");
    try appendJsonString(out, alloc, d.os);
    if (d.os_version) |v| {
        try out.appendSlice(alloc, ",\"os_version\":");
        try appendJsonString(out, alloc, v);
    }
    try out.appendSlice(alloc, ",\"browser\":");
    try appendJsonString(out, alloc, d.browser);
    try out.appendSlice(alloc, ",\"device_type\":");
    try appendJsonString(out, alloc, d.device_type);
    if (d.timezone) |v| {
        try out.appendSlice(alloc, ",\"timezone\":");
        try appendJsonString(out, alloc, v);
    }
    if (d.locale) |v| {
        try out.appendSlice(alloc, ",\"locale\":");
        try appendJsonString(out, alloc, v);
    }
    try out.appendSlice(alloc, ",\"language\":");
    try appendJsonString(out, alloc, d.language);
    if (d.platform) |v| {
        try out.appendSlice(alloc, ",\"platform\":");
        try appendJsonString(out, alloc, v);
    }
    if (d.arch) |v| {
        try out.appendSlice(alloc, ",\"arch\":");
        try appendJsonString(out, alloc, v);
    }
    try out.print(alloc, ",\"screen_width\":{d},\"screen_height\":{d},\"viewport_width\":{d},\"viewport_height\":{d}", .{ d.screen_width, d.screen_height, d.viewport_width, d.viewport_height });
    try out.appendSlice(alloc, ",\"runtime\":");
    try appendJsonString(out, alloc, d.runtime);
    if (d.term_program) |v| {
        try out.appendSlice(alloc, ",\"term_program\":");
        try appendJsonString(out, alloc, v);
    }
    if (d.term) |v| {
        try out.appendSlice(alloc, ",\"term\":");
        try appendJsonString(out, alloc, v);
    }
    if (d.colorterm) |v| {
        try out.appendSlice(alloc, ",\"colorterm\":");
        try appendJsonString(out, alloc, v);
    }
    try out.appendSlice(alloc, if (d.is_ci) ",\"is_ci\":true}" else ",\"is_ci\":false}");
}

/// Encode the Gravity context JSON and enforce the header size cap.
pub fn encodeGravityContext(alloc: std.mem.Allocator, input: GravityContextInput) !?[]u8 {
    var out = std.ArrayList(u8).empty;
    defer out.deinit(alloc);
    try out.appendSlice(alloc, "{\"sessionId\":");
    try appendJsonString(&out, alloc, input.session_id);
    try out.appendSlice(alloc, ",\"user\":{\"id\":");
    try appendJsonString(&out, alloc, input.user_id);
    if (input.gruid) |v| {
        try out.appendSlice(alloc, ",\"gruid\":");
        try appendJsonString(&out, alloc, v);
    }
    if (input.grclid) |v| {
        try out.appendSlice(alloc, ",\"grclid\":");
        try appendJsonString(&out, alloc, v);
    }
    if (input.graid) |v| {
        try out.appendSlice(alloc, ",\"graid\":");
        try appendJsonString(&out, alloc, v);
    }
    try out.append(alloc, '}');
    if (input.device) |d| {
        try out.appendSlice(alloc, ",\"device\":");
        try appendDeviceJson(&out, alloc, d);
    }
    try out.append(alloc, '}');
    const encoded = try base64UrlEncode(alloc, out.items);
    if (encoded.len > GRAVITY_CONTEXT_MAX_BYTES) return null;
    return encoded;
}

// ---- Gravity SDK pixel protocol -------------------------------------------

pub const GRAVITY_SESSION_ENDPOINT = "https://api.trygravity.ai/track/gr-session";
pub const GRAVITY_EVENT_ENDPOINT = "https://api.trygravity.ai/track/gr-events";
pub const GRAVITY_APP_NAME = "free-pi";
pub const GRAVITY_SESSION_TIMEOUT_MS: i64 = 30 * 60 * 1000;
pub const GRAVITY_ATTR_MAX_AGE_MS: i64 = 180 * 24 * 60 * 60 * 1000;
pub const GRAVITY_SESSION_MAX_PAGES: usize = 50;

fn nowMs(io: std.Io) i64 {
    return @intCast(@divTrunc(std.Io.Clock.now(.real, io).nanoseconds, std.time.ns_per_ms));
}

fn envGet(env: ?*const std.process.Environ.Map, key: []const u8) ?[]const u8 {
    const map = env orelse return null;
    return map.get(key);
}

fn uuidString(io: std.Io, out: *[36]u8) []const u8 {
    var bytes: [16]u8 = undefined;
    std.Io.random(io, &bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = "0123456789abcdef";
    var pos: usize = 0;
    for (bytes, 0..) |b, i| {
        if (i == 4 or i == 6 or i == 8 or i == 10) {
            out[pos] = '-';
            pos += 1;
        }
        out[pos] = hex[b >> 4];
        out[pos + 1] = hex[b & 0x0f];
        pos += 2;
    }
    return out[0..];
}

fn civilFromDays(z_in: i64) struct { y: i64, m: i64, d: i64 } {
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

fn isoFromMs(alloc: std.mem.Allocator, ms: i64) ![]u8 {
    const secs = @divFloor(ms, 1000);
    const millis = @mod(ms, 1000);
    const days = @divFloor(secs, 86400);
    const sod = @mod(secs, 86400);
    const c = civilFromDays(days);
    return std.fmt.allocPrint(alloc, "{d:0>4}-{d:0>2}-{d:0>2}T{d:0>2}:{d:0>2}:{d:0>2}.{d:0>3}Z", .{
        c.y,
        c.m,
        c.d,
        @divFloor(sod, 3600),
        @divFloor(@mod(sod, 3600), 60),
        @mod(sod, 60),
        millis,
    });
}

fn osCategory() []const u8 {
    return switch (builtin.os.tag) {
        .linux => "linux",
        .macos => "macos",
        .windows => "windows",
        else => "other",
    };
}

fn platformName() []const u8 {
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

fn languageFromEnv(alloc: std.mem.Allocator, env: ?*const std.process.Environ.Map) []const u8 {
    const raw = envGet(env, "LANG") orelse return "en";
    var end = raw.len;
    if (std.mem.indexOfAny(u8, raw, ".@")) |i| end = i;
    if (end == 0) return "en";
    const out = alloc.dupe(u8, raw[0..end]) catch return "en";
    for (out) |*c| {
        if (c.* == '_') c.* = '-';
    }
    return out;
}

fn timezoneFromEnv(alloc: std.mem.Allocator, env: ?*const std.process.Environ.Map, io: std.Io) ?[]const u8 {
    if (envGet(env, "TZ")) |raw| {
        const tz = if (raw.len > 0 and raw[0] == ':') raw[1..] else raw;
        if (tz.len > 0) return alloc.dupe(u8, tz) catch null;
    }
    var buf: [256]u8 = undefined;
    const n = std.Io.Dir.readLinkAbsolute(io, "/etc/localtime", &buf) catch return null;
    const link = buf[0..n];
    if (std.mem.indexOf(u8, link, "zoneinfo/")) |idx| {
        const name = link[idx + "zoneinfo/".len ..];
        if (name.len > 0) return alloc.dupe(u8, name) catch null;
    }
    return null;
}

fn isCi(env: ?*const std.process.Environ.Map) bool {
    const ci = envGet(env, "CI") orelse return false;
    return ci.len > 0;
}

fn buildDevice(alloc: std.mem.Allocator, env: ?*const std.process.Environ.Map, io: std.Io, cols: usize, rows: usize) GravityDevice {
    const w = if (cols > 0) cols else 80;
    const h = if (rows > 0) rows else 24;
    const ua = std.fmt.allocPrint(alloc, "gravity-js/1.0 ({s} {s}; free-pi-cli)", .{ osCategory(), archName() }) catch "";
    return .{
        .ua = ua,
        .os = osCategory(),
        .browser = "cli",
        .device_type = if (isCi(env)) "server" else "desktop",
        .timezone = timezoneFromEnv(alloc, env, io),
        .locale = languageFromEnv(alloc, env),
        .language = languageFromEnv(alloc, env),
        .platform = platformName(),
        .arch = archName(),
        .screen_width = w,
        .screen_height = h,
        .viewport_width = w,
        .viewport_height = h,
        .runtime = "free-pi-cli",
        .term_program = envGet(env, "TERM_PROGRAM"),
        .term = envGet(env, "TERM"),
        .colorterm = envGet(env, "COLORTERM"),
        .is_ci = isCi(env),
    };
}

fn buildTerminalContextJson(alloc: std.mem.Allocator, env: ?*const std.process.Environ.Map, io: std.Io, cols: usize, rows: usize) ![]u8 {
    const d = buildDevice(alloc, env, io, cols, rows);
    var out = std.ArrayList(u8).empty;
    errdefer out.deinit(alloc);
    try out.append(alloc, '{');
    if (d.timezone) |v| {
        try out.appendSlice(alloc, "\"timezone\":");
        try appendJsonString(&out, alloc, v);
        try out.append(alloc, ',');
    }
    try out.appendSlice(alloc, "\"platform\":");
    try appendJsonString(&out, alloc, d.platform orelse "");
    try out.appendSlice(alloc, ",\"arch\":");
    try appendJsonString(&out, alloc, d.arch orelse "");
    try out.appendSlice(alloc, ",\"runtime\":");
    try appendJsonString(&out, alloc, d.runtime);
    try out.appendSlice(alloc, ",\"device_type\":");
    try appendJsonString(&out, alloc, d.device_type);
    try out.print(alloc, ",\"screen\":{{\"width\":{d},\"height\":{d}}},\"viewport\":{{\"width\":{d},\"height\":{d}}}", .{ d.screen_width, d.screen_height, d.viewport_width, d.viewport_height });
    try out.appendSlice(alloc, ",\"language\":");
    try appendJsonString(&out, alloc, d.language);
    try out.appendSlice(alloc, ",\"locale\":");
    try appendJsonString(&out, alloc, d.locale orelse d.language);
    if (d.term_program) |v| {
        try out.appendSlice(alloc, ",\"term_program\":");
        try appendJsonString(&out, alloc, v);
    }
    if (d.term) |v| {
        try out.appendSlice(alloc, ",\"term\":");
        try appendJsonString(&out, alloc, v);
    }
    if (d.colorterm) |v| {
        try out.appendSlice(alloc, ",\"colorterm\":");
        try appendJsonString(&out, alloc, v);
    }
    try out.appendSlice(alloc, if (d.is_ci) ",\"is_ci\":true}" else ",\"is_ci\":false}");
    return out.toOwnedSlice(alloc);
}

fn defaultStorageDir(alloc: std.mem.Allocator, env: ?*const std.process.Environ.Map) ![]u8 {
    if (envGet(env, "FREEPI_AGENT_DIR")) |d| {
        if (d.len > 0) {
            const parent = std.fs.path.dirname(d) orelse d;
            return std.fs.path.join(alloc, &.{ parent, "gravity" });
        }
    }
    const home = envGet(env, "HOME") orelse return error.NoHome;
    return std.fs.path.join(alloc, &.{ home, ".free-pi", "gravity" });
}

fn writePrivateFile(io: std.Io, path: []const u8, data: []const u8) void {
    const f = std.Io.Dir.cwd().createFile(io, path, .{ .truncate = true, .permissions = @enumFromInt(0o600) }) catch return;
    defer f.close(io);
    f.setPermissions(io, @enumFromInt(0o600)) catch {};
    f.writeStreamingAll(io, data) catch {};
}

const SessionSendArgs = struct {
    payload: []u8,
    io: std.Io,
};

fn sessionSendThread(a: *SessionSendArgs) void {
    defer {
        std.heap.page_allocator.free(a.payload);
        std.heap.page_allocator.destroy(a);
    }
    const pa = std.heap.page_allocator;
    const arena_ptr = pa.create(std.heap.ArenaAllocator) catch return;
    defer {
        arena_ptr.deinit();
        pa.destroy(arena_ptr);
    }
    arena_ptr.* = std.heap.ArenaAllocator.init(pa);
    const al = arena_ptr.allocator();
    var http = api.HttpClient.init(al, a.io);
    const headers = [_]std.http.Header{.{ .name = "content-type", .value = "application/json" }};
    _ = http.postWithTimeout(GRAVITY_SESSION_ENDPOINT, &headers, a.payload, 5_000) catch return;
}

/// Local Gravity pixel state: user hash, visitor/session ids persisted in
/// storage_dir (attribution.json / session.json) and session reporting.
pub const GravityPixel = struct {
    alloc: std.mem.Allocator,
    io: std.Io,
    env: ?*const std.process.Environ.Map = null,
    storage_dir: []u8,
    user_hash: ?[]u8 = null,
    visitor_id: []u8 = "",
    click_id: ?[]u8 = null,
    graid: ?[]u8 = null,
    first_seen_ms: i64 = 0,
    last_seen_ms: i64 = 0,
    session_id: []u8 = "",
    session_started_ms: i64 = 0,
    session_last_seen_ms: i64 = 0,
    session_page_views: u32 = 0,
    page_history: []i64 = &.{},
    new_session: bool = false,
    context_sent: bool = false,
    cols: usize = 80,
    rows: usize = 24,
    started: bool = false,
    send_updates: bool = true,

    pub fn init(alloc: std.mem.Allocator, jwt: []const u8, env: ?*const std.process.Environ.Map, io: std.Io) !?GravityPixel {
        return initOptsEx(alloc, jwt, env, io, null, true);
    }

    pub fn initOpts(alloc: std.mem.Allocator, jwt: []const u8, env: ?*const std.process.Environ.Map, io: std.Io, storage_override: ?[]const u8) !?GravityPixel {
        return initOptsEx(alloc, jwt, env, io, storage_override, true);
    }

    pub fn initOptsEx(alloc: std.mem.Allocator, jwt: []const u8, env: ?*const std.process.Environ.Map, io: std.Io, storage_override: ?[]const u8, send_updates: bool) !?GravityPixel {
        if (gravityPixelDisabled(env)) return null;
        const user_id = (try userIdFromJwt(alloc, jwt)) orelse return null;
        defer alloc.free(user_id);
        const hash = try sha256Hex(alloc, user_id);
        var dir: []u8 = undefined;
        if (storage_override) |d| {
            dir = alloc.dupe(u8, d) catch {
                alloc.free(hash);
                return null;
            };
        } else {
            dir = defaultStorageDir(alloc, env) catch {
                alloc.free(hash);
                return null;
            };
        }
        _ = std.Io.Dir.cwd().createDirPathStatus(io, dir, @enumFromInt(0o700)) catch {};
        if (std.Io.Dir.cwd().openDir(io, dir, .{ .iterate = true })) |d| {
            var dd = d;
            dd.setPermissions(io, @enumFromInt(0o700)) catch {};
            dd.close(io);
        } else |_| {}
        var self = GravityPixel{ .alloc = alloc, .io = io, .env = env, .storage_dir = dir, .user_hash = hash, .send_updates = send_updates };
        self.loadAttribution();
        self.loadSession();
        self.started = true;
        self.spawnSessionUpdate(false, null);
        return self;
    }

    pub fn deinit(self: *GravityPixel) void {
        if (self.started) {
            self.persistAll();
            self.spawnSessionUpdate(true, "exit");
        }
        if (self.user_hash) |h| self.alloc.free(h);
        self.user_hash = null;
        if (self.visitor_id.len > 0) self.alloc.free(self.visitor_id);
        self.visitor_id = "";
        if (self.click_id) |c| self.alloc.free(c);
        self.click_id = null;
        if (self.graid) |g| self.alloc.free(g);
        self.graid = null;
        if (self.session_id.len > 0) self.alloc.free(self.session_id);
        self.session_id = "";
        if (self.page_history.len > 0) self.alloc.free(self.page_history);
        self.page_history = &.{};
        self.alloc.free(self.storage_dir);
        self.storage_dir = "";
    }

    pub fn setSize(self: *GravityPixel, cols: usize, rows: usize) void {
        self.cols = cols;
        self.rows = rows;
    }

    fn attrPath(self: *GravityPixel) ?[]u8 {
        return std.fs.path.join(self.alloc, &.{ self.storage_dir, "attribution.json" }) catch null;
    }

    fn sessionPath(self: *GravityPixel) ?[]u8 {
        return std.fs.path.join(self.alloc, &.{ self.storage_dir, "session.json" }) catch null;
    }

    fn loadAttribution(self: *GravityPixel) void {
        const now = nowMs(self.io);
        var gruid: ?[]u8 = null;
        var first_seen: i64 = 0;
        var last_seen: i64 = 0;
        var grclid: ?[]u8 = null;
        var graid: ?[]u8 = null;
        if (self.attrPath()) |path| {
            defer self.alloc.free(path);
            if (std.Io.Dir.cwd().readFileAlloc(self.io, path, self.alloc, .limited(64 * 1024))) |content| {
                defer self.alloc.free(content);
                if (std.json.parseFromSlice(std.json.Value, self.alloc, content, .{})) |parsed| {
                    defer parsed.deinit();
                    if (parsed.value == .object) {
                        const o = parsed.value.object;
                        if (o.get("gruid")) |v| {
                            if (v == .string and v.string.len > 0) gruid = self.alloc.dupe(u8, v.string) catch null;
                        }
                        if (o.get("first_seen")) |v| {
                            if (v == .integer) first_seen = v.integer;
                        }
                        if (o.get("last_seen")) |v| {
                            if (v == .integer) last_seen = v.integer;
                        }
                        if (o.get("grclid")) |v| {
                            if (v == .string and v.string.len > 0) grclid = self.alloc.dupe(u8, v.string) catch null;
                        }
                        if (o.get("graid")) |v| {
                            if (v == .string and v.string.len > 0) graid = self.alloc.dupe(u8, v.string) catch null;
                        }
                    }
                } else |_| {}
            } else |_| {}
        }
        const expired = first_seen == 0 or now - first_seen > GRAVITY_ATTR_MAX_AGE_MS;
        if (gruid == null or expired) {
            if (gruid) |g| self.alloc.free(g);
            if (grclid) |g| self.alloc.free(g);
            if (graid) |g| self.alloc.free(g);
            grclid = null;
            graid = null;
            var buf: [36]u8 = undefined;
            const u = uuidString(self.io, &buf);
            gruid = std.fmt.allocPrint(self.alloc, "gruid_{s}", .{u}) catch null;
            first_seen = now;
        }
        self.visitor_id = gruid orelse (self.alloc.alloc(u8, 0) catch @constCast(&[_]u8{}));
        self.click_id = grclid;
        self.graid = graid;
        self.first_seen_ms = first_seen;
        self.last_seen_ms = if (last_seen > now) last_seen else now;
        self.persistAttribution();
    }

    fn persistAttribution(self: *GravityPixel) void {
        const path = self.attrPath() orelse return;
        defer self.alloc.free(path);
        var out = std.ArrayList(u8).empty;
        defer out.deinit(self.alloc);
        out.appendSlice(self.alloc, "{\"gruid\":") catch return;
        appendJsonString(&out, self.alloc, self.visitor_id) catch return;
        out.print(self.alloc, ",\"first_seen\":{d},\"last_seen\":{d}", .{ self.first_seen_ms, self.last_seen_ms }) catch return;
        if (self.click_id) |v| {
            out.appendSlice(self.alloc, ",\"grclid\":") catch return;
            appendJsonString(&out, self.alloc, v) catch return;
        }
        if (self.graid) |v| {
            out.appendSlice(self.alloc, ",\"graid\":") catch return;
            appendJsonString(&out, self.alloc, v) catch return;
        }
        out.append(self.alloc, '}') catch return;
        writePrivateFile(self.io, path, out.items);
    }

    fn loadSession(self: *GravityPixel) void {
        const now = nowMs(self.io);
        var id: ?[]u8 = null;
        var started_at: i64 = 0;
        var last_seen: i64 = 0;
        var page_views: u32 = 0;
        var history: std.ArrayListUnmanaged(i64) = .empty;
        defer history.deinit(self.alloc);
        if (self.sessionPath()) |path| {
            defer self.alloc.free(path);
            if (std.Io.Dir.cwd().readFileAlloc(self.io, path, self.alloc, .limited(128 * 1024))) |content| {
                defer self.alloc.free(content);
                if (std.json.parseFromSlice(std.json.Value, self.alloc, content, .{})) |parsed| {
                    defer parsed.deinit();
                    if (parsed.value == .object) {
                        const o = parsed.value.object;
                        if (o.get("id")) |v| {
                            if (v == .string and v.string.len > 0) id = self.alloc.dupe(u8, v.string) catch null;
                        }
                        if (o.get("started_at")) |v| {
                            if (v == .integer) started_at = v.integer;
                        }
                        if (o.get("last_seen")) |v| {
                            if (v == .integer) last_seen = v.integer;
                        }
                        if (o.get("page_views")) |v| {
                            if (v == .integer and v.integer >= 0) page_views = @intCast(@min(v.integer, 1_000_000));
                        }
                        if (o.get("page_history")) |v| {
                            if (v == .array) {
                                for (v.array.items) |item| {
                                    if (item == .object) {
                                        if (item.object.get("timestamp")) |ts| {
                                            if (ts == .string) {
                                                if (@import("credits.zig").parseIso8601(ts.string)) |secs| {
                                                    history.append(self.alloc, secs * 1000) catch {};
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                } else |_| {}
            } else |_| {}
        }
        const expired = id == null or started_at == 0 or now - last_seen > GRAVITY_SESSION_TIMEOUT_MS;
        if (expired) {
            if (id) |x| self.alloc.free(x);
            var buf: [36]u8 = undefined;
            const u = uuidString(self.io, &buf);
            id = std.fmt.allocPrint(self.alloc, "gr_sess_{s}", .{u}) catch null;
            started_at = now;
            page_views = 0;
            history.clearRetainingCapacity();
            self.new_session = true;
        } else {
            self.new_session = false;
        }
        self.session_id = id orelse (self.alloc.alloc(u8, 0) catch @constCast(&[_]u8{}));
        self.session_started_ms = started_at;
        self.session_last_seen_ms = now;
        self.session_page_views = page_views + 1;
        history.append(self.alloc, now) catch {};
        while (history.items.len > GRAVITY_SESSION_MAX_PAGES) _ = history.orderedRemove(0);
        self.page_history = history.toOwnedSlice(self.alloc) catch @constCast(&[_]i64{});
        self.persistSession();
    }

    fn appendPageHistory(out: *std.ArrayList(u8), alloc: std.mem.Allocator, history: []const i64) !void {
        try out.append(alloc, '[');
        for (history, 0..) |ts, i| {
            if (i > 0) try out.append(alloc, ',');
            try out.appendSlice(alloc, "{\"url\":\"terminal://free-pi\",\"title\":\"free-pi\",\"timestamp\":");
            const iso = try isoFromMs(alloc, ts);
            defer alloc.free(iso);
            try appendJsonString(out, alloc, iso);
            try out.append(alloc, '}');
        }
        try out.append(alloc, ']');
    }

    fn persistSession(self: *GravityPixel) void {
        const path = self.sessionPath() orelse return;
        defer self.alloc.free(path);
        var out = std.ArrayList(u8).empty;
        defer out.deinit(self.alloc);
        out.appendSlice(self.alloc, "{\"id\":") catch return;
        appendJsonString(&out, self.alloc, self.session_id) catch return;
        out.print(self.alloc, ",\"started_at\":{d},\"last_seen\":{d},\"page_views\":{d}", .{ self.session_started_ms, self.session_last_seen_ms, self.session_page_views }) catch return;
        out.appendSlice(self.alloc, ",\"landing_url\":\"terminal://free-pi\",\"entry_referrer\":null,\"last_page_url\":\"terminal://free-pi\",\"last_page_title\":\"free-pi\",\"visitor_id\":") catch return;
        appendJsonString(&out, self.alloc, self.visitor_id) catch return;
        out.appendSlice(self.alloc, ",\"page_history\":") catch return;
        appendPageHistory(&out, self.alloc, self.page_history) catch return;
        out.append(self.alloc, '}') catch return;
        writePrivateFile(self.io, path, out.items);
    }

    fn persistAll(self: *GravityPixel) void {
        self.persistAttribution();
        self.persistSession();
    }

    fn buildSessionPayload(self: *GravityPixel, alloc: std.mem.Allocator, ended: bool, reason: ?[]const u8, include_context: bool) ![]u8 {
        const now = nowMs(self.io);
        var out = std.ArrayList(u8).empty;
        errdefer out.deinit(alloc);
        try out.appendSlice(alloc, "{\"session_id\":");
        try appendJsonString(&out, alloc, self.session_id);
        try out.appendSlice(alloc, ",\"visitor_id\":");
        try appendJsonString(&out, alloc, self.visitor_id);
        try out.appendSlice(alloc, ",\"pixel_id\":");
        try appendJsonString(&out, alloc, GRAVITY_PIXEL_ID);
        try out.appendSlice(alloc, if (self.new_session) ",\"new_session\":true" else ",\"new_session\":false");
        const started_iso = try isoFromMs(alloc, self.session_started_ms);
        defer alloc.free(started_iso);
        const seen_iso = try isoFromMs(alloc, self.session_last_seen_ms);
        defer alloc.free(seen_iso);
        try out.appendSlice(alloc, ",\"started_at\":");
        try appendJsonString(&out, alloc, started_iso);
        try out.appendSlice(alloc, ",\"last_seen_at\":");
        try appendJsonString(&out, alloc, seen_iso);
        try out.print(alloc, ",\"duration_ms\":{d},\"page_views\":{d}", .{ now - self.session_started_ms, self.session_page_views });
        try out.appendSlice(alloc, ",\"landing_url\":\"terminal://free-pi\",\"last_page_url\":\"terminal://free-pi\",\"entry_referrer\":null,\"last_referrer\":null");
        try out.appendSlice(alloc, if (ended) ",\"ended\":true" else ",\"ended\":false");
        try out.appendSlice(alloc, ",\"reason\":");
        if (reason) |r| {
            try appendJsonString(&out, alloc, r);
        } else {
            try out.appendSlice(alloc, "null");
        }
        try out.appendSlice(alloc, ",\"attribution\":{\"gruid\":");
        try appendJsonString(&out, alloc, self.visitor_id);
        try out.print(alloc, ",\"first_seen\":{d},\"last_seen\":{d}", .{ self.first_seen_ms, self.last_seen_ms });
        if (self.click_id) |v| {
            try out.appendSlice(alloc, ",\"grclid\":");
            try appendJsonString(&out, alloc, v);
        }
        if (self.graid) |v| {
            try out.appendSlice(alloc, ",\"graid\":");
            try appendJsonString(&out, alloc, v);
        }
        try out.appendSlice(alloc, "},\"page_history\":");
        try appendPageHistory(&out, alloc, self.page_history);
        if (include_context) {
            try out.appendSlice(alloc, ",\"context\":");
            const ctx = try buildTerminalContextJson(alloc, self.env, self.io, self.cols, self.rows);
            defer alloc.free(ctx);
            try out.appendSlice(alloc, ctx);
        }
        try out.append(alloc, '}');
        return out.toOwnedSlice(alloc);
    }

    fn spawnSessionUpdate(self: *GravityPixel, ended: bool, reason: ?[]const u8) void {
        if (!self.send_updates) return;
        const include_context = !self.context_sent;
        if (include_context) self.context_sent = true;
        const pa = std.heap.page_allocator;
        var arena = std.heap.ArenaAllocator.init(pa);
        defer arena.deinit();
        const payload = self.buildSessionPayload(arena.allocator(), ended, reason, include_context) catch return;
        const copy = pa.dupe(u8, payload) catch return;
        const args = pa.create(SessionSendArgs) catch {
            pa.free(copy);
            return;
        };
        args.* = .{ .payload = copy, .io = self.io };
        const th = std.Thread.spawn(.{ .stack_size = 1 << 20 }, sessionSendThread, .{args}) catch {
            pa.free(copy);
            pa.destroy(args);
            return;
        };
        th.detach();
    }

    pub fn context(self: *GravityPixel, alloc: std.mem.Allocator) !?[]u8 {
        const hash: []const u8 = self.user_hash orelse "";
        const dev = buildDevice(alloc, self.env, self.io, self.cols, self.rows);
        return encodeGravityContext(alloc, .{
            .session_id = self.session_id,
            .user_id = hash,
            .gruid = if (self.visitor_id.len > 0) self.visitor_id else null,
            .grclid = self.click_id,
            .graid = self.graid,
            .device = dev,
        });
    }

    fn resetIdentity(self: *GravityPixel) void {
        if (self.visitor_id.len > 0) self.alloc.free(self.visitor_id);
        if (self.click_id) |c| self.alloc.free(c);
        if (self.graid) |g| self.alloc.free(g);
        self.click_id = null;
        self.graid = null;
        var buf: [36]u8 = undefined;
        const u = uuidString(self.io, &buf);
        self.visitor_id = std.fmt.allocPrint(self.alloc, "gruid_{s}", .{u}) catch (self.alloc.alloc(u8, 0) catch @constCast(&[_]u8{}));
        const now = nowMs(self.io);
        self.first_seen_ms = now;
        self.last_seen_ms = now;
        self.persistAttribution();
        if (self.session_id.len > 0) self.alloc.free(self.session_id);
        if (self.page_history.len > 0) self.alloc.free(self.page_history);
        const u_second = uuidString(self.io, &buf);
        self.session_id = std.fmt.allocPrint(self.alloc, "gr_sess_{s}", .{u_second}) catch (self.alloc.alloc(u8, 0) catch @constCast(&[_]u8{}));
        self.session_started_ms = now;
        self.session_last_seen_ms = now;
        self.session_page_views = 1;
        self.new_session = true;
        self.context_sent = false;
        self.page_history = self.alloc.dupe(i64, &.{now}) catch @constCast(&[_]i64{});
        self.persistSession();
        self.spawnSessionUpdate(false, null);
    }

    /// Update identity after an in-session account switch. Returns true if changed.
    pub fn updateToken(self: *GravityPixel, jwt: []const u8) !bool {
        const user_id = (try userIdFromJwt(self.alloc, jwt)) orelse {
            if (self.user_hash == null) return false;
            if (self.user_hash) |h| self.alloc.free(h);
            self.user_hash = null;
            self.resetIdentity();
            return true;
        };
        defer self.alloc.free(user_id);
        const next_hash = try sha256Hex(self.alloc, user_id);
        if (self.user_hash) |h| {
            if (std.mem.eql(u8, h, next_hash)) {
                self.alloc.free(next_hash);
                return false;
            }
            self.alloc.free(h);
        }
        self.user_hash = next_hash;
        self.resetIdentity();
        return true;
    }

    pub fn reset(self: *GravityPixel, jwt: []const u8) !bool {
        return self.updateToken(jwt);
    }
};

// ---- Telemetry -------------------------------------------------------------

pub fn reportExperimentPayload(alloc: std.mem.Allocator, extra_json_fields: []const u8, experiment: []const u8, event: []const u8) ![]u8 {
    var out = std.ArrayList(u8).empty;
    errdefer out.deinit(alloc);
    try out.append(alloc, '{');
    if (extra_json_fields.len > 0) {
        try out.appendSlice(alloc, extra_json_fields);
        try out.append(alloc, ',');
    }
    try out.appendSlice(alloc, "\"experiment\":");
    try appendJsonString(&out, alloc, experiment);
    try out.appendSlice(alloc, ",\"event\":");
    try appendJsonString(&out, alloc, event);
    try out.append(alloc, '}');
    return out.toOwnedSlice(alloc);
}

pub fn postByoTurnPayload(alloc: std.mem.Allocator, provider: []const u8) ![]u8 {
    var out = std.ArrayList(u8).empty;
    errdefer out.deinit(alloc);
    try out.appendSlice(alloc, "{\"provider\":");
    try appendJsonString(&out, alloc, provider);
    try out.append(alloc, '}');
    return out.toOwnedSlice(alloc);
}

/// Fire-and-forget experiment telemetry to POST /telemetry/experiment.
pub fn reportExperiment(
    alloc: std.mem.Allocator,
    http: *api.HttpClient,
    base_url: []const u8,
    jwt: []const u8,
    experiment: []const u8,
    event: []const u8,
    extra_json_fields: []const u8,
) void {
    const url = std.fmt.allocPrint(alloc, "{s}/telemetry/experiment", .{base_url}) catch return;
    const auth = std.fmt.allocPrint(alloc, "Bearer {s}", .{jwt}) catch return;
    const headers = [_]std.http.Header{
        .{ .name = "authorization", .value = auth },
        .{ .name = "content-type", .value = "application/json" },
    };
    const body = reportExperimentPayload(alloc, extra_json_fields, experiment, event) catch return;
    _ = http.postWithTimeout(url, &headers, body, 3_000) catch return;
}

/// Count-only ping for a run that stayed on the user's own key.
pub fn postByoTurn(
    alloc: std.mem.Allocator,
    http: *api.HttpClient,
    base_url: []const u8,
    token: []const u8,
    provider: []const u8,
) void {
    const url = std.fmt.allocPrint(alloc, "{s}/telemetry/byo-turn", .{base_url}) catch return;
    const auth = std.fmt.allocPrint(alloc, "Bearer {s}", .{token}) catch return;
    const headers = [_]std.http.Header{
        .{ .name = "authorization", .value = auth },
        .{ .name = "content-type", .value = "application/json" },
    };
    const body = postByoTurnPayload(alloc, provider) catch return;
    _ = http.postWithTimeout(url, &headers, body, 3_000) catch return;
}

// ---- Impression pixel ------------------------------------------------------

pub fn isGravityImpUrl(raw: ?[]const u8) bool {
    const url = raw orelse return false;
    if (!std.mem.startsWith(u8, url, "https://")) return false;
    const rest = url["https://".len..];
    const end = std.mem.indexOfAny(u8, rest, "/?#") orelse rest.len;
    const authority = rest[0..end];
    if (authority.len == 0) return false;
    // Reject userinfo (`https://trygravity.ai:x@evil.example/`) and backslashes.
    if (std.mem.indexOfScalar(u8, authority, '@') != null) return false;
    if (std.mem.indexOfScalar(u8, authority, '\\') != null) return false;
    var host = authority;
    if (std.mem.indexOfScalar(u8, host, ':')) |colon| {
        const port = host[colon + 1 ..];
        if (port.len == 0) return false;
        for (port) |c| {
            if (!std.ascii.isDigit(c)) return false;
        }
        host = host[0..colon];
    }
    if (host.len == 0) return false;
    for (host) |c| {
        if (!(std.ascii.isAlphanumeric(c) or c == '-' or c == '.')) return false;
    }
    if (std.ascii.eqlIgnoreCase(host, "trygravity.ai") or std.ascii.eqlIgnoreCase(host, "trygravity.com")) return true;
    const suffix_ai = ".trygravity.ai";
    const suffix_com = ".trygravity.com";
    if (host.len > suffix_ai.len and std.ascii.endsWithIgnoreCase(host, suffix_ai)) return true;
    if (host.len > suffix_com.len and std.ascii.endsWithIgnoreCase(host, suffix_com)) return true;
    return false;
}

/// Fire Gravity's impression pixel from this machine. Returns true when the
/// fire was ATTEMPTED (not whether it succeeded), false when nothing to do.
pub fn fireGravityImpression(http: *api.HttpClient, ad: api.AdNextResponse, is_tty: bool) bool {
    if (ad.source != .gravity) return false;
    if (!isGravityImpUrl(ad.imp_url)) return false;
    if (!is_tty) return false;
    _ = http.getWithTimeout(ad.imp_url.?, &.{}, api.IMP_TIMEOUT_MS) catch {};
    return true;
}

test "pixel id and disabled flag" {
    try std.testing.expectEqualStrings("6cd74804-0541-4d9b-899d-d7fceb465b6f", GRAVITY_PIXEL_ID);
    var map = std.process.Environ.Map.init(std.testing.allocator);
    defer map.deinit();
    try std.testing.expect(!gravityPixelDisabled(&map));
    try map.put("FREEPI_NO_GRAVITY_PIXEL", "true");
    try std.testing.expect(gravityPixelDisabled(&map));
}

test "decode user id from JWT payload" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    // {"sub":"user-123"} base64url
    const jwt = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c2VyLTEyMyJ9.sig";
    const uid = (try userIdFromJwt(a, jwt)).?;
    try std.testing.expectEqualStrings("user-123", uid);
    try std.testing.expect((try userIdFromJwt(a, "bad")) == null);
}

test "user hash is sha256 hex" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const h = try sha256Hex(a, "user-123");
    try std.testing.expectEqual(@as(usize, 64), h.len);
    try std.testing.expectEqualStrings(h, try sha256Hex(a, "user-123"));
}

test "gravity context base64url and size cap" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const enc = (try encodeGravityContext(a, .{ .session_id = "sid", .user_id = "hash" })).?;
    const size = try std.base64.url_safe_no_pad.Decoder.calcSizeForSlice(enc);
    const dec = try a.alloc(u8, size);
    try std.base64.url_safe_no_pad.Decoder.decode(dec, enc);
    try std.testing.expectEqualStrings("{\"sessionId\":\"sid\",\"user\":{\"id\":\"hash\"}}", dec);

    const with_dev = (try encodeGravityContext(a, .{
        .session_id = "sid",
        .user_id = "hash",
        .gruid = "gruid_1",
        .device = .{ .ua = "ua", .os = "linux", .device_type = "desktop", .runtime = "free-pi-cli" },
    })).?;
    const size2 = try std.base64.url_safe_no_pad.Decoder.calcSizeForSlice(with_dev);
    const dec2 = try a.alloc(u8, size2);
    try std.base64.url_safe_no_pad.Decoder.decode(dec2, with_dev);
    try std.testing.expect(std.mem.indexOf(u8, dec2, "\"gruid\":\"gruid_1\"") != null);
    try std.testing.expect(std.mem.indexOf(u8, dec2, "\"device\":{") != null);
    try std.testing.expect(std.mem.indexOf(u8, dec2, "\"os\":\"linux\"") != null);
}

test "gravity pixel init and account switch" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    const cwd_abs = try std.process.currentPathAlloc(std.testing.io, a);
    const dir = try std.fmt.allocPrint(a, "{s}/.zig-cache/tmp/{s}/gravity", .{ cwd_abs, tmp.sub_path });
    const jwt1 = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c2VyLTEyMyJ9.sig";
    const jwt2 = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c2VyLTQ1NiJ9.sig";
    var pixel = (try GravityPixel.initOptsEx(a, jwt1, null, std.testing.io, dir, false)).?;
    defer pixel.deinit();
    const ctx = (try pixel.context(a)).?;
    try std.testing.expect(ctx.len > 0);
    const size = try std.base64.url_safe_no_pad.Decoder.calcSizeForSlice(ctx);
    const dec = try a.alloc(u8, size);
    try std.base64.url_safe_no_pad.Decoder.decode(dec, ctx);
    try std.testing.expect(std.mem.indexOf(u8, dec, "\"device\":{") != null);
    try std.testing.expect(std.mem.indexOf(u8, dec, "\"gruid\":\"gruid_") != null);
    try std.testing.expect(std.mem.startsWith(u8, pixel.session_id, "gr_sess_"));
    const attr_path = try std.fs.path.join(a, &.{ dir, "attribution.json" });
    const sess_path = try std.fs.path.join(a, &.{ dir, "session.json" });
    const attr_content = std.Io.Dir.cwd().readFileAlloc(std.testing.io, attr_path, a, .limited(4096)) catch null;
    try std.testing.expect(attr_content != null);
    const sess_content = std.Io.Dir.cwd().readFileAlloc(std.testing.io, sess_path, a, .limited(8192)) catch null;
    try std.testing.expect(sess_content != null);
    const old_visitor = try a.dupe(u8, pixel.visitor_id);
    const old_session = try a.dupe(u8, pixel.session_id);
    try std.testing.expect(try pixel.updateToken(jwt2));
    try std.testing.expect(!std.mem.eql(u8, old_visitor, pixel.visitor_id));
    try std.testing.expect(!std.mem.eql(u8, old_session, pixel.session_id));
    try std.testing.expect(!try pixel.updateToken(jwt2));
}

test "telemetry payloads and gravity URL allowlist" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try std.testing.expectEqualStrings(
        "{\"foo\":1,\"experiment\":\"exp\",\"event\":\"shown\"}",
        try reportExperimentPayload(a, "\"foo\":1", "exp", "shown"),
    );
    try std.testing.expectEqualStrings("{\"provider\":\"openai\"}", try postByoTurnPayload(a, "openai"));
    try std.testing.expect(isGravityImpUrl("https://x.trygravity.ai/imp/1"));
    try std.testing.expect(isGravityImpUrl("https://trygravity.com/imp"));
    try std.testing.expect(!isGravityImpUrl("http://x.trygravity.ai/imp"));
    try std.testing.expect(!isGravityImpUrl("https://evil-trygravity.ai/x"));
    try std.testing.expect(!isGravityImpUrl("https://trygravity.ai:x@evil.example/"));
    try std.testing.expect(!isGravityImpUrl("https://trygravity.ai@evil.example/"));
    try std.testing.expect(!isGravityImpUrl("https://trygravity.ai:abc/"));
    try std.testing.expect(isGravityImpUrl("https://trygravity.ai:443/imp"));
    try std.testing.expect(!isGravityImpUrl(null));
}

test "json string escapes control characters" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const payload = try reportExperimentPayload(a, "", "ex\x01p", "ev");
    try std.testing.expectEqualStrings("{\"experiment\":\"ex\\u0001p\",\"event\":\"ev\"}", payload);
}
