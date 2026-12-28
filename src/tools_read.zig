// tools_read.zig — Oppi/Pi-compatible read + image attach. Split from tools.zig.
const std = @import("std");
const util = @import("util.zig");
const tjson = @import("tools_json.zig");
const tpath = @import("tools_path.zig");

const parseArgs = tjson.parseArgs;
const jstr = tjson.jstr;
const jnum = tjson.jnum;
const alias = tjson.alias;
const requireArgs = tjson.requireArgs;
const resolvePath = tpath.resolvePath;
const diskRead = tpath.diskRead;

const DEFAULT_MAX_LINES: usize = 2000;
const DEFAULT_MAX_BYTES: usize = 50 * 1024;

pub const ImageAttach = struct {
    data: []const u8,
    mime: []const u8,
    w: u32,
    h: u32,
    note: []const u8,
};

pub const Result = struct {
    content: []const u8,
    is_error: bool = false,
    images: ?[]const ImageAttach = null,
};

const TruncatedBy = enum { none, lines, bytes };

const Truncation = struct {
    content: []const u8,
    truncated: bool = false,
    truncated_by: TruncatedBy = .none,
    total_lines: usize = 0,
    total_bytes: usize = 0,
    output_lines: usize = 0,
    output_bytes: usize = 0,
    first_line_exceeds_limit: bool = false,
    max_lines: usize = DEFAULT_MAX_LINES,
    max_bytes: usize = DEFAULT_MAX_BYTES,
};

fn splitLinesForCounting(arena: std.mem.Allocator, content: []const u8) ![]const []const u8 {
    if (content.len == 0) return &.{};
    var list = std.array_list.Managed([]const u8).init(arena);
    var it = std.mem.splitScalar(u8, content, '\n');
    while (it.next()) |line| try list.append(line);
    if (content[content.len - 1] == '\n') _ = list.pop();
    return list.toOwnedSlice();
}

fn truncateHead(arena: std.mem.Allocator, content: []const u8, max_lines: usize, max_bytes: usize) !Truncation {
    const total_bytes = content.len;
    const lines = try splitLinesForCounting(arena, content);
    const total_lines = lines.len;
    if (total_lines <= max_lines and total_bytes <= max_bytes) {
        return .{
            .content = content,
            .truncated = false,
            .truncated_by = .none,
            .total_lines = total_lines,
            .total_bytes = total_bytes,
            .output_lines = total_lines,
            .output_bytes = total_bytes,
            .max_lines = max_lines,
            .max_bytes = max_bytes,
        };
    }
    const first_line_bytes = if (lines.len > 0) lines[0].len else 0;
    if (first_line_bytes > max_bytes) {
        return .{
            .content = "",
            .truncated = true,
            .truncated_by = .bytes,
            .total_lines = total_lines,
            .total_bytes = total_bytes,
            .output_lines = 0,
            .output_bytes = 0,
            .first_line_exceeds_limit = true,
            .max_lines = max_lines,
            .max_bytes = max_bytes,
        };
    }
    var out_lines = std.array_list.Managed([]const u8).init(arena);
    var output_bytes_count: usize = 0;
    var truncated_by: TruncatedBy = .lines;
    var i: usize = 0;
    while (i < lines.len and i < max_lines) : (i += 1) {
        const line = lines[i];
        const line_bytes = line.len + (if (i > 0) @as(usize, 1) else 0);
        if (output_bytes_count + line_bytes > max_bytes) {
            truncated_by = .bytes;
            break;
        }
        try out_lines.append(line);
        output_bytes_count += line_bytes;
    }
    if (out_lines.items.len >= max_lines and output_bytes_count <= max_bytes) truncated_by = .lines;
    const output_content = try std.mem.join(arena, "\n", out_lines.items);
    return .{
        .content = output_content,
        .truncated = true,
        .truncated_by = truncated_by,
        .total_lines = total_lines,
        .total_bytes = total_bytes,
        .output_lines = out_lines.items.len,
        .output_bytes = output_content.len,
        .max_lines = max_lines,
        .max_bytes = max_bytes,
    };
}

