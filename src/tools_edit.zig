// tools_edit.zig — edit / multi_edit. Split from tools.zig.
const std = @import("std");
const util = @import("util.zig");
const tjson = @import("tools_json.zig");
const tpath = @import("tools_path.zig");
const unicode_nfkc = @import("unicode_nfkc.zig");

const parseArgs = tjson.parseArgs;
const jstr = tjson.jstr;
const jbool = tjson.jbool;
const alias = tjson.alias;
const requireArgs = tjson.requireArgs;
const resolvePath = tpath.resolvePath;
const diskRead = tpath.diskRead;
const diskWrite = tpath.diskWrite;

const MAX_TOOL_OUTPUT = 24 * 1024;

pub const Result = struct {
    content: []const u8,
    is_error: bool = false,
};

fn capped(arena: std.mem.Allocator, body: []const u8, path: []const u8, total: usize) !Result {
    if (body.len <= MAX_TOOL_OUTPUT) return .{ .content = try arena.dupe(u8, body) };
    const keep = MAX_TOOL_OUTPUT / 2;
    const head = util.utf8Prefix(body, keep);
    const tail = util.utf8Suffix(body, keep);
    const omitted = body.len -| (head.len + tail.len);
    return .{ .content = try std.fmt.allocPrint(arena, "{s}\n...[{s} truncated at {d} bytes, omitted {d}, total {d}; use offset/limit]...\n{s}", .{
        head,
        path,
        MAX_TOOL_OUTPUT,
        omitted,
        total,
        tail,
    }) };
}

const ReplaceErr = error{ NotFound, NotUnique };

fn countMatches(hay: []const u8, needle: []const u8) usize {
    if (needle.len == 0) return 0;
    var n: usize = 0;
    var idx: usize = 0;
    while (std.mem.indexOfPos(u8, hay, idx, needle)) |found| {
        n += 1;
        idx = found + needle.len;
    }
    return n;
}

fn replaceAt(buf: *std.array_list.Managed(u8), pos: usize, old_len: usize, new_text: []const u8) !void {
    if (new_text.len == old_len) {
        @memcpy(buf.items[pos .. pos + new_text.len], new_text);
        return;
    }
    if (new_text.len > old_len) {
        const grow = new_text.len - old_len;
        try buf.resize(buf.items.len + grow);
        std.mem.copyBackwards(u8, buf.items[pos + new_text.len ..], buf.items[pos + old_len .. buf.items.len - grow]);
        @memcpy(buf.items[pos .. pos + new_text.len], new_text);
        return;
    }
    std.mem.copyForwards(u8, buf.items[pos + new_text.len ..], buf.items[pos + old_len ..]);
    try buf.resize(buf.items.len - (old_len - new_text.len));
    @memcpy(buf.items[pos .. pos + new_text.len], new_text);
}

fn stripLinePrefix(line: []const u8) []const u8 {
    var i: usize = 0;
    while (i < line.len and i < 6 and line[i] == ' ') i += 1;
    if (i == 0) return line;
    const digs = i;
    while (i < line.len and line[i] >= '0' and line[i] <= '9') i += 1;
    if (i == digs or i >= line.len or line[i] != '|') return line;
    return line[i + 1 ..];
}

fn stripReadLineNums(arena: std.mem.Allocator, s: []const u8) []const u8 {
    var aw = std.Io.Writer.Allocating.init(arena);
    var it = std.mem.splitScalar(u8, s, '\n');
    var first = true;
    var stripped_any = false;
    while (it.next()) |line| {
        if (!first) aw.writer.writeByte('\n') catch |err| util.debugCatch("stripLine.nl", err);
        first = false;
        const cut = stripLinePrefix(line);
        if (cut.ptr != line.ptr) stripped_any = true;
        aw.writer.writeAll(cut) catch |err| util.debugCatch("stripLine.cut", err);
    }
    if (!stripped_any) return s;
    return aw.toOwnedSlice() catch s;
}

fn stripCr(arena: std.mem.Allocator, s: []const u8) []const u8 {
    if (std.mem.indexOfScalar(u8, s, '\r') == null) return s;
    var out = std.array_list.Managed(u8).init(arena);
    for (s) |b| {
        if (b != '\r') out.append(b) catch return s;
    }
    return out.toOwnedSlice() catch s;
}

fn toCrlf(arena: std.mem.Allocator, s: []const u8) []const u8 {
    var out = std.array_list.Managed(u8).init(arena);
    for (s) |b| {
        if (b == '\n') out.append('\r') catch return s;
        out.append(b) catch return s;
    }
    return out.toOwnedSlice() catch s;
}

fn prepareEdit(arena: std.mem.Allocator, hay: []const u8, old_text: []const u8, new_text: []const u8) struct { old: []const u8, new: []const u8 } {
    if (countMatches(hay, old_text) > 0) return .{ .old = old_text, .new = new_text };
    const so = stripReadLineNums(arena, old_text);
    if (countMatches(hay, so) > 0) {
        return .{ .old = so, .new = stripReadLineNums(arena, new_text) };
    }
    // CRLF 规范化容错: 若 hay 为纯 LF 且 old_text 带 \r, 剥离 \r 后再匹配
    const nocr_old = stripCr(arena, so);
    if (countMatches(hay, nocr_old) > 0) {
        return .{ .old = nocr_old, .new = stripCr(arena, stripReadLineNums(arena, new_text)) };
    }
    // CRLF 文件 + LF 多行 old_text: 转成 CRLF 再匹配,保留文件原有换行风格
    if (std.mem.indexOf(u8, hay, "\r\n") != null and std.mem.indexOfScalar(u8, so, '\r') == null and std.mem.indexOfScalar(u8, so, '\n') != null) {
        const crlf_old = toCrlf(arena, so);
        if (countMatches(hay, crlf_old) > 0) {
            return .{ .old = crlf_old, .new = toCrlf(arena, stripCr(arena, stripReadLineNums(arena, new_text))) };
        }
    }
    if (!std.mem.eql(u8, so, old_text)) {
        return .{ .old = so, .new = stripReadLineNums(arena, new_text) };
    }
    return .{ .old = old_text, .new = new_text };
}

fn firstNeedleLine(s: []const u8) []const u8 {
    const t = std.mem.trim(u8, s, " \t\r\n");
    if (std.mem.indexOfScalar(u8, t, '\n')) |nl| return std.mem.trimEnd(u8, t[0..nl], " \t\r");
    return t;
}

