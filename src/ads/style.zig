const std = @import("std");
const width_mod = @import("width.zig");

pub const AD_HOVER_COLOR = "warning";
pub const AD_HOVER_TTL_MS = 800;
pub const CARD_MIN_COLUMNS = 25;

pub const AdCreative = struct {
    headline: []const u8,
    body: []const u8,
    cta: []const u8,
    accent: []const u8 = "",
};

/// Structural subset of pi's Theme used for styling. Both callbacks receive
/// an allocator and return an owned string.
pub const Theme = struct {
    ctx: ?*anyopaque = null,
    fg_fn: *const fn (ctx: ?*anyopaque, alloc: std.mem.Allocator, color: []const u8, text: []const u8) anyerror![]u8,
    bold_fn: *const fn (ctx: ?*anyopaque, alloc: std.mem.Allocator, text: []const u8) anyerror![]u8,

    pub fn fg(self: Theme, alloc: std.mem.Allocator, color: []const u8, text: []const u8) ![]u8 {
        return self.fg_fn(self.ctx, alloc, color, text);
    }
    pub fn bold(self: Theme, alloc: std.mem.Allocator, text: []const u8) ![]u8 {
        return self.bold_fn(self.ctx, alloc, text);
    }
};

fn plainFg(_: ?*anyopaque, alloc: std.mem.Allocator, _: []const u8, text: []const u8) anyerror![]u8 {
    return alloc.dupe(u8, text);
}
fn plainBold(_: ?*anyopaque, alloc: std.mem.Allocator, text: []const u8) anyerror![]u8 {
    return alloc.dupe(u8, text);
}

/// Theme that passes text through unchanged (used by tests and plain terminals).
pub const plain_theme: Theme = .{ .fg_fn = plainFg, .bold_fn = plainBold };

/// Theme that wraps coloured text in ANSI SGR sequences.
pub const ansi_theme: Theme = .{ .fg_fn = ansiFg, .bold_fn = ansiBold };

fn colorCode(name: []const u8) []const u8 {
    if (std.mem.eql(u8, name, "error")) return "31";
    if (std.mem.eql(u8, name, "warning")) return "33";
    if (std.mem.eql(u8, name, "accent")) return "36";
    if (std.mem.eql(u8, name, "borderAccent")) return "36";
    if (std.mem.eql(u8, name, "dim")) return "2";
    if (std.mem.eql(u8, name, "muted")) return "2";
    return "39";
}
fn ansiFg(_: ?*anyopaque, alloc: std.mem.Allocator, color: []const u8, text: []const u8) anyerror![]u8 {
    return std.fmt.allocPrint(alloc, "\x1b[{s}m{s}\x1b[0m", .{ colorCode(color), text });
}
fn ansiBold(_: ?*anyopaque, alloc: std.mem.Allocator, text: []const u8) anyerror![]u8 {
    return std.fmt.allocPrint(alloc, "\x1b[1m{s}\x1b[0m", .{text});
}

