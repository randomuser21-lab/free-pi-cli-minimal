// compress.zig — 入境定形:大 tool_result 进门即裁(首尾摘录),此后不改,保 prompt cache 前缀稳定。
// 会话压缩(/compact 与 85% 硬线)由 agent.zig 调模型总结,不在这里。
const std = @import("std");
const ai = @import("ai.zig");
const util = @import("util.zig");
const cfgmod = @import("config.zig");

const est = util.estTokensUtf8;

pub const MIN_SNAP_TOKENS: usize = 3000;
/// Seuil plus haut pour `read` : le modèle a demandé ce contenu précis et
/// tools_read le plafonne déjà à 24 Ko ; le réduire à 24 lignes le forcerait
/// à relire le fichier.
pub const READ_MIN_SNAP_TOKENS: usize = 12_000;
const SNAP_HEAD_LINES: u32 = 16;
const SNAP_TAIL_LINES: u32 = 8;

pub fn isPlaceholder(s: []const u8) bool {
    const prefixes = [_][]const u8{
        "[Output truncated",
        "[Superseded",
        "[Artifact stored",
        "[Shake elided",
        "[Snapcompact",
        "[Uneventful",
        "[image omitted",
    };
    for (prefixes) |p| {
        if (std.mem.startsWith(u8, s, p)) return true;
    }
    return false;
}

// ============================================================
// 入境定形:tool_result 进门即裁,此后不改(保前缀稳定 → 命中 prompt cache)。
// ============================================================

/// 任务节点:脚注只在这些节点盖,不条条都盖。
pub const TaskNode = enum { user, turn, ingress, hard };

/// turn/user 节点到此水位起,脚注带 /compact 提示。
pub const PROACTIVE_PERCENT: usize = 40;

pub fn compactHint(node: ?TaskNode, percent: usize) bool {
    const n = node orelse return false;
    if (n == .hard) return true;
    return (n == .turn or n == .user) and percent >= PROACTIVE_PERCENT;
}

/// 窗况脚注,如 `[ctx 57% 150382/262144 node=turn → /compact]`。非节点返空串。
pub fn usageFooter(alloc: std.mem.Allocator, percent: usize, tokens: usize, window: usize, node: ?TaskNode) ![]const u8 {
    const n = node orelse return "";
    const hint = if (compactHint(n, percent)) " → /compact" else "";
    return std.fmt.allocPrint(alloc, "\n\n[ctx {d}% {d}/{d} node={s}{s}]", .{ percent, tokens, window, @tagName(n), hint });
}

pub const IngressOpts = struct {
    vision: bool = true,
    api: cfgmod.Api,
    tool_name: []const u8 = "",
    window: usize = 0,
};

pub const Ingress = struct {
    changed: bool = false,
    text: []const u8,
    image: ?[]const u8 = null, // base64 PNG
    width: u32 = 0,
    height: u32 = 0,
    tokens_saved: usize = 0,
};

fn skipIngressTool(name: []const u8) bool {
    // Oppi/Pi's bash and read already truncate with their own markers and full-output
    // hints; FreePi's extra excerpt would replace those and break parity.
    return std.mem.eql(u8, name, "skill") or
        std.mem.eql(u8, name, "context") or
        std.mem.eql(u8, name, "bash") or
        std.mem.eql(u8, name, "read");
}

const SNAP_EXCERPT_MAX: usize = 2400;

/// 首 16 行 + 省略标 + 尾 8 行,UTF-8 安全截到 2400B。
pub fn snapExcerpt(alloc: std.mem.Allocator, text: []const u8) ![]const u8 {
    const total = countLines(text);
    if (total <= SNAP_HEAD_LINES + SNAP_TAIL_LINES)
        return alloc.dupe(u8, util.clampUtf8(text, SNAP_EXCERPT_MAX));
    var out = std.array_list.Managed(u8).init(alloc);
    errdefer out.deinit();
    try out.appendSlice(lineRange(text, 0, SNAP_HEAD_LINES));
    try out.append('\n');
    try out.appendSlice(try std.fmt.allocPrint(alloc, "… ({d} lines elided; see image. To inspect or edit exact code, re-read slice using read with offset/limit) …\n", .{total - SNAP_HEAD_LINES - SNAP_TAIL_LINES}));
    try out.appendSlice(lineRange(text, total - SNAP_TAIL_LINES, SNAP_TAIL_LINES));
    return alloc.dupe(u8, util.clampUtf8(out.items, SNAP_EXCERPT_MAX));
}

