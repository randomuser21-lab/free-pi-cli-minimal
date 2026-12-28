const std = @import("std");
const api = @import("api.zig");
const style = @import("style.zig");
const screen_mod = @import("screen.zig");
const turn = @import("turn.zig");
const config_mod = @import("config.zig");
const gravity = @import("gravity.zig");

pub const BANNER_WIDGET_ID = "freepi-ad";

pub const BannerCallback = struct {
    ctx: ?*anyopaque = null,
    func: *const fn (ctx: ?*anyopaque, click_url: ?[]const u8) void,
};


const PaintedBridge = struct {
    token: []const u8,
    user: ?style.PaintedCallback,

    fn call(ctx: ?*anyopaque) void {
        const self: *PaintedBridge = @ptrCast(@alignCast(ctx.?));
        turn.noteRenderedAd(self.token);
        if (self.user) |cb| cb.func(cb.ctx);
    }
};

pub const ApplyResult = struct {
    widget: ?style.AdWidget = null,
    impression_ad: ?api.AdNextResponse = null,
};

/// Per-extension-instance renderer. Remembers the last click token an
/// impression was posted for so a repaint never double-posts.
pub const BannerRenderer = struct {
    own_screen: screen_mod.AdScreen = .{},
    screen: ?*screen_mod.AdScreen = null,
    on_banner_ad: ?BannerCallback = null,
    is_active: bool = true,
    active: bool = true,
    last_token_hash: [32]u8 = undefined,
    has_last_token: bool = false,

    pub fn init(screen: ?*screen_mod.AdScreen, on_banner_ad: ?BannerCallback) BannerRenderer {
        return .{ .screen = screen, .on_banner_ad = on_banner_ad };
    }

    fn screenPtr(self: *BannerRenderer) *screen_mod.AdScreen {
        return self.screen orelse &self.own_screen;
    }

    fn notify(self: *BannerRenderer, click_url: ?[]const u8) void {
        if (self.on_banner_ad) |cb| cb.func(cb.ctx, click_url);
    }

    fn rememberToken(self: *BannerRenderer, token: []const u8) bool {
        var digest: [32]u8 = undefined;
        std.crypto.hash.sha2.Sha256.hash(token, &digest, .{});
        if (self.has_last_token and std.mem.eql(u8, &self.last_token_hash, &digest)) return false;
        self.last_token_hash = digest;
        self.has_last_token = true;
        return true;
    }

    /// Apply one fetched ad response (or none) to the banner slot. Pure besides
    /// state/callback side effects; suitable for tests and full render().
    pub fn apply(
        self: *BannerRenderer,
        alloc: std.mem.Allocator,
        ad: ?api.AdNextResponse,
        config: config_mod.Config,
        theme: style.Theme,
        on_painted: ?style.PaintedCallback,
    ) !ApplyResult {
        const scr = self.screenPtr();
        const maybe_ad = ad orelse {
            scr.clearBanner();
            scr.banner = null;
            scr.banner_ad_id = null;
            self.notify(null);
            return .{};
        };
        const is_gravity = maybe_ad.source == .gravity;
        if (scr.@"inline" == .gravity) {
            scr.clearBanner();
            self.notify(null);
            return .{};
        }
        if (is_gravity and scr.@"inline" != null) scr.clearInline();
        scr.banner = if (is_gravity) .gravity else .own;
        scr.banner_ad_id = maybe_ad.ad_id;

        // The widget only lays out when the TUI calls render(width); we return
        // the configured widget so the caller can paint it at live width.
        // First paint records the rendered ad token for the next completion.
        const bridge = try alloc.create(PaintedBridge);
        bridge.* = .{ .token = maybe_ad.click_token, .user = on_painted };
        const widget = style.AdWidget.init(maybe_ad.creative, maybe_ad.click_url, @intCast(@max(1, config.ad_min_columns)), .{ .ctx = bridge, .func = PaintedBridge.call });
        _ = theme;
        self.notify(maybe_ad.click_url);
        const fresh = self.rememberToken(maybe_ad.click_token);
        return .{ .widget = widget, .impression_ad = if (fresh) maybe_ad else null };
    }

    /// Fetch /ads/next for the banner slot, apply it, and post the impression.
    pub fn render(
        self: *BannerRenderer,
        alloc: std.mem.Allocator,
        http: *api.HttpClient,
        deps: api.Deps,
        config: config_mod.Config,
        theme: style.Theme,
        trigger: ?api.AdTrigger,
        ad_context: ?[]const u8,
        on_painted: ?style.PaintedCallback,
    ) !?style.AdWidget {
        const ad = try api.fetchAdNext(alloc, http, deps, .banner, trigger, ad_context);
        if (!self.is_active) return null;
        const applied = try self.apply(alloc, ad, config, theme, on_painted);
        if (applied.impression_ad) |imp_ad| {
            const fired = gravity.fireGravityImpression(http, imp_ad, true);
            api.postImpression(alloc, http, deps, imp_ad.ad_id, imp_ad.click_token, fired);
        }
        return applied.widget;
    }
};

