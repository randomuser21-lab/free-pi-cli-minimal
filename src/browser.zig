// browser.zig — ouverture de liens sûre (port de free-pi-cli/src/browser.ts + safe-url-open.ts).
const std = @import("std");
const util = @import("util.zig");

/// Normalise et valide l'URL : seuls http/https passent.
pub fn safeUrl(alloc: std.mem.Allocator, url: []const u8) ?[]u8 {
    if (url.len == 0) return null;
    const http = std.mem.startsWith(u8, url, "http://");
    const https = std.mem.startsWith(u8, url, "https://");
    if (!http and !https) return null;
    // refuse les caractères de contrôle / espaces bruts
    for (url) |c| {
        if (c <= 0x20 or c == 0x7f) return null;
    }
    return alloc.dupe(u8, url) catch null;
}

/// Ouvre l'URL dans le navigateur (best-effort). Retourne false si refusée/échec.
pub fn openBrowser(alloc: std.mem.Allocator, url: []const u8) bool {
    const safe = safeUrl(alloc, url) orelse return false;
    const opener: []const u8 = if (@import("builtin").os.tag == .macos) "open" else "xdg-open";
    const argv = [_][]const u8{ opener, safe };
    var child = std.process.spawn(util.io, .{
        .argv = &argv,
        .stdin = .ignore,
        .stdout = .ignore,
        .stderr = .ignore,
    }) catch return false;
    _ = child.wait(util.io) catch return false;
    return true;
}

test "safeUrl gate" {
    const t = std.testing;
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try t.expect(safeUrl(a, "https://freepi.ai/x") != null);
    try t.expect(safeUrl(a, "http://example.com") != null);
    try t.expect(safeUrl(a, "file:///etc/passwd") == null);
    try t.expect(safeUrl(a, "javascript:alert(1)") == null);
    try t.expect(safeUrl(a, "") == null);
}
