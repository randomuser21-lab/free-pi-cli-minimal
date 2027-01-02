// cmd_help.zig — `/help` 清单与排版。从 main.zig 拆出。
const std = @import("std");
const activity = @import("core").activity;
const util = @import("core").util;
const tui_mod = @import("tui");
const slashName = tui_mod.slashName;

pub const USAGE =
    \\free-pi-cli — Zig rewrite of pi: minimal terminal coding agent
    \\
    \\Usage:
    \\  free-pi-cli [dir] [options]        interactive mode
    \\  free-pi-cli -p "prompt" [options]   one-shot Q&A (print mode)
    \\  echo "prompt" | free-pi-cli -p
    \\
    \\Options:
    \\  -p, --print      print mode, stream to stdout
    \\  -m, --model M    model to use
    \\      --provider P provider to use
    \\  -n, --new        new session (default: every start is a new session)
    \\  -c, --continue   resume the latest session
    \\  -t, --title T    title for the new session
    \\  -r, --read-only  read-only: dangerous tools are refused
    \\  -x, --execute    full access (default): tools run without asking
    \\      --ask        ask before dangerous tools (Codex on-request)
    \\  -i, --input FILE read the prompt from a file (print mode)
    \\  -s, --session ID resume a session (id or /sessions index; ids shown on exit, in /sessions, with -a)
    \\  -a, --async      print mode in background; returns session id and log path immediately
    \\  -o, --output FMT print output format: text|json|jsonl (default text)
    \\      --models     list available models
    \\      --           later args are not options (for prompts starting with '-')
    \\  login subcommand: free-pi-cli login [provider] [api-key] | free-pi-cli login --list
    \\    (writes ~/.piz/auth.json; API key only, no OAuth subscription login)
    \\  logout subcommand: free-pi-cli logout [provider] [--all]
    \\    (clears auth.json credentials)
    \\  doctor subcommand: free-pi-cli doctor
    \\  diff subcommand: free-pi-cli diff
    \\    (git status -sb and diff --stat; no git-awareness needed)
    \\  log subcommand: free-pi-cli log [n]
    \\    (git log --oneline, default 20, max 50)
    \\  branch subcommand: free-pi-cli branch
    \\    (current branch and recent local branches; does not switch)
    \\  usage subcommand: free-pi-cli usage
    \\    (token ledger summary, same source as /usage)
    \\  sessions subcommand: free-pi-cli sessions
    \\    (sessions in this folder, same source as /sessions)
    \\  memory subcommand: free-pi-cli memory
    \\    (cross-session memory.md, same source as /memory)
    \\  reload subcommand: free-pi-cli reload
    \\  -v, --version    version
    \\  -h, --help       help
    \\
    \\Config: ~/.piz/settings.json, auth.json, models.json
    \\Env: PIZ_DIR, PIZ_PROVIDER, PIZ_MODEL, <PROVIDER>_API_KEY, OPPI_BASH_TIMEOUT, OPPI_MAX_OUTPUT_CHARS, OPPI_OUTPUT_DIR
    \\
;

pub fn utf8Prefix(s: []const u8, max: usize) []const u8 {
    if (s.len <= max) return s;
    var i: usize = 0;
    while (i < s.len) {
        const n = std.unicode.utf8ByteSequenceLength(s[i]) catch 1;
        if (i + n > max) return s[0..i];
        i += n;
    }
    return s;
}

pub fn welcomeNote(alloc: std.mem.Allocator, n_msgs: usize, title: ?[]const u8) ![]u8 {
    if (n_msgs == 0) return alloc.dupe(u8, "new");
    const raw = title orelse "";
    const t = std.mem.trim(u8, raw, " ");
    if (t.len == 0) return std.fmt.allocPrint(alloc, "continued · {d}", .{n_msgs});
    const cut = utf8Prefix(t, 40);
    return std.fmt.allocPrint(alloc, "continued · {s} · {d}", .{ cut, n_msgs });
}

/// 开场卡下挂的轮换 Tip 池:只写真功能(omp "Tip: Did you know?" 位)。
pub const WELCOME_TIPS = [_][]const u8{
    "free-pi-cli -c resumes your last session; -s <id> restores one (see /sessions)",
    "!cmd runs shell and feeds the output to the model; !!cmd runs without feeding",
    "@./path embeds a file in your prompt; Tab completes paths after @",
    "/compact summarizes and shrinks the context; /undo drops the last turn",
    "? on empty input opens shortcuts; Ctrl+T folds thinking and tool output",
    "/export saves the conversation as HTML; /copy copies the last reply",
    "/resume picks a session in this folder; /title names the current session",
};

