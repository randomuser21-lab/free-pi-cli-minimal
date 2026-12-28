const std = @import("std");

fn isCombining(cp: u21) bool {
    return (cp >= 0x0300 and cp <= 0x036F) or
        (cp >= 0x1AB0 and cp <= 0x1AFF) or
        (cp >= 0x1DC0 and cp <= 0x1DFF) or
        (cp >= 0x20D0 and cp <= 0x20FF) or
        (cp >= 0xFE20 and cp <= 0xFE2F) or
        (cp >= 0xFE00 and cp <= 0xFE0F); // variation selectors
}

fn isWide(cp: u21) bool {
    return (cp >= 0x1100 and cp <= 0x115F) or
        (cp >= 0x2E80 and cp <= 0xA4CF and cp != 0x303F) or
        (cp >= 0xAC00 and cp <= 0xD7A3) or
        (cp >= 0xF900 and cp <= 0xFAFF) or
        (cp >= 0xFE10 and cp <= 0xFE19) or
        (cp >= 0xFE30 and cp <= 0xFE6F) or
        (cp >= 0xFF00 and cp <= 0xFF60) or
        (cp >= 0xFFE0 and cp <= 0xFFE6) or
        (cp >= 0x1F300 and cp <= 0x1FAFF) or
        (cp >= 0x1F000 and cp <= 0x1F02F) or
        (cp >= 0x20000 and cp <= 0x3FFFD);
}

/// Terminal cell width of one Unicode codepoint.
pub fn codepointWidth(cp: u21) usize {
    if (cp == 0) return 0;
    if (cp < 0x20 or (cp >= 0x7F and cp <= 0x9F)) return 0;
    if (isCombining(cp)) return 0;
    if (cp == 0x200B or cp == 0x200C or cp == 0x200D or cp == 0xFEFF) return 0;
    if (isWide(cp)) return 2;
    return 1;
}

/// Iterates UTF-8 codepoints, treating invalid bytes as a single-cell replacement.
pub const Iterator = struct {
    text: []const u8,
    pos: usize = 0,

    pub fn next(self: *Iterator) ?struct { cp: u21, start: usize, len: usize } {
        if (self.pos >= self.text.len) return null;
        const start = self.pos;
        const len = std.unicode.utf8ByteSequenceLength(self.text[start]) catch {
            self.pos += 1;
            return .{ .cp = 0xFFFD, .start = start, .len = 1 };
        };
        if (start + len > self.text.len) {
            self.pos += 1;
            return .{ .cp = 0xFFFD, .start = start, .len = 1 };
        }
        const cp = std.unicode.utf8Decode(self.text[start .. start + len]) catch {
            self.pos += 1;
            return .{ .cp = 0xFFFD, .start = start, .len = 1 };
        };
        self.pos += len;
        return .{ .cp = cp, .start = start, .len = len };
    }
};

/// Visible terminal width in cells. ANSI escape sequences are counted as zero
/// width so callers never over-fill a terminal with styled text.
pub fn visibleWidth(text: []const u8) usize {
    var total: usize = 0;
    var i: usize = 0;
    while (i < text.len) {
        if (text[i] == 0x1b) {
            if (i + 1 < text.len and text[i + 1] == '[') {
                i += 2;
                while (i < text.len) : (i += 1) {
                    const c = text[i];
                    if (c >= 0x40 and c <= 0x7e) {
                        i += 1;
                        break;
                    }
                }
                continue;
            }
            if (i + 1 < text.len and text[i + 1] == ']') {
                i += 2;
                while (i < text.len) : (i += 1) {
                    if (text[i] == 0x07) {
                        i += 1;
                        break;
                    }
                    if (text[i] == 0x1b and i + 1 < text.len and text[i + 1] == '\\') {
                        i += 2;
                        break;
                    }
                }
                continue;
            }
            i += 1;
            continue;
        }
        const len = std.unicode.utf8ByteSequenceLength(text[i]) catch {
            total += 1;
            i += 1;
            continue;
        };
        if (i + len > text.len) {
            total += 1;
            i += 1;
            continue;
        }
        const cp = std.unicode.utf8Decode(text[i .. i + len]) catch {
            total += 1;
            i += 1;
            continue;
        };
        total += codepointWidth(cp);
        i += len;
    }
    return total;
}

