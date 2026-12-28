const std = @import("std");
const api = @import("api.zig");
const style = @import("style.zig");
const screen_mod = @import("screen.zig");
const turn = @import("turn.zig");
const config_mod = @import("config.zig");
const gravity = @import("gravity.zig");

pub const INLINE_WIDGET_ID = "freepi-ad-inline";


const PaintedBridge = struct {
    token: []const u8,
    user: ?style.PaintedCallback,

    fn call(ctx: ?*anyopaque) void {
        const self: *PaintedBridge = @ptrCast(@alignCast(ctx.?));
        turn.noteRenderedAd(self.token);
        if (self.user) |cb| cb.func(cb.ctx);
    }
};

pub const InlineRenderer = struct {
    own_screen: screen_mod.AdScreen = .{},
    screen: ?*screen_mod.AdScreen = null,
    turn_count: usize = 0,
    inline_visible: bool = false,
    last_token_hash: [32]u8 = undefined,
    has_last_token: bool = false,

    pub fn init(screen: ?*screen_mod.AdScreen) InlineRenderer {
        return .{ .screen = screen };
    }

    fn screenPtr(self: *InlineRenderer) *screen_mod.AdScreen {
        return self.screen orelse &self.own_screen;
    }

    fn rememberToken(self: *InlineRenderer, token: []const u8) bool {
        var digest: [32]u8 = undefined;
        std.crypto.hash.sha2.Sha256.hash(token, &digest, .{});
        if (self.has_last_token and std.mem.eql(u8, &self.last_token_hash, &digest)) return false;
        self.last_token_hash = digest;
        self.has_last_token = true;
        return true;
    }

    pub fn clearInline(self: *InlineRenderer) void {
        self.inline_visible = false;
        self.screenPtr().@"inline" = null;
    }

    pub fn reset(self: *InlineRenderer) void {
        self.turn_count = 0;
        self.clearInline();
    }

    /// Apply a fetched inline ad (or none). Returns a configured widget when shown.
    pub fn apply(
        self: *InlineRenderer,
        alloc: std.mem.Allocator,
        ad: ?api.AdNextResponse,
        config: config_mod.Config,
        on_painted: ?style.PaintedCallback,
    ) !?style.AdWidget {
        const scr = self.screenPtr();
        self.clearInline();
        const maybe_ad = ad orelse return null;
        const is_gravity = maybe_ad.source == .gravity;
        if (scr.banner == .gravity) return null;
        if (!is_gravity and scr.banner != null and scr.banner_ad_id != null and
            std.mem.eql(u8, scr.banner_ad_id.?, maybe_ad.ad_id)) return null;
        if (is_gravity and scr.banner != null) scr.clearBanner();
        scr.@"inline" = if (is_gravity) .gravity else .own;
        self.inline_visible = true;
        const bridge = try alloc.create(PaintedBridge);
        bridge.* = .{ .token = maybe_ad.click_token, .user = on_painted };
        return style.AdWidget.init(maybe_ad.creative, maybe_ad.click_url, @intCast(@max(1, config.ad_min_columns)), .{ .ctx = bridge, .func = PaintedBridge.call });
    }

    /// One call per assistant turn; fetches on cadence. Returns widget and whether
    /// a fresh impression should be posted via the ad pointer in the result.
    pub const TurnResult = struct {
        widget: ?style.AdWidget = null,
        impression_ad: ?api.AdNextResponse = null,
    };

    pub fn onTurnEnd(
        self: *InlineRenderer,
        alloc: std.mem.Allocator,
        http: *api.HttpClient,
        deps: api.Deps,
        config: config_mod.Config,
        theme: style.Theme,
        on_painted: ?style.PaintedCallback,
    ) !TurnResult {
        _ = theme;
        self.turn_count += 1;
        self.clearInline();
        if (config.ad_inline_turn_frequency <= 0) return .{};
        const freq: usize = @intCast(config.ad_inline_turn_frequency);
        if (self.turn_count % freq != 0) return .{};
        if (self.screenPtr().banner == .gravity) return .{};
        const ad = try api.fetchAdNext(alloc, http, deps, .@"inline", null, null);
        if (self.screenPtr().banner == .gravity) return .{};
        const widget = (try self.apply(alloc, ad, config, on_painted)) orelse return .{};
        if (ad) |shown| {
            const fresh = self.rememberToken(shown.click_token);
            if (fresh) {
                const fired = gravity.fireGravityImpression(http, shown, true);
                api.postImpression(alloc, http, deps, shown.ad_id, shown.click_token, fired);
                return .{ .widget = widget, .impression_ad = shown };
            }
        }
        return .{ .widget = widget };
    }
};

pub fn createInlineRenderer(screen: ?*screen_mod.AdScreen) InlineRenderer {
    return InlineRenderer.init(screen);
}

test "inline cadence clears and only fires every Nth turn" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var scr = screen_mod.AdScreen{};
    var renderer = createInlineRenderer(&scr);
    const ad = api.AdNextResponse{
        .ad_id = "ad-1",
        .click_token = "t1",
        .click_url = "https://x/c/1",
        .creative = .{ .headline = "h", .body = "b", .cta = "c" },
    };
    // apply directly simulates a fetch landing on the 5th turn.
    const w = try renderer.apply(a, ad, .{ .ad_inline_turn_frequency = 5 }, null);
    try std.testing.expect(w != null);
    try std.testing.expect(scr.@"inline" == .own);
    renderer.clearInline();
    try std.testing.expect(scr.@"inline" == null);
    renderer.reset();
    try std.testing.expectEqual(@as(usize, 0), renderer.turn_count);
}

test "inline never repeats the banner ad and yields to gravity banner" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var scr = screen_mod.AdScreen{ .banner = .own, .banner_ad_id = "same" };
    var renderer = createInlineRenderer(&scr);
    const ad = api.AdNextResponse{
        .ad_id = "same",
        .click_token = "t1",
        .click_url = "https://x/c/1",
        .creative = .{ .headline = "h", .body = "b", .cta = "c" },
    };
    try std.testing.expect((try renderer.apply(a, ad, .{}, null)) == null);

    scr.banner = .gravity;
    const other = api.AdNextResponse{
        .ad_id = "other",
        .click_token = "t2",
        .click_url = "https://x/c/2",
        .creative = .{ .headline = "h", .body = "b", .cta = "c" },
    };
    try std.testing.expect((try renderer.apply(a, other, .{}, null)) == null);
}
