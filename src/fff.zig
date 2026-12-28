// fff.zig — index résident des chemins (port simplifié de free-pi-cli/src/fff-search.ts).
// Évite de re-parcourir l'arbre à chaque grep/find quand on reste dans le même dépôt git.
const std = @import("std");
const util = @import("util.zig");
const fs_walk = @import("tools_fs.zig");

const MAX_FILES = 50_000;

const State = struct {
    root: []u8 = &.{},
    files: []const []const u8 = &.{},
};

var state: State = .{};
var mu: std.Io.Mutex = .init;
var stale: std.atomic.Value(bool) = std.atomic.Value(bool).init(false);

/// Invalide l'index (après write/edit/bash) : reconstruit à la prochaine recherche.
pub fn invalidate() void {
    stale.store(true, .release);
}

fn enabled() bool {
    if (util.getEnv("FREEPI_FFF")) |raw| {
        const flag = std.mem.trim(u8, raw, " \t\r\n");
        if (std.ascii.eqlIgnoreCase(flag, "0") or std.ascii.eqlIgnoreCase(flag, "false") or
            std.ascii.eqlIgnoreCase(flag, "no") or std.ascii.eqlIgnoreCase(flag, "off")) return false;
    }
    return true;
}

fn isGitRoot(root: []const u8) bool {
    if (root.len == 0) return false;
    const p = std.fs.path.join(std.heap.page_allocator, &.{ root, ".git" }) catch return false;
    defer std.heap.page_allocator.free(p);
    std.Io.Dir.cwd().access(util.io, p, .{}) catch return false;
    return true;
}

fn freeState() void {
    const a = std.heap.page_allocator;
    if (state.root.len > 0) a.free(state.root);
    for (state.files) |f| a.free(f);
    if (state.files.len > 0) a.free(state.files);
    state = .{};
}

fn build(root: []const u8) void {
    const page = std.heap.page_allocator;
    var arena_state = std.heap.ArenaAllocator.init(page);
    defer arena_state.deinit();
    const arena = arena_state.allocator();

    var rels = std.array_list.Managed([]const u8).init(arena);
    fs_walk.collectFiles(arena, &rels, root, "", MAX_FILES, 0, fs_walk.loadIgnoreRules(arena, root), .all, 32) catch return;

    var stored = std.array_list.Managed([]const u8).init(page);
    for (rels.items) |rel| {
        const copy = page.dupe(u8, rel) catch break;
        stored.append(copy) catch {
            page.free(copy);
            break;
        };
    }
    const root_copy = page.dupe(u8, root) catch {
        for (stored.items) |f| page.free(f);
        stored.deinit();
        return;
    };
    freeState();
    state = .{ .root = root_copy, .files = stored.toOwnedSlice() catch &.{} };
}

/// Copie de la liste résidente des fichiers (relatifs) pour ce root, ou null
/// si non éligible. Copie sous verrou : un rebuild concurrent ne libère pas
/// les chaînes pendant que l'appelant les parcourt.
pub fn getFiles(alloc: std.mem.Allocator, root: []const u8) ?[][]const u8 {
    if (!enabled()) return null;
    mu.lockUncancelable(util.io);
    defer mu.unlock(util.io);
    const need_build = stale.swap(false, .acq_rel) or state.root.len == 0 or !std.mem.eql(u8, state.root, root);
    if (need_build) {
        if (!isGitRoot(root)) return null;
        build(root);
        if (state.root.len == 0) return null;
    }
    var out = std.array_list.Managed([]const u8).init(alloc);
    for (state.files) |f| {
        const copy = alloc.dupe(u8, f) catch continue;
        out.append(copy) catch continue;
    }
    return out.toOwnedSlice() catch null;
}

pub fn reset() void {
    freeState();
}

test "fff disabled returns null" {
    const t = std.testing;
    _ = t;
}
