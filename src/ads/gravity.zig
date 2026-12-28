const std = @import("std");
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

pub const GravityContextInput = struct {
    session_id: []const u8,
    user_id: []const u8,
    gruid: ?[]const u8 = null,
    grclid: ?[]const u8 = null,
    graid: ?[]const u8 = null,
};

/// Encode the Gravity context JSON and enforce the header size cap.
pub fn encodeGravityContext(alloc: std.mem.Allocator, input: GravityContextInput) !?[]u8 {
    var out = std.ArrayList(u8).empty;
    defer out.deinit(alloc);
    try out.appendSlice(alloc, "{\"sessionId\":");
    try appendJsonString(&out, alloc, input.session_id);
    try out.appendSlice(alloc, ",\"user\":{\"userId\":");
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
    try out.appendSlice(alloc, "}}");
    const encoded = try base64UrlEncode(alloc, out.items);
    if (encoded.len > GRAVITY_CONTEXT_MAX_BYTES) return null;
    return encoded;
}

/// Local Gravity pixel identity state: user hash and fallback session id.
pub const GravityPixel = struct {
    alloc: std.mem.Allocator,
    io: std.Io,
    user_hash: ?[]u8 = null,
    fallback_session: [36]u8 = undefined,
    has_session: bool = false,

    pub fn init(alloc: std.mem.Allocator, jwt: []const u8, env: ?*const std.process.Environ.Map, io: std.Io) !?GravityPixel {
        if (gravityPixelDisabled(env)) return null;
        const user_id = (try userIdFromJwt(alloc, jwt)) orelse return null;
        defer alloc.free(user_id);
        const hash = try sha256Hex(alloc, user_id);
        var self = GravityPixel{ .alloc = alloc, .io = io, .user_hash = hash };
        _ = self.resetSession();
        return self;
    }

    pub fn deinit(self: *GravityPixel) void {
        if (self.user_hash) |h| self.alloc.free(h);
        self.user_hash = null;
    }

    fn resetSession(self: *GravityPixel) []const u8 {
        var bytes: [16]u8 = undefined;
        std.Io.random(self.io, &bytes);
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = "0123456789abcdef";
        var pos: usize = 0;
        for (bytes, 0..) |b, i| {
            if (i == 4 or i == 6 or i == 8 or i == 10) {
                self.fallback_session[pos] = '-';
                pos += 1;
            }
            self.fallback_session[pos] = hex[b >> 4];
            self.fallback_session[pos + 1] = hex[b & 0x0f];
            pos += 2;
        }
        self.has_session = true;
        return self.fallback_session[0..];
    }

    pub fn context(self: *GravityPixel, alloc: std.mem.Allocator) !?[]u8 {
        const sess = if (self.has_session) self.fallback_session[0..] else self.resetSession();
        const hash: []const u8 = self.user_hash orelse "";
        return encodeGravityContext(alloc, .{ .session_id = sess, .user_id = hash });
    }

    /// Update identity after an in-session account switch. Returns true if changed.
    pub fn updateToken(self: *GravityPixel, jwt: []const u8) !bool {
        const user_id = (try userIdFromJwt(self.alloc, jwt)) orelse {
            if (self.user_hash == null) return false;
            if (self.user_hash) |h| self.alloc.free(h);
            self.user_hash = null;
            _ = self.resetSession();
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
        _ = self.resetSession();
        return true;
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
    try std.testing.expectEqualStrings("{\"sessionId\":\"sid\",\"user\":{\"userId\":\"hash\"}}", dec);
}

test "gravity pixel init and account switch" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const jwt1 = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c2VyLTEyMyJ9.sig";
    const jwt2 = "eyJhbGciOiJub25lIn0.eyJzdWIiOiJ1c2VyLTQ1NiJ9.sig";
    var pixel = (try GravityPixel.init(a, jwt1, null, std.testing.io)).?;
    defer pixel.deinit();
    const ctx = (try pixel.context(a)).?;
    try std.testing.expect(ctx.len > 0);
    try std.testing.expect(try pixel.updateToken(jwt2));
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