/// Truncate to at most `width` terminal cells, appending `ellipsis` (default
/// "…") when text had to be cut. ANSI CSI/OSC sequences are zero-width and
/// preserved. Returned memory belongs to `alloc`.
pub fn truncateToWidth(alloc: std.mem.Allocator, text: []const u8, width: usize, ellipsis: []const u8) ![]u8 {
    if (width == 0) return alloc.dupe(u8, "");
    const full = visibleWidth(text);
    if (full <= width) return alloc.dupe(u8, text);
    const ell_w = visibleWidth(ellipsis);
    if (ell_w > width) return alloc.dupe(u8, "");
    const limit = width - ell_w;
    var out = std.ArrayList(u8).empty;
    errdefer out.deinit(alloc);
    var i: usize = 0;
    var used: usize = 0;
    while (i < text.len) {
        if (text[i] == 0x1b) {
            if (i + 1 < text.len and text[i + 1] == '[') {
                var j = i + 2;
                while (j < text.len) : (j += 1) {
                    const c = text[j];
                    if (c >= 0x40 and c <= 0x7e) {
                        j += 1;
                        break;
                    }
                }
                try out.appendSlice(alloc, text[i..j]);
                i = j;
                continue;
            }
            if (i + 1 < text.len and text[i + 1] == ']') {
                var j = i + 2;
                while (j < text.len) : (j += 1) {
                    if (text[j] == 0x07) {
                        j += 1;
                        break;
                    }
                    if (text[j] == 0x1b and j + 1 < text.len and text[j + 1] == '\\') {
                        j += 2;
                        break;
                    }
                }
                try out.appendSlice(alloc, text[i..j]);
                i = j;
                continue;
            }
            i += 1;
            continue;
        }
        const len = std.unicode.utf8ByteSequenceLength(text[i]) catch {
            if (used + 1 > limit) break;
            try out.append(alloc, text[i]);
            used += 1;
            i += 1;
            continue;
        };
        if (i + len > text.len) {
            if (used + 1 > limit) break;
            try out.append(alloc, text[i]);
            used += 1;
            i += 1;
            continue;
        }
        const cp = std.unicode.utf8Decode(text[i .. i + len]) catch {
            if (used + 1 > limit) break;
            try out.append(alloc, text[i]);
            used += 1;
            i += 1;
            continue;
        };
        const w = codepointWidth(cp);
        if (used + w > limit) break;
        try out.appendSlice(alloc, text[i .. i + len]);
        used += w;
        i += len;
    }
    try out.appendSlice(alloc, ellipsis);
    return out.toOwnedSlice(alloc);
}

/// Pad to exactly `width` cells, on the right unless `right` is true.
pub fn fit(alloc: std.mem.Allocator, text: []const u8, width: usize, right: bool) ![]u8 {
    const clipped = try truncateToWidth(alloc, text, width, "…");
    defer alloc.free(clipped);
    var out = std.ArrayList(u8).empty;
    errdefer out.deinit(alloc);
    const w = visibleWidth(clipped);
    const pad = if (w < width) width - w else 0;
    if (right) {
        try out.appendNTimes(alloc, ' ', pad);
        try out.appendSlice(alloc, clipped);
    } else {
        try out.appendSlice(alloc, clipped);
        try out.appendNTimes(alloc, ' ', pad);
    }
    return out.toOwnedSlice(alloc);
}

test "ascii width" {
    try std.testing.expectEqual(@as(usize, 5), visibleWidth("hello"));
    try std.testing.expectEqual(@as(usize, 0), visibleWidth(""));
}

test "CJK and emoji are two cells" {
    try std.testing.expectEqual(@as(usize, 2), visibleWidth("界"));
    try std.testing.expectEqual(@as(usize, 4), visibleWidth("漢字"));
    try std.testing.expectEqual(@as(usize, 2), visibleWidth("🚀"));
    try std.testing.expectEqual(@as(usize, 6), visibleWidth("界界界"));
}

test "ANSI escapes are zero width" {
    try std.testing.expectEqual(@as(usize, 5), visibleWidth("\x1b[31mhello\x1b[0m"));
    try std.testing.expectEqual(@as(usize, 3), visibleWidth("\x1b]8;;https://x\x07abc\x1b]8;;\x07"));
}

test "truncate fits width" {
    const a = std.testing.allocator;
    const s1 = try truncateToWidth(a, "hello", 10, "…");
    defer a.free(s1);
    try std.testing.expectEqualStrings("hello", s1);

    const s2 = try truncateToWidth(a, "hello world", 5, "…");
    defer a.free(s2);
    try std.testing.expectEqualStrings("hell…", s2);
    try std.testing.expect(visibleWidth(s2) <= 5);

    const s3 = try truncateToWidth(a, "界界界", 5, "…");
    defer a.free(s3);
    try std.testing.expectEqualStrings("界界…", s3);
    try std.testing.expect(visibleWidth(s3) <= 5);
}

test "fit pads left and right" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try std.testing.expectEqualStrings("ab   ", try fit(a, "ab", 5, false));
    try std.testing.expectEqualStrings("   ab", try fit(a, "ab", 5, true));
}

test "truncate preserves ANSI escapes and keeps width" {
    const a = std.testing.allocator;
    const styled = "\x1b[31mhello world\x1b[0m";
    const cut = try truncateToWidth(a, styled, 6, "…");
    defer a.free(cut);
    try std.testing.expectEqualStrings("\x1b[31mhello…", cut);
    try std.testing.expectEqual(@as(usize, 6), visibleWidth(cut));
}
