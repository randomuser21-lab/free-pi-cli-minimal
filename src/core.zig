// core.zig — 核心库聚合入口(FreePi 精简版)。
pub const util = @import("util.zig");
pub const activity = @import("activity.zig");
pub const config = @import("config.zig");
pub const httpc = @import("httpc.zig");
pub const ai = @import("ai.zig");
pub const tools = @import("tools.zig");
pub const tools_files = @import("tools_files.zig");
pub const session = @import("session.zig");
pub const agent = @import("agent.zig");
pub const events = @import("events.zig");
pub const compress = @import("compress.zig");
pub const seams = @import("seams.zig");
pub const usage_log = @import("usage_log.zig");
pub const system_prompt = @import("system_prompt.zig");
pub const rtk = @import("rtk.zig");
pub const model_picker = @import("model_picker.zig");
pub const rg = @import("rg.zig");
pub const fff = @import("fff.zig");

test {
    _ = @import("util.zig");
    _ = @import("activity.zig");
    _ = @import("config.zig");
    _ = @import("httpc.zig");
    _ = @import("ai.zig");
    _ = @import("ai_markers.zig");
    _ = @import("ai_json.zig");
    _ = @import("ai_think.zig");
    _ = @import("ai_types.zig");
    _ = @import("ai_openai.zig");
    _ = @import("tools.zig");
    _ = @import("tools_read.zig");
    _ = @import("tools_write.zig");
    _ = @import("tools_files.zig");
    _ = @import("session.zig");
    _ = @import("agent.zig");
    _ = @import("events.zig");
    _ = @import("compress.zig");
    _ = @import("seams.zig");
    _ = @import("usage_log.zig");
    _ = @import("system_prompt.zig");
    _ = @import("rtk.zig");
    _ = @import("model_picker.zig");
    _ = @import("rg.zig");
    _ = @import("fff.zig");
}
