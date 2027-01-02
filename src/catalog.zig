// catalog.zig — GET /client-version : version gates + catalogue de modèles FreePi.
const std = @import("std");
const util = @import("util.zig");
const httpc = @import("httpc.zig");
const cfgmod = @import("config.zig");
const credits = @import("ads/credits.zig");

pub const CLI_VERSION = "0.6.55";

pub const Model = struct {
    id: []const u8,
    name: []const u8,
    section: ?[]const u8 = null,
    display_name: ?[]const u8 = null,
    access: cfgmod.Access = .unknown,
    usage_x: ?[]const u8 = null,
    unavailable: bool = false,
    healthy: ?bool = null,
    vision: ?bool = null,
    checkpoint: ?[]const u8 = null,
    /// Limites du modèle lui-même (0 = absent, on garde le défaut local). Synchronisé 0.6.55.
    max_output_tokens: u32 = 0,
    context_window: u32 = 0,
    /// Promo serveur : gratuit jusqu'à `promo_until` (ISO), puis `promo_then`.
    promo_until: ?[]const u8 = null,
    promo_then: ?[]const u8 = null,
};

pub const Catalog = struct {
    min: []const u8 = "0.0.0",
    latest: []const u8 = "0.0.0",
    model: ?[]const u8 = null,
    default_model: ?[]const u8 = null,
    notice: ?[]const u8 = null,
    models: []const Model = &.{},
};

pub const Action = enum { ok, notice, block };
pub const Check = struct { action: Action = .ok, cat: Catalog = .{}, failed: bool = false };

fn parseSemver(s: []const u8) [3]u64 {
    var out = [3]u64{ 0, 0, 0 };
    var it = std.mem.splitScalar(u8, s, '.');
    var i: usize = 0;
    while (it.next()) |part| : (i += 1) {
        if (i >= 3) break;
        const clean = if (std.mem.indexOfAny(u8, part, "-+")) |d| part[0..d] else part;
        out[i] = std.fmt.parseInt(u64, clean, 10) catch 0;
    }
    return out;
}

/// -1 si a < b, 0 si égal, 1 si a > b.
pub fn compareVersions(a: []const u8, b: []const u8) i8 {
    const va = parseSemver(a);
    const vb = parseSemver(b);
    for (0..3) |i| {
        if (va[i] < vb[i]) return -1;
        if (va[i] > vb[i]) return 1;
    }
    return 0;
}

fn strField(o: std.json.ObjectMap, key: []const u8) ?[]const u8 {
    const v = o.get(key) orelse return null;
    return if (v == .string) v.string else null;
}

fn boolField(o: std.json.ObjectMap, key: []const u8) ?bool {
    const v = o.get(key) orelse return null;
    return if (v == .bool) v.bool else null;
}

pub fn parse(alloc: std.mem.Allocator, body: []const u8) ?Catalog {
    const parsed = std.json.parseFromSlice(std.json.Value, alloc, body, .{}) catch return null;
    if (parsed.value != .object) return null;
    const o = parsed.value.object;
    var cat = Catalog{};
    if (strField(o, "min")) |v| cat.min = v;
    if (strField(o, "latest")) |v| cat.latest = v;
    cat.model = strField(o, "model");
    cat.default_model = strField(o, "default_model");
    cat.notice = strField(o, "notice");
    if (o.get("models")) |mv| {
        if (mv == .array) {
            var list = std.array_list.Managed(Model).init(alloc);
            for (mv.array.items) |item| {
                if (item != .object) continue;
                const mo = item.object;
                const id = strField(mo, "id") orelse continue;
                const name = strField(mo, "name") orelse id;
                var m = Model{ .id = id, .name = name };
                m.section = strField(mo, "section");
                m.display_name = strField(mo, "display_name");
                if (strField(mo, "access")) |acc| {
                    if (std.mem.eql(u8, acc, "free_unlimited")) m.access = .free_unlimited else if (std.mem.eql(u8, acc, "free")) m.access = .free else if (std.mem.eql(u8, acc, "premium_only")) m.access = .premium_only;
                }
                if (mo.get("usage_x")) |uv| {
                    if (uv == .string) m.usage_x = uv.string;
                }
                m.unavailable = boolField(mo, "unavailable") orelse false;
                m.healthy = boolField(mo, "healthy");
                m.vision = boolField(mo, "vision");
                m.checkpoint = strField(mo, "checkpoint");
                if (mo.get("max_output_tokens")) |uv| {
                    if (uv == .integer and uv.integer > 0) m.max_output_tokens = std.math.cast(u32, uv.integer) orelse 0;
                }
                if (mo.get("context_window")) |uv| {
                    if (uv == .integer and uv.integer > 0) m.context_window = std.math.cast(u32, uv.integer) orelse 0;
                }
                m.promo_until = strField(mo, "promo_until");
                m.promo_then = strField(mo, "promo_then");
                list.append(m) catch break;
            }
            cat.models = list.toOwnedSlice() catch &.{};
        }
    }
    return cat;
}

