// ai.zig — provider 客户端(FreePi 精简版:仅 OpenAI 兼容 completions + SSE)。
const std = @import("std");
const httpc = @import("httpc.zig");
const cfgmod = @import("config.zig");
const markers = @import("ai_markers.zig");
const ajson = @import("ai_json.zig");
const writeSchema = ajson.writeSchema;
const writeJsonText = ajson.writeJsonText;
const aopenai = @import("ai_openai.zig");
const astream = @import("ai_stream.zig");
pub const ToolAcc = astream.ToolAcc;
const runOpenAIStream = astream.runOpenAIStream;
const parseOpenAIJson = astream.parseOpenAIJson;
const emitText = astream.emitText;
pub const TEXT_MARKERS = markers.TEXT_MARKERS;
pub const textToolCallMarker = markers.textToolCallMarker;
const textMarkerStart = markers.textMarkerStart;

const types = @import("ai_types.zig");
pub const ToolCall = types.ToolCall;
pub const ToolDef = types.ToolDef;
pub const Message = types.Message;
pub const Usage = types.Usage;
pub const RunResult = types.RunResult;
pub const Callbacks = types.Callbacks;
pub const Options = types.Options;
pub const ThinkLevel = types.ThinkLevel;

fn abortTrampoline(ctx: ?*anyopaque) bool {
    const cbs: *const Callbacks = @ptrCast(@alignCast(ctx.?));
    return if (cbs.on_abort) |f| f(cbs.ctx) else false;
}

fn abortRequested(cbs: Callbacks) bool {
    return if (cbs.on_abort) |f| f(cbs.ctx) else false;
}

pub fn serializeOpenAI(
    alloc: std.mem.Allocator,
    model: []const u8,
    messages: []const Message,
    tools: []const ToolDef,
    max_tokens: u32,
    cache_key: ?[]const u8,
) ![]u8 {
    return aopenai.serializeOpenAI(alloc, model, messages, tools, max_tokens, cache_key);
}

pub fn serializeOpenAIThink(
    alloc: std.mem.Allocator,
    model: []const u8,
    messages: []const Message,
    tools: []const ToolDef,
    max_tokens: u32,
    cache_key: ?[]const u8,
    think_level: ThinkLevel,
    think_map: cfgmod.ThinkingLevelMap,
    reasoning: bool,
    compat: cfgmod.Compat,
) ![]u8 {
    return aopenai.serializeOpenAIThink(alloc, model, messages, tools, max_tokens, cache_key, think_level, think_map, reasoning, compat);
}

fn maxImagesFor(api: cfgmod.Api) usize {
    return switch (api) {
        .anthropic_messages => 20,
        .openai_completions, .openai_responses => 20,
    };
}

pub fn clampProviderImages(alloc: std.mem.Allocator, messages: []const Message, api: cfgmod.Api) ![]const Message {
    const limit = maxImagesFor(api);
    var total: usize = 0;
    for (messages) |m| {
        if (m.image != null) total += 1;
    }
    if (total <= limit) return messages;
    const out = try alloc.alloc(Message, messages.len);
    var drops = total - limit;
    for (messages, 0..) |m, i| {
        out[i] = m;
        if (m.image != null and drops > 0) {
            drops -= 1;
            out[i].image = null;
            out[i].image_mime = null;
            out[i].content = "[image omitted: provider image limit]";
        }
    }
    return out;
}

