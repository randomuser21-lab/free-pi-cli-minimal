// status.zig — GET /stats/status : même fiche que freepi.ai/status.
const std = @import("std");
const util = @import("util.zig");
const ads = @import("ads/ads.zig");

const PAGE = "freepi.ai/status";

fn serviceName(id: []const u8) ?[]const u8 {
    if (std.mem.eql(u8, id, "api")) return "CLI and API";
    if (std.mem.eql(u8, id, "models")) return "Models";
    if (std.mem.eql(u8, id, "sign_in")) return "Sign-in";
    if (std.mem.eql(u8, id, "inference")) return "Developer API";
    if (std.mem.eql(u8, id, "bots")) return "Bots";
    if (std.mem.eql(u8, id, "website")) return "Website";
    return null;
}

fn stateLabel(state: []const u8) []const u8 {
    if (std.mem.eql(u8, state, "up")) return "● Operational";
    if (std.mem.eql(u8, state, "down")) return "✗ Outage";
    return "○ No recent check";
}

fn utc(iso: []const u8) []const u8 {
    const s = iso[0..@min(iso.len, 16)];
    if (std.mem.indexOfScalar(u8, s, 'T')) |t| {
        // caller formats with space; here just return slice for later
        _ = t;
    }
    return s;
}

fn strField(o: std.json.ObjectMap, key: []const u8) ?[]const u8 {
    const v = o.get(key) orelse return null;
    return if (v == .string) v.string else null;
}

pub const Result = struct { ok: bool, text: []u8 };

