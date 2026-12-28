// ads_ui.zig — fetch /ads/next hors thread UI et slot de livraison.
const std = @import("std");
const core = @import("core");
const util = core.util;
const ads = core.ads;

pub const Pending = struct {
    mu: std.Io.Mutex = .init,
    done: std.atomic.Value(bool) = std.atomic.Value(bool).init(false),
    fetching: std.atomic.Value(bool) = std.atomic.Value(bool).init(false),
    /// Numéro de la dernière requête lancée / appliquée : une réponse plus
    /// ancienne qu'une autre déjà appliquée est jetée.
    next_seq: std.atomic.Value(u64) = std.atomic.Value(u64).init(0),
    applied_seq: u64 = 0,
    arena: ?*util.Arena = null,
    ad: ?ads.api.AdNextResponse = null,
    ad_turn_id: ?[]const u8 = null,
    is_inline: bool = false,
};

const Args = struct {
    pending: *Pending,
    dirty: *std.atomic.Value(bool),
    base_url: []u8,
    token: []u8,
    session_id: []u8,
    client_version: []u8,
    gravity_context: ?[]u8,
    ad_context: ?[]u8,
    slot: ads.api.AdSlot,
    trigger: ?ads.api.AdTrigger,
    is_inline: bool,
    seq: u64,
    turn_id: ?[]u8,
    timezone: ?[]u8,
    locale: ?[]u8,
};

fn freeArgs(a: *Args) void {
    const pa = std.heap.page_allocator;
    pa.free(a.base_url);
    pa.free(a.token);
    pa.free(a.session_id);
    pa.free(a.client_version);
    if (a.gravity_context) |g| pa.free(g);
    if (a.ad_context) |c| pa.free(c);
    if (a.turn_id) |t| pa.free(t);
    if (a.timezone) |t| pa.free(t);
    if (a.locale) |l| pa.free(l);
    pa.destroy(a);
}

fn dupePage(s: []const u8) ![]u8 {
    return std.heap.page_allocator.dupe(u8, s);
}

fn threadMain(a: *Args) void {
    defer freeArgs(a);
    const pa = std.heap.page_allocator;
    const arena_ptr = pa.create(util.Arena) catch {
        a.pending.fetching.store(false, .release);
        return;
    };
    arena_ptr.* = util.Arena.init(pa);
    const al = arena_ptr.allocator();
    var http = ads.api.HttpClient.init(al, util.io);
    const deps = ads.api.Deps{
        .base_url = a.base_url,
        .token = a.token,
        .session_id = a.session_id,
        .client_version = a.client_version,
        .turn_id = a.turn_id,
        .gravity_context = a.gravity_context,
        .client_timezone = a.timezone,
        .client_locale = a.locale,
    };
    const ad = ads.api.fetchAdNext(al, &http, deps, a.slot, a.trigger, a.ad_context) catch null;
    a.pending.mu.lock(util.io) catch {};
    if (a.seq < a.pending.applied_seq) {
        a.pending.mu.unlock(util.io);
        arena_ptr.deinit();
        pa.destroy(arena_ptr);
        a.pending.fetching.store(false, .release);
        return;
    }
    if (a.pending.arena) |old| {
        if (old != arena_ptr) {
            old.deinit();
            pa.destroy(old);
        }
    }
    a.pending.arena = arena_ptr;
    a.pending.ad = ad;
    a.pending.ad_turn_id = if (a.turn_id) |t| (al.dupe(u8, t) catch null) else null;
    a.pending.is_inline = a.is_inline;
    a.pending.applied_seq = a.seq;
    a.pending.done.store(true, .release);
    a.pending.mu.unlock(util.io);
    a.pending.fetching.store(false, .release);
    a.dirty.store(true, .release);
}