fn formatSize(arena: std.mem.Allocator, bytes: usize) ![]const u8 {
    if (bytes < 1024) return std.fmt.allocPrint(arena, "{d}B", .{bytes});
    if (bytes < 1024 * 1024) return std.fmt.allocPrint(arena, "{d:.1}KB", .{@as(f64, @floatFromInt(bytes)) / 1024.0});
    return std.fmt.allocPrint(arena, "{d:.1}MB", .{@as(f64, @floatFromInt(bytes)) / (1024.0 * 1024.0)});
}

fn readU16LE(data: []const u8, off: usize) u16 {
    return @as(u16, data[off]) | (@as(u16, data[off + 1]) << 8);
}

fn readU16BE(data: []const u8, off: usize) u16 {
    return (@as(u16, data[off]) << 8) | @as(u16, data[off + 1]);
}

fn readU32BE(data: []const u8, off: usize) u32 {
    return (@as(u32, data[off]) << 24) | (@as(u32, data[off + 1]) << 16) | (@as(u32, data[off + 2]) << 8) | @as(u32, data[off + 3]);
}

fn readU32LE(data: []const u8, off: usize) u32 {
    return @as(u32, data[off]) | (@as(u32, data[off + 1]) << 8) | (@as(u32, data[off + 2]) << 16) | (@as(u32, data[off + 3]) << 24);
}

fn isPng(data: []const u8) bool {
    return data.len >= 16 and readU32BE(data, 8) == 13 and std.mem.eql(u8, data[12..16], "IHDR");
}

fn isAnimatedPng(data: []const u8) bool {
    var offset: usize = 8;
    while (offset + 8 <= data.len) {
        const chunk_len = readU32BE(data, offset);
        const chunk_type = data[offset + 4 .. offset + 8];
        if (std.mem.eql(u8, chunk_type, "acTL")) return true;
        if (std.mem.eql(u8, chunk_type, "IDAT")) return false;
        const next = offset + 8 + @as(usize, chunk_len) + 4;
        if (next <= offset or next > data.len) return false;
        offset = next;
    }
    return false;
}

fn isBmp(data: []const u8) bool {
    if (data.len < 26) return false;
    const declared_file_size = readU32LE(data, 2);
    const pixel_data_offset = readU32LE(data, 10);
    const dib_header_size = readU32LE(data, 14);
    if (declared_file_size != 0 and declared_file_size < 26) return false;
    if (pixel_data_offset < 14 + dib_header_size) return false;
    if (declared_file_size != 0 and pixel_data_offset >= declared_file_size) return false;
    var color_planes: u16 = 0;
    var bits_per_pixel: u16 = 0;
    if (dib_header_size == 12) {
        color_planes = readU16LE(data, 22);
        bits_per_pixel = readU16LE(data, 24);
    } else if (dib_header_size >= 40 and dib_header_size <= 124) {
        if (data.len < 30) return false;
        color_planes = readU16LE(data, 26);
        bits_per_pixel = readU16LE(data, 28);
    } else {
        return false;
    }
    if (color_planes != 1) return false;
    return switch (bits_per_pixel) {
        1, 4, 8, 16, 24, 32 => true,
        else => false,
    };
}

fn detectImageMime(data: []const u8) ?[]const u8 {
    if (data.len >= 3 and data[0] == 0xff and data[1] == 0xd8 and data[2] == 0xff and (data.len < 4 or data[3] != 0xf7)) return "image/jpeg";
    if (data.len >= 8 and std.mem.eql(u8, data[0..8], "\x89PNG\r\n\x1a\n")) {
        if (isPng(data) and !isAnimatedPng(data)) return "image/png";
        return null;
    }
    if (data.len >= 6 and (std.mem.eql(u8, data[0..6], "GIF87a") or std.mem.eql(u8, data[0..6], "GIF89a"))) return "image/gif";
    if (data.len >= 12 and std.mem.eql(u8, data[0..4], "RIFF") and std.mem.eql(u8, data[8..12], "WEBP")) return "image/webp";
    if (data.len >= 2 and data[0] == 'B' and data[1] == 'M' and isBmp(data)) return "image/bmp";
    return null;
}