fn hintMissing(arena: std.mem.Allocator, hay: []const u8, needle: []const u8) []const u8 {
    const key0 = firstNeedleLine(needle);
    if (key0.len < 2) return "";
    var n = @min(key0.len, 48);
    var pos: ?usize = null;
    while (n >= 2) {
        pos = std.mem.indexOf(u8, hay, key0[0..n]);
        if (pos != null) break;
        n = if (n > 8) n * 3 / 4 else n - 1;
    }
    const at = pos orelse return "";
    var start = at;
    while (start > 0 and hay[start - 1] != '\n') start -= 1;
    if (start > 0) {
        var p = start - 1;
        while (p > 0 and hay[p - 1] != '\n') p -= 1;
        start = p;
    }
    var end = at;
    var lines: usize = 0;
    while (end < hay.len and lines < 3) : (end += 1) {
        if (hay[end] == '\n') lines += 1;
    }
    return std.fmt.allocPrint(arena, "\nnearest:\n{s}", .{hay[start..end]}) catch "";
}

fn applyReplace(buf: *std.array_list.Managed(u8), old_text: []const u8, new_text: []const u8, replace_all: bool) !usize {
    if (old_text.len == 0) return error.NotFound;
    const count = countMatches(buf.items, old_text);
    if (count == 0) return error.NotFound;
    if (count > 1 and !replace_all) return error.NotUnique;
    var left = count;
    var idx: usize = 0;
    while (left > 0) : (left -= 1) {
        const pos = std.mem.indexOfPos(u8, buf.items, idx, old_text) orelse return error.NotFound;
        try replaceAt(buf, pos, old_text.len, new_text);
        idx = pos + new_text.len;
    }
    return count;
}

const PiEdit = struct {
    old_text: []const u8,
    new_text: []const u8,
};

const Replacement = struct {
    edit_index: usize,
    match_index: usize,
    match_len: usize,
    new_text: []const u8,
};

const FuzzyMatch = struct {
    found: bool,
    index: usize,
    match_len: usize,
    used_fuzzy: bool,
    content_for_replacement: []const u8,
};

const LineSpan = struct {
    start: usize,
    end: usize,
};

fn piNormalizeToLF(arena: std.mem.Allocator, text: []const u8) ![]const u8 {
    if (std.mem.indexOfScalar(u8, text, '\r') == null) return text;
    var out = std.array_list.Managed(u8).init(arena);
    var i: usize = 0;
    while (i < text.len) : (i += 1) {
        if (text[i] == '\r') {
            if (i + 1 < text.len and text[i + 1] == '\n') continue;
            try out.append('\n');
        } else {
            try out.append(text[i]);
        }
    }
    return out.toOwnedSlice();
}

fn piDetectLineEnding(content: []const u8) []const u8 {
    const crlf_idx = std.mem.indexOf(u8, content, "\r\n");
    const lf_idx = std.mem.indexOfScalar(u8, content, '\n');
    if (lf_idx == null) return "\n";
    if (crlf_idx == null) return "\n";
    return if (crlf_idx.? < lf_idx.?) "\r\n" else "\n";
}

fn piRestoreLineEndings(arena: std.mem.Allocator, text: []const u8, ending: []const u8) ![]const u8 {
    if (!std.mem.eql(u8, ending, "\r\n")) return text;
    var out = std.array_list.Managed(u8).init(arena);
    for (text) |c| {
        if (c == '\n') try out.append('\r');
        try out.append(c);
    }
    return out.toOwnedSlice();
}

fn piSplitBom(raw: []const u8) struct { bom: []const u8, text: []const u8 } {
    if (raw.len >= 3 and raw[0] == 0xef and raw[1] == 0xbb and raw[2] == 0xbf) {
        return .{ .bom = raw[0..3], .text = raw[3..] };
    }
    return .{ .bom = "", .text = raw };
}

fn isJsWhitespace(cp: u21) bool {
    return switch (cp) {
        0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020 => true,
        0x00a0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff => true,
        0x2000...0x200a => true,
        else => false,
    };
}

fn piTrimEndJs(line: []const u8) []const u8 {
    var i: usize = 0;
    var end: usize = 0;
    while (i < line.len) {
        const len = std.unicode.utf8ByteSequenceLength(line[i]) catch 1;
        if (i + len > line.len) {
            end = line.len;
            break;
        }
        const cp = std.unicode.utf8Decode(line[i .. i + len]) catch {
            end = i + len;
            i += len;
            continue;
        };
        if (!isJsWhitespace(cp)) end = i + len;
        i += len;
    }
    return line[0..end];
}

fn piNormalizeForFuzzyMatch(arena: std.mem.Allocator, text: []const u8) ![]const u8 {
    const nfkc = try unicode_nfkc.normalize(arena, text);
    var trimmed = std.array_list.Managed(u8).init(arena);
    var lines = std.mem.splitScalar(u8, nfkc, '\n');
    var first = true;
    while (lines.next()) |line| {
        if (!first) try trimmed.append('\n');
        first = false;
        try trimmed.appendSlice(piTrimEndJs(line));
    }
    var out = std.array_list.Managed(u8).init(arena);
    var i: usize = 0;
    while (i < trimmed.items.len) {
        const len = std.unicode.utf8ByteSequenceLength(trimmed.items[i]) catch 1;
        if (i + len > trimmed.items.len) {
            try out.append(trimmed.items[i]);
            i += 1;
            continue;
        }
        const cp = std.unicode.utf8Decode(trimmed.items[i .. i + len]) catch {
            try out.appendSlice(trimmed.items[i .. i + len]);
            i += len;
            continue;
        };
        const replacement: ?u21 = switch (cp) {
            0x2018, 0x2019, 0x201a, 0x201b => '\'',
            0x201c, 0x201d, 0x201e, 0x201f => '"',
            0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2212 => '-',
            0x00a0, 0x2002...0x200a, 0x202f, 0x205f, 0x3000 => ' ',
            else => null,
        };
        if (replacement) |r| {
            var buf: [4]u8 = undefined;
            const n = std.unicode.utf8Encode(r, &buf) catch 1;
            try out.appendSlice(buf[0..n]);
        } else {
            try out.appendSlice(trimmed.items[i .. i + len]);
        }
        i += len;
    }
    return out.toOwnedSlice();
}

fn piFuzzyFindText(arena: std.mem.Allocator, content: []const u8, old_text: []const u8) !FuzzyMatch {
    if (std.mem.indexOf(u8, content, old_text)) |idx| {
        return .{ .found = true, .index = idx, .match_len = old_text.len, .used_fuzzy = false, .content_for_replacement = content };
    }
    const fuzzy_content = try piNormalizeForFuzzyMatch(arena, content);
    const fuzzy_old = try piNormalizeForFuzzyMatch(arena, old_text);
    if (std.mem.indexOf(u8, fuzzy_content, fuzzy_old)) |idx| {
        return .{ .found = true, .index = idx, .match_len = fuzzy_old.len, .used_fuzzy = true, .content_for_replacement = fuzzy_content };
    }
    return .{ .found = false, .index = 0, .match_len = 0, .used_fuzzy = false, .content_for_replacement = content };
}