/// Lance un fetch /ads/next en arrière-plan. Les demandes sont numérotées :
/// seule la réponse la plus récente est conservée, sans bloquer les suivantes.
pub fn spawnFetch(
    pending: *Pending,
    dirty: *std.atomic.Value(bool),
    base_url: []const u8,
    token: []const u8,
    session_id: []const u8,
    client_version: []const u8,
    gravity_context: ?[]const u8,
    ad_context: ?[]const u8,
    slot: ads.api.AdSlot,
    trigger: ?ads.api.AdTrigger,
    is_inline: bool,
    turn_id: ?[]const u8,
    timezone: ?[]const u8,
    locale: ?[]const u8,
) void {
    const seq = pending.next_seq.fetchAdd(1, .acq_rel) + 1;
    pending.fetching.store(true, .release);
    const pa = std.heap.page_allocator;
    const args = pa.create(Args) catch {
        pending.fetching.store(false, .release);
        return;
    };
    args.* = .{
        .pending = pending,
        .dirty = dirty,
        .base_url = dupePage(base_url) catch {
            pa.destroy(args);
            pending.fetching.store(false, .release);
            return;
        },
        .token = dupePage(token) catch {
            pa.destroy(args);
            pending.fetching.store(false, .release);
            return;
        },
        .session_id = dupePage(session_id) catch {
            pa.destroy(args);
            pending.fetching.store(false, .release);
            return;
        },
        .client_version = dupePage(client_version) catch {
            pa.destroy(args);
            pending.fetching.store(false, .release);
            return;
        },
        .gravity_context = if (gravity_context) |g| (dupePage(g) catch null) else null,
        .ad_context = if (ad_context) |c| (dupePage(c) catch null) else null,
        .slot = slot,
        .trigger = trigger,
        .is_inline = is_inline,
        .seq = seq,
        .turn_id = if (turn_id) |t| (dupePage(t) catch null) else null,
        .timezone = if (timezone) |t| (dupePage(t) catch null) else null,
        .locale = if (locale) |l| (dupePage(l) catch null) else null,
    };
    const th = std.Thread.spawn(.{ .stack_size = 1 << 20 }, threadMain, .{args}) catch {
        freeArgs(args);
        pending.fetching.store(false, .release);
        return;
    };
    th.detach();
}

const ImpArgs = struct {
    base_url: []u8,
    token: []u8,
    session_id: []u8,
    client_version: []u8,
    ad_id: []u8,
    click_token: []u8,
    imp_url: ?[]u8,
    is_gravity: bool,
    is_tty: bool,
};

fn freeImpArgs(a: *ImpArgs) void {
    const pa = std.heap.page_allocator;
    pa.free(a.base_url);
    pa.free(a.token);
    pa.free(a.session_id);
    pa.free(a.client_version);
    pa.free(a.ad_id);
    pa.free(a.click_token);
    if (a.imp_url) |u| pa.free(u);
    pa.destroy(a);
}

fn impressionThread(a: *ImpArgs) void {
    defer freeImpArgs(a);
    const pa = std.heap.page_allocator;
    const arena_ptr = pa.create(util.Arena) catch return;
    defer {
        arena_ptr.deinit();
        pa.destroy(arena_ptr);
    }
    arena_ptr.* = util.Arena.init(pa);
    const al = arena_ptr.allocator();
    var http = ads.api.HttpClient.init(al, util.io);
    const deps = ads.api.Deps{
        .base_url = a.base_url,
        .token = a.token,
        .session_id = a.session_id,
        .client_version = a.client_version,
    };
    const ad = ads.api.AdNextResponse{
        .ad_id = a.ad_id,
        .click_token = a.click_token,
        .creative = .{ .headline = "", .body = "", .cta = "" },
        .click_url = "",
        .source = if (a.is_gravity) .gravity else .own,
        .imp_url = a.imp_url,
    };
    const fired = ads.gravity.fireGravityImpression(&http, ad, a.is_tty);
    ads.api.postImpression(al, &http, deps, a.ad_id, a.click_token, fired);
}