fn imageDimensions(data: []const u8, mime: []const u8) struct { w: u32, h: u32 } {
    if (std.mem.eql(u8, mime, "image/png")) {
        if (data.len >= 24) return .{ .w = readU32BE(data, 16), .h = readU32BE(data, 20) };
    } else if (std.mem.eql(u8, mime, "image/gif")) {
        if (data.len >= 10) return .{ .w = readU16LE(data, 6), .h = readU16LE(data, 8) };
    } else if (std.mem.eql(u8, mime, "image/bmp")) {
        if (data.len >= 26) {
            const w: i32 = @bitCast(readU32LE(data, 18));
            const h: i32 = @bitCast(readU32LE(data, 22));
            return .{ .w = @intCast(@abs(w)), .h = @intCast(@abs(h)) };
        }
    } else if (std.mem.eql(u8, mime, "image/jpeg")) {
        var i: usize = 2;
        while (i + 1 < data.len) {
            if (data[i] != 0xff) {
                i += 1;
                continue;
            }
            while (i < data.len and data[i] == 0xff) i += 1;
            if (i >= data.len) break;
            const marker = data[i];
            i += 1;
            if (marker == 0xd8 or marker == 0xd9 or marker == 0x01 or (marker >= 0xd0 and marker <= 0xd7)) continue;
            if (i + 2 > data.len) break;
            const seg_len = readU16BE(data, i);
            if ((marker >= 0xc0 and marker <= 0xc3) or (marker >= 0xc5 and marker <= 0xc7) or
                (marker >= 0xc9 and marker <= 0xcb) or (marker >= 0xcd and marker <= 0xcf))
            {
                if (i + 7 <= data.len) {
                    return .{ .w = readU16BE(data, i + 5), .h = readU16BE(data, i + 3) };
                }
                break;
            }
            if (seg_len < 2) break;
            i += seg_len;
        }
    } else if (std.mem.eql(u8, mime, "image/webp")) {
        if (data.len >= 30 and std.mem.eql(u8, data[12..16], "VP8X")) {
            const w = @as(u32, data[24]) | (@as(u32, data[25]) << 8) | (@as(u32, data[26]) << 16);
            const h = @as(u32, data[27]) | (@as(u32, data[28]) << 8) | (@as(u32, data[29]) << 16);
            return .{ .w = w + 1, .h = h + 1 };
        }
        if (data.len >= 30 and std.mem.eql(u8, data[12..16], "VP8 ")) {
            return .{ .w = readU16LE(data, 26) & 0x3fff, .h = readU16LE(data, 28) & 0x3fff };
        }
        if (data.len >= 25 and std.mem.eql(u8, data[12..16], "VP8L")) {
            const bits = readU32LE(data, 21);
            return .{ .w = (bits & 0x3fff) + 1, .h = ((bits >> 14) & 0x3fff) + 1 };
        }
    }
    return .{ .w = 0, .h = 0 };
}

fn readImage(arena: std.mem.Allocator, original_path: []const u8, raw: []const u8) !?Result {
    const mime = detectImageMime(raw) orelse return null;
    const enc = std.base64.standard.Encoder;
    const b64_len = enc.calcSize(raw.len);
    const b64 = try arena.alloc(u8, b64_len);
    _ = enc.encode(b64, raw);
    const dims = imageDimensions(raw, mime);
    const note = try std.fmt.allocPrint(arena, "Image {s} [{s}]", .{ original_path, mime });
    const imgs = try arena.alloc(ImageAttach, 1);
    imgs[0] = .{ .data = b64, .mime = mime, .w = dims.w, .h = dims.h, .note = note };
    return .{ .content = note, .images = imgs };
}

