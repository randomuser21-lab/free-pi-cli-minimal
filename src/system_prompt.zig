// system_prompt.zig — prompt système aligné sur FreePi/pi (preamble, tools, rules, addendum, project_context, cwd).
const std = @import("std");

pub const PREAMBLE =
    "You are an expert coding assistant operating inside pi, a coding agent harness. You help users by reading files, executing commands, editing code, and writing new files.";

/// Copié tel quel de free-pi-cli (src/agent-rules.ts).
pub const AGENT_RULES =
    \\## Working rules
    \\- When you say you will run, check, or change something, make that tool call in the same
    \\  turn. Never end a turn with only a plan or a script printed as text.
    \\- Stay on the task the user asked for; ask before changing the goal or building something else.
    \\- When several reads, searches or checks do not depend on each other, issue them as
    \\  separate tool calls in the same turn.
    \\- If the same error appears twice, stop retrying variants. Read the relevant source, docs
    \\  or full error output, or try a different approach. Do not re-read a file you already read
    \\  unless it has changed. If earlier context is missing, re-read project files; never guess.
    \\- Before saying a task is done, check the result the user will see: run the program, open
    \\  the output, or run the specific test. Say plainly what you checked and what you did not.
    \\  Name the level reached (written, parses, runs, or tested); never say something works if
    \\  it was not run.
    \\- End every turn with a short visible status: done, blocked and why, or the exact step that
    \\  failed. Never an empty reply.
    \\- For questions about Freepi itself (model, credits, limits, commands, restart), answer
    \\  directly instead of searching files, and if you are unsure point to /usage, /model or
    \\  freepi.ai rather than guessing. Credits are Freepi's usage unit, not model tokens.
    \\  To restart, run free-pi-cli.
    \\- This CLI is Freepi, not pi. For MCP, tell users to run /mcp login <server> in the session
    \\  or free-pi-cli mcp login <server> in a shell, and name ~/.free-pi/agent/mcp.json. Never write "pi mcp".
    \\- Read a file before changing it, and inspect the workspace before editing; keep new files inside the project unless told otherwise.
    \\- Always reply in the user's language unless the user asks for another language.
    \\- Write files longer than about 300 lines in parts, not one huge write.
    \\- Never print whole env, config or credential files. Search for the specific name and never
    \\  echo secret values.
    \\- Ask before irreversible actions outside the project: deleting other tools' config or
    \\  credentials, system or boot settings, bulk permission changes, remote root sessions.
    \\- After finishing a task, suggest one concrete next step.
;

const ToolInfo = struct {
    name: []const u8,
    snippet: []const u8,
    guidelines: []const []const u8 = &.{},
};

const tools_info = [_]ToolInfo{
    .{ .name = "read", .snippet = "Read file contents", .guidelines = &.{"Use read to examine files instead of cat or sed."} },
    .{ .name = "write", .snippet = "Create or overwrite files", .guidelines = &.{"Use write only for new files or complete rewrites."} },
    .{ .name = "edit", .snippet = "Make precise file edits with exact text replacement, including multiple disjoint edits in one call", .guidelines = &.{
        "Use edit for precise changes (edits[].oldText must match exactly)",
        "When changing multiple separate locations in one file, use one edit call with multiple entries in edits[] instead of multiple edit calls",
        "Each edits[].oldText is matched against the original file, not after earlier edits are applied. Do not emit overlapping or nested edits. Merge nearby changes into one edit.",
        "Keep edits[].oldText as small as possible while still being unique in the file. Do not pad with large unchanged regions.",
    } },
    .{ .name = "bash", .snippet = "Execute bash commands (ls, grep, find, etc.)", .guidelines = &.{"You can inspect PI_* environment variables for current model and session details."} },
    .{ .name = "grep", .snippet = "Search file contents for patterns (respects .gitignore)" },
    .{ .name = "find", .snippet = "Find files by glob pattern (respects .gitignore)" },
    .{ .name = "ls", .snippet = "List directory contents" },
    .{ .name = "multi_edit", .snippet = "Make multiple precise file edits in one call" },
    .{ .name = "skill", .snippet = "List or load installed skills" },
};

pub const Options = struct {
    cwd: []const u8,
    read_only: bool = false,
    tool_allow: []const []const u8 = &.{},
    /// SYSTEM.md (remplace le preamble uniquement, comme pi customPrompt)
    system_md: ?[]const u8 = null,
    /// APPEND_SYSTEM.md (loader) — ajouté à l'addendum.
    append_md: []const u8 = "",
    /// AGENTS.md combiné (projet + global).
    agents_md: []const u8 = "",
    /// Index des skills (chargé depuis les dossiers skills).
    skills_md: []const u8 = "",
};

fn enabled(opts: Options, name: []const u8) bool {
    if (opts.read_only) return false;
    if (opts.tool_allow.len == 0) return true;
    for (opts.tool_allow) |n| {
        if (std.mem.eql(u8, n, name)) return true;
    }
    return false;
}

