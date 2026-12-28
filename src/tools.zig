// tools.zig — 核心工具:read / write / edit / multi_edit / bash；grep/find/ls 见 tools_search.zig。
const std = @import("std");
const util = @import("util.zig");
const seams = @import("seams.zig");
const cfgmod = @import("config.zig");
const tjson = @import("tools_json.zig");
const tools_path = @import("tools_path.zig");
const search = @import("tools_search.zig");
const bash = @import("tools_bash.zig");
const tedit = @import("tools_edit.zig");
const tread = @import("tools_read.zig");
const twrite = @import("tools_write.zig");

pub const MAX_TOOL_OUTPUT = 24 * 1024;
pub const jstr = tjson.jstr;
pub const jint = tjson.jint;
pub const jbool = tjson.jbool;
pub const parseArgs = tjson.parseArgs;
pub const setRoot = tools_path.setRoot;
pub const clearRoot = tools_path.clearRoot;
pub const diskRead = tools_path.diskRead;
pub const resolvePath = tools_path.resolvePath;
pub const rootForSpawn = tools_path.rootForSpawn;
pub const lexNorm = tools_path.lexNorm;
pub const normalizePath = tools_path.normalizePath;
pub const PipeState = bash.PipeState;
pub const pumpPipes = bash.pumpPipes;
pub const killGroup = bash.killGroup;
pub const killTracked = bash.killTracked;
pub fn runPkgCommand(arena: std.mem.Allocator, command: []const u8, args: []const u8) !Result {
    const r = try bash.runPkgCommand(arena, command, args);
    return .{ .content = r.content, .is_error = r.is_error };
}
pub fn pkgToolStub(arena: std.mem.Allocator, args: []const u8) !Result {
    const r = try bash.pkgToolStub(arena, args);
    return .{ .content = r.content, .is_error = r.is_error };
}

const diskWrite = tools_path.diskWrite;

/// 工具产出的图片附件(如 read_image):数据、mime、像素尺寸、给模型看的说明。
/// data 必须与会话同寿(工具 handler 负责 dupe 到 agent 的常驻 allocator),
/// note 是给模型读的文本说明。
pub const ImageAttach = struct {
    data: []const u8,
    mime: []const u8,
    w: u32,
    h: u32,
    note: []const u8,
};

pub const Result = struct {
    content: []const u8, // 给模型看的内容(arena 所有)
    is_error: bool = false,
    /// 随本条工具结果附上的图片(agent 会把它们挂成 user 消息;
    /// 协议限制:image block 不能出现在 tool 消息里)
    images: ?[]const ImageAttach = null,
};

/// handler 抛错时的统一回执:把工具名和 error 名交给模型,不再一句 "tool crashed"。
/// FileNotFound vs AccessDenied 自愈路径完全不同。格式化失败退回静态串。
pub fn crashResult(arena: std.mem.Allocator, name: []const u8, err: anyerror) Result {
    util.debugLog("tool {s} crashed: {s}", .{ name, @errorName(err) });
    const content = std.fmt.allocPrint(arena, "tool crashed ({s}): {s}", .{ name, @errorName(err) }) catch "tool crashed: OutOfMemory";
    return .{ .content = content, .is_error = true };
}

/// read: {path, offset?, limit?, tail?, around?} → 文件内容(offset/limit/tail/around 给定时返回 1-based 行区间)
pub fn toolRead(arena: std.mem.Allocator, args: []const u8) !Result {
    const r = try tread.toolRead(arena, args);
    if (r.images) |imgs| {
        const out = arena.alloc(ImageAttach, imgs.len) catch
            return .{ .content = r.content, .is_error = r.is_error };
        for (imgs, out) |src, *dst| {
            dst.* = .{ .data = src.data, .mime = src.mime, .w = src.w, .h = src.h, .note = src.note };
        }
        return .{ .content = r.content, .is_error = r.is_error, .images = out };
    }
    return .{ .content = r.content, .is_error = r.is_error };
}