pub fn tildePath(alloc: std.mem.Allocator, abs: []const u8) ![]u8 {
    const home = util.getEnv("HOME") orelse return alloc.dupe(u8, abs);
    if (home.len > 0 and std.mem.startsWith(u8, abs, home))
        return std.fmt.allocPrint(alloc, "~{s}", .{abs[home.len..]});
    return alloc.dupe(u8, abs);
}

pub fn welcomeContext(alloc: std.mem.Allocator) ![]u8 {
    var w = std.Io.Writer.Allocating.init(alloc);
    errdefer w.deinit();
    var any = false;
    if (std.Io.Dir.cwd().statFile(util.io, "AGENTS.md", .{})) |_| {
        try w.writer.writeAll("AGENTS.md");
        any = true;
    } else |_| {}
    if (util.loadSkillsIndex(alloc)) |idx| {
        defer alloc.free(idx);
        var n: usize = 0;
        var it = std.mem.splitScalar(u8, idx, '\n');
        while (it.next()) |line| {
            if (std.mem.startsWith(u8, line, "- ")) n += 1;
        }
        if (n > 0) {
            if (any) try w.writer.writeAll(" · ");
            try w.writer.print("{d} skills", .{n});
            any = true;
        }
    } else |_| {}
    if (util.loadMemoryMd(alloc)) |mem| {
        defer alloc.free(mem);
        if (mem.len > 0) {
            if (any) try w.writer.writeAll(" · ");
            try w.writer.writeAll("memory");
            any = true;
        }
    } else |_| {}
    if (!any) try w.writer.writeAll("none");
    return w.toOwnedSlice();
}

pub const HelpItem = tui_mod.SlashItem;

/// `/help` 清单。每个真实存在的命令都必须在这里出现 —— 漏掉的等于没实现。
/// main 有测试盯着这份表与实际分发的一致性。TUI slash picker ranks this table.
pub const SLASH_ITEMS = [_]HelpItem{
    .{ .cmd = "/help", .desc = "list commands" },
    .{ .cmd = "/login", .desc = "provider picker → masked key (or /login p <key>)" },
    .{ .cmd = "/logout", .desc = "clear API key (/logout <p> | --all)" },
    .{ .cmd = "/status", .desc = "session card" },
    .{ .cmd = "/doctor", .desc = "environment health check" },
    .{ .cmd = "/diff", .desc = "git status + diffstat" },
    .{ .cmd = "/log [n]", .desc = "git log --oneline (default 20)" },
    .{ .cmd = "/branch", .desc = "current and recent git branches" },
    .{ .cmd = "/reload", .desc = "reload settings.json" },
    .{ .cmd = "/usage", .desc = "token ledger" },
    .{ .cmd = "/jobs", .desc = "running / background jobs" },
    .{ .cmd = "/jobs kill <pid>", .desc = "kill a tracked job" },
    .{ .cmd = "/find", .desc = "search transcript" },
    .{ .cmd = "/paste", .desc = "attach clipboard image" },
    .{ .cmd = "/refresh", .desc = "fetch /models from providers" },
    .{ .cmd = "/think [lvl]", .desc = "thinking level (picker if empty)" },
    .{ .cmd = "/theme [n]", .desc = "theme (dark|light|auto|name)" },
    .{ .cmd = "/permissions [m]", .desc = "approval (picker if empty)" },
    .{ .cmd = "/model [m]", .desc = "switch model (picker if empty)" },
    .{ .cmd = "/new", .desc = "new session" },
    .{ .cmd = "/sessions", .desc = "sessions in this dir" },
    .{ .cmd = "/resume [n]", .desc = "switch session (picker if empty)" },
    .{ .cmd = "/title <t>", .desc = "set title" },
    .{ .cmd = "/tree", .desc = "message list" },
    .{ .cmd = "/fork <n>", .desc = "fork from message n" },
    .{ .cmd = "/copy", .desc = "copy last reply" },
    .{ .cmd = "/undo", .desc = "undo last turn" },
    .{ .cmd = "/redo", .desc = "resend last input" },
    .{ .cmd = "/memory", .desc = "cross-session memory" },
    .{ .cmd = "/compact", .desc = "summarize old context with the model" },
    .{ .cmd = "/clear", .desc = "clear and start over" },
    .{ .cmd = "/plan <goal>", .desc = "write PLAN.md then run" },
    .{ .cmd = "/queue", .desc = "clear input queue" },
    .{ .cmd = "/export", .desc = "export HTML" },
    .{ .cmd = "/dump", .desc = "copy transcript" },
    .{ .cmd = "/quit", .desc = "quit" },
};