fn piCountOccurrences(arena: std.mem.Allocator, content: []const u8, old_text: []const u8) !usize {
    const fuzzy_content = try piNormalizeForFuzzyMatch(arena, content);
    const fuzzy_old = try piNormalizeForFuzzyMatch(arena, old_text);
    if (fuzzy_old.len == 0) return 0;
    var n: usize = 0;
    var idx: usize = 0;
    while (std.mem.indexOfPos(u8, fuzzy_content, idx, fuzzy_old)) |found| {
        n += 1;
        idx = found + fuzzy_old.len;
    }
    return n;
}

fn piApplyReplacements(arena: std.mem.Allocator, content: []const u8, replacements: []const Replacement, offset: usize) ![]const u8 {
    var out = std.array_list.Managed(u8).init(arena);
    var pos: usize = 0;
    for (replacements) |r| {
        const start = r.match_index - offset;
        if (start < pos or start > content.len) continue;
        try out.appendSlice(content[pos..start]);
        try out.appendSlice(r.new_text);
        pos = start + r.match_len;
    }
    if (pos <= content.len) try out.appendSlice(content[pos..]);
    return out.toOwnedSlice();
}

fn piSplitLinesWithEndings(arena: std.mem.Allocator, content: []const u8) ![]const []const u8 {
    var out = std.array_list.Managed([]const u8).init(arena);
    var pos: usize = 0;
    while (pos < content.len) {
        if (std.mem.indexOfScalarPos(u8, content, pos, '\n')) |nl| {
            try out.append(content[pos .. nl + 1]);
            pos = nl + 1;
        } else {
            try out.append(content[pos..]);
            break;
        }
    }
    return out.toOwnedSlice();
}

fn piGetLineSpans(arena: std.mem.Allocator, content: []const u8) ![]const LineSpan {
    const lines = try piSplitLinesWithEndings(arena, content);
    const spans = try arena.alloc(LineSpan, lines.len);
    var offset: usize = 0;
    for (lines, 0..) |line, i| {
        spans[i] = .{ .start = offset, .end = offset + line.len };
        offset += line.len;
    }
    return spans;
}

fn piGetReplacementLineRange(spans: []const LineSpan, r: Replacement) !struct { start_line: usize, end_line: usize } {
    var start_line: ?usize = null;
    for (spans, 0..) |span, i| {
        if (r.match_index >= span.start and r.match_index < span.end) {
            start_line = i;
            break;
        }
    }
    const sl = start_line orelse return error.RangeOutside;
    var end_line = sl;
    const replacement_end = r.match_index + r.match_len;
    while (end_line < spans.len and spans[end_line].end < replacement_end) end_line += 1;
    if (end_line >= spans.len) return error.RangeOutside;
    return .{ .start_line = sl, .end_line = end_line + 1 };
}

fn piReplacementLess(_: void, a: Replacement, b: Replacement) bool {
    return a.match_index < b.match_index;
}

fn piApplyReplacementsPreservingUnchangedLines(arena: std.mem.Allocator, original_content: []const u8, base_content: []const u8, replacements: []const Replacement) ![]const u8 {
    const original_lines = try piSplitLinesWithEndings(arena, original_content);
    const base_spans = try piGetLineSpans(arena, base_content);
    if (original_lines.len != base_spans.len) return error.LineCountMismatch;
    const sorted = try arena.dupe(Replacement, replacements);
    std.mem.sort(Replacement, sorted, {}, piReplacementLess);
    const Group = struct {
        start_line: usize,
        end_line: usize,
        replacements: std.array_list.Managed(Replacement),
    };
    var groups = std.array_list.Managed(Group).init(arena);
    for (sorted) |r| {
        const range = piGetReplacementLineRange(base_spans, r) catch return error.RangeOutside;
        if (groups.items.len > 0 and range.start_line < groups.items[groups.items.len - 1].end_line) {
            var g = &groups.items[groups.items.len - 1];
            g.end_line = @max(g.end_line, range.end_line);
            try g.replacements.append(r);
        } else {
            var list = std.array_list.Managed(Replacement).init(arena);
            try list.append(r);
            try groups.append(.{ .start_line = range.start_line, .end_line = range.end_line, .replacements = list });
        }
    }
    var out = std.array_list.Managed(u8).init(arena);
    var original_line_index: usize = 0;
    for (groups.items) |g| {
        for (original_lines[original_line_index..g.start_line]) |line| try out.appendSlice(line);
        const group_start = base_spans[g.start_line].start;
        const group_end = base_spans[g.end_line - 1].end;
        const applied = try piApplyReplacements(arena, base_content[group_start..group_end], g.replacements.items, group_start);
        try out.appendSlice(applied);
        original_line_index = g.end_line;
    }
    for (original_lines[original_line_index..]) |line| try out.appendSlice(line);
    return out.toOwnedSlice();
}

const PiApplyResult = union(enum) {
    ok: struct { base_content: []const u8, new_content: []const u8 },
    err: []const u8,
};

fn piApplyEditsToNormalizedContent(arena: std.mem.Allocator, normalized_content: []const u8, edits: []const PiEdit, path: []const u8) !PiApplyResult {
    for (edits, 0..) |e, i| {
        if (e.old_text.len == 0) {
            if (edits.len == 1) return .{ .err = try std.fmt.allocPrint(arena, "oldText must not be empty in {s}.", .{path}) };
            return .{ .err = try std.fmt.allocPrint(arena, "edits[{d}].oldText must not be empty in {s}.", .{ i, path }) };
        }
    }
    var used_fuzzy = false;
    for (edits) |e| {
        const m = try piFuzzyFindText(arena, normalized_content, e.old_text);
        if (m.used_fuzzy) used_fuzzy = true;
    }
    const replacement_base = if (used_fuzzy) try piNormalizeForFuzzyMatch(arena, normalized_content) else normalized_content;
    var matched = std.array_list.Managed(Replacement).init(arena);
    for (edits, 0..) |e, i| {
        const m = try piFuzzyFindText(arena, replacement_base, e.old_text);
        if (!m.found) {
            if (edits.len == 1) return .{ .err = try std.fmt.allocPrint(arena, "Could not find the exact text in {s}. The old text must match exactly including all whitespace and newlines.", .{path}) };
            return .{ .err = try std.fmt.allocPrint(arena, "Could not find edits[{d}] in {s}. The oldText must match exactly including all whitespace and newlines.", .{ i, path }) };
        }
        const occurrences = try piCountOccurrences(arena, replacement_base, e.old_text);
        if (occurrences > 1) {
            if (edits.len == 1) return .{ .err = try std.fmt.allocPrint(arena, "Found {d} occurrences of the text in {s}. The text must be unique. Please provide more context to make it unique.", .{ occurrences, path }) };
            return .{ .err = try std.fmt.allocPrint(arena, "Found {d} occurrences of edits[{d}] in {s}. Each oldText must be unique. Please provide more context to make it unique.", .{ occurrences, i, path }) };
        }
        try matched.append(.{ .edit_index = i, .match_index = m.index, .match_len = m.match_len, .new_text = e.new_text });
    }
    std.mem.sort(Replacement, matched.items, {}, piReplacementLess);
    var k: usize = 1;
    while (k < matched.items.len) : (k += 1) {
        const prev = matched.items[k - 1];
        const cur = matched.items[k];
        if (prev.match_index + prev.match_len > cur.match_index) {
            return .{ .err = try std.fmt.allocPrint(arena, "edits[{d}] and edits[{d}] overlap in {s}. Merge them into one edit or target disjoint regions.", .{ prev.edit_index, cur.edit_index, path }) };
        }
    }
    const new_content = if (used_fuzzy) blk: {
        break :blk piApplyReplacementsPreservingUnchangedLines(arena, normalized_content, replacement_base, matched.items) catch |err| switch (err) {
            error.LineCountMismatch => return .{ .err = "Cannot preserve unchanged lines because the base content has a different line count." },
            error.RangeOutside => return .{ .err = "Replacement range is outside the base content." },
            else => return err,
        };
    } else try piApplyReplacements(arena, replacement_base, matched.items, 0);
    if (std.mem.eql(u8, normalized_content, new_content)) {
        if (edits.len == 1) return .{ .err = try std.fmt.allocPrint(arena, "No changes made to {s}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.", .{path}) };
        return .{ .err = try std.fmt.allocPrint(arena, "No changes made to {s}. The replacements produced identical content.", .{path}) };
    }
    return .{ .ok = .{ .base_content = normalized_content, .new_content = new_content } };
}

