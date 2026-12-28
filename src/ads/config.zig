const std = @import("std");

pub const DEFAULT_BASE_URL = "https://api.freepi.ai";
pub const DEFAULT_INLINE_TURN_FREQUENCY: i64 = 5;
pub const DEFAULT_MIN_COLUMNS: i64 = 60;

/// Client-only ad display config. Defaults and env var names match the TS.
pub const Config = struct {
    /// Show the inline ad card once every Nth assistant turn.
    ad_inline_turn_frequency: i64 = DEFAULT_INLINE_TURN_FREQUENCY,
    /// Minimum terminal width (columns) for the framed ad card.
    ad_min_columns: i64 = DEFAULT_MIN_COLUMNS,
    /// FreePi API base URL, overridable via FREEPI_BASE_URL.
    base_url: []const u8 = DEFAULT_BASE_URL,
};

pub fn getEnv(env: ?*const std.process.Environ.Map, key: []const u8) ?[]const u8 {
    const map = env orelse return null;
    return map.get(key);
}

/// Number.isInteger(Number(value)) semantics; blank/non-numeric fall back.
pub fn envInt(value: ?[]const u8, fallback: i64) i64 {
    const raw = value orelse return fallback;
    if (raw.len == 0) return fallback;
    const trimmed = std.mem.trim(u8, raw, " \t\r\n");
    if (trimmed.len == 0) return fallback;
    if (trimmed.len > 2 and (std.mem.startsWith(u8, trimmed, "0x") or std.mem.startsWith(u8, trimmed, "0X"))) {
        return std.fmt.parseInt(i64, trimmed[2..], 16) catch fallback;
    }
    const n = std.fmt.parseInt(i64, trimmed, 10) catch {
        const f = std.fmt.parseFloat(f64, trimmed) catch return fallback;
        if (!std.math.isFinite(f)) return fallback;
        if (@floor(f) != f) return fallback;
        if (f < @as(f64, @floatFromInt(std.math.minInt(i64))) or f > @as(f64, @floatFromInt(std.math.maxInt(i64)))) return fallback;
        return @intFromFloat(f);
    };
    return n;
}

pub fn loadConfig(env: ?*const std.process.Environ.Map) Config {
    const base = getEnv(env, "FREEPI_BASE_URL");
    return .{
        .ad_inline_turn_frequency = envInt(getEnv(env, "AD_INLINE_TURN_FREQUENCY"), DEFAULT_INLINE_TURN_FREQUENCY),
        .ad_min_columns = envInt(getEnv(env, "AD_MIN_COLUMNS"), DEFAULT_MIN_COLUMNS),
        .base_url = if (base) |b| (if (b.len > 0) b else DEFAULT_BASE_URL) else DEFAULT_BASE_URL,
    };
}

/// FREEPI_NO_GRAVITY_PIXEL accepts "1" (exact) or "true" (case-insensitive).
pub fn gravityPixelDisabled(env: ?*const std.process.Environ.Map) bool {
    const raw = getEnv(env, "FREEPI_NO_GRAVITY_PIXEL") orelse return false;
    if (std.mem.eql(u8, raw, "1")) return true;
    return std.ascii.eqlIgnoreCase(raw, "true");
}

test "loadConfig defaults" {
    const cfg = loadConfig(null);
    try std.testing.expectEqual(@as(i64, 5), cfg.ad_inline_turn_frequency);
    try std.testing.expectEqual(@as(i64, 60), cfg.ad_min_columns);
    try std.testing.expectEqualStrings(DEFAULT_BASE_URL, cfg.base_url);
}

test "loadConfig env overrides and fallbacks" {
    var map = std.process.Environ.Map.init(std.testing.allocator);
    defer map.deinit();
    try map.put("AD_INLINE_TURN_FREQUENCY", "7");
    try map.put("AD_MIN_COLUMNS", "3.5");
    try map.put("FREEPI_BASE_URL", "https://api.test");
    const cfg = loadConfig(&map);
    try std.testing.expectEqual(@as(i64, 7), cfg.ad_inline_turn_frequency);
    try std.testing.expectEqual(@as(i64, 60), cfg.ad_min_columns);
    try std.testing.expectEqualStrings("https://api.test", cfg.base_url);
}

test "envInt handles blank and decimal integers" {
    try std.testing.expectEqual(@as(i64, 5), envInt("", 5));
    try std.testing.expectEqual(@as(i64, 5), envInt(null, 5));
    try std.testing.expectEqual(@as(i64, 5), envInt("abc", 5));
    try std.testing.expectEqual(@as(i64, 12), envInt(" 12 ", 5));
    try std.testing.expectEqual(@as(i64, 12), envInt("12.0", 5));
    try std.testing.expectEqual(@as(i64, 5), envInt("12.5", 5));
}

test "gravityPixelDisabled forms" {
    var map = std.process.Environ.Map.init(std.testing.allocator);
    defer map.deinit();
    try std.testing.expect(!gravityPixelDisabled(&map));
    try map.put("FREEPI_NO_GRAVITY_PIXEL", "TRUE");
    try std.testing.expect(gravityPixelDisabled(&map));
    try map.put("FREEPI_NO_GRAVITY_PIXEL", "1");
    try std.testing.expect(gravityPixelDisabled(&map));
    try map.put("FREEPI_NO_GRAVITY_PIXEL", "2");
    try std.testing.expect(!gravityPixelDisabled(&map));
}
