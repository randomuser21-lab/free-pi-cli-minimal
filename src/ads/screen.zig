const std = @import("std");

/// What ad is on screen right now, shared by the banner and inline renderers.
/// Gravity's publisher rule: no other ad may be visible beside a Gravity ad.
pub const Owner = enum { gravity, own };

pub const AdScreen = struct {
    banner: ?Owner = null,
    @"inline": ?Owner = null,
    banner_ad_id: ?[]const u8 = null,

    pub fn clearBanner(self: *AdScreen) void {
        self.banner = null;
        self.banner_ad_id = null;
    }

    pub fn clearInline(self: *AdScreen) void {
        self.@"inline" = null;
    }
};

test "screen clear helpers" {
    var s = AdScreen{ .banner = .gravity, .@"inline" = .own, .banner_ad_id = "ad-1" };
    s.clearInline();
    try std.testing.expect(s.@"inline" == null);
    try std.testing.expect(s.banner == .gravity);
    s.clearBanner();
    try std.testing.expect(s.banner == null and s.banner_ad_id == null);
}