/// Strip ANSI/OSC/C1/C0 control sequences from untrusted creative text.
/// Tabs, CR and LF collapse to a single space; leading/trailing spaces are trimmed.
pub fn sanitizeText(alloc: std.mem.Allocator, input: []const u8) ![]u8 {
    var out = std.ArrayList(u8).empty;
    errdefer out.deinit(alloc);

    var i: usize = 0;
    while (i < input.len) {
        if (input[i] == 0x1b) {
            if (i + 1 < input.len and input[i + 1] == ']') {
                var j = i + 2;
                var terminated = false;
                while (j < input.len) {
                    if (input[j] == 0x07) {
                        j += 1;
                        terminated = true;
                        break;
                    }
                    if (input[j] == 0x1b and j + 1 < input.len and input[j + 1] == '\\') {
                        j += 2;
                        terminated = true;
                        break;
                    }
                    j += 1;
                }
                if (terminated) {
                    i = j;
                    continue;
                }
                i += 1; // Unterminated: drop only ESC, like the TS regex.
                continue;
            }
            if (i + 1 < input.len and input[i + 1] == '[') {
                var j = i + 2;
                var terminated = false;
                while (j < input.len) : (j += 1) {
                    const c = input[j];
                    if (c >= 0x40 and c <= 0x7e) {
                        j += 1;
                        terminated = true;
                        break;
                    }
                }
                if (terminated) {
                    i = j;
                    continue;
                }
                i += 1;
                continue;
            }
            i += 1;
            continue;
        }

        const len = std.unicode.utf8ByteSequenceLength(input[i]) catch {
            try out.append(alloc, input[i]);
            i += 1;
            continue;
        };
        if (i + len > input.len) {
            try out.append(alloc, input[i]);
            i += 1;
            continue;
        }
        const cp = std.unicode.utf8Decode(input[i .. i + len]) catch {
            try out.append(alloc, input[i]);
            i += 1;
            continue;
        };
        i += len;

        if (cp >= 0x80 and cp <= 0x9f) continue; // C1 controls
        if (cp == '\t' or cp == '\r' or cp == '\n') {
            while (i < input.len) {
                const c = input[i];
                if (c == '\t' or c == '\r' or c == '\n') {
                    i += 1;
                } else break;
            }
            try out.append(alloc, ' ');
            continue;
        }
        if (cp < 0x20 or cp == 0x7f) continue;
        try out.appendSlice(alloc, input[i - len .. i]);
    }

    const trimmed = std.mem.trim(u8, out.items, " ");
    const result = try alloc.dupe(u8, trimmed);
    out.deinit(alloc);
    return result;
}

/// OSC 8 hyperlink. `id` is optional.
pub fn osc8(alloc: std.mem.Allocator, text: []const u8, url: []const u8, id: ?[]const u8) ![]u8 {
    if (id) |link_id| {
        return std.fmt.allocPrint(alloc, "\x1b]8;id={s};{s}\x07{s}\x1b]8;;\x07", .{ link_id, url, text });
    }
    return std.fmt.allocPrint(alloc, "\x1b]8;;{s}\x07{s}\x1b]8;;\x07", .{ url, text });
}

fn linkIdHex(url: []const u8) [12]u8 {
    var digest: [32]u8 = undefined;
    std.crypto.hash.sha2.Sha256.hash(url, &digest, .{});
    const hex = "0123456789abcdef";
    var out: [12]u8 = undefined;
    for (0..12) |i| {
        const byte = digest[i / 2];
        const nibble = if (i % 2 == 0) (byte >> 4) else (byte & 0x0f);
        out[i] = hex[nibble];
    }
    return out;
}

fn appendRepeated(alloc: std.mem.Allocator, out: *std.ArrayList(u8), ch: []const u8, count: usize) !void {
    for (0..count) |_| try out.appendSlice(alloc, ch);
}