pub fn toolRead(arena: std.mem.Allocator, args: []const u8) !Result {
    var v = parseArgs(arena, args) catch return .{ .content = "read: invalid JSON arguments", .is_error = true };
    v = try alias(arena, v, &.{
        .{ .from = "file_path", .to = "path" },
        .{ .from = "filePath", .to = "path" },
        .{ .from = "filename", .to = "path" },
        .{ .from = "file", .to = "path" },
        .{ .from = "absolute_path", .to = "path" },
        .{ .from = "start_line", .to = "offset" },
        .{ .from = "line", .to = "offset" },
        .{ .from = "lines", .to = "limit" },
        .{ .from = "max_lines", .to = "limit" },
    });
    if (try requireArgs(arena, "read", v, &.{
        .{ .name = "path", .type_name = "string" },
        .{ .name = "offset", .type_name = "first line, 1-based" },
        .{ .name = "limit", .type_name = "number of lines" },
    }, &.{"path"})) |msg| {
        return .{ .content = msg, .is_error = true };
    }
    const original_path = jstr(v, "path") orelse return .{ .content = "read: \"path\" must be a string.", .is_error = true };
    const path = resolvePath(arena, original_path);
    const content = diskRead(arena, path, 64 * 1024 * 1024) catch |err| {
        return .{ .content = try std.fmt.allocPrint(arena, "error reading {s}: {s}", .{ path, @errorName(err) }), .is_error = true };
    };
    if (try readImage(arena, original_path, content)) |img| return img;

    var all_lines_list = std.array_list.Managed([]const u8).init(arena);
    var line_it = std.mem.splitScalar(u8, content, '\n');
    while (line_it.next()) |line| try all_lines_list.append(line);
    const all_lines = all_lines_list.items;
    const total_file_lines = all_lines.len;
    const offset_val = jnum(v, "offset");
    const start_line: usize = if (offset_val) |o| blk: {
        const raw_start = @max(0.0, @floor(o - 1.0));
        break :blk @intFromFloat(raw_start);
    } else 0;
    const start_line_display = start_line + 1;
    if (start_line >= all_lines.len) {
        const off_text = if (offset_val) |o| try std.fmt.allocPrint(arena, "{d}", .{o}) else "0";
        return .{
            .content = try std.fmt.allocPrint(arena, "Offset {s} is beyond end of file ({d} lines total)", .{ off_text, total_file_lines }),
            .is_error = true,
        };
    }
    const limit_val = jnum(v, "limit");
    var selected_content: []const u8 = undefined;
    var user_limited_lines: ?usize = null;
    if (limit_val) |lv| {
        const lim: usize = @intFromFloat(@max(0.0, @floor(lv)));
        const end_line = @min(start_line + lim, all_lines.len);
        selected_content = try std.mem.join(arena, "\n", all_lines[start_line..end_line]);
        user_limited_lines = end_line - start_line;
    } else {
        selected_content = try std.mem.join(arena, "\n", all_lines[start_line..]);
    }
    const trunc = try truncateHead(arena, selected_content, DEFAULT_MAX_LINES, DEFAULT_MAX_BYTES);
    var output_text: []const u8 = undefined;
    if (trunc.first_line_exceeds_limit) {
        const first_line_size = try formatSize(arena, if (all_lines.len > start_line) all_lines[start_line].len else 0);
        const max_size = try formatSize(arena, DEFAULT_MAX_BYTES);
        output_text = try std.fmt.allocPrint(arena, "[Line {d} is {s}, exceeds {s} limit. Use bash: sed -n '{d}p' {s} | head -c {d}]", .{
            start_line_display,
            first_line_size,
            max_size,
            start_line_display,
            original_path,
            DEFAULT_MAX_BYTES,
        });
    } else if (trunc.truncated) {
        const end_line_display = start_line_display + trunc.output_lines - 1;
        const next_offset = end_line_display + 1;
        if (trunc.truncated_by == .lines) {
            output_text = try std.fmt.allocPrint(arena, "{s}\n\n[Showing lines {d}-{d} of {d}. Use offset={d} to continue.]", .{
                trunc.content,
                start_line_display,
                end_line_display,
                total_file_lines,
                next_offset,
            });
        } else {
            const max_size = try formatSize(arena, DEFAULT_MAX_BYTES);
            output_text = try std.fmt.allocPrint(arena, "{s}\n\n[Showing lines {d}-{d} of {d} ({s} limit). Use offset={d} to continue.]", .{
                trunc.content,
                start_line_display,
                end_line_display,
                total_file_lines,
                max_size,
                next_offset,
            });
        }
    } else if (user_limited_lines) |ul| {
        if (start_line + ul < all_lines.len) {
            const remaining = all_lines.len - (start_line + ul);
            const next_offset = start_line + ul + 1;
            output_text = try std.fmt.allocPrint(arena, "{s}\n\n[{d} more lines in file. Use offset={d} to continue.]", .{
                trunc.content,
                remaining,
                next_offset,
            });
        } else {
            output_text = trunc.content;
        }
    } else {
        output_text = trunc.content;
    }
    return .{ .content = output_text };
}