const DiffComponent = struct {
    count: usize,
    added: bool,
    removed: bool,
    previous: ?*DiffComponent,
};

const DiffPath = struct {
    old_pos: isize,
    last: ?*DiffComponent,
};

const DiffPart = struct {
    value: []const u8,
    added: bool = false,
    removed: bool = false,
};

fn piTokenizeLines(arena: std.mem.Allocator, content: []const u8) ![]const []const u8 {
    var out = std.array_list.Managed([]const u8).init(arena);
    var pos: usize = 0;
    while (pos < content.len) {
        if (std.mem.indexOfScalarPos(u8, content, pos, '\n')) |nl| {
            try out.append(content[pos .. nl + 1]);
            pos = nl + 1;
        } else {
            try out.append(content[pos..]);
            break;
        }
    }
    return out.toOwnedSlice();
}

fn piAddToPath(arena: std.mem.Allocator, path: DiffPath, added: bool, removed: bool, old_pos_inc: isize) !DiffPath {
    if (path.last) |last| {
        if (last.added == added and last.removed == removed) {
            const comp = try arena.create(DiffComponent);
            comp.* = .{ .count = last.count + 1, .added = added, .removed = removed, .previous = last.previous };
            return .{ .old_pos = path.old_pos + old_pos_inc, .last = comp };
        }
    }
    const comp = try arena.create(DiffComponent);
    comp.* = .{ .count = 1, .added = added, .removed = removed, .previous = path.last };
    return .{ .old_pos = path.old_pos + old_pos_inc, .last = comp };
}

fn piExtractCommon(arena: std.mem.Allocator, path: *DiffPath, new_tokens: []const []const u8, old_tokens: []const []const u8, diag: isize) !isize {
    const new_len: isize = @intCast(new_tokens.len);
    const old_len: isize = @intCast(old_tokens.len);
    var old_pos = path.old_pos;
    var new_pos = old_pos - diag;
    var common: usize = 0;
    while (new_pos + 1 < new_len and old_pos + 1 < old_len and
        std.mem.eql(u8, old_tokens[@intCast(old_pos + 1)], new_tokens[@intCast(new_pos + 1)]))
    {
        new_pos += 1;
        old_pos += 1;
        common += 1;
    }
    if (common > 0) {
        const comp = try arena.create(DiffComponent);
        comp.* = .{ .count = common, .added = false, .removed = false, .previous = path.last };
        path.last = comp;
    }
    path.old_pos = old_pos;
    return new_pos;
}

fn piBuildValues(arena: std.mem.Allocator, last: ?*DiffComponent, new_tokens: []const []const u8, old_tokens: []const []const u8) ![]DiffPart {
    var comps = std.array_list.Managed(*DiffComponent).init(arena);
    var cur = last;
    while (cur) |c| {
        try comps.append(c);
        cur = c.previous;
    }
    std.mem.reverse(*DiffComponent, comps.items);
    var out = std.array_list.Managed(DiffPart).init(arena);
    var new_pos: usize = 0;
    var old_pos: usize = 0;
    for (comps.items) |c| {
        if (!c.removed) {
            const value = try std.mem.join(arena, "", new_tokens[new_pos .. new_pos + c.count]);
            new_pos += c.count;
            if (!c.added) old_pos += c.count;
            try out.append(.{ .value = value, .added = c.added, .removed = false });
        } else {
            const value = try std.mem.join(arena, "", old_tokens[old_pos .. old_pos + c.count]);
            old_pos += c.count;
            try out.append(.{ .value = value, .added = false, .removed = true });
        }
    }
    return out.toOwnedSlice();
}

fn piDiffLines(arena: std.mem.Allocator, old_tokens: []const []const u8, new_tokens: []const []const u8) ![]DiffPart {
    const old_len: isize = @intCast(old_tokens.len);
    const new_len: isize = @intCast(new_tokens.len);
    const max_edit: isize = old_len + new_len;
    const max_diag: isize = max_edit + 2;
    const size: usize = @intCast(2 * max_diag + 1);
    var best = try arena.alloc(?DiffPath, size);
    @memset(best, null);
    const zero_idx: usize = @intCast(max_diag);
    best[zero_idx] = .{ .old_pos = -1, .last = null };
    var new_pos = try piExtractCommon(arena, &best[zero_idx].?, new_tokens, old_tokens, 0);
    if (best[zero_idx].?.old_pos + 1 >= old_len and new_pos + 1 >= new_len) {
        return piBuildValues(arena, best[zero_idx].?.last, new_tokens, old_tokens);
    }
    var edit_length: isize = 1;
    var min_diag: isize = -max_edit - 1;
    var max_diag_consider: isize = max_edit + 1;
    while (edit_length <= max_edit) : (edit_length += 1) {
        var diag = @max(min_diag, -edit_length);
        while (diag <= @min(max_diag_consider, edit_length)) : (diag += 2) {
            const remove_idx: usize = @intCast(diag - 1 + max_diag);
            const add_idx: usize = @intCast(diag + 1 + max_diag);
            const cur_idx: usize = @intCast(diag + max_diag);
            const remove_path = best[remove_idx];
            const add_path = best[add_idx];
            if (remove_path != null) best[remove_idx] = null;
            var can_add = false;
            if (add_path) |ap| {
                const add_new_pos = ap.old_pos - diag;
                can_add = add_new_pos >= 0 and add_new_pos < new_len;
            }
            const can_remove = if (remove_path) |rp| rp.old_pos + 1 < old_len else false;
            if (!can_add and !can_remove) {
                best[cur_idx] = null;
                continue;
            }
            var base_path: DiffPath = undefined;
            if (!can_remove or (can_add and remove_path.?.old_pos < add_path.?.old_pos)) {
                base_path = try piAddToPath(arena, add_path.?, true, false, 0);
            } else {
                base_path = try piAddToPath(arena, remove_path.?, false, true, 1);
            }
            new_pos = try piExtractCommon(arena, &base_path, new_tokens, old_tokens, diag);
            if (base_path.old_pos + 1 >= old_len and new_pos + 1 >= new_len) {
                return piBuildValues(arena, base_path.last, new_tokens, old_tokens);
            }
            best[cur_idx] = base_path;
            if (base_path.old_pos + 1 >= old_len) max_diag_consider = @min(max_diag_consider, diag - 1);
            if (new_pos + 1 >= new_len) min_diag = @max(min_diag, diag + 1);
        }
    }
    return &.{};
}