pub fn build(alloc: std.mem.Allocator, opts: Options) ![]u8 {
    var w = std.Io.Writer.Allocating.init(alloc);
    defer w.deinit();
    const out = &w.writer;

    // preamble
    try out.writeAll(if (opts.system_md) |s| s else PREAMBLE);
    try out.writeAll("\n\n");

    // tools
    try out.writeAll("<tools>\n");
    var any_tool = false;
    for (tools_info) |t| {
        if (!enabled(opts, t.name)) continue;
        any_tool = true;
        try out.print("- {s}: {s}\n", .{ t.name, t.snippet });
    }
    if (!any_tool) try out.writeAll("(none)\n");
    try out.writeAll("\nIn addition to the tools above, you may have access to other custom tools depending on the project.\n</tools>\n\n");

    // rules
    try out.writeAll("<rules>\n");
    var seen = std.StringHashMap(void).init(alloc);
    defer seen.deinit();
    for (tools_info) |t| {
        if (!enabled(opts, t.name)) continue;
        for (t.guidelines) |g| {
            const trimmed = std.mem.trim(u8, g, " \t\r\n");
            if (trimmed.len == 0) continue;
            if (seen.contains(trimmed)) continue;
            try seen.put(trimmed, {});
            try out.print("- {s}\n", .{trimmed});
        }
    }
    try out.writeAll("- Be concise in your responses\n- Show file paths clearly when working with files\n</rules>\n\n");

    // docs (pi default prompt section)
    try out.writeAll("<docs>\n");
    try out.writeAll("Pi documentation (read only when the user asks about pi itself, its SDK, extensions, themes, skills, or TUI):\n");
    try out.writeAll("- Main documentation: /home/lancelot/.nvm/versions/node/v24.24.0/lib/node_modules/free-pi-cli/README.md\n");
    try out.writeAll("- Additional docs: /home/lancelot/.nvm/versions/node/v24.24.0/lib/node_modules/free-pi-cli/docs\n");
    try out.writeAll("- Examples: /home/lancelot/.nvm/versions/node/v24.24.0/lib/node_modules/free-pi-cli/examples (extensions, custom tools, SDK)\n");
    try out.writeAll("- When reading pi docs or examples, resolve docs/... under Additional docs and examples/... under Examples, not the current working directory\n");
    try out.writeAll("- When asked about: extensions (docs/extensions.md, examples/extensions/), themes (docs/themes.md), skills (docs/skills.md), prompt templates (docs/prompt-templates.md), TUI components (docs/tui.md), keybindings (docs/keybindings.md), SDK integrations (docs/sdk.md), custom providers (docs/custom-provider.md), adding models (docs/models.md), pi packages (docs/packages.md), environment variables (docs/environment-variables.md), MCP servers (docs/mcp.md), codemode scripts and non-LLM models such as classifiers and image models (docs/codemode.md)\n");
    try out.writeAll("- When working on pi topics, read the docs and examples, and follow .md cross-references before implementing\n");
    try out.writeAll("- Always read pi .md files completely and follow links to related docs (e.g., tui.md for TUI API details)\n");
    try out.writeAll("</docs>\n\n");

    // addendum: APPEND_SYSTEM.md puis FreePi AGENT_RULES (ordre pi).
    try out.writeAll("<addendum>\n");
    if (opts.append_md.len > 0) {
        try out.writeAll(opts.append_md);
        try out.writeAll("\n\n");
    }
    try out.writeAll(AGENT_RULES);
    try out.writeAll("\n</addendum>\n\n");

    // project_context
    if (opts.agents_md.len > 0) {
        try out.writeAll("<project_context>\nProject-specific instructions and guidelines:\n\n<project_instructions path=\"AGENTS.md\">\n");
        try out.writeAll(opts.agents_md);
        try out.writeAll("\n</project_instructions>\n</project_context>\n\n");
    }

    // skills
    if (opts.skills_md.len > 0) {
        try out.writeAll("<skills>\n");
        try out.writeAll(opts.skills_md);
        try out.writeAll("\n</skills>\n\n");
    }

    // cwd
    try out.writeAll("<cwd>\n");
    for (opts.cwd) |ch| {
        if (ch == '\\') try out.writeByte('/') else try out.writeByte(ch);
    }
    try out.writeAll("\n</cwd>");

    return w.toOwnedSlice();
}

test "build matches pi structure" {
    const t = std.testing;
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try build(a, .{ .cwd = "/tmp/x", .agents_md = "hello", .append_md = "appended" });
    try t.expect(std.mem.indexOf(u8, p, "You are an expert coding assistant operating inside pi") != null);
    try t.expect(std.mem.indexOf(u8, p, "<tools>") != null);
    try t.expect(std.mem.indexOf(u8, p, "- read: Read file contents") != null);
    try t.expect(std.mem.indexOf(u8, p, "<rules>") != null);
    try t.expect(std.mem.indexOf(u8, p, "## Working rules") != null);
    try t.expect(std.mem.indexOf(u8, p, "appended") != null);
    try t.expect(std.mem.indexOf(u8, p, "<project_instructions path=\"AGENTS.md\">") != null);
    try t.expect(std.mem.indexOf(u8, p, "<cwd>\n/tmp/x\n</cwd>") != null);
}

test "system_md overrides preamble only" {
    const t = std.testing;
    var arena = std.heap.ArenaAllocator.init(t.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const p = try build(a, .{ .cwd = "/", .system_md = "CUSTOM" });
    try t.expect(std.mem.startsWith(u8, p, "CUSTOM\n\n<tools>"));
    try t.expect(std.mem.indexOf(u8, p, "## Working rules") != null);
}
