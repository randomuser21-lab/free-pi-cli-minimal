// ad_context.zig — sélection du contexte publicitaire (x-ad-context).
//
// Les messages portent le fournisseur qui les a produits (`ai.Message.provider`).
// Tout message d'un fournisseur autre que free-pi (clé personnelle / BYO) ou
// d'origine inconnue (anciennes sessions) est privé : jamais envoyé comme
// contexte publicitaire. Si la dernière paire user/assistant est privée, ou si
// tout est privé/inconnu, on envoie explicitement `none` pour que le serveur
// n'utilise pas un contexte mémorisé d'un tour précédent.
const std = @import("std");
const ai = @import("ai_types.zig");
const ads = @import("ads/ads.zig");

pub fn isPrivateProvider(p: ?[]const u8) bool {
    const name = p orelse return true;
    return !std.mem.eql(u8, name, "free-pi");
}

pub const Selection = struct {
    user: ?[]const u8 = null,
    assistant: ?[]const u8 = null,
    saw_private: bool = false,
    latest_private: bool = false,
};

/// Latest user/assistant pair from `messages` (plus an optional new prompt).
pub fn select(messages: []const ai.Message, prompt: ?[]const u8) Selection {
    var sel = Selection{};
    var latest_user_checked = false;
    var latest_assistant_checked = false;
    if (prompt) |p| {
        if (std.mem.trim(u8, p, " \t\r\n").len > 0) {
            sel.user = p;
            latest_user_checked = true;
        }
    }
    var i: usize = messages.len;
    while (i > 0) : (i -= 1) {
        const m = messages[i - 1];
        const is_user = std.mem.eql(u8, m.role, "user");
        const is_assistant = std.mem.eql(u8, m.role, "assistant");
        if (!is_user and !is_assistant) continue;
        if (std.mem.trim(u8, m.content, " \t\r\n").len == 0) continue;
        const priv = isPrivateProvider(m.provider);
        if (is_user and !latest_user_checked) {
            latest_user_checked = true;
            if (priv) sel.latest_private = true;
        }
        if (is_assistant and !latest_assistant_checked) {
            latest_assistant_checked = true;
            if (priv) sel.latest_private = true;
        }
        if (priv) {
            sel.saw_private = true;
            continue;
        }
        if (is_user and sel.user == null) sel.user = m.content;
        if (is_assistant and sel.assistant == null) sel.assistant = m.content;
        if (sel.user != null and sel.assistant != null) break;
    }
    return sel;
}

/// Header value for a completion request: `none` when the run is on the user's
/// own key or the latest pair is private; null means omit the header (the
/// server keeps the pair it received on /ads/next).
pub fn completionHeader(messages: []const ai.Message, byo_run: bool) ?[]const u8 {
    if (byo_run) return ads.api.AD_CONTEXT_OPT_OUT;
    const sel = select(messages, null);
    if (sel.latest_private) return ads.api.AD_CONTEXT_OPT_OUT;
    return null;
}

/// Encoded x-ad-context for /ads/next: base64url JSON, `none`, or null.
pub fn buildForAds(
    alloc: std.mem.Allocator,
    messages: []const ai.Message,
    prompt: ?[]const u8,
    gravity_context_len: usize,
    byo_run: bool,
) ?[]u8 {
    if (byo_run) return alloc.dupe(u8, ads.api.AD_CONTEXT_OPT_OUT) catch null;
    const sel = select(messages, prompt);
    if (sel.latest_private) return alloc.dupe(u8, ads.api.AD_CONTEXT_OPT_OUT) catch null;
    if (sel.user == null and sel.assistant == null) {
        return if (sel.saw_private) (alloc.dupe(u8, ads.api.AD_CONTEXT_OPT_OUT) catch null) else null;
    }
    const enc = ads.api.encodeAdContext(alloc, sel.user, sel.assistant, gravity_context_len) catch
        return alloc.dupe(u8, ads.api.AD_CONTEXT_OPT_OUT) catch null;
    if (enc) |e| return e;
    return if (sel.saw_private) (alloc.dupe(u8, ads.api.AD_CONTEXT_OPT_OUT) catch null) else null;
}

test "private providers and unknown are excluded" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const msgs = [_]ai.Message{
        .{ .role = "user", .content = "QUESTION-PRIVEE-BYO", .provider = "openai" },
        .{ .role = "assistant", .content = "REPONSE-PRIVEE-BYO", .provider = "openai" },
    };
    const out = buildForAds(a, &msgs, null, 0, false).?;
    try std.testing.expectEqualStrings("none", out);
    try std.testing.expect(completionHeader(&msgs, false) != null);
}

test "free-pi pair is encoded and redacted" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const msgs = [_]ai.Message{
        .{ .role = "user", .content = "password=hunter2hunter2", .provider = "free-pi" },
        .{ .role = "assistant", .content = "ok", .provider = "free-pi" },
    };
    const out = buildForAds(a, &msgs, null, 0, false).?;
    const size = try std.base64.url_safe_no_pad.Decoder.calcSizeForSlice(out);
    const dec = try a.alloc(u8, size);
    try std.base64.url_safe_no_pad.Decoder.decode(dec, out);
    try std.testing.expect(std.mem.indexOf(u8, dec, "hunter2hunter2") == null);
    try std.testing.expect(std.mem.indexOf(u8, dec, "[REDACTED:secret]") != null);
    try std.testing.expect(completionHeader(&msgs, false) == null);
    try std.testing.expectEqualStrings("none", completionHeader(&msgs, true).?);
}

test "unknown provider is private" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const msgs = [_]ai.Message{
        .{ .role = "user", .content = "old message" },
        .{ .role = "assistant", .content = "old reply" },
    };
    try std.testing.expectEqualStrings("none", buildForAds(a, &msgs, null, 0, false).?);
}