fn piDecimalDigits(n: usize) usize {
    var x = n;
    var d: usize = 1;
    while (x >= 10) : (x /= 10) d += 1;
    return d;
}

fn piSpaces(arena: std.mem.Allocator, width: usize) ![]const u8 {
    const buf = try arena.alloc(u8, width);
    @memset(buf, ' ');
    return buf;
}

fn piPadLineNum(arena: std.mem.Allocator, n: usize, width: usize) ![]const u8 {
    const s = try std.fmt.allocPrint(arena, "{d}", .{n});
    if (s.len >= width) return s;
    const spaces = try piSpaces(arena, width - s.len);
    return std.fmt.allocPrint(arena, "{s}{s}", .{ spaces, s });
}

fn piSplitPartLines(arena: std.mem.Allocator, value: []const u8) ![]const []const u8 {
    if (value.len == 0) return &.{};
    var out = std.array_list.Managed([]const u8).init(arena);
    var it = std.mem.splitScalar(u8, value, '\n');
    while (it.next()) |line| try out.append(line);
    if (value[value.len - 1] == '\n') _ = out.pop();
    return out.toOwnedSlice();
}

fn piGenerateDiffString(arena: std.mem.Allocator, old_content: []const u8, new_content: []const u8) ![]const u8 {
    // Pi computes the width from `content.split("\n").length`, which counts the
    // trailing empty element when the content ends with a newline.
    const old_line_count = std.mem.count(u8, old_content, "\n") + 1;
    const new_line_count = std.mem.count(u8, new_content, "\n") + 1;
    const max_line_num = @max(old_line_count, new_line_count);
    const width = piDecimalDigits(max_line_num);
    const old_tokens = try piTokenizeLines(arena, old_content);
    const new_tokens = try piTokenizeLines(arena, new_content);
    const parts = try piDiffLines(arena, old_tokens, new_tokens);
    var output = std.array_list.Managed([]const u8).init(arena);
    var old_line_num: usize = 1;
    var new_line_num: usize = 1;
    var last_was_change = false;
    const context_lines: usize = 4;
    for (parts, 0..) |part, pi| {
        const raw = try piSplitPartLines(arena, part.value);
        if (part.added or part.removed) {
            for (raw) |line| {
                if (part.added) {
                    const pad = try piPadLineNum(arena, new_line_num, width);
                    try output.append(try std.fmt.allocPrint(arena, "+{s} {s}", .{ pad, line }));
                    new_line_num += 1;
                } else {
                    const pad = try piPadLineNum(arena, old_line_num, width);
                    try output.append(try std.fmt.allocPrint(arena, "-{s} {s}", .{ pad, line }));
                    old_line_num += 1;
                }
            }
            last_was_change = true;
        } else {
            const next_part_is_change = pi + 1 < parts.len and (parts[pi + 1].added or parts[pi + 1].removed);
            const has_leading_change = last_was_change;
            const has_trailing_change = next_part_is_change;
            if (has_leading_change and has_trailing_change) {
                if (raw.len <= context_lines * 2) {
                    for (raw) |line| {
                        const pad = try piPadLineNum(arena, old_line_num, width);
                        try output.append(try std.fmt.allocPrint(arena, " {s} {s}", .{ pad, line }));
                        old_line_num += 1;
                        new_line_num += 1;
                    }
                } else {
                    const leading = raw[0..context_lines];
                    const trailing = raw[raw.len - context_lines ..];
                    const skipped = raw.len - leading.len - trailing.len;
                    for (leading) |line| {
                        const pad = try piPadLineNum(arena, old_line_num, width);
                        try output.append(try std.fmt.allocPrint(arena, " {s} {s}", .{ pad, line }));
                        old_line_num += 1;
                        new_line_num += 1;
                    }
                    try output.append(try std.fmt.allocPrint(arena, " {s} ...", .{try piSpaces(arena, width)}));
                    old_line_num += skipped;
                    new_line_num += skipped;
                    for (trailing) |line| {
                        const pad = try piPadLineNum(arena, old_line_num, width);
                        try output.append(try std.fmt.allocPrint(arena, " {s} {s}", .{ pad, line }));
                        old_line_num += 1;
                        new_line_num += 1;
                    }
                }
            } else if (has_leading_change) {
                const shown_len = @min(context_lines, raw.len);
                const shown = raw[0..shown_len];
                const skipped = raw.len - shown.len;
                for (shown) |line| {
                    const pad = try piPadLineNum(arena, old_line_num, width);
                    try output.append(try std.fmt.allocPrint(arena, " {s} {s}", .{ pad, line }));
                    old_line_num += 1;
                    new_line_num += 1;
                }
                if (skipped > 0) {
                    try output.append(try std.fmt.allocPrint(arena, " {s} ...", .{try piSpaces(arena, width)}));
                    old_line_num += skipped;
                    new_line_num += skipped;
                }
            } else if (has_trailing_change) {
                const skipped = if (raw.len > context_lines) raw.len - context_lines else 0;
                if (skipped > 0) {
                    try output.append(try std.fmt.allocPrint(arena, " {s} ...", .{try piSpaces(arena, width)}));
                    old_line_num += skipped;
                    new_line_num += skipped;
                }
                for (raw[skipped..]) |line| {
                    const pad = try piPadLineNum(arena, old_line_num, width);
                    try output.append(try std.fmt.allocPrint(arena, " {s} {s}", .{ pad, line }));
                    old_line_num += 1;
                    new_line_num += 1;
                }
            } else {
                old_line_num += raw.len;
                new_line_num += raw.len;
            }
            last_was_change = false;
        }
    }
    return std.mem.join(arena, "\n", output.items);
}