/// Envoie le pixel Gravity puis POST /ads/impression en arrière-plan, APRÈS
/// que la pub a été peinte à l'écran.
pub fn spawnImpression(
    base_url: []const u8,
    token: []const u8,
    session_id: []const u8,
    client_version: []const u8,
    ad_id: []const u8,
    click_token: []const u8,
    is_gravity: bool,
    imp_url: ?[]const u8,
    is_tty: bool,
) void {
    const pa = std.heap.page_allocator;
    const args = pa.create(ImpArgs) catch return;
    args.* = .{
        .base_url = dupePage(base_url) catch {
            pa.destroy(args);
            return;
        },
        .token = dupePage(token) catch {
            pa.destroy(args);
            return;
        },
        .session_id = dupePage(session_id) catch {
            pa.destroy(args);
            return;
        },
        .client_version = dupePage(client_version) catch {
            pa.destroy(args);
            return;
        },
        .ad_id = dupePage(ad_id) catch {
            pa.destroy(args);
            return;
        },
        .click_token = dupePage(click_token) catch {
            pa.destroy(args);
            return;
        },
        .imp_url = if (imp_url) |u| (dupePage(u) catch null) else null,
        .is_gravity = is_gravity,
        .is_tty = is_tty,
    };
    const th = std.Thread.spawn(.{ .stack_size = 1 << 20 }, impressionThread, .{args}) catch {
        freeImpArgs(args);
        return;
    };
    th.detach();
}

/// Fuseau horaire du client (TZ, sinon lien /etc/localtime).
pub fn clientTimezone(alloc: std.mem.Allocator) ?[]const u8 {
    if (util.getEnv("TZ")) |raw| {
        const tz = if (raw.len > 0 and raw[0] == ':') raw[1..] else raw;
        if (tz.len > 0) return alloc.dupe(u8, tz) catch null;
    }
    var buf: [256]u8 = undefined;
    const n = std.Io.Dir.readLinkAbsolute(util.io, "/etc/localtime", &buf) catch return null;
    const link = buf[0..n];
    if (std.mem.indexOf(u8, link, "zoneinfo/")) |idx| {
        const name = link[idx + "zoneinfo/".len ..];
        if (name.len > 0) return alloc.dupe(u8, name) catch null;
    }
    return null;
}

/// Locale du client au format BCP 47 (fr_FR.UTF-8 -> fr-FR).
pub fn clientLocale(alloc: std.mem.Allocator) ?[]const u8 {
    const raw = util.getEnv("LC_ALL") orelse util.getEnv("LC_MESSAGES") orelse util.getEnv("LANG") orelse return null;
    if (raw.len == 0 or std.mem.eql(u8, raw, "C") or std.mem.eql(u8, raw, "POSIX")) return null;
    var end = raw.len;
    if (std.mem.indexOfAny(u8, raw, ".@")) |i| end = i;
    const base = raw[0..end];
    if (base.len == 0) return null;
    const out = alloc.dupe(u8, base) catch return null;
    for (out) |*c| {
        if (c.* == '_') c.* = '-';
    }
    return out;
}

const AdFlowState = struct {
    stop: std.atomic.Value(bool) = std.atomic.Value(bool).init(false),
    next_count: std.atomic.Value(usize) = std.atomic.Value(usize).init(0),
    imp_count: std.atomic.Value(usize) = std.atomic.Value(usize).init(0),
    saw_turn_id: std.atomic.Value(bool) = std.atomic.Value(bool).init(false),
    saw_tz: std.atomic.Value(bool) = std.atomic.Value(bool).init(false),
    saw_locale: std.atomic.Value(bool) = std.atomic.Value(bool).init(false),
    saw_ad_context: std.atomic.Value(bool) = std.atomic.Value(bool).init(false),
    imp_body_ok: std.atomic.Value(bool) = std.atomic.Value(bool).init(false),
};

fn adFlowServerMain(state: *AdFlowState) void {
    const addr = std.Io.net.IpAddress.parseIp4("127.0.0.1", 18531) catch return;
    var server = addr.listen(util.io, .{ .reuse_address = true }) catch return;
    defer server.deinit(util.io);
    util.setNonBlock(server.socket.handle);
    var pfds = [_]std.posix.pollfd{.{ .fd = server.socket.handle, .events = std.posix.POLL.IN, .revents = 0 }};
    while (!state.stop.load(.acquire)) {
        const n = std.posix.poll(&pfds, 10) catch continue;
        if (n == 0) continue;
        const raw = std.os.linux.accept4(server.socket.handle, null, null, 0o2000000);
        const rc = @as(isize, @bitCast(raw));
        if (rc < 0) continue;
        var conn = std.Io.net.Stream{ .socket = .{ .handle = @intCast(rc), .address = undefined } };
        defer conn.close(util.io);
        adFlowHandle(state, &conn) catch {};
    }
}