pub const EDIT_ITEMS = [_]HelpItem{
    .{ .cmd = "@./path", .desc = "embed a file" },
    .{ .cmd = "!cmd", .desc = "run shell, send to model" },
    .{ .cmd = "!!cmd", .desc = "run shell, show only" },
    .{ .cmd = "?", .desc = "shortcut overlay when empty" },
    .{ .cmd = "c", .desc = "copy last reply when empty" },
    .{ .cmd = "d", .desc = "doctor when empty" },
    .{ .cmd = "g", .desc = "git diff when empty" },
    .{ .cmd = "l", .desc = "git log when empty" },
    .{ .cmd = "r", .desc = "redo last input when empty" },
    .{ .cmd = "j", .desc = "list jobs when empty" },
    .{ .cmd = "u", .desc = "token ledger when empty" },
    .{ .cmd = "Esc", .desc = "abort; empty again edits last" },
    .{ .cmd = "Ctrl+C", .desc = "clear; empty again quits" },
    .{ .cmd = "Ctrl+D", .desc = "empty again quits" },
    .{ .cmd = "Tab", .desc = "queue input while busy" },
    .{ .cmd = "Ctrl+B", .desc = "background while busy" },
    .{ .cmd = "Ctrl+T", .desc = "fold thinking and tool output" },
    .{ .cmd = "PgUp/PgDn", .desc = "scroll transcript" },
    .{ .cmd = "Ctrl+↑/↓", .desc = "scroll a few lines" },
    .{ .cmd = "wheel", .desc = "scroll transcript" },
    .{ .cmd = "Alt+,/.", .desc = "think less / more" },
    .{ .cmd = "Shift+↑/↓", .desc = "think less / more" },
};

fn writeHelpCell(w: *std.Io.Writer, it: HelpItem, cmd_cols: usize, cell_cols: usize, pad_cell: bool) !void {
    try w.writeAll("  ");
    try w.writeAll(it.cmd);
    var used: usize = 2 + activity.displayWidth(it.cmd);
    while (used < 2 + cmd_cols) : (used += 1) try w.writeByte(' ');
    try w.writeAll("\x1b[2m");
    const room = if (cell_cols > used) cell_cols - used else 0;
    const cut = activity.truncateToCols(it.desc, room);
    try w.writeAll(it.desc[0..cut]);
    try w.writeAll("\x1b[0m");
    if (pad_cell) {
        used += activity.displayWidth(it.desc[0..cut]);
        while (used < cell_cols) : (used += 1) try w.writeByte(' ');
    }
}

fn writeHelpSection(w: *std.Io.Writer, title: []const u8, items: []const HelpItem, width: usize) !void {
    try w.print("\x1b[2m{s}\x1b[0m\n", .{title});
    const two = width >= 72;
    const cell: usize = if (two) width / 2 else width;
    const cmd_cols: usize = @min(18, if (cell > 12) cell / 2 else 8);
    var i: usize = 0;
    while (i < items.len) {
        try writeHelpCell(w, items[i], cmd_cols, cell, two and i + 1 < items.len);
        if (two and i + 1 < items.len) {
            try writeHelpCell(w, items[i + 1], cmd_cols, cell, false);
        }
        try w.writeByte('\n');
        i += if (two) 2 else 1;
    }
}