/// Framed ad card: box-drawing border, glyph accent header, theme accent.
pub fn renderAdCard(
    alloc: std.mem.Allocator,
    creative: AdCreative,
    click_url: []const u8,
    theme: Theme,
    columns: usize,
    hovered: bool,
) ![][]u8 {
    const headline = try sanitizeText(alloc, creative.headline);
    const body = try sanitizeText(alloc, creative.body);
    const cta = try sanitizeText(alloc, creative.cta);
    const url = try sanitizeText(alloc, click_url);

    const inner_width = if (columns > 6) @max(20, columns - 6) else 20;
    const label = " Sponsored ";
    const top_rule_len = if (inner_width + 2 > label.len) inner_width + 2 - label.len else 0;

    var top_buf = std.ArrayList(u8).empty;
    defer top_buf.deinit(alloc);
    try top_buf.appendSlice(alloc, "┌");
    try top_buf.appendSlice(alloc, label);
    try appendRepeated(alloc, &top_buf, "─", top_rule_len);
    try top_buf.appendSlice(alloc, "┐");

    var bottom_buf = std.ArrayList(u8).empty;
    defer bottom_buf.deinit(alloc);
    try bottom_buf.appendSlice(alloc, "└");
    try appendRepeated(alloc, &bottom_buf, "─", inner_width + 2);
    try bottom_buf.appendSlice(alloc, "┘");

    const link_id = linkIdHex(url);
    const text_color = if (hovered) AD_HOVER_COLOR else "accent";
    const border_color = if (hovered) AD_HOVER_COLOR else "borderAccent";

    const RowOpts = struct { bold: bool = false, right: bool = false };
    const makeRow = struct {
        fn call(a: std.mem.Allocator, t: Theme, text: []const u8, iw: usize, tc: []const u8, bc: []const u8, o: RowOpts) ![]u8 {
            const plain = try width_mod.fit(a, text, iw, o.right);
            var styled = try t.fg(a, tc, plain);
            if (o.bold) styled = try t.bold(a, styled);
            const side = try t.fg(a, bc, "│");
            return std.fmt.allocPrint(a, "{s} {s} {s}", .{ side, styled, side });
        }
    }.call;

    const row_headline = try makeRow(alloc, theme, headline, inner_width, text_color, border_color, .{ .bold = true });
    const row_body = try makeRow(alloc, theme, body, inner_width, text_color, border_color, .{});
    const cta_text = try std.fmt.allocPrint(alloc, "▸ {s}", .{cta});
    const cta_left = !std.mem.startsWith(u8, headline, "░");
    const row_cta = try makeRow(alloc, theme, cta_text, inner_width, text_color, border_color, .{ .right = cta_left });

    const lines = try alloc.alloc([]u8, 5);
    // The reference colours the border text, then wraps the whole row in OSC 8.
    lines[0] = blk: {
        const linked = try osc8(alloc, top_buf.items, url, link_id[0..]);
        break :blk try theme.fg(alloc, border_color, linked);
    };
    lines[1] = try osc8(alloc, row_headline, url, link_id[0..]);
    lines[2] = try osc8(alloc, row_body, url, link_id[0..]);
    lines[3] = try osc8(alloc, row_cta, url, link_id[0..]);
    lines[4] = blk: {
        const linked = try osc8(alloc, bottom_buf.items, url, link_id[0..]);
        break :blk try theme.fg(alloc, border_color, linked);
    };
    return lines;
}

/// Below adMinColumns: one plain line, no frame.
pub fn renderPlainAdLine(
    alloc: std.mem.Allocator,
    creative: AdCreative,
    click_url: []const u8,
    theme: Theme,
    columns: usize,
) ![]u8 {
    const headline = try sanitizeText(alloc, creative.headline);
    const cta = try sanitizeText(alloc, creative.cta);
    const url = try sanitizeText(alloc, click_url);
    const raw = try std.fmt.allocPrint(alloc, "AD ▚ {s} — {s}", .{ headline, cta });
    const max_width = if (columns >= 2) columns - 2 else 0;
    const plain = try width_mod.truncateToWidth(alloc, raw, max_width, "…");
    const linked = try osc8(alloc, plain, url, null);
    return theme.fg(alloc, "dim", linked);
}

pub const PaintedCallback = struct {
    ctx: ?*anyopaque = null,
    func: *const fn (ctx: ?*anyopaque) void,
};