fn adFlowHandle(state: *AdFlowState, conn: *std.Io.net.Stream) !void {
    const alloc = std.heap.page_allocator;
    var rbuf: [4096]u8 = undefined;
    var wbuf: [4096]u8 = undefined;
    var fin = conn.reader(util.io, &rbuf);
    var fout = conn.writer(util.io, &wbuf);
    var server = std.http.Server.init(&fin.interface, &fout.interface);
    var req = try server.receiveHead();
    const target = try alloc.dupe(u8, req.head.target);
    defer alloc.free(target);
    const is_next = std.mem.startsWith(u8, target, "/ads/next");
    if (is_next) {
        var it = req.iterateHeaders();
        while (it.next()) |h| {
            if (std.ascii.eqlIgnoreCase(h.name, "x-turn-id") and std.mem.eql(u8, h.value, "turn-123")) state.saw_turn_id.store(true, .release);
            if (std.ascii.eqlIgnoreCase(h.name, "x-client-timezone") and std.mem.eql(u8, h.value, "Europe/Paris")) state.saw_tz.store(true, .release);
            if (std.ascii.eqlIgnoreCase(h.name, "x-client-locale") and std.mem.eql(u8, h.value, "fr-FR")) state.saw_locale.store(true, .release);
            if (std.ascii.eqlIgnoreCase(h.name, "x-ad-context") and std.mem.eql(u8, h.value, "ctx-abc")) state.saw_ad_context.store(true, .release);
        }
    }
    var tbuf: [8192]u8 = undefined;
    const reader = try req.readerExpectContinue(&tbuf);
    const body = try reader.allocRemaining(alloc, .limited(64 * 1024));
    defer alloc.free(body);
    var resp: []const u8 = "{}";
    if (is_next) {
        const n = state.next_count.fetchAdd(1, .monotonic) + 1;
        resp = if (n % 2 == 1)
            "{\"ad_id\":\"ad-1\",\"click_token\":\"tok-1\",\"click_url\":\"https://example.com/1\",\"creative\":{\"headline\":\"H1\",\"body\":\"B1\",\"cta\":\"C1\",\"accent\":\"#fff\"},\"source\":\"own\"}"
        else
            "{\"ad_id\":\"ad-2\",\"click_token\":\"tok-2\",\"click_url\":\"https://example.com/2\",\"creative\":{\"headline\":\"H2\",\"body\":\"B2\",\"cta\":\"C2\",\"accent\":\"#000\"},\"source\":\"own\"}";
    } else if (std.mem.startsWith(u8, target, "/ads/impression")) {
        if (std.mem.indexOf(u8, body, "\"ad_id\":\"ad-2\"") != null and std.mem.indexOf(u8, body, "\"click_token\":\"tok-2\"") != null) {
            state.imp_body_ok.store(true, .release);
        }
        _ = state.imp_count.fetchAdd(1, .monotonic);
    }
    try req.respond(resp, .{
        .extra_headers = &.{.{ .name = "content-type", .value = "application/json" }},
        .keep_alive = false,
    });
}

fn waitFlag(flag: *const std.atomic.Value(bool), ms: usize) bool {
    for (0..ms / 10) |_| {
        if (flag.load(.acquire)) return true;
        std.Io.sleep(util.io, .{ .nanoseconds = 10 * std.time.ns_per_ms }, .awake) catch {};
    }
    return flag.load(.acquire);
}

fn waitCount(counter: *const std.atomic.Value(usize), want: usize, ms: usize) bool {
    for (0..ms / 10) |_| {
        if (counter.load(.acquire) >= want) return true;
        std.Io.sleep(util.io, .{ .nanoseconds = 10 * std.time.ns_per_ms }, .awake) catch {};
    }
    return counter.load(.acquire) >= want;
}

