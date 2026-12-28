// ads_ui.zig — fetch /ads/next hors thread UI et slot de livraison.
const std = @import("std");
const core = @import("core");
const util = core.util;
const ads = core.ads;

pub const Pending = struct {
    mu: std.Io.Mutex = .init,
    done: std.atomic.Value(bool) = std.atomic.Value(bool).init(false),
    fetching: std.atomic.Value(bool) = std.atomic.Value(bool).init(false),
    arena: ?*util.Arena = null,
    ad: ?ads.api.AdNextResponse = null,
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
};

fn freeArgs(a: *Args) void {
    const pa = std.heap.page_allocator;
    pa.free(a.base_url);
    pa.free(a.token);
    pa.free(a.session_id);
    pa.free(a.client_version);
    if (a.gravity_context) |g| pa.free(g);
    if (a.ad_context) |c| pa.free(c);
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
        .gravity_context = a.gravity_context,
    };
    const ad = ads.api.fetchAdNext(al, &http, deps, a.slot, a.trigger, a.ad_context) catch null;
    if (ad) |shown| {
        const fired = ads.gravity.fireGravityImpression(&http, shown, true);
        ads.api.postImpression(al, &http, deps, shown.ad_id, shown.click_token, fired);
    }
    a.pending.mu.lock(util.io) catch {};
    if (a.pending.arena) |old| {
        if (old != arena_ptr) {
            old.deinit();
            pa.destroy(old);
        }
    }
    a.pending.arena = arena_ptr;
    a.pending.ad = ad;
    a.pending.is_inline = a.is_inline;
    a.pending.done.store(true, .release);
    a.pending.mu.unlock(util.io);
    a.pending.fetching.store(false, .release);
    a.dirty.store(true, .release);
}

/// Lance un fetch /ads/next en arrière-plan si aucun n'est déjà en cours.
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
) void {
    if (pending.fetching.swap(true, .acq_rel)) return;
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
    };
    const th = std.Thread.spawn(.{ .stack_size = 1 << 20 }, threadMain, .{args}) catch {
        freeArgs(args);
        pending.fetching.store(false, .release);
        return;
    };
    th.detach();
}