const CACHE_TTL_S: i64 = 3600;
const FETCH_TIMEOUT_MS: u32 = 1500;

fn cachePath(alloc: std.mem.Allocator) ?[]u8 {
    const dir = util.configDir(alloc) catch return null;
    defer alloc.free(dir);
    return util.joinPath(alloc, dir, "catalog-cache.json") catch null;
}

fn readCache(alloc: std.mem.Allocator, base: []const u8) ?[]u8 {
    const path = cachePath(alloc) orelse return null;
    defer alloc.free(path);
    const raw = std.Io.Dir.cwd().readFileAlloc(util.io, path, alloc, .limited(2 * 1024 * 1024)) catch return null;
    const parsed = std.json.parseFromSlice(std.json.Value, alloc, raw, .{}) catch return null;
    if (parsed.value != .object) return null;
    const o = parsed.value.object;
    const at = o.get("fetched_at") orelse return null;
    const cached_base = o.get("base") orelse return null;
    const body = o.get("body") orelse return null;
    if (at != .integer or cached_base != .string or body != .string) return null;
    if (!std.mem.eql(u8, cached_base.string, base)) return null;
    const now = @divTrunc(std.Io.Clock.now(.real, util.io).nanoseconds, std.time.ns_per_s);
    if (now - at.integer > CACHE_TTL_S) return null;
    return alloc.dupe(u8, body.string) catch null;
}

fn writeCache(alloc: std.mem.Allocator, base: []const u8, body: []const u8) void {
    const path = cachePath(alloc) orelse return;
    defer alloc.free(path);
    const now = @divTrunc(std.Io.Clock.now(.real, util.io).nanoseconds, std.time.ns_per_s);
    var aw = std.Io.Writer.Allocating.init(alloc);
    defer aw.deinit();
    aw.writer.print("{{\"fetched_at\":{d},\"base\":", .{now}) catch return;
    const jb = util.jsonString(alloc, base) catch return;
    defer alloc.free(jb);
    aw.writer.writeAll(jb) catch return;
    aw.writer.writeAll(",\"body\":") catch return;
    const jbody = util.jsonString(alloc, body) catch return;
    defer alloc.free(jbody);
    aw.writer.writeAll(jbody) catch return;
    aw.writer.writeAll("}") catch return;
    std.Io.Dir.cwd().writeFile(util.io, .{ .sub_path = path, .data = aw.written() }) catch {};
}

pub fn fetch(alloc: std.mem.Allocator, base: []const u8, jwt: ?[]const u8) ?Catalog {
    if (readCache(alloc, base)) |body| {
        if (parse(alloc, body)) |cat| return cat;
    }
    const url = std.fmt.allocPrint(alloc, "{s}/client-version", .{base}) catch return null;
    var headers = std.array_list.Managed(httpc.Header).init(alloc);
    if (jwt) |tok| {
        if (tok.len > 0) {
            headers.append(.{ .name = "authorization", .value = std.fmt.allocPrint(alloc, "Bearer {s}", .{tok}) catch return null }) catch return null;
        }
    }
    const body = httpc.getBytesTimeout(alloc, url, headers.items, FETCH_TIMEOUT_MS) catch return null;
    writeCache(alloc, base, body);
    return parse(alloc, body);
}

pub fn check(alloc: std.mem.Allocator, base: []const u8, jwt: ?[]const u8, cli_version: []const u8) Check {
    const cat = fetch(alloc, base, jwt) orelse return .{ .failed = true };
    var c = Check{ .cat = cat };
    if (compareVersions(cli_version, cat.min) < 0) {
        c.action = .block;
    } else if (compareVersions(cli_version, cat.latest) < 0) {
        c.action = .notice;
    }
    return c;
}

/// Accès effectif : promo en cours = gratuit (échelle daily, jamais "unlimited"
/// inventé) ; promo expirée = `promo_then` (défaut premium_only, comme l'amont).
fn accessNow(m: Model, now_s: i64) cfgmod.Access {
    const until_s = if (m.promo_until) |u| credits.parseIso8601(u) else null;
    const until = until_s orelse return m.access;
    if (now_s < until) return if (m.access == .free_unlimited) m.access else .free;
    if (m.promo_then) |then| {
        if (std.mem.eql(u8, then, "free_unlimited")) return .free_unlimited;
        if (std.mem.eql(u8, then, "free")) return .free;
        if (std.mem.eql(u8, then, "premium_only")) return .premium_only;
    }
    return .premium_only;
}