test "full ad flow: fetch numbering, headers, latest wins and impression after paint" {
    const t = std.testing;
    try util.testInit();
    var state = AdFlowState{};
    const th = try std.Thread.spawn(.{}, adFlowServerMain, .{&state});
    defer {
        state.stop.store(true, .release);
        th.join();
    }
    var ready = false;
    for (0..100) |_| {
        const addr = std.Io.net.IpAddress.parseIp4("127.0.0.1", 18531) catch break;
        var s = addr.connect(util.io, .{ .mode = .stream, .protocol = .tcp }) catch {
            std.Io.sleep(util.io, .{ .nanoseconds = 10 * std.time.ns_per_ms }, .awake) catch {};
            continue;
        };
        s.close(util.io);
        ready = true;
        break;
    }
    try t.expect(ready);

    const base = "http://127.0.0.1:18531";
    var pending = Pending{};
    var dirty = std.atomic.Value(bool).init(false);

    spawnFetch(&pending, &dirty, base, "tok", "sess", "0.1.0", null, "ctx-abc", .@"inline", null, true, "turn-123", "Europe/Paris", "fr-FR");
    try t.expect(waitFlag(&pending.done, 3000));
    {
        pending.mu.lock(util.io) catch {};
        defer pending.mu.unlock(util.io);
        try t.expect(pending.ad != null);
        try t.expectEqualStrings("ad-1", pending.ad.?.ad_id);
        try t.expectEqualStrings("turn-123", pending.ad_turn_id.?);
        try t.expect(pending.is_inline);
        try t.expectEqual(@as(u64, 1), pending.applied_seq);
    }
    try t.expect(dirty.load(.acquire));
    try t.expect(state.saw_turn_id.load(.acquire));
    try t.expect(state.saw_tz.load(.acquire));
    try t.expect(state.saw_locale.load(.acquire));
    try t.expect(state.saw_ad_context.load(.acquire));
    try t.expectEqual(@as(usize, 0), state.imp_count.load(.acquire));

    pending.done.store(false, .release);
    spawnFetch(&pending, &dirty, base, "tok", "sess", "0.1.0", null, "ctx-abc", .@"inline", null, false, "turn-456", "Europe/Paris", "fr-FR");
    try t.expect(waitFlag(&pending.done, 3000));
    {
        pending.mu.lock(util.io) catch {};
        defer pending.mu.unlock(util.io);
        try t.expect(pending.ad != null);
        try t.expectEqualStrings("ad-2", pending.ad.?.ad_id);
        try t.expectEqual(@as(u64, 2), pending.applied_seq);
    }

    // A stale response (seq 1) arriving after seq 2 must be discarded.
    const stale = std.heap.page_allocator.create(Args) catch return error.OutOfMemory;
    stale.* = .{
        .pending = &pending,
        .dirty = &dirty,
        .base_url = try dupePage(base),
        .token = try dupePage("tok"),
        .session_id = try dupePage("sess"),
        .client_version = try dupePage("0.1.0"),
        .gravity_context = null,
        .ad_context = try dupePage("ctx-abc"),
        .slot = .@"inline",
        .trigger = null,
        .is_inline = false,
        .seq = 1,
        .turn_id = try dupePage("turn-stale"),
        .timezone = null,
        .locale = null,
    };
    threadMain(stale);
    {
        pending.mu.lock(util.io) catch {};
        defer pending.mu.unlock(util.io);
        try t.expectEqualStrings("ad-2", pending.ad.?.ad_id);
        try t.expectEqual(@as(u64, 2), pending.applied_seq);
    }
    try t.expectEqual(@as(usize, 0), state.imp_count.load(.acquire));

    spawnImpression(base, "tok", "sess", "0.1.0", "ad-2", "tok-2", false, null, false);
    try t.expect(waitCount(&state.imp_count, 1, 3000));
    try t.expect(state.imp_body_ok.load(.acquire));
    try t.expectEqual(@as(usize, 1), state.imp_count.load(.acquire));
}