/// 大工具结果进门定形:≥3000 tok 才动;替换为首尾摘录(无 LLM)。摘录不省则原样放行。
pub fn shapeIngress(alloc: std.mem.Allocator, text: []const u8, opts: IngressOpts) !Ingress {
    const keep: Ingress = .{ .text = text };
    if (text.len == 0 or isPlaceholder(text) or skipIngressTool(opts.tool_name)) return keep;
    const tok = est(text);
    const min_tok = if (std.mem.eql(u8, opts.tool_name, "read")) READ_MIN_SNAP_TOKENS else MIN_SNAP_TOKENS;
    if (tok < min_tok) return keep;

    const excerpt = try snapExcerpt(alloc, text);
    const excerpt_notice = try std.fmt.allocPrint(alloc, "[Snapcompact: {d} tokens → excerpt]\n{s}", .{ tok, excerpt });
    const excerpt_saved = tok -| est(excerpt_notice);
    const excerpt_only: Ingress = .{ .changed = excerpt_saved > 0, .text = excerpt_notice, .tokens_saved = excerpt_saved };

    return if (excerpt_only.changed) excerpt_only else keep;
}

/// tool 消息上的密图在协议里发不出去,组装请求时拆成 tool 文本 + user 图。
pub fn appendForRequest(out: *std.array_list.Managed(ai.Message), m: ai.Message) !void {
    if (m.image != null and std.mem.eql(u8, m.role, "tool")) {
        var text = m;
        text.image = null;
        text.image_mime = null;
        text.image_w = 0;
        text.image_h = 0;
        try out.append(text);
        try out.append(.{
            .role = "user",
            .content = m.content,
            .image = m.image,
            .image_mime = m.image_mime,
            .image_w = m.image_w,
            .image_h = m.image_h,
        });
        return;
    }
    try out.append(m);
}

fn countLines(text: []const u8) u32 {
    if (text.len == 0) return 0;
    var n: u32 = 1;
    for (text) |c| {
        if (c == '\n') n += 1;
    }
    if (text[text.len - 1] == '\n' and n > 0) n -= 1;
    return n;
}

fn lineRange(text: []const u8, start_line: u32, n_lines: u32) []const u8 {
    if (n_lines == 0 or text.len == 0) return "";
    var line: u32 = 0;
    var start_off: usize = 0;
    var i: usize = 0;
    var seen = false;
    while (i < text.len) : (i += 1) {
        if (line == start_line and !seen) {
            start_off = i;
            seen = true;
        }
        if (text[i] == '\n') {
            line += 1;
            if (seen and line >= start_line + n_lines) return text[start_off..i];
        }
    }
    if (!seen) return "";
    return text[start_off..];
}

pub fn hasVision(provider: *const cfgmod.Provider, model: []const u8) bool {
    if (cfgmod.metaFor(provider, model).vision) |v| return v;
    return modelHasVision(model);
}

pub fn modelHasVision(model: []const u8) bool {
    var buf: [160]u8 = undefined;
    const n = blk: {
        const len = @min(model.len, buf.len);
        for (model[0..len], 0..) |c, i| buf[i] = std.ascii.toLower(c);
        break :blk buf[0..len];
    };
    const no = [_][]const u8{ "o1-mini", "o1-preview", "o3-mini", "o4-mini", "embedding", "moderation", "codestral" };
    const yes = [_][]const u8{ "vision", "-vl", "gpt-4o", "gpt-4.1", "gpt-5", "claude", "gemini", "grok", "pixtral", "glm-4v", "qwen-vl", "qwen2-vl", "qwen2.5-vl" };
    for (no) |p| {
        if (std.mem.indexOf(u8, n, p) != null) return false;
    }
    for (yes) |p| {
        if (std.mem.indexOf(u8, n, p) != null) return true;
    }
    return false;
}

test "placeholder detector covers every shaping marker" {
    const t = std.testing;
    try t.expect(isPlaceholder("[Output truncated - 12 tokens]"));
    try t.expect(isPlaceholder("[Superseded by a newer read of a.ts]"));
    try t.expect(isPlaceholder("[Shake elided - 9 tokens]"));
    try t.expect(isPlaceholder("[Snapcompact: 3000 tokens → 768x256 PNG ~400 tokens]"));
    try t.expect(!isPlaceholder("real tool output"));
}

test "modelHasVision gates known families" {
    const t = std.testing;
    try t.expect(modelHasVision("claude-sonnet-4"));
    try t.expect(modelHasVision("gpt-4o-mini"));
    try t.expect(modelHasVision("qwen2.5-vl-72b"));
    try t.expect(!modelHasVision("deepseek-v4-flash"));
    try t.expect(!modelHasVision("deepseek-v4-pro"));
    try t.expect(!modelHasVision("o1-mini"));
    const forced = cfgmod.Provider{
        .name = "x",
        .api = .openai_completions,
        .base_url = "https://x",
        .models = &.{"plain"},
        .model_metas = &.{.{ .vision = true }},
    };
    try t.expect(hasVision(&forced, "plain"));
    try t.expect(!hasVision(&forced, "deepseek-v4-flash"));
}

test "hasVision catalog says DeepSeek V4 cannot see images" {
    const t = std.testing;
    const ds = cfgmod.Provider{
        .name = "deepseek",
        .api = .openai_completions,
        .base_url = "https://api.deepseek.com",
        .models = &.{"deepseek-v4-flash"},
        .context_window = 1_000_000,
    };
    try t.expect(!hasVision(&ds, "deepseek-v4-flash"));
}