fn piIsSingleEdit(v: std.json.Value) bool {
    if (v != .object) return false;
    const old = jstr(v, "oldText") orelse return false;
    const new = jstr(v, "newText") orelse return false;
    _ = old;
    _ = new;
    return true;
}

fn piPrepareEditArguments(arena: std.mem.Allocator, v: std.json.Value) !std.json.Value {
    if (v != .object) return v;
    var out = v;
    if (out.object.get("edits")) |edits_val| {
        if (edits_val == .string) {
            if (std.json.parseFromSliceLeaky(std.json.Value, arena, edits_val.string, .{})) |parsed| {
                if (parsed == .array) {
                    try out.object.put(arena, "edits", parsed);
                } else if (piIsSingleEdit(parsed)) {
                    var arr = std.json.Array.init(arena);
                    try arr.append(parsed);
                    try out.object.put(arena, "edits", .{ .array = arr });
                }
            } else |_| {}
        } else if (piIsSingleEdit(edits_val)) {
            var arr = std.json.Array.init(arena);
            try arr.append(edits_val);
            try out.object.put(arena, "edits", .{ .array = arr });
        }
    }
    const old_top = jstr(out, "oldText");
    const new_top = jstr(out, "newText");
    if (old_top != null and new_top != null) {
        var arr = std.json.Array.init(arena);
        if (out.object.get("edits")) |ev| {
            if (ev == .array) {
                for (ev.array.items) |item| try arr.append(item);
            }
        }
        var eo: std.json.ObjectMap = .{};
        try eo.put(arena, "oldText", .{ .string = old_top.? });
        try eo.put(arena, "newText", .{ .string = new_top.? });
        try arr.append(.{ .object = eo });
        try out.object.put(arena, "edits", .{ .array = arr });
        _ = out.object.swapRemove("oldText");
        _ = out.object.swapRemove("newText");
    }
    return out;
}

pub fn toolEdit(arena: std.mem.Allocator, args: []const u8) !Result {
    var v = parseArgs(arena, args) catch return .{ .content = "edit: invalid JSON arguments", .is_error = true };
    v = try alias(arena, v, &.{
        .{ .from = "file_path", .to = "path" },
        .{ .from = "filePath", .to = "path" },
        .{ .from = "filename", .to = "path" },
        .{ .from = "file", .to = "path" },
        .{ .from = "absolute_path", .to = "path" },
    });
    v = try alias(arena, v, &.{
        .{ .from = "old_string", .to = "oldText" },
        .{ .from = "new_string", .to = "newText" },
        .{ .from = "old_str", .to = "oldText" },
        .{ .from = "new_str", .to = "newText" },
        .{ .from = "old", .to = "oldText" },
        .{ .from = "new", .to = "newText" },
    });
    if (v == .object) {
        if (v.object.get("edits")) |edits_val| {
            if (edits_val == .array) {
                for (edits_val.array.items) |*item| {
                    if (item.* == .object) {
                        item.* = try alias(arena, item.*, &.{
                            .{ .from = "old_string", .to = "oldText" },
                            .{ .from = "new_string", .to = "newText" },
                            .{ .from = "old_str", .to = "oldText" },
                            .{ .from = "new_str", .to = "newText" },
                            .{ .from = "old", .to = "oldText" },
                            .{ .from = "new", .to = "newText" },
                        });
                    }
                }
            }
        }
    }
    v = try piPrepareEditArguments(arena, v);
    if (try requireArgs(arena, "edit", v, &.{
        .{ .name = "path", .type_name = "string" },
        .{ .name = "edits", .type_name = "list of {oldText, newText}" },
    }, &.{ "path", "edits" })) |msg| {
        return .{ .content = msg, .is_error = true };
    }
    const original_path = jstr(v, "path") orelse return .{ .content = "edit: \"path\" must be a string.", .is_error = true };
    const edits_val = v.object.get("edits") orelse return .{ .content = "Edit tool input is invalid. edits must contain at least one replacement.", .is_error = true };
    if (edits_val != .array or edits_val.array.items.len == 0) {
        return .{ .content = "Edit tool input is invalid. edits must contain at least one replacement.", .is_error = true };
    }
    const path = resolvePath(arena, original_path);
    const raw = diskRead(arena, path, 64 * 1024 * 1024) catch |err| {
        const code: []const u8 = switch (err) {
            error.FileNotFound => "ENOENT",
            error.AccessDenied => "EACCES",
            else => @errorName(err),
        };
        return .{ .content = try std.fmt.allocPrint(arena, "Could not edit file: {s}. Error code: {s}.", .{ original_path, code }), .is_error = true };
    };
    var edits = std.array_list.Managed(PiEdit).init(arena);
    for (edits_val.array.items, 0..) |e, i| {
        if (e != .object) return .{ .content = try std.fmt.allocPrint(arena, "edit: edits[{d}] must be an object", .{i}), .is_error = true };
        const old_text = jstr(e, "oldText") orelse return .{ .content = try std.fmt.allocPrint(arena, "edit: edits[{d}] missing oldText", .{i}), .is_error = true };
        const new_text = jstr(e, "newText") orelse return .{ .content = try std.fmt.allocPrint(arena, "edit: edits[{d}] missing newText", .{i}), .is_error = true };
        try edits.append(.{ .old_text = try piNormalizeToLF(arena, old_text), .new_text = try piNormalizeToLF(arena, new_text) });
    }
    const bom_split = piSplitBom(raw);
    const ending = piDetectLineEnding(bom_split.text);
    const normalized = try piNormalizeToLF(arena, bom_split.text);
    const applied = try piApplyEditsToNormalizedContent(arena, normalized, edits.items, original_path);
    switch (applied) {
        .err => |msg| return .{ .content = msg, .is_error = true },
        .ok => |ok| {
            const restored = try piRestoreLineEndings(arena, ok.new_content, ending);
            const final_content = if (bom_split.bom.len > 0) try std.fmt.allocPrint(arena, "{s}{s}", .{ bom_split.bom, restored }) else restored;
            diskWrite(path, final_content) catch |err| {
                return .{ .content = try std.fmt.allocPrint(arena, "error writing {s}: {s}", .{ path, @errorName(err) }), .is_error = true };
            };
            @import("fff.zig").invalidate();
            const diff = try piGenerateDiffString(arena, ok.base_content, ok.new_content);
            var snippet: []const u8 = diff;
            if (diff.len > 3000) {
                snippet = try std.fmt.allocPrint(arena, "{s}\n[... diff cut; read the file to see the rest]", .{util.utf8Prefix(diff, 3000)});
            }
            const n = edits.items.len;
            const body = if (snippet.len > 0) try std.fmt.allocPrint(arena, "\n{s}", .{snippet}) else "";
            return .{ .content = try std.fmt.allocPrint(arena, "Edited {s} ({d} replacement{s}). Changed lines (- old, + new):{s}", .{
                original_path,
                n,
                if (n == 1) "" else "s",
                body,
            }) };
        },
    }
}