test "read follows symlink and returns raw content" {
    const t = std.testing;
    try util.testInit();
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try tmp.dir.writeFile(util.io, .{ .sub_path = "real.txt", .data = "hello\n" });
    tmp.dir.symLink(util.io, "real.txt", "alias.txt", .{}) catch return error.SkipZigTest;
    const cwd_abs = try std.process.currentPathAlloc(util.io, a);
    const dir = try std.fmt.allocPrint(a, "{s}/.zig-cache/tmp/{s}", .{ cwd_abs, tmp.sub_path });
    tpath.setRoot(dir);
    defer tpath.clearRoot();
    const r = try toolRead(a, try std.fmt.allocPrint(a, "{{\"path\":\"{s}/alias.txt\"}}", .{dir}));
    try t.expect(!r.is_error);
    try t.expectEqualStrings("hello\n", r.content);
}

test "read aliases and missing argument error" {
    const t = std.testing;
    try util.testInit();
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try tmp.dir.writeFile(util.io, .{ .sub_path = "a.txt", .data = "one\ntwo\nthree\n" });
    const cwd_abs = try std.process.currentPathAlloc(util.io, a);
    const dir = try std.fmt.allocPrint(a, "{s}/.zig-cache/tmp/{s}", .{ cwd_abs, tmp.sub_path });
    tpath.setRoot(dir);
    defer tpath.clearRoot();
    const r = try toolRead(a, "{\"file_path\":\"a.txt\",\"start_line\":2,\"max_lines\":1}");
    try t.expect(!r.is_error);
    try t.expectEqualStrings("two\n\n[2 more lines in file. Use offset=3 to continue.]", r.content);
    const bad = try toolRead(a, "{\"pathh\":\"a.txt\"}");
    try t.expect(bad.is_error);
    try t.expect(std.mem.indexOf(u8, bad.content, "read: missing required argument \"path\"") != null);
    try t.expect(std.mem.indexOf(u8, bad.content, "Unknown argument \"pathh\"") != null);
}

test "read image returns path note and attachment" {
    const t = std.testing;
    try util.testInit();
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const b64 = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==";
    const dec = std.base64.standard.Decoder;
    const raw = try a.alloc(u8, try dec.calcSizeForSlice(b64));
    try dec.decode(raw, b64);
    try tmp.dir.writeFile(util.io, .{ .sub_path = "chart.png", .data = raw });
    const cwd_abs = try std.process.currentPathAlloc(util.io, a);
    const dir = try std.fmt.allocPrint(a, "{s}/.zig-cache/tmp/{s}", .{ cwd_abs, tmp.sub_path });
    tpath.setRoot(dir);
    defer tpath.clearRoot();
    const r = try toolRead(a, "{\"path\":\"chart.png\"}");
    try t.expect(!r.is_error);
    try t.expectEqualStrings("Image chart.png [image/png]", r.content);
    try t.expect(r.images != null);
    try t.expectEqual(@as(usize, 1), r.images.?.len);
    try t.expectEqualStrings("image/png", r.images.?[0].mime);
    try t.expectEqual(@as(u32, 2), r.images.?[0].w);
    try t.expectEqual(@as(u32, 2), r.images.?[0].h);
    try t.expectEqualStrings(b64, r.images.?[0].data);
}

test "read truncates at 2000 lines with Pi continuation notice" {
    const t = std.testing;
    try util.testInit();
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var content = std.Io.Writer.Allocating.init(a);
    defer content.deinit();
    for (1..2002) |i| {
        if (i > 1) try content.writer.writeByte('\n');
        try content.writer.print("line {d}", .{i});
    }
    try tmp.dir.writeFile(util.io, .{ .sub_path = "long.txt", .data = content.written() });
    const cwd_abs = try std.process.currentPathAlloc(util.io, a);
    const dir = try std.fmt.allocPrint(a, "{s}/.zig-cache/tmp/{s}", .{ cwd_abs, tmp.sub_path });
    tpath.setRoot(dir);
    defer tpath.clearRoot();
    const r = try toolRead(a, "{\"path\":\"long.txt\"}");
    try t.expect(!r.is_error);
    try t.expect(std.mem.startsWith(u8, r.content, "line 1\nline 2\n"));
    try t.expect(std.mem.endsWith(u8, r.content, "\n\n[Showing lines 1-2000 of 2001. Use offset=2001 to continue.]"));
    try t.expect(std.mem.indexOf(u8, r.content, "line 2001") == null);
}