test "shapeIngress keeps small and placeholder results untouched" {
    const t = std.testing;
    try util.testInit();
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const opts: IngressOpts = .{ .api = .openai_completions, .vision = true };
    const small = try shapeIngress(a, "tiny output", opts);
    try t.expect(!small.changed);
    const ph = try shapeIngress(a, "[Snapcompact: 9000 tokens → excerpt]\nold", opts);
    try t.expect(!ph.changed);
    const sk = try shapeIngress(a, @as([]const u8, "x") ** 20000, .{ .api = .openai_completions, .vision = true, .tool_name = "skill" });
    try t.expect(!sk.changed);
}

test "shapeIngress keeps read results under the read threshold" {
    const t = std.testing;
    try util.testInit();
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var big = std.array_list.Managed(u8).init(a);
    var i: usize = 0;
    while (i < 600) : (i += 1) try big.appendSlice(try std.fmt.allocPrint(a, "line {d} lorem ipsum dolor sit amet\n", .{i}));
    const as_read = try shapeIngress(a, big.items, .{ .api = .openai_completions, .vision = false, .tool_name = "read" });
    try t.expect(!as_read.changed);
    const as_grep = try shapeIngress(a, big.items, .{ .api = .openai_completions, .vision = false, .tool_name = "grep" });
    try t.expect(as_grep.changed);
}

test "shapeIngress excerpts big result when model has no vision" {
    const t = std.testing;
    try util.testInit();
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var big = std.array_list.Managed(u8).init(a);
    var i: usize = 0;
    while (i < 600) : (i += 1) try big.appendSlice(try std.fmt.allocPrint(a, "line {d} lorem ipsum dolor sit amet\n", .{i}));
    const r = try shapeIngress(a, big.items, .{ .api = .openai_completions, .vision = false });
    try t.expect(r.changed);
    try t.expect(r.image == null);
    try t.expect(std.mem.startsWith(u8, r.text, "[Snapcompact:"));
    try t.expect(std.mem.indexOf(u8, r.text, "lines elided") != null);
    try t.expect(std.mem.indexOf(u8, r.text, "line 0") != null);
    try t.expect(std.mem.indexOf(u8, r.text, "line 599") != null);
    try t.expect(r.tokens_saved > 0);
    // 定稿即占位符:再进门不再动。
    const again = try shapeIngress(a, r.text, .{ .api = .openai_completions, .vision = false });
    try t.expect(!again.changed);
}

test "shapeIngress snaps dense image when vision and savings hold" {
    const t = std.testing;
    try util.testInit();
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var big = std.array_list.Managed(u8).init(a);
    var i: usize = 0;
    while (i < 800) : (i += 1) try big.appendSlice(try std.fmt.allocPrint(a, "row {d}: the quick brown fox jumps over the lazy dog\n", .{i}));
    const r = try shapeIngress(a, big.items, .{ .api = .anthropic_messages, .vision = true, .window = 262144 });
    try t.expect(r.changed);
    if (r.image) |img| {
        try t.expect(std.mem.startsWith(u8, r.text, "[Snapcompact:"));
        try t.expect(std.mem.indexOf(u8, r.text, "PNG") != null);
        try t.expect(img.len > 100);
        try t.expect(r.width > 0 and r.height > 0);
    } else {
        // 图不省时退摘录,也算定形。
        try t.expect(std.mem.indexOf(u8, r.text, "excerpt") != null);
    }
    try t.expect(r.tokens_saved > 0);
}

test "usageFooter only stamps at task nodes with hint rules" {
    const t = std.testing;
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    try t.expectEqualStrings("", try usageFooter(a, 57, 1000, 2000, null));
    const turn = try usageFooter(a, 57, 1000, 2000, .turn);
    try t.expect(std.mem.indexOf(u8, turn, "node=turn") != null);
    try t.expect(std.mem.indexOf(u8, turn, "/compact") != null); // 57% ≥ 40%
    const low = try usageFooter(a, 20, 400, 2000, .turn);
    try t.expect(std.mem.indexOf(u8, low, "/compact") == null);
    const hard = try usageFooter(a, 90, 1800, 2000, .hard);
    try t.expect(std.mem.indexOf(u8, hard, "node=hard") != null);
    try t.expect(std.mem.indexOf(u8, hard, "/compact") != null);
    const ingress_low = try usageFooter(a, 10, 200, 2000, .ingress);
    try t.expect(std.mem.indexOf(u8, ingress_low, "node=ingress") != null);
    try t.expect(std.mem.indexOf(u8, ingress_low, "/compact") == null); // ingress 不带提示
}

test "shapeIngress leaves Oppi bash and read outputs to their own truncation" {
    const t = std.testing;
    try util.testInit();
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const big = @as([]const u8, "x") ** 20000;
    const b = try shapeIngress(a, big, .{ .api = .openai_completions, .vision = false, .tool_name = "bash" });
    try t.expect(!b.changed);
    const r = try shapeIngress(a, big, .{ .api = .openai_completions, .vision = false, .tool_name = "read" });
    try t.expect(!r.changed);
}
