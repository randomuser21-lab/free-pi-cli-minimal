const std = @import("std");

/// Error-code -> user-facing message (client half of the shared contract).
pub fn mapErrorCode(code: []const u8) ?[]const u8 {
    const table = .{
        .{ "daily_cap", "out of free credits today — refills at UTC midnight" },
        .{ "queue_wait", "Freepi is near its daily budget — wait and retry" },
        .{ "rolling_cap", "over the rolling spend cap on the free tier — wait for the Retry-After window" },
        .{ "concurrent", "only one request at a time on the free tier — wait for the current one to finish" },
        .{ "concurrent_session", "this account is already at its session limit — run /close-other-session or wait for a slot" },
        .{ "context_ceiling", "this conversation is too large for Freepi's context limit" },
        .{ "upstream_error", "upstream model provider had an issue — retry" },
        .{ "global_cap", "Freepi is over its daily budget — back tomorrow" },
        .{ "consent_required", "consent required — restart Freepi to review the terms" },
        .{ "upgrade_required", "your free-pi-cli is out of date — reinstall free-pi-cli" },
        .{ "hourly_ceiling", "daily allowance still applies — it refills at midnight UTC" },
        .{ "account_review", "this account is under review — contact support" },
        .{ "ads_required", "ads aren't displaying for this account, so free completions are paused — restart or reinstall free-pi-cli, then retry" },
        .{ "guest_allowance", "guest trial used up — run /login to sign in (GitHub recommended for the larger daily allowance)" },
        .{ "guest_unavailable", "this needs a sign-in — run /login (GitHub recommended for the larger daily allowance)" },
        .{ "guest_login_required", "this needs a sign-in — run /login (GitHub recommended for the larger daily allowance)" },
        .{ "region_unavailable", "Freepi is not available in your region" },
        .{ "model_requires_credits", "this model needs purchased credits in your region — add credits at freepi.ai/buy, or switch to the default model" },
        .{ "premium_allowance", "premium allowance used up today — switch to the default model with /model, or add credits at freepi.ai/buy" },
        .{ "model_at_capacity", "this model is busy right now — try again in a few minutes, or switch models with /model" },
        .{ "context_too_long_for_fallback", "this conversation is too long for this model right now — run /compact, or switch to a cheaper model with /model" },
        .{ "context_too_long", "this conversation is too long — run /compact or start a new session with /new" },
        .{ "reward_required", "This model is only for reward holders. Finish an EARN task from your terminal to unlock it, or switch models with /model." },
        .{ "first_prompt_too_long", "new and guest accounts can send only short messages until they are verified — shorten your message, or sign in with GitHub to lift the limit" },
    };
    inline for (table) |entry| {
        if (std.mem.eql(u8, code, entry[0])) return entry[1];
    }
    return null;
}

pub fn inferErrorFromRemainingBudget(remaining_usd_today: f64) ?[]const u8 {
    return if (remaining_usd_today <= 0) "daily_cap" else null;
}

test "mapErrorCode known and unknown codes" {
    try std.testing.expectEqualStrings("out of free credits today — refills at UTC midnight", mapErrorCode("daily_cap").?);
    try std.testing.expectEqualStrings(
        "this needs a sign-in — run /login (GitHub recommended for the larger daily allowance)",
        mapErrorCode("guest_login_required").?,
    );
    try std.testing.expect(mapErrorCode("not_found") == null);
    try std.testing.expectEqualStrings("daily_cap", inferErrorFromRemainingBudget(0).?);
    try std.testing.expect(inferErrorFromRemainingBudget(0.01) == null);
}