pub fn fetchStatusText(alloc: std.mem.Allocator, base: []const u8) Result {
    const http = @import("ads/api.zig").HttpClient.init(alloc, util.io);
    var h = http;
    h.timeout_ms = 8000;
    const url = std.fmt.allocPrint(alloc, "{s}/stats/status", .{base}) catch return .{ .ok = false, .text = alloc.dupe(u8, "Couldn't reach Freepi. See " ++ PAGE ++ " for outages.") catch &.{} };
    const res = h.get(url, &.{}) catch return .{ .ok = false, .text = std.fmt.allocPrint(alloc, "Couldn't reach Freepi. Check your internet connection, then see {s} for outages.", .{PAGE}) catch &.{} };
    if (res.status < 200 or res.status >= 300) {
        return .{ .ok = false, .text = std.fmt.allocPrint(alloc, "Freepi answered, but its status record is not available right now. See {s}.", .{PAGE}) catch &.{} };
    }
    const parsed = std.json.parseFromSlice(std.json.Value, alloc, res.body, .{}) catch {
        return .{ .ok = false, .text = std.fmt.allocPrint(alloc, "Freepi's status record could not be read right now. See {s}.", .{PAGE}) catch &.{} };
    };
    if (parsed.value != .object) {
        return .{ .ok = false, .text = std.fmt.allocPrint(alloc, "Freepi's status record could not be read right now. See {s}.", .{PAGE}) catch &.{} };
    }
    const root = parsed.value.object;
    const services_v = root.get("services") orelse {
        return .{ .ok = false, .text = std.fmt.allocPrint(alloc, "Freepi's status record could not be read right now. See {s}.", .{PAGE}) catch &.{} };
    };
    if (services_v != .array) {
        return .{ .ok = false, .text = std.fmt.allocPrint(alloc, "Freepi's status record could not be read right now. See {s}.", .{PAGE}) catch &.{} };
    }

    var out = std.ArrayList(u8).empty;
    errdefer out.deinit(alloc);
    var known_services: usize = 0;
    var down_names = std.ArrayList(u8).empty;
    defer down_names.deinit(alloc);
    var all_up = true;
    var rows_buf = std.ArrayList(u8).empty;
    defer rows_buf.deinit(alloc);
    for (services_v.array.items) |sv| {
        if (sv != .object) continue;
        const so = sv.object;
        const id = strField(so, "id") orelse continue;
        const name = serviceName(id) orelse continue;
        known_services += 1;
        const state = strField(so, "state") orelse "";
        if (std.mem.eql(u8, state, "down")) {
            if (down_names.items.len > 0) down_names.appendSlice(alloc, ", ") catch {};
            down_names.appendSlice(alloc, name) catch {};
            all_up = false;
        } else if (!std.mem.eql(u8, state, "up")) {
            all_up = false;
        }
        var known_days: usize = 0;
        if (so.get("days")) |dv| {
            if (dv == .array) {
                for (dv.array.items) |d| {
                    if (d != .null) known_days += 1;
                }
            }
        }
        const up_text = strField(so, "uptime") orelse "";
        rows_buf.appendSlice(alloc, "  ") catch {};
        rows_buf.appendSlice(alloc, name) catch {};
        var pad: usize = if (name.len < 15) 15 - name.len else 1;
        while (pad > 0) : (pad -= 1) rows_buf.append(alloc, ' ') catch {};
        const sl = stateLabel(state);
        rows_buf.appendSlice(alloc, sl) catch {};
        var pad2: usize = if (sl.len < 19) 19 - sl.len else 1;
        while (pad2 > 0) : (pad2 -= 1) rows_buf.append(alloc, ' ') catch {};
        if (up_text.len > 0 and known_days > 0) {
            rows_buf.appendSlice(alloc, up_text) catch {};
            const extra = std.fmt.allocPrint(alloc, "% uptime over {d} day{s}", .{ known_days, if (known_days == 1) "" else "s" }) catch "";
            rows_buf.appendSlice(alloc, extra) catch {};
        }
        const trimmed_len = std.mem.trimEnd(u8, rows_buf.items, " ").len;
        rows_buf.shrinkRetainingCapacity(trimmed_len);
        rows_buf.append(alloc, '\n') catch {};
    }
    // strip trailing newline
    if (rows_buf.items.len > 0 and rows_buf.items[rows_buf.items.len - 1] == '\n') rows_buf.shrinkRetainingCapacity(rows_buf.items.len - 1);

    const head: []const u8 = if (known_services == 0)
        "No service status available"
    else if (down_names.items.len > 0)
        (std.fmt.allocPrint(alloc, "Outage: {s}", .{down_names.items}) catch "Outage")
    else if (all_up)
        "All systems operational"
    else
        "Some services have no recent check";
    out.appendSlice(alloc, head) catch {};
    if (strField(root, "checked_at")) |ca| {
        if (ca.len >= 16) {
            const extra = std.fmt.allocPrint(alloc, " (checked {s} {s} UTC)", .{ ca[0..10], ca[11..16] }) catch "";
            out.appendSlice(alloc, extra) catch {};
        }
    }
    out.appendSlice(alloc, "\n\n") catch {};
    out.appendSlice(alloc, rows_buf.items) catch {};

    // dernier incident connu
    if (root.get("incidents")) |iv| {
        if (iv == .array) {
            for (iv.array.items) |inc| {
                if (inc != .object) continue;
                const io = inc.object;
                const sid = strField(io, "service") orelse continue;
                const sname = serviceName(sid) orelse continue;
                const started = strField(io, "started_at") orelse continue;
                if (started.len < 16) continue;
                const ended = strField(io, "ended_at");
                out.appendSlice(alloc, "\n\n") catch {};
                const seg = std.fmt.allocPrint(alloc, "{s}: {s}, {s} {s} UTC", .{
                    if (ended != null) "Last outage" else "Since",
                    sname,
                    started[0..10],
                    started[11..16],
                }) catch "";
                out.appendSlice(alloc, seg) catch {};
                if (ended) |e| {
                    if (e.len >= 16) {
                        const seg2 = std.fmt.allocPrint(alloc, " to {s} {s} UTC", .{ e[0..10], e[11..16] }) catch "";
                        out.appendSlice(alloc, seg2) catch {};
                    }
                }
                break;
            }
        }
    }
    out.appendSlice(alloc, "\n\nHistory and past incidents: ") catch {};
    out.appendSlice(alloc, PAGE) catch {};
    return .{ .ok = true, .text = out.toOwnedSlice(alloc) catch &.{} };
}

test "status module compiles" {
    try std.testing.expect(true);
}