pub fn createBannerRenderer(screen: ?*screen_mod.AdScreen, on_banner_ad: ?BannerCallback) BannerRenderer {
    return BannerRenderer.init(screen, on_banner_ad);
}

test "successful fetch notifies click_url" {
    const Collect = struct {
        var urls: [4]?[]const u8 = .{ null, null, null, null };
        var n: usize = 0;
        fn push(_: ?*anyopaque, url: ?[]const u8) void {
            if (n < urls.len) urls[n] = url;
            n += 1;
        }
    };
    Collect.n = 0;
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var banner = createBannerRenderer(null, .{ .func = Collect.push });
    const ad = api.AdNextResponse{
        .ad_id = "ad-1",
        .click_token = "tok-1",
        .click_url = "https://api.freepi.ai/c/tok-1",
        .creative = .{ .headline = "Try it", .body = "The best", .cta = "Learn more" },
    };
    const res = try banner.apply(a, ad, .{}, style.plain_theme, null);
    try std.testing.expect(res.widget != null);
    try std.testing.expect(res.impression_ad != null);
    try std.testing.expectEqualStrings("https://api.freepi.ai/c/tok-1", Collect.urls[0].?);
}

test "204 clears click url and state" {
    const Collect = struct {
        var last: ?[]const u8 = "unset";
        fn set(_: ?*anyopaque, url: ?[]const u8) void {
            last = url;
        }
    };
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var banner = createBannerRenderer(null, .{ .func = Collect.set });
    _ = try banner.apply(a, null, .{}, style.plain_theme, null);
    try std.testing.expect(Collect.last == null);
    try std.testing.expect(banner.screenPtr().banner == null);
}

test "success then 204 holder ends undefined and repaint dedups token" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var banner = createBannerRenderer(null, null);
    const ad = api.AdNextResponse{
        .ad_id = "ad-2",
        .click_token = "tok-2",
        .click_url = "https://api.freepi.ai/c/tok-2",
        .creative = .{ .headline = "h", .body = "b", .cta = "c" },
    };
    const r1 = try banner.apply(a, ad, .{}, style.plain_theme, null);
    try std.testing.expect(r1.impression_ad != null);
    const r2 = try banner.apply(a, ad, .{}, style.plain_theme, null);
    try std.testing.expect(r2.impression_ad == null);
    const r3 = try banner.apply(a, null, .{}, style.plain_theme, null);
    try std.testing.expect(r3.widget == null);
}

test "gravity banner clears an inline card" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var scr = screen_mod.AdScreen{ .@"inline" = .own };
    var banner = createBannerRenderer(&scr, null);
    const ad = api.AdNextResponse{
        .ad_id = "g-1",
        .click_token = "gt",
        .click_url = "https://x/c/1",
        .creative = .{ .headline = "h", .body = "b", .cta = "c" },
        .source = .gravity,
    };
    _ = try banner.apply(a, ad, .{}, style.plain_theme, null);
    try std.testing.expect(scr.@"inline" == null);
    try std.testing.expect(scr.banner == .gravity);
}

test "banner yields to a gravity inline card" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var scr = screen_mod.AdScreen{ .@"inline" = .gravity };
    var banner = createBannerRenderer(&scr, null);
    const ad = api.AdNextResponse{
        .ad_id = "own-1",
        .click_token = "t",
        .click_url = "https://x/c/2",
        .creative = .{ .headline = "h", .body = "b", .cta = "c" },
    };
    const r = try banner.apply(a, ad, .{}, style.plain_theme, null);
    try std.testing.expect(r.widget == null);
    try std.testing.expect(scr.banner == null);
}