pub const AdWidget = struct {
    creative: AdCreative,
    click_url: []const u8,
    min_columns: usize,
    painted: bool = false,
    card_shown: bool = false,
    hovered: bool = false,
    /// Absolute ms deadline after which hover must be dropped (null = no timer armed).
    hover_deadline_ms: ?i64 = null,
    on_painted: ?PaintedCallback = null,

    pub fn init(creative: AdCreative, click_url: []const u8, min_columns: usize, on_painted: ?PaintedCallback) AdWidget {
        return .{ .creative = creative, .click_url = click_url, .min_columns = min_columns, .on_painted = on_painted };
    }

    /// Render at a live terminal width. Lines carry the one-column widget margin.
    pub fn render(self: *AdWidget, alloc: std.mem.Allocator, width: usize, theme: Theme) ![][]u8 {
        self.card_shown = width >= @max(self.min_columns, CARD_MIN_COLUMNS);
        if (width < 1) return alloc.alloc([]u8, 0);
        if (!self.painted) {
            self.painted = true;
            if (self.on_painted) |cb| cb.func(cb.ctx);
        }
        if (self.card_shown) {
            const lines = try renderAdCard(alloc, self.creative, self.click_url, theme, width, self.hovered);
            for (lines) |*line| {
                const prefixed = try std.fmt.allocPrint(alloc, " {s}", .{line.*});
                alloc.free(line.*);
                line.* = prefixed;
            }
            return lines;
        }
        const line = try renderPlainAdLine(alloc, self.creative, self.click_url, theme, width);
        defer alloc.free(line);
        const out = try alloc.alloc([]u8, 1);
        out[0] = try std.fmt.allocPrint(alloc, " {s}", .{line});
        return out;
    }

    /// A left press clears hover (click/selection falls through). Returns true if a repaint is needed.
    pub fn handleMousePressLeft(self: *AdWidget) bool {
        self.hover_deadline_ms = null;
        if (!self.hovered) return false;
        self.hovered = false;
        return true;
    }

    /// Mouse move claims the event and arms/refreshes the hover TTL.
    /// Returns true when the hover state changed (a repaint is needed).
    pub fn handleMouseMoveAt(self: *AdWidget, now_ms: i64) bool {
        if (!self.card_shown) return false;
        self.hover_deadline_ms = now_ms + AD_HOVER_TTL_MS;
        if (self.hovered) return false;
        self.hovered = true;
        return true;
    }

    /// Timestamp-free convenience: arms hover with no deadline (caller drives TTL
    /// via handleMouseMoveAt/expireHover when it has a clock).
    pub fn handleMouseMove(self: *AdWidget) bool {
        if (!self.card_shown or self.hovered) return false;
        self.hovered = true;
        return true;
    }

    /// Drop the highlight once the last move is older than AD_HOVER_TTL_MS.
    /// Returns true when a repaint is needed.
    pub fn expireHover(self: *AdWidget, now_ms: i64) bool {
        const deadline = self.hover_deadline_ms orelse return false;
        if (now_ms < deadline) return false;
        self.hover_deadline_ms = null;
        if (!self.hovered) return false;
        self.hovered = false;
        return true;
    }

    pub fn invalidate(_: *AdWidget) void {}
    pub fn dispose(self: *AdWidget) void {
        self.hover_deadline_ms = null;
        self.hovered = false;
    }
};

pub fn renderErrorLine(alloc: std.mem.Allocator, message: []const u8, theme: Theme) ![]u8 {
    return theme.fg(alloc, "error", message);
}

pub fn renderWarningLine(alloc: std.mem.Allocator, message: []const u8, theme: Theme) ![]u8 {
    return theme.fg(alloc, "warning", message);
}

test "sanitize strips OSC, CSI, controls and collapses whitespace" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try std.testing.expectEqualStrings("hello  world!", try sanitizeText(a, "\x1b[31mhello\x1b[0m\t\n world\x1b]8;;x\x07!"));
    try std.testing.expectEqualStrings("ab", try sanitizeText(a, " \t a\u{0085}b \r "));
    try std.testing.expectEqualStrings("plain", try sanitizeText(a, "plain\x00\x07\x7f"));
}

test "osc8 with and without id" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try std.testing.expectEqualStrings("\x1b]8;;https://x\x07hi\x1b]8;;\x07", try osc8(a, "hi", "https://x", null));
    try std.testing.expectEqualStrings("\x1b]8;id=abc;https://x\x07hi\x1b]8;;\x07", try osc8(a, "hi", "https://x", "abc"));
}