fn writeItemArray(alloc: std.mem.Allocator, w: *std.Io.Writer, items: []const HelpItem, slash_prefix: bool) !void {
    try w.writeByte('[');
    var n: usize = 0;
    for (items, 0..) |it, idx| {
        const stem = if (slash_prefix) slashName(it.cmd) else it.cmd;
        if (slash_prefix) {
            var dup = false;
            for (items[0..idx]) |prev| {
                if (std.mem.eql(u8, slashName(prev.cmd), stem)) {
                    dup = true;
                    break;
                }
            }
            if (dup) continue;
        }
        if (n > 0) try w.writeByte(',');
        n += 1;
        const accepts = std.mem.indexOfScalar(u8, it.cmd, '[') != null or std.mem.indexOfScalar(u8, it.cmd, '<') != null;
        const desc_js = try util.jsonString(alloc, it.desc);
        defer alloc.free(desc_js);
        var nbuf: [40]u8 = undefined;
        const labeled = if (slash_prefix) (std.fmt.bufPrint(&nbuf, "/{s}", .{stem}) catch stem) else it.cmd;
        const name_js = try util.jsonString(alloc, labeled);
        defer alloc.free(name_js);
        try w.print("{{\"name\":{s},\"desc\":{s},\"accepts\":{s}}}", .{
            name_js,
            desc_js,
            if (accepts) "true" else "false",
        });
    }
    try w.writeByte(']');
}

pub fn writeCatalogJson(alloc: std.mem.Allocator, w: *std.Io.Writer) !void {
    try writeCatalogJsonExtra(alloc, w, &.{});
}

pub fn writeCatalogJsonExtra(alloc: std.mem.Allocator, w: *std.Io.Writer, extra: []const HelpItem) !void {
    try w.writeAll("{\"commands\":");
    if (extra.len == 0) {
        try writeItemArray(alloc, w, &SLASH_ITEMS, true);
    } else {
        var tmp: [96]HelpItem = undefined;
        const n = @min(SLASH_ITEMS.len + extra.len, tmp.len);
        var i: usize = 0;
        for (SLASH_ITEMS) |it| {
            if (i >= n) break;
            tmp[i] = it;
            i += 1;
        }
        for (extra) |it| {
            if (i >= n) break;
            tmp[i] = it;
            i += 1;
        }
        try writeItemArray(alloc, w, tmp[0..i], true);
    }
    try w.writeAll(",\"keys\":");
    try writeItemArray(alloc, w, &EDIT_ITEMS, false);
    try w.writeByte('}');
}

pub fn formatHelp(alloc: std.mem.Allocator, width: usize) ![]u8 {
    return formatHelpExtra(alloc, width, &.{});
}

pub fn formatHelpExtra(alloc: std.mem.Allocator, width: usize, extra: []const HelpItem) ![]u8 {
    var stw = std.Io.Writer.Allocating.init(alloc);
    defer stw.deinit();
    try writeHelpSection(&stw.writer, "commands", &SLASH_ITEMS, width);
    if (extra.len > 0) {
        try stw.writer.writeByte('\n');
        try writeHelpSection(&stw.writer, "plugin", extra, width);
    }
    try stw.writer.writeByte('\n');
    try writeHelpSection(&stw.writer, "keys", &EDIT_ITEMS, width);
    return stw.toOwnedSlice();
}

test "writeCatalogJson lists unique slash names" {
    const t = std.testing;
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    var aw = std.Io.Writer.Allocating.init(a);
    defer aw.deinit();
    try writeCatalogJson(a, &aw.writer);
    try t.expect(std.mem.indexOf(u8, aw.written(), "\"/help\"") != null);
    try t.expect(std.mem.indexOf(u8, aw.written(), "\"/model\"") != null);
    try t.expect(std.mem.indexOf(u8, aw.written(), "\"/pkg\"") == null);
    try t.expect(std.mem.indexOf(u8, aw.written(), "\"/plugins\"") == null);
    const jobs = std.mem.count(u8, aw.written(), "\"/jobs\"");
    try t.expectEqual(@as(usize, 1), jobs);
    try t.expect(std.mem.indexOf(u8, aw.written(), "\"keys\":") != null);
    try t.expect(std.mem.indexOf(u8, aw.written(), "Ctrl+T") != null);
}

test "USAGE lists print and login without removed commands" {
    const t = std.testing;
    try t.expect(std.mem.indexOf(u8, USAGE, "--print") != null);
    try t.expect(std.mem.indexOf(u8, USAGE, "free-pi-cli login") != null);
    try t.expect(std.mem.indexOf(u8, USAGE, "piz web") == null);
    try t.expect(std.mem.indexOf(u8, USAGE, "piz pkg") == null);
    try t.expect(std.mem.indexOf(u8, USAGE, "--plugin") == null);
}