/// Remplace les modèles du provider free-pi par le catalogue serveur.
pub fn applyToConfig(alloc: std.mem.Allocator, cfg: *cfgmod.Config, cat: Catalog) void {
    if (cat.models.len == 0) return;
    const now_s: i64 = @intCast(@divTrunc(std.Io.Clock.now(.real, util.io).nanoseconds, std.time.ns_per_s));
    for (cfg.providers) |*p| {
        if (!std.mem.eql(u8, p.name, "free-pi")) continue;
        var ids = std.array_list.Managed([]const u8).init(alloc);
        var metas = std.array_list.Managed(cfgmod.ModelMeta).init(alloc);
        for (cat.models) |m| {
            ids.append(m.id) catch continue;
            const meta = cfgmod.ModelMeta{
                // Limites propres au modèle quand le serveur les donne (0.6.55) ; sinon défauts historiques.
                .context_window = if (m.context_window > 0) m.context_window else 850_000,
                .max_output = if (m.max_output_tokens > 0) m.max_output_tokens else 64_000,
                .reasoning = true,
                .vision = m.vision,
                .access = accessNow(m, now_s),
                .usage_x = m.usage_x,
                .display_name = m.display_name orelse m.name,
                .healthy = m.healthy,
            };
            metas.append(meta) catch continue;
        }
        p.models = ids.toOwnedSlice() catch p.models;
        p.model_metas = metas.toOwnedSlice() catch p.model_metas;
        break;
    }
    if (cat.default_model) |dm| {
        cfg.default_model = dm;
    }
}

test "version compare" {
    try std.testing.expectEqual(@as(i8, -1), compareVersions("0.6.45", "0.6.46"));
    try std.testing.expectEqual(@as(i8, 0), compareVersions("0.6.46", "0.6.46"));
    try std.testing.expectEqual(@as(i8, 1), compareVersions("1.0.0", "0.9.9"));
}

test "parse catalog payload" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const body =
        \\{"min":"0.6.40","latest":"0.6.50","default_model":"deepseek/deepseek-v4-flash","notice":"hi","models":[{"id":"deepseek/deepseek-v4-flash","name":"DS","access":"free","usage_x":"0.2","vision":false},{"id":"claude/x","name":"Claude","access":"premium_only","healthy":false}]}
    ;
    const cat = parse(a, body).?;
    try std.testing.expectEqualStrings("0.6.40", cat.min);
    try std.testing.expectEqualStrings("deepseek/deepseek-v4-flash", cat.default_model.?);
    try std.testing.expectEqual(@as(usize, 2), cat.models.len);
    try std.testing.expectEqual(cfgmod.Access.premium_only, cat.models[1].access);
    try std.testing.expectEqual(false, cat.models[1].healthy.?);
}

test "per-model limits and promo access are applied" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const body =
        \\{"min":"0.6.45","latest":"0.6.55","default_model":"particle","models":[{"id":"particle","name":"P","access":"free_unlimited","max_output_tokens":131072,"context_window":1048576},{"id":"promo-on","name":"PO","access":"premium_only","promo_until":"2999-01-01T00:00:00Z","promo_then":"premium_only"},{"id":"promo-off","name":"PF","access":"free","promo_until":"2020-01-01T00:00:00Z","promo_then":"premium_only"},{"id":"plain","name":"PL","access":"free"}]}
    ;
    const cat = parse(a, body).?;
    try std.testing.expectEqual(@as(u32, 131072), cat.models[0].max_output_tokens);
    try std.testing.expectEqual(@as(u32, 1048576), cat.models[0].context_window);

    var uarena = util.Arena.init(std.testing.allocator);
    defer uarena.deinit();
    var provs = [_]cfgmod.Provider{.{ .name = "free-pi", .api = .openai_completions, .base_url = "https://api.freepi.ai", .models = &.{"old"} }};
    var cfg = cfgmod.Config{ .arena = &uarena, .providers = &provs };
    applyToConfig(a, &cfg, cat);
    const metas = provs[0].model_metas;
    try std.testing.expectEqualStrings("particle", provs[0].models[0]);
    try std.testing.expectEqual(@as(u32, 131072), metas[0].max_output);
    try std.testing.expectEqual(@as(u32, 1048576), metas[0].context_window);
    // Promo en cours : gratuit. Promo expirée : retour à promo_then. Sans champ serveur : défauts historiques.
    try std.testing.expectEqual(cfgmod.Access.free, metas[1].access);
    try std.testing.expectEqual(cfgmod.Access.premium_only, metas[2].access);
    try std.testing.expectEqual(@as(u32, 64_000), metas[3].max_output);
    try std.testing.expectEqual(@as(u32, 850_000), metas[3].context_window);
}