pub fn run(
    alloc: std.mem.Allocator,
    arena: std.mem.Allocator,
    provider: *const cfgmod.Provider,
    key: ?[]const u8,
    url: []const u8,
    model: []const u8,
    messages: []const Message,
    tools: []const ToolDef,
    options: Options,
) !RunResult {
    var result = RunResult{};
    var out_text = std.array_list.Managed(u8).init(alloc);
    defer out_text.deinit();
    var out_reasoning = std.array_list.Managed(u8).init(alloc);
    defer out_reasoning.deinit();
    var usage = Usage{};

    const msgs = clampProviderImages(alloc, messages, provider.api) catch messages;

    const body = try serializeOpenAIThink(alloc, model, msgs, tools, options.max_tokens, if (options.cache_retention == .none) null else options.cache_key, options.think_level, options.think_map, options.reasoning, options.compat);
    defer alloc.free(body);

    var headers = std.array_list.Managed(httpc.Header).init(alloc);
    defer headers.deinit();
    if (key) |k| try headers.append(.{ .name = "Authorization", .value = try std.fmt.allocPrint(alloc, "Bearer {s}", .{k}) });
    if (std.mem.eql(u8, provider.name, "free-pi")) {
        if (options.session_id) |sid| try headers.append(.{ .name = "x-session-id", .value = sid });
        if (options.client_version) |cv| try headers.append(.{ .name = "x-client-version", .value = cv });
        if (options.ad_context) |ac| try headers.append(.{ .name = "x-ad-context", .value = ac });
        if (options.turn_id) |tid| try headers.append(.{ .name = "x-turn-id", .value = tid });
        if (options.ad_token) |at| try headers.append(.{ .name = "x-freepi-ad-token", .value = at });
    }

    const FdWrap = struct {
        cbs: *const Callbacks,
        fn tramp(ctx: ?*anyopaque, fd: std.posix.fd_t) void {
            const p: *const @This() = @ptrCast(@alignCast(ctx.?));
            if (p.cbs.on_connect) |f| f(p.cbs.ctx, fd);
        }
    };
    var fdwrap = FdWrap{ .cbs = &options.callbacks };
    var stream = httpc.requestWithRetry(
        alloc,
        url,
        headers.items,
        body,
        options.retry_policy,
        if (options.callbacks.on_abort) |_| abortTrampoline else null,
        @ptrCast(@constCast(&options.callbacks)),
        FdWrap.tramp,
        &fdwrap,
    ) catch |err| {
        if (err == error.Canceled) {
            result.aborted = true;
            return result;
        }
        result.error_msg = try std.fmt.allocPrint(arena, "request failed: {s}", .{@errorName(err)});
        return result;
    };
    defer stream.deinit();

    const status = stream.status();
    if (status >= 400) {
        const resp_body = stream.readAll(64 * 1024) catch &.{};
        var msg: []const u8 = "";
        var code: []const u8 = "";
        if (resp_body.len > 0) {
            if (std.json.parseFromSliceLeaky(std.json.Value, arena, resp_body, .{})) |root| {
                if (root == .object) {
                    if (root.object.get("code")) |c| {
                        if (c == .string) code = c.string;
                    }
                    if (root.object.get("error")) |e| {
                        if (e == .object) {
                            if (e.object.get("message")) |m| {
                                if (m == .string) msg = m.string;
                            }
                            if (e.object.get("code")) |c| {
                                if (c == .string) code = c.string;
                            }
                        } else if (e == .string) {
                            msg = e.string;
                        }
                    }
                }
            } else |_| {}
        }
        if (code.len > 0) {
            if (@import("ads/errors.zig").mapErrorCode(code)) |friendly| {
                result.error_msg = try std.fmt.allocPrint(arena, "{s}", .{friendly});
                return result;
            }
        }
        result.error_msg = if (msg.len > 0)
            try std.fmt.allocPrint(arena, "HTTP {d}: {s}", .{ status, msg })
        else
            try std.fmt.allocPrint(arena, "HTTP {d}: {s}", .{ status, resp_body });
        return result;
    }

    const is_sse = if (stream.content_type) |ct|
        std.mem.indexOf(u8, ct, "text/event-stream") != null
    else
        false;

    if (is_sse) {
        runOpenAIStream(alloc, arena, stream, options.callbacks, &result, &out_text, &out_reasoning, &usage) catch |err| {
            if (err == error.Aborted or abortRequested(options.callbacks)) {
                result.aborted = true;
            } else return err;
        };
    } else {
        const resp_body = stream.readAll(64 * 1024) catch |err| {
            if (abortRequested(options.callbacks)) {
                result.aborted = true;
                result.text = try out_text.toOwnedSlice();
                result.reasoning = try out_reasoning.toOwnedSlice();
                result.usage = usage;
                return result;
            }
            return err;
        };
        if (abortRequested(options.callbacks)) {
            result.aborted = true;
        } else {
            parseOpenAIJson(alloc, resp_body, options.callbacks, &result, &out_text, &out_reasoning, &usage) catch |err| {
                if (err == error.Aborted or abortRequested(options.callbacks)) {
                    result.aborted = true;
                } else return err;
            };
        }
    }

    result.text = try out_text.toOwnedSlice();
    result.reasoning = try out_reasoning.toOwnedSlice();
    result.usage = usage;
    return result;
}
