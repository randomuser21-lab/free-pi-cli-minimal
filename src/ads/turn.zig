const std = @import("std");
const api = @import("api.zig");

pub const TURN_HEADER = "x-turn-id";
pub const BYO_PROVIDER_IDS = [_][]const u8{ "openai", "anthropic", "opencode-go", "opencode", "openrouter" };

pub fn isByoProvider(id: ?[]const u8) bool {
    const value = id orelse return false;
    for (BYO_PROVIDER_IDS) |p| {
        if (std.mem.eql(u8, value, p)) return true;
    }
    return false;
}

pub const TurnState = struct {
    uuid_buf: [36]u8 = undefined,
    has_current: bool = false,
    byo_run: bool = false,
    rendered_ad_token: ?[]const u8 = null,

    pub fn startTurn(self: *TurnState, io: std.Io) []const u8 {
        var bytes: [16]u8 = undefined;
        std.Io.random(io, &bytes);
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = "0123456789abcdef";
        var pos: usize = 0;
        for (bytes, 0..) |b, i| {
            if (i == 4 or i == 6 or i == 8 or i == 10) {
                self.uuid_buf[pos] = '-';
                pos += 1;
            }
            self.uuid_buf[pos] = hex[b >> 4];
            self.uuid_buf[pos + 1] = hex[b & 0x0f];
            pos += 2;
        }
        self.has_current = true;
        return self.uuid_buf[0..];
    }

    pub fn currentTurnId(self: *const TurnState) ?[]const u8 {
        return if (self.has_current) self.uuid_buf[0..] else null;
    }

    pub fn setByoRun(self: *TurnState, on: bool) void {
        self.byo_run = on;
    }

    pub fn noteRenderedAd(self: *TurnState, click_token: []const u8) void {
        self.rendered_ad_token = click_token;
    }

    /// The token to send on this request, once.
    pub fn takeRenderedAdToken(self: *TurnState) ?[]const u8 {
        const t = self.rendered_ad_token;
        self.rendered_ad_token = null;
        return t;
    }

    /// Headers added by before_provider_headers when the request targets free-pi.
    pub fn applyProviderHeaders(self: *TurnState, alloc: std.mem.Allocator, headers: *std.ArrayList(std.http.Header)) !void {
        if (self.currentTurnId()) |id| {
            try headers.append(alloc, .{ .name = TURN_HEADER, .value = id });
        }
        if (self.takeRenderedAdToken()) |token| {
            try headers.append(alloc, .{ .name = api.AD_TOKEN_HEADER, .value = token });
        }
        if (self.byo_run) {
            try headers.append(alloc, .{ .name = api.AD_CONTEXT_HEADER, .value = api.AD_CONTEXT_OPT_OUT });
        }
    }
};

/// Process-wide module state (matches the TS module-level variables).
pub var global: TurnState = .{};

pub fn startTurn(io: std.Io) []const u8 {
    return global.startTurn(io);
}
pub fn currentTurnId() ?[]const u8 {
    return global.currentTurnId();
}
pub fn setByoRun(on: bool) void {
    global.setByoRun(on);
}
pub fn noteRenderedAd(click_token: []const u8) void {
    global.noteRenderedAd(click_token);
}
pub fn takeRenderedAdToken() ?[]const u8 {
    return global.takeRenderedAdToken();
}

test "turn id looks like UUID v4 and is current" {
    var state = TurnState{};
    const id = state.startTurn(std.testing.io);
    try std.testing.expectEqual(@as(usize, 36), id.len);
    try std.testing.expectEqual(@as(u8, '4'), id[14]);
    try std.testing.expectEqual(@as(u8, '-'), id[8]);
    try std.testing.expectEqualStrings(id, state.currentTurnId().?);
}

test "rendered token is taken once then cleared" {
    var state = TurnState{};
    state.noteRenderedAd("tok-1");
    try std.testing.expectEqualStrings("tok-1", state.takeRenderedAdToken().?);
    try std.testing.expect(state.takeRenderedAdToken() == null);
}

test "provider headers include turn id, token once, and bypass opt-out" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var state = TurnState{};
    _ = state.startTurn(std.testing.io);
    state.noteRenderedAd("tok-9");
    state.setByoRun(true);
    var headers = std.ArrayList(std.http.Header).empty;
    try state.applyProviderHeaders(a, &headers);
    try std.testing.expectEqual(@as(usize, 3), headers.items.len);
    try std.testing.expectEqualStrings("tok-9", headers.items[1].value);
    try std.testing.expectEqualStrings("none", headers.items[2].value);

    var headers2 = std.ArrayList(std.http.Header).empty;
    try state.applyProviderHeaders(a, &headers2);
    try std.testing.expectEqual(@as(usize, 2), headers2.items.len);
}

test "byo provider ids" {
    try std.testing.expect(isByoProvider("openai"));
    try std.testing.expect(!isByoProvider("freepi"));
    try std.testing.expect(!isByoProvider(null));
}