pub fn toolMultiEdit(arena: std.mem.Allocator, args: []const u8) !Result {
    const v = try parseArgs(arena, args);
    const dry = jbool(v, "dryRun") orelse false;
    const files = v.object.get("files") orelse return .{ .content = "error: missing 'files' array", .is_error = true };
    if (files != .array or files.array.items.len == 0) {
        return .{ .content = "error: 'files' must be a non-empty array", .is_error = true };
    }

    const Pending = struct { path: []const u8, disk_path: []const u8, key: []const u8, content: []const u8, n_edits: usize };
    var pending = std.array_list.Managed(Pending).init(arena);
    for (files.array.items) |f| {
        if (f != .object) return .{ .content = "error: files entry must be an object", .is_error = true };
        const path = jstr(f, "path") orelse return .{ .content = "error: files entry missing 'path'", .is_error = true };
        const disk_path = resolvePath(arena, path);
        const key = tpath.lexNorm(arena, disk_path);
        const edits = f.object.get("edits") orelse return .{
            .content = try std.fmt.allocPrint(arena, "error: {s}: missing 'edits' array", .{path}),
            .is_error = true,
        };
        if (edits != .array or edits.array.items.len == 0) return .{
            .content = try std.fmt.allocPrint(arena, "error: {s}: 'edits' must be a non-empty array", .{path}),
            .is_error = true,
        };
        // Même fichier listé deux fois : cumuler les éditions au lieu d'écraser.
        var existing_idx: ?usize = null;
        for (pending.items, 0..) |p, pi| {
            if (std.mem.eql(u8, p.key, key)) {
                existing_idx = pi;
                break;
            }
        }
        var buf = std.array_list.Managed(u8).init(arena);
        if (existing_idx) |pi| {
            try buf.appendSlice(pending.items[pi].content);
        } else {
            const orig = diskRead(arena, disk_path, 64 * 1024 * 1024) catch |err| {
                return .{
                    .content = try std.fmt.allocPrint(arena, "error reading {s}: {s} — nothing was written", .{ path, @errorName(err) }),
                    .is_error = true,
                };
            };
            try buf.appendSlice(orig);
        }
        for (edits.array.items, 0..) |e, ei| {
            if (e != .object) return .{
                .content = try std.fmt.allocPrint(arena, "error: {s} edit[{d}]: must be an object — nothing was written", .{ path, ei }),
                .is_error = true,
            };
            const old_text = jstr(e, "oldText") orelse return .{
                .content = try std.fmt.allocPrint(arena, "error: {s} edit[{d}]: missing oldText — nothing was written", .{ path, ei }),
                .is_error = true,
            };
            const new_text = jstr(e, "newText") orelse "";
            const replace_all = jbool(e, "replaceAll") orelse false;
            const pair = prepareEdit(arena, buf.items, old_text, new_text);
            if (old_text.len == 0) return .{
                .content = try std.fmt.allocPrint(arena, "error: {s} edit[{d}]: oldText must not be empty — nothing was written", .{ path, ei }),
                .is_error = true,
            };
            _ = applyReplace(&buf, pair.old, pair.new, replace_all) catch |err| switch (err) {
                error.NotFound => return .{ .content = try std.fmt.allocPrint(arena, "error: {s} edit[{d}]: oldText not found — nothing was written{s}", .{ path, ei, hintMissing(arena, buf.items, pair.old) }), .is_error = true },
                error.NotUnique => return .{ .content = try std.fmt.allocPrint(arena, "error: {s} edit[{d}]: oldText matched {d} times, need exactly 1 or replaceAll — nothing was written", .{ path, ei, countMatches(buf.items, old_text) }), .is_error = true },
                else => return err,
            };
        }
        if (existing_idx) |pi| {
            pending.items[pi].content = buf.items;
            pending.items[pi].n_edits += edits.array.items.len;
        } else {
            try pending.append(.{ .path = path, .disk_path = disk_path, .key = key, .content = buf.items, .n_edits = edits.array.items.len });
        }
    }

    if (!dry) {
        for (pending.items) |p| {
            diskWrite(p.disk_path, p.content) catch |err| {
                return .{
                    .content = try std.fmt.allocPrint(arena, "error writing {s}: {s} — earlier files in this batch were already written", .{ p.path, @errorName(err) }),
                    .is_error = true,
                };
            };
        }
        @import("fff.zig").invalidate();
    }

    var aw = std.Io.Writer.Allocating.init(arena);
    defer aw.deinit();
    try aw.writer.print("{s}edited {d} files:\n", .{ if (dry) "dry-run " else "", pending.items.len });
    for (pending.items) |p| {
        try aw.writer.print("  {s}: {d} replacements\n", .{ p.path, p.n_edits });
    }
    return capped(arena, aw.written(), "multi_edit", aw.written().len);
}

test "edit result shows changed lines like Pi" {
    const t = std.testing;
    try util.testInit();
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const cwd_abs = try std.process.currentPathAlloc(util.io, a);
    const root = try std.fmt.allocPrint(a, "{s}/.zig-cache/tmp/{s}", .{ cwd_abs, tmp.sub_path });
    tpath.setRoot(root);
    defer tpath.clearRoot();
    try tmp.dir.writeFile(util.io, .{ .sub_path = "a.txt", .data = "a\nb\nc\n" });
    const r = try toolEdit(a, "{\"path\":\"a.txt\",\"edits\":[{\"oldText\":\"b\",\"newText\":\"B\"}]}");
    try t.expect(!r.is_error);
    try t.expectEqualStrings("Edited a.txt (1 replacement). Changed lines (- old, + new):\n 1 a\n-2 b\n+2 B\n 3 c", r.content);
}

test "edit multi-edit result matches Pi diff" {
    const t = std.testing;
    try util.testInit();
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const cwd_abs = try std.process.currentPathAlloc(util.io, a);
    const root = try std.fmt.allocPrint(a, "{s}/.zig-cache/tmp/{s}", .{ cwd_abs, tmp.sub_path });
    tpath.setRoot(root);
    defer tpath.clearRoot();
    try tmp.dir.writeFile(util.io, .{ .sub_path = "m.py", .data = "def add(a, b):\n    return a - b\n\n\ndef mul(a, b):\n    return a + b\n" });
    const args = "{\"path\":\"m.py\",\"edits\":[{\"oldText\":\"return a - b\",\"newText\":\"return a + b\"},{\"oldText\":\"return a + b\\n\",\"newText\":\"return a * b\\n\"}]}";
    const r = try toolEdit(a, args);
    try t.expect(!r.is_error);
    const expected = "Edited m.py (2 replacements). Changed lines (- old, + new):\n 1 def add(a, b):\n-2     return a - b\n+2     return a + b\n 3 \n 4 \n 5 def mul(a, b):\n-6     return a + b\n+6     return a * b";
    try t.expectEqualStrings(expected, r.content);
}

