//! FreePi public ads/metering module (Zig port of reference/pi-ads-ts).
//!
//! Standalone: standard library only, compilable with `zig test src/ads/ads.zig`.
//! No global side effects and no TUI dependency; callers wire the returned
//! widgets/lines into their own UI and the HTTP functions into their own loop.

const std = @import("std");

pub const allowance = @import("allowance.zig");
pub const config = @import("config.zig");
pub const width = @import("width.zig");
pub const style = @import("style.zig");
pub const screen = @import("screen.zig");
pub const banner = @import("banner.zig");
pub const inline_ad = @import("inline.zig");
pub const turn = @import("turn.zig");
pub const meter = @import("meter.zig");
pub const credits = @import("credits.zig");
pub const errors = @import("errors.zig");
pub const gravity = @import("gravity.zig");
pub const api = @import("api.zig");
pub const notice = @import("notice.zig");
pub const secret = @import("secret.zig");

pub const Config = config.Config;
pub const AdCreative = style.AdCreative;
pub const Theme = style.Theme;
pub const plain_theme = style.plain_theme;
pub const ansi_theme = style.ansi_theme;

/// Minimal process-wide ads state bundle, matching the TS extension's
/// module-level state for callers that want one object.
pub const Ads = struct {
    cfg: Config,
    turn_state: turn.TurnState = .{},
    meter_state: meter.MeterState = .{},
    screen_state: screen.AdScreen = .{},

    pub fn load(env: ?*const std.process.Environ.Map) Ads {
        return .{ .cfg = config.loadConfig(env) };
    }

    pub fn startTurn(self: *Ads, io: std.Io) []const u8 {
        return self.turn_state.startTurn(io);
    }

    pub fn noteRenderedAd(self: *Ads, click_token: []const u8) void {
        self.turn_state.noteRenderedAd(click_token);
    }

    pub fn takeRenderedAdToken(self: *Ads) ?[]const u8 {
        return self.turn_state.takeRenderedAdToken();
    }

    pub fn setByoRun(self: *Ads, on: bool) void {
        self.turn_state.setByoRun(on);
    }

    pub fn resetMeter(self: *Ads) void {
        self.meter_state.reset();
    }
};

/// Init helper matching the task API sketch (reads env config).
pub fn init(env: ?*const std.process.Environ.Map) Ads {
    return Ads.load(env);
}

pub const BANNER_WIDGET_ID = banner.BANNER_WIDGET_ID;
pub const INLINE_WIDGET_ID = inline_ad.INLINE_WIDGET_ID;
pub const METER_WIDGET_ID = meter.METER_WIDGET_ID;
pub const METER_STATUS_KEY = meter.METER_STATUS_KEY;
pub const GRAVITY_PIXEL_ID = gravity.GRAVITY_PIXEL_ID;

test {
    _ = allowance;
    _ = config;
    _ = width;
    _ = style;
    _ = screen;
    _ = banner;
    _ = inline_ad;
    _ = turn;
    _ = meter;
    _ = credits;
    _ = errors;
    _ = gravity;
    _ = api;
    _ = notice;
    _ = secret;
}

test "init defaults and turn state" {
    var ads = init(null);
    try std.testing.expectEqual(@as(i64, 5), ads.cfg.ad_inline_turn_frequency);
    try std.testing.expectEqual(@as(i64, 60), ads.cfg.ad_min_columns);
    try std.testing.expectEqualStrings("https://api.freepi.ai", ads.cfg.base_url);
    const id = ads.startTurn(std.testing.io);
    try std.testing.expectEqual(@as(usize, 36), id.len);
    ads.noteRenderedAd("tok");
    try std.testing.expectEqualStrings("tok", ads.takeRenderedAdToken().?);
    try std.testing.expect(ads.takeRenderedAdToken() == null);
}