test "renderAdCard has five equal-width rows" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const creative = AdCreative{ .headline = "Try it", .body = "The best", .cta = "Learn more", .accent = "#fff" };
    const lines = try renderAdCard(a, creative, "https://api.freepi.ai/c/tok-1", plain_theme, 80, false);
    try std.testing.expectEqual(@as(usize, 5), lines.len);
    const w = width_mod.visibleWidth(lines[0]);
    try std.testing.expectEqual(@as(usize, 80 - 6 + 4), w);
    for (lines) |line| try std.testing.expectEqual(w, width_mod.visibleWidth(line));
    try std.testing.expect(std.mem.indexOf(u8, lines[0], " Sponsored ") != null);
    try std.testing.expect(std.mem.indexOf(u8, lines[1], "Try it") != null);
    try std.testing.expect(std.mem.indexOf(u8, lines[1], "id=") != null);
    try std.testing.expect(std.mem.endsWith(u8, lines[3], "▸ Learn more │\x1b]8;;\x07"));
}

test "CJK card fits within terminal width" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const creative = AdCreative{
        .headline = "界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界界",
        .body = "漢字漢字漢字漢字",
        .cta = "始める",
    };
    for ([_]usize{ 60, 80 }) |columns| {
        var widget = AdWidget.init(creative, "https://x/c/1", 60, null);
        const lines = try widget.render(a, columns, plain_theme);
        try std.testing.expectEqual(@as(usize, 5), lines.len);
        for (lines) |line| try std.testing.expect(width_mod.visibleWidth(line) <= columns);
    }
}

test "plain fallback and tiny widths" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const creative = AdCreative{ .headline = "Headline", .body = "Body", .cta = "Go" };
    var widget = AdWidget.init(creative, "https://x/c/1", 60, null);
    const tiny = try widget.render(a, 11, plain_theme);
    try std.testing.expectEqual(@as(usize, 1), tiny.len);
    try std.testing.expect(width_mod.visibleWidth(tiny[0]) <= 11);
    const none = try widget.render(a, 0, plain_theme);
    try std.testing.expectEqual(@as(usize, 0), none.len);
}

test "widget painted callback runs once on first non-empty render" {
    const Counter = struct {
        var n: usize = 0;
        fn inc(_: ?*anyopaque) void {
            n += 1;
        }
    };
    Counter.n = 0;
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var widget = AdWidget.init(.{ .headline = "h", .body = "b", .cta = "c" }, "https://x", 40, .{ .func = Counter.inc });
    _ = try widget.render(a, 0, plain_theme);
    try std.testing.expectEqual(@as(usize, 0), Counter.n);
    _ = try widget.render(a, 80, plain_theme);
    _ = try widget.render(a, 80, plain_theme);
    try std.testing.expectEqual(@as(usize, 1), Counter.n);
}

test "hover TTL expires and left press clears it" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var widget = AdWidget.init(.{ .headline = "h", .body = "b", .cta = "c" }, "https://x", 40, null);
    _ = try widget.render(a, 80, plain_theme);
    try std.testing.expect(widget.handleMouseMoveAt(1000));
    try std.testing.expect(!widget.expireHover(1799));
    try std.testing.expect(widget.hovered);
    try std.testing.expect(widget.expireHover(1800));
    try std.testing.expect(!widget.hovered);
    try std.testing.expect(widget.handleMouseMoveAt(2000));
    try std.testing.expect(widget.handleMousePressLeft());
    try std.testing.expect(!widget.hovered);
    try std.testing.expect(!widget.expireHover(9999));
}

test "unterminated escape drops only ESC" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try std.testing.expectEqualStrings("]8;;x", try sanitizeText(a, "\x1b]8;;x"));
    try std.testing.expectEqualStrings("hi[31", try sanitizeText(a, "\x1b[31mhi\x1b[31"));
}