test "edit accepts aliases and reports missing arguments" {
    const t = std.testing;
    try util.testInit();
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const cwd_abs = try std.process.currentPathAlloc(util.io, a);
    const root = try std.fmt.allocPrint(a, "{s}/.zig-cache/tmp/{s}", .{ cwd_abs, tmp.sub_path });
    tpath.setRoot(root);
    defer tpath.clearRoot();
    try tmp.dir.writeFile(util.io, .{ .sub_path = "a.py", .data = "x = 1\n" });
    const r = try toolEdit(a, "{\"file_path\":\"a.py\",\"old_string\":\"x = 1\",\"new_string\":\"x = 2\"}");
    try t.expect(!r.is_error);
    const got = try std.Io.Dir.cwd().readFileAlloc(util.io, try util.joinPath(a, root, "a.py"), a, .limited(64));
    try t.expectEqualStrings("x = 2\n", got);
    const bad = try toolEdit(a, "{\"path\":\"a.py\"}");
    try t.expect(bad.is_error);
    try t.expect(std.mem.indexOf(u8, bad.content, "edit: missing required argument \"edits\"") != null);
    try t.expect(std.mem.indexOf(u8, bad.content, "edits (list of {oldText, newText}, required)") != null);
}

test "diff width matches Pi split semantics" {
    const t = std.testing;
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const old = "1\n2\n3\n4\n5\n6\n7\n8\n9\n";
    const new = "1\n2\n3\n4\n5\n6\n7\n8\nNINE\n";
    const expected = "    ...\n  5 5\n  6 6\n  7 7\n  8 8\n- 9 9\n+ 9 NINE";
    try t.expectEqualStrings(expected, try piGenerateDiffString(a, old, new));
    const old2 = "1\n2\n3\n4\n5\n6\n7\n8\n9";
    const new2 = "1\n2\n3\n4\n5\n6\n7\n8\nNINE";
    const expected2 = "   ...\n 5 5\n 6 6\n 7 7\n 8 8\n-9 9\n+9 NINE";
    try t.expectEqualStrings(expected2, try piGenerateDiffString(a, old2, new2));
}

test "diff matches Pi for multi-hunk and edge cases" {
    const t = std.testing;
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try t.expectEqualStrings(" 1 a\n 2 b\n 3 c\n+4 d", try piGenerateDiffString(a, "a\nb\nc\n", "a\nb\nc\nd\n"));
    try t.expectEqualStrings(" 1 a\n 2 b\n-3 c", try piGenerateDiffString(a, "a\nb\nc\n", "a\nb\n"));
    try t.expectEqualStrings("+1 a", try piGenerateDiffString(a, "", "a\n"));
    try t.expectEqualStrings("-1 a", try piGenerateDiffString(a, "a\n", ""));
    const old = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\n";
    const new = "a\nb\nc\nd\ne\nX\ng\nh\ni\nj\nk\n";
    const expected = "    ...\n  2 b\n  3 c\n  4 d\n  5 e\n- 6 f\n+ 6 X\n  7 g\n  8 h\n  9 i\n 10 j\n    ...";
    try t.expectEqualStrings(expected, try piGenerateDiffString(a, old, new));
}

test "edit is not confined to the workspace root" {
    const t = std.testing;
    try util.testInit();
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const cwd_abs = try std.process.currentPathAlloc(util.io, a);
    const base = try std.fmt.allocPrint(a, "{s}/.zig-cache/tmp/{s}", .{ cwd_abs, tmp.sub_path });
    const root = try util.joinPath(a, base, "root");
    const outside = try util.joinPath(a, base, "outside.txt");
    try std.Io.Dir.cwd().createDirPath(util.io, root);
    try std.Io.Dir.cwd().writeFile(util.io, .{ .sub_path = outside, .data = "old" });
    tpath.setRoot(root);
    defer tpath.clearRoot();
    const r = try toolEdit(a, try std.fmt.allocPrint(a, "{{\"path\":\"{s}\",\"edits\":[{{\"oldText\":\"old\",\"newText\":\"new\"}}]}}", .{outside}));
    try t.expect(!r.is_error);
    const got = try std.Io.Dir.cwd().readFileAlloc(util.io, outside, a, .limited(64));
    try t.expectEqualStrings("new", got);
}

test "edit fuzzy matching applies NFKC normalization" {
    const t = std.testing;
    try util.testInit();
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const cwd_abs = try std.process.currentPathAlloc(util.io, a);
    const root = try std.fmt.allocPrint(a, "{s}/.zig-cache/tmp/{s}", .{ cwd_abs, tmp.sub_path });
    tpath.setRoot(root);
    defer tpath.clearRoot();

    try tmp.dir.writeFile(util.io, .{ .sub_path = "fullwidth.txt", .data = "ＡＢＣ\n" });
    const r1 = try toolEdit(a, "{\"path\":\"fullwidth.txt\",\"edits\":[{\"oldText\":\"ABC\",\"newText\":\"XYZ\"}]}");
    try t.expect(!r1.is_error);
    const got1 = try std.Io.Dir.cwd().readFileAlloc(util.io, try util.joinPath(a, root, "fullwidth.txt"), a, .limited(64));
    try t.expectEqualStrings("XYZ\n", got1);

    try tmp.dir.writeFile(util.io, .{ .sub_path = "combining.txt", .data = "café\n" });
    const r2 = try toolEdit(a, "{\"path\":\"combining.txt\",\"edits\":[{\"oldText\":\"cafe\\u0301\",\"newText\":\"cafe\"}]}");
    try t.expect(!r2.is_error);
    const got2 = try std.Io.Dir.cwd().readFileAlloc(util.io, try util.joinPath(a, root, "combining.txt"), a, .limited(64));
    try t.expectEqualStrings("cafe\n", got2);

    try tmp.dir.writeFile(util.io, .{ .sub_path = "reorder.txt", .data = "é\u{0327}\n" });
    const r3 = try toolEdit(a, "{\"path\":\"reorder.txt\",\"edits\":[{\"oldText\":\"é\\u0327\",\"newText\":\"x\"}]}");
    try t.expect(!r3.is_error);
    const got3 = try std.Io.Dir.cwd().readFileAlloc(util.io, try util.joinPath(a, root, "reorder.txt"), a, .limited(64));
    try t.expectEqualStrings("x\n", got3);
}