/// 工具输出上限裁剪(头尾各半)。源文件要头、日志要尾,只保一边会瞎。
/// 插件工具亦复用。
pub fn capped(arena: std.mem.Allocator, body: []const u8, path: []const u8, total: usize) !Result {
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

/// write: {path, content} → 写文件
pub fn toolWrite(arena: std.mem.Allocator, args: []const u8) !Result {
    const r = try twrite.toolWrite(arena, args);
    return .{ .content = r.content, .is_error = r.is_error };
}

pub fn toolEdit(arena: std.mem.Allocator, args: []const u8) !Result {
    const r = try tedit.toolEdit(arena, args);
    return .{ .content = r.content, .is_error = r.is_error };
}

pub fn toolBash(arena: std.mem.Allocator, args: []const u8) !Result {
    const r = try bash.toolBash(arena, args);
    return .{ .content = r.content, .is_error = r.is_error };
}

pub const Tool = struct {
    name: []const u8,
    desc: []const u8,
    /// 参数 JSON Schema(编译期字面量;发给 provider 作 input_schema/parameters)。
    /// 空串 = 无参数工具,序列化时退化为 {"type":"object","properties":{}}。
    schema: []const u8 = "",
    handler: *const fn (arena: std.mem.Allocator, args: []const u8) anyerror!Result,
    /// 插件工具:带宿主上下文(Agent 指针)的处理器。
    ctx_handler: ?*const fn (ctx: ?*anyopaque, arena: std.mem.Allocator, args: []const u8) anyerror!Result = null,
    /// 非空:包声明的 shell 工具。runToolSlot 走 bash,`{key}` 从 args 替换。
    payload: []const u8 = "",
};

/// 无参数工具的空 schema。
pub const EMPTY_SCHEMA = "{\"type\":\"object\",\"properties\":{}}";

const fs_walk = @import("tools_fs.zig");
const loadIgnoreRules = fs_walk.loadIgnoreRules;
const pathIgnored = fs_walk.pathIgnored;
pub const globMatch = fs_walk.globMatch;
const gitignoreMatch = fs_walk.gitignoreMatch;
const IgnoreRule = fs_walk.IgnoreRule;
const Regex = fs_walk.Regex;
const collectFiles = fs_walk.collectFiles;

/// grep: {pattern, path?, glob?, ignoreCase?, literal?, context?, limit?}
/// 纯 Zig 实现:literal 走子串匹配,否则走最小正则引擎。
pub fn toolGrep(arena: std.mem.Allocator, args: []const u8) !Result {
    const r = try search.toolGrep(arena, args);
    return .{ .content = r.content, .is_error = r.is_error };
}

/// find: {pattern, path?, limit?} — glob 匹配文件路径,递归。
pub fn toolFind(arena: std.mem.Allocator, args: []const u8) !Result {
    const r = try search.toolFind(arena, args);
    return .{ .content = r.content, .is_error = r.is_error };
}

/// ls: {path?, limit?} — 列目录条目,目录优先按名排序。
pub fn toolLs(arena: std.mem.Allocator, args: []const u8) !Result {
    const r = try search.toolLs(arena, args);
    return .{ .content = r.content, .is_error = r.is_error };
}

/// multi_edit: {files: [{path, edits: [{oldText, newText}]}]}
/// 跨文件批量编辑,**原子语义**:先全量 dry-run 校验,任一失败则一个字节都不写。
/// 这是它相对多次单 edit 调用的核心价值 —— 避免改一半留下不一致的工作树。
pub fn toolMultiEdit(arena: std.mem.Allocator, args: []const u8) !Result {
    const r = try tedit.toolMultiEdit(arena, args);
    return .{ .content = r.content, .is_error = r.is_error };
}

/// skill: {name?} — liste les skills ou charge le SKILL.md demandé.
pub fn toolSkill(arena: std.mem.Allocator, args: []const u8) !Result {
    const v = parseArgs(arena, args) catch return .{ .content = "error: invalid json", .is_error = true };
    const name = jstr(v, "name") orelse jstr(v, "id");
    if (name) |n| {
        if (try util.loadSkillContent(arena, n)) |content| {
            return .{ .content = content };
        }
        return .{ .content = try std.fmt.allocPrint(arena, "skill '{s}' not found", .{n}), .is_error = true };
    }
    const idx = try util.loadSkillsIndex(arena);
    if (idx.len == 0) return .{ .content = "no skills installed" };
    return .{ .content = idx };
}

pub const tools = [_]Tool{
    .{
        .name = "bash",
        .desc = "Run a bash command in a fresh shell in the working directory and return its combined stdout and stderr. Stopped after 300s unless timeout is set; background jobs (cmd > log 2>&1 &) keep running. Output over 12000 chars keeps the start and end, and the full output is saved to a file.",
        .schema =
        \\{"type":"object","properties":{"command":{"type":"string","description":"Bash command to run"},"timeout":{"type":"number","description":"Seconds before the command is stopped (default 300)"}},"required":["command"]}
        ,
        .handler = toolBash,
    },
    .{
        .name = "read",
        .desc = "Read a text file (up to 2000 lines or 50KB per call; use offset/limit for more) or an image (jpg, png, gif, webp, bmp), which is returned with its path.",
        .schema =
        \\{"type":"object","properties":{"path":{"type":"string","description":"Path to the file to read (relative or absolute)"},"offset":{"type":"number","description":"Line number to start reading from (1-indexed)"},"limit":{"type":"number","description":"Maximum number of lines to read"}},"required":["path"]}
        ,
        .handler = toolRead,
    },
    .{
        .name = "edit",
        .desc = "Edit one file by exact text replacement. Each edits[].oldText must match exactly once in the original file (keep it small but unique); edits must not overlap. Put all changes to one file in a single call. The result shows the changed lines.",
        .schema =
        \\{"type":"object","properties":{"path":{"type":"string"},"edits":{"type":"array","items":{"type":"object","properties":{"oldText":{"type":"string"},"newText":{"type":"string"}},"required":["oldText","newText"]}}},"required":["path","edits"]}
        ,
        .handler = toolEdit,
    },
    .{
        .name = "write",
        .desc = "Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.",
        .schema =
        \\{"type":"object","properties":{"path":{"type":"string","description":"Path to the file to write (relative or absolute)"},"content":{"type":"string","description":"Content to write to the file"}},"required":["path","content"]}
        ,
        .handler = toolWrite,
    },
};

/// Oppi's bash description/schema embed the runtime timeout and output limits.
pub fn descFor(arena: std.mem.Allocator, t: *const Tool) ![]const u8 {
    if (std.mem.eql(u8, t.name, "bash")) {
        return std.fmt.allocPrint(arena, "Run a bash command in a fresh shell in the working directory and return its combined stdout and stderr. Stopped after {d}s unless timeout is set; background jobs (cmd > log 2>&1 &) keep running. Output over {d} chars keeps the start and end, and the full output is saved to a file.", .{ bash.defaultTimeoutS(), bash.maxOutputChars() });
    }
    return t.desc;
}

pub fn schemaFor(arena: std.mem.Allocator, t: *const Tool) ![]const u8 {
    if (std.mem.eql(u8, t.name, "bash")) {
        return std.fmt.allocPrint(arena, "{{\"type\":\"object\",\"properties\":{{\"command\":{{\"type\":\"string\",\"description\":\"Bash command to run\"}},\"timeout\":{{\"type\":\"number\",\"description\":\"Seconds before the command is stopped (default {d})\"}}}},\"required\":[\"command\"]}}", .{bash.defaultTimeoutS()});
    }
    return t.schema;
}

pub fn find(name: []const u8) ?*const Tool {
    for (&tools) |*t| {
        if (std.mem.eql(u8, t.name, name)) return t;
    }
    return null;
}

/// 只拦会改状态、出网或委派的工具。读/搜/列目录直接过。
/// 没登记的名字默认要问 —— 插件和 MCP 不能因为没写进表就放行。
pub fn needsConfirm(name: []const u8) bool {
    const safe = [_][]const u8{
        "read",                  "grep",       "find",
        "ls",                    "todo_read",  "todo_write",
        "get_context_remaining", "git_status", "skill",
        "read_image",            "lsp",        "ask_user",
    };
    for (safe) |s| {
        if (std.mem.eql(u8, name, s)) return false;
    }
    return true;
}

pub const ToolGate = enum { allow, deny, ask };

/// 按授权档决定工具过不过。读类一律放行。
pub fn toolGate(mode: cfgmod.ApprovalMode, name: []const u8) ToolGate {
    if (!needsConfirm(name)) return .allow;
    return switch (mode) {
        .yolo => .allow,
        .ask => .ask,
        .read_only => .deny,
    };
}

test "write requires content and multi_edit merges duplicate paths" {
    const t = std.testing;
    try util.testInit();
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const cwd_abs = try std.process.currentPathAlloc(util.io, a);
    const root = try std.fmt.allocPrint(a, "{s}/.zig-cache/tmp/{s}", .{ cwd_abs, tmp.sub_path });
    setRoot(root);
    defer clearRoot();
    try tmp.dir.writeFile(util.io, .{ .sub_path = "keep.txt", .data = "original" });
    const w = try toolWrite(a, "{\"path\":\"keep.txt\"}");
    try t.expect(w.is_error);
    const kept = try std.Io.Dir.cwd().readFileAlloc(util.io, try util.joinPath(a, root, "keep.txt"), a, .limited(64));
    try t.expectEqualStrings("original", kept);
    try tmp.dir.writeFile(util.io, .{ .sub_path = "m.txt", .data = "one two three" });
    const args = "{\"files\":[{\"path\":\"m.txt\",\"edits\":[{\"oldText\":\"one\",\"newText\":\"1\"}]},{\"path\":\"./m.txt\",\"edits\":[{\"oldText\":\"two\",\"newText\":\"2\"}]}]}";
    const r = try toolMultiEdit(a, args);
    try t.expect(!r.is_error);
    const got = try std.Io.Dir.cwd().readFileAlloc(util.io, try util.joinPath(a, root, "m.txt"), a, .limited(64));
    try t.expectEqualStrings("1 2 three", got);
}

test "edit matches multi-line LF oldText in a CRLF file" {
    const t = std.testing;
    try util.testInit();
    var tmp = std.testing.tmpDir(.{});
    defer tmp.cleanup();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const cwd_abs = try std.process.currentPathAlloc(util.io, a);
    const root = try std.fmt.allocPrint(a, "{s}/.zig-cache/tmp/{s}", .{ cwd_abs, tmp.sub_path });
    setRoot(root);
    defer clearRoot();
    try tmp.dir.writeFile(util.io, .{ .sub_path = "crlf.txt", .data = "one\r\ntwo\r\nthree\r\n" });
    const args = "{\"path\":\"crlf.txt\",\"edits\":[{\"oldText\":\"one\\ntwo\",\"newText\":\"ONE\\nTWO\"}]}";
    const r = try toolEdit(a, args);
    try t.expect(!r.is_error);
    const got = try std.Io.Dir.cwd().readFileAlloc(util.io, try util.joinPath(a, root, "crlf.txt"), a, .limited(64));
    try t.expectEqualStrings("ONE\r\nTWO\r\nthree\r\n", got);
}

test "bash description and schema follow Oppi env settings" {
    const t = std.testing;
    try util.testInit();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const old_t = if (util.getEnv("OPPI_BASH_TIMEOUT")) |v| try a.dupe(u8, v) else null;
    const old_m = if (util.getEnv("OPPI_MAX_OUTPUT_CHARS")) |v| try a.dupe(u8, v) else null;
    defer {
        if (old_t) |v| util.environ_map.?.put("OPPI_BASH_TIMEOUT", v) catch {} else _ = util.environ_map.?.swapRemove("OPPI_BASH_TIMEOUT");
        if (old_m) |v| util.environ_map.?.put("OPPI_MAX_OUTPUT_CHARS", v) catch {} else _ = util.environ_map.?.swapRemove("OPPI_MAX_OUTPUT_CHARS");
    }
    try util.environ_map.?.put("OPPI_BASH_TIMEOUT", "5.5");
    try util.environ_map.?.put("OPPI_MAX_OUTPUT_CHARS", "250");
    const b = find("bash").?;
    const desc = try descFor(a, b);
    try t.expect(std.mem.indexOf(u8, desc, "Stopped after 5.5s") != null);
    try t.expect(std.mem.indexOf(u8, desc, "Output over 250 chars") != null);
    const schema = try schemaFor(a, b);
    try t.expect(std.mem.indexOf(u8, schema, "default 5.5") != null);
    try t.expectEqual(@as(usize, 4), tools.len);
    try t.expectEqualStrings("bash", tools[0].name);
    try t.expectEqualStrings("read", tools[1].name);
    try t.expectEqualStrings("edit", tools[2].name);
    try t.expectEqualStrings("write", tools[3].name);
}

test "exposed tools match Oppi descriptions and schemas" {
    const t = std.testing;
    try util.testInit();
    var arena = util.Arena.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const expected = [_]struct { name: []const u8, desc: []const u8, schema: []const u8 }{
        .{
            .name = "bash",
            .desc = "Run a bash command in a fresh shell in the working directory and return its combined stdout and stderr. Stopped after 300s unless timeout is set; background jobs (cmd > log 2>&1 &) keep running. Output over 12000 chars keeps the start and end, and the full output is saved to a file.",
            .schema = "{\"type\":\"object\",\"properties\":{\"command\":{\"type\":\"string\",\"description\":\"Bash command to run\"},\"timeout\":{\"type\":\"number\",\"description\":\"Seconds before the command is stopped (default 300)\"}},\"required\":[\"command\"]}",
        },
        .{
            .name = "read",
            .desc = "Read a text file (up to 2000 lines or 50KB per call; use offset/limit for more) or an image (jpg, png, gif, webp, bmp), which is returned with its path.",
            .schema = "{\"type\":\"object\",\"properties\":{\"path\":{\"type\":\"string\",\"description\":\"Path to the file to read (relative or absolute)\"},\"offset\":{\"type\":\"number\",\"description\":\"Line number to start reading from (1-indexed)\"},\"limit\":{\"type\":\"number\",\"description\":\"Maximum number of lines to read\"}},\"required\":[\"path\"]}",
        },
        .{
            .name = "edit",
            .desc = "Edit one file by exact text replacement. Each edits[].oldText must match exactly once in the original file (keep it small but unique); edits must not overlap. Put all changes to one file in a single call. The result shows the changed lines.",
            .schema = "{\"type\":\"object\",\"properties\":{\"path\":{\"type\":\"string\"},\"edits\":{\"type\":\"array\",\"items\":{\"type\":\"object\",\"properties\":{\"oldText\":{\"type\":\"string\"},\"newText\":{\"type\":\"string\"}},\"required\":[\"oldText\",\"newText\"]}}},\"required\":[\"path\",\"edits\"]}",
        },
        .{
            .name = "write",
            .desc = "Write content to a file. Creates the file if it doesn't exist, overwrites if it does. Automatically creates parent directories.",
            .schema = "{\"type\":\"object\",\"properties\":{\"path\":{\"type\":\"string\",\"description\":\"Path to the file to write (relative or absolute)\"},\"content\":{\"type\":\"string\",\"description\":\"Content to write to the file\"}},\"required\":[\"path\",\"content\"]}",
        },
    };
    try t.expectEqual(expected.len, tools.len);
    for (tools, expected) |tool, exp| {
        try t.expectEqualStrings(exp.name, tool.name);
        try t.expectEqualStrings(exp.desc, tool.desc);
        try t.expectEqualStrings(exp.schema, tool.schema);
        try t.expectEqualStrings(exp.desc, try descFor(a, &tool));
        try t.expectEqualStrings(exp.schema, try schemaFor(a, &tool));
    }
}
