//! Port of reference/shared-ts/secret-patterns.ts: redact credentials in
//! model-facing / ad-context text. Keys, tokens and passwords only; emails and
//! IPs are left alone. Every matcher is linear in the input length.
const std = @import("std");

fn isWord(c: u8) bool {
    return (c >= 'a' and c <= 'z') or (c >= 'A' and c <= 'Z') or (c >= '0' and c <= '9') or c == '_';
}

fn isAlnum(c: u8) bool {
    return (c >= 'a' and c <= 'z') or (c >= 'A' and c <= 'Z') or (c >= '0' and c <= '9');
}

fn isDigit(c: u8) bool {
    return c >= '0' and c <= '9';
}

fn isHex(c: u8) bool {
    return isDigit(c) or (c >= 'a' and c <= 'f') or (c >= 'A' and c <= 'F');
}

fn isLower(c: u8) bool {
    return c >= 'a' and c <= 'z';
}

fn isUpper(c: u8) bool {
    return c >= 'A' and c <= 'Z';
}

fn isAlpha(c: u8) bool {
    return isLower(c) or isUpper(c);
}

fn isSpace(c: u8) bool {
    return c == ' ' or c == '\t' or c == '\n' or c == '\r' or c == 0x0b or c == 0x0c;
}

fn isNameChar(c: u8) bool {
    return isAlnum(c) or c == '_' or c == '.' or c == '-';
}

fn isTokenChar(c: u8) bool {
    return isAlnum(c) or c == '_' or c == '-';
}

fn isB64Char(c: u8) bool {
    return isAlnum(c) or c == '+' or c == '/' or c == '=';
}

fn startsWithIgnoreCase(text: []const u8, i: usize, lit: []const u8) bool {
    if (i + lit.len > text.len) return false;
    return std.ascii.eqlIgnoreCase(text[i .. i + lit.len], lit);
}

fn startsWith(text: []const u8, i: usize, lit: []const u8) bool {
    if (i + lit.len > text.len) return false;
    return std.mem.eql(u8, text[i .. i + lit.len], lit);
}

/// `\b` before a match that starts with a word character.
fn boundaryBefore(text: []const u8, i: usize) bool {
    return i == 0 or !isWord(text[i - 1]);
}

/// `\b` after a match that ends with a word character.
fn boundaryAfter(text: []const u8, e: usize) bool {
    return e >= text.len or !isWord(text[e]);
}

const Matcher = *const fn (text: []const u8, i: usize) ?usize;

fn matchPrefixed(
    text: []const u8,
    i: usize,
    prefix: []const u8,
    min_len: usize,
    max_len: usize,
    comptime charset: fn (u8) bool,
) ?usize {
    if (!boundaryBefore(text, i)) return null;
    if (!startsWith(text, i, prefix)) return null;
    var k = i + prefix.len;
    var n: usize = 0;
    while (k < text.len and n < max_len and charset(text[k])) : (k += 1) n += 1;
    if (n < min_len) return null;
    return k;
}

fn matchPrivateKey(text: []const u8, i: usize) ?usize {
    if (!startsWith(text, i, "-----BEGIN ")) return null;
    var scan = i + "-----BEGIN ".len;
    while (scan < text.len and (isUpper(text[scan]) or text[scan] == ' ')) : (scan += 1) {}
    if (scan < 11 or !std.mem.eql(u8, text[scan - 11 .. scan], "PRIVATE KEY")) return null;
    if (!startsWith(text, scan, "-----")) return null;
    var k = scan + 5;
    var n: usize = 0;
    while (k < text.len and n < 20000) : (k += 1) {
        const c = text[k];
        if (!(isSpace(c) or isAlnum(c) or c == '+' or c == '/' or c == '=' or c == '\\')) break;
        n += 1;
    }
    if (n >= 20) {
        if (startsWith(text, k, "-----END ")) {
            var e = k + "-----END ".len;
            while (e < text.len and (isUpper(text[e]) or text[e] == ' ')) : (e += 1) {}
            if (e >= 11 and std.mem.eql(u8, text[e - 11 .. e], "PRIVATE KEY") and startsWith(text, e, "-----")) return e + 5;
        }
        return k;
    }
    return null;
}

fn matchAnthropicKey(text: []const u8, i: usize) ?usize {
    return matchPrefixed(text, i, "sk-ant-", 20, 255, isTokenChar);
}

fn matchOpenrouterKey(text: []const u8, i: usize) ?usize {
    return matchPrefixed(text, i, "sk-or-v1-", 32, 255, isAlnum);
}

fn matchApiKey(text: []const u8, i: usize) ?usize {
    return matchPrefixed(text, i, "sk-", 20, 255, isTokenChar);
}

fn matchGoogleApiKey(text: []const u8, i: usize) ?usize {
    if (!boundaryBefore(text, i)) return null;
    if (!startsWith(text, i, "AIza")) return null;
    var k = i + 4;
    var n: usize = 0;
    while (k < text.len and n < 35 and (isAlnum(text[k]) or text[k] == '_' or text[k] == '-')) : (k += 1) n += 1;
    if (n != 35) return null;
    if (k < text.len and (isAlnum(text[k]) or text[k] == '_' or text[k] == '-')) return null;
    return k;
}

fn matchStripeSecret(text: []const u8, i: usize) ?usize {
    if (!boundaryBefore(text, i)) return null;
    if (text[i] != 's' and text[i] != 'r') return null;
    if (!startsWith(text, i + 1, "k_")) return null;
    var k = i + 3;
    if (startsWith(text, k, "live_")) {
        k += 5;
    } else if (startsWith(text, k, "test_")) {
        k += 5;
    } else return null;
    var n: usize = 0;
    while (k < text.len and n < 255 and isAlnum(text[k])) : (k += 1) n += 1;
    if (n < 20) return null;
    return k;
}

fn matchGithubToken(text: []const u8, i: usize) ?usize {
    if (!boundaryBefore(text, i)) return null;
    const prefixes = [_][]const u8{ "ghp_", "gho_", "ghu_", "ghs_", "ghr_" };
    var matched = false;
    for (prefixes) |p| {
        if (startsWith(text, i, p)) {
            matched = true;
            break;
        }
    }
    if (matched) {
        var k = i + 4;
        var n: usize = 0;
        while (k < text.len and n < 255 and isAlnum(text[k])) : (k += 1) n += 1;
        if (n >= 36) return k;
        return null;
    }
    if (startsWith(text, i, "github_pat_")) {
        var k = i + "github_pat_".len;
        var n: usize = 0;
        while (k < text.len and n < 255 and (isAlnum(text[k]) or text[k] == '_')) : (k += 1) n += 1;
        if (n >= 22) return k;
    }
    return null;
}

fn matchGitlabToken(text: []const u8, i: usize) ?usize {
    return matchPrefixed(text, i, "glpat-", 20, 255, isTokenChar);
}

fn matchAwsKeyId(text: []const u8, i: usize) ?usize {
    if (!boundaryBefore(text, i)) return null;
    if (!startsWith(text, i, "AKIA") and !startsWith(text, i, "ASIA")) return null;
    var k = i + 4;
    var n: usize = 0;
    while (k < text.len and n < 16 and (isUpper(text[k]) or isDigit(text[k]))) : (k += 1) n += 1;
    if (n != 16) return null;
    if (!boundaryAfter(text, k)) return null;
    return k;
}

fn matchSlackToken(text: []const u8, i: usize) ?usize {
    if (!boundaryBefore(text, i)) return null;
    if (!startsWith(text, i, "xox")) return null;
    if (i + 4 >= text.len) return null;
    const c = text[i + 3];
    if (c != 'b' and c != 'a' and c != 'p' and c != 'r' and c != 's') return null;
    if (text[i + 4] != '-') return null;
    var k = i + 5;
    var n: usize = 0;
    while (k < text.len and n < 255 and (isAlnum(text[k]) or text[k] == '-')) : (k += 1) n += 1;
    if (n < 10) return null;
    return k;
}

fn matchJwt(text: []const u8, i: usize) ?usize {
    if (i > 0 and (isWord(text[i - 1]) or text[i - 1] == '-')) return null;
    if (!startsWith(text, i, "eyJ")) return null;
    var k = i;
    var n: usize = 0;
    while (k < text.len and n < 512 and isTokenChar(text[k])) : (k += 1) n += 1;
    if (n < 8 or k >= text.len or text[k] != '.') return null;
    k += 1;
    n = 0;
    while (k < text.len and n < 8192 and isTokenChar(text[k])) : (k += 1) n += 1;
    if (n < 8 or k >= text.len or text[k] != '.') return null;
    k += 1;
    n = 0;
    while (k < text.len and n < 1024 and isTokenChar(text[k])) : (k += 1) n += 1;
    if (n < 8) return null;
    if (k < text.len and isTokenChar(text[k])) return null;
    return k;
}

fn matchUrlCredentials(text: []const u8, i: usize) ?usize {
    if (!boundaryBefore(text, i)) return null;
    if (!isAlpha(text[i])) return null;
    var k = i + 1;
    var n: usize = 0;
    while (k < text.len and n < 30 and (isAlnum(text[k]) or text[k] == '+' or text[k] == '.' or text[k] == '-')) : (k += 1) n += 1;
    if (!startsWith(text, k, "://")) return null;
    k += 3;
    // user: [^\s/:@]{0,100}
    var un: usize = 0;
    while (k < text.len and un < 100 and !isSpace(text[k]) and text[k] != '/' and text[k] != ':' and text[k] != '@') : (k += 1) un += 1;
    if (k >= text.len or text[k] != ':') return null;
    k += 1;
    var pn: usize = 0;
    while (k < text.len and pn < 200 and !isSpace(text[k]) and text[k] != '/' and text[k] != '@') : (k += 1) pn += 1;
    if (pn < 3 or k >= text.len or text[k] != '@') return null;
    return k + 1;
}

fn matchBasicAuth(text: []const u8, i: usize) ?usize {
    if (!boundaryBefore(text, i)) return null;
    if (!startsWithIgnoreCase(text, i, "Basic")) return null;
    var k = i + 5;
    if (k >= text.len or !isSpace(text[k])) return null;
    while (k < text.len and isSpace(text[k])) : (k += 1) {}
    var n: usize = 0;
    while (k < text.len and isB64Char(text[k])) : (k += 1) n += 1;
    if (n < 8) return null;
    return k;
}

fn matchHfToken(text: []const u8, i: usize) ?usize {
    return matchPrefixed(text, i, "hf_", 30, 1 << 20, isAlnum);
}

fn matchDiscordWebhook(text: []const u8, i: usize) ?usize {
    if (!startsWith(text, i, "https://")) return null;
    var k = i + "https://".len;
    if (startsWith(text, k, "ptb.")) {
        k += 4;
    } else if (startsWith(text, k, "canary.")) {
        k += 7;
    }
    if (startsWith(text, k, "discordapp.com")) {
        k += "discordapp.com".len;
    } else if (startsWith(text, k, "discord.com")) {
        k += "discord.com".len;
    } else return null;
    if (!startsWith(text, k, "/api/webhooks/")) return null;
    k += "/api/webhooks/".len;
    var dn: usize = 0;
    while (k < text.len and isDigit(text[k])) : (k += 1) dn += 1;
    if (dn == 0 or k >= text.len or text[k] != '/') return null;
    k += 1;
    var n: usize = 0;
    while (k < text.len and (isAlnum(text[k]) or text[k] == '_' or text[k] == '-')) : (k += 1) n += 1;
    if (n == 0) return null;
    return k;
}

fn matchBearer(text: []const u8, i: usize) ?usize {
    if (!boundaryBefore(text, i)) return null;
    if (!startsWithIgnoreCase(text, i, "Bearer")) return null;
    var k = i + 6;
    if (k >= text.len or !isSpace(text[k])) return null;
    while (k < text.len and isSpace(text[k])) : (k += 1) {}
    var n: usize = 0;
    while (k < text.len and n < 512) : (k += 1) {
        const c = text[k];
        if (!(isAlnum(c) or c == '.' or c == '_' or c == '~' or c == '+' or c == '/' or c == '=' or c == '-')) break;
        n += 1;
    }
    if (n < 16) return null;
    return k;
}

fn matchNpmToken(text: []const u8, i: usize) ?usize {
    return matchPrefixed(text, i, "npm_", 36, 255, isAlnum);
}

fn matchPypiToken(text: []const u8, i: usize) ?usize {
    if (!boundaryBefore(text, i)) return null;
    if (!startsWith(text, i, "pypi-")) return null;
    var k = i + 5;
    if (startsWith(text, k, "AgEI")) k += 4;
    var n: usize = 0;
    while (k < text.len and n < 255 and isTokenChar(text[k])) : (k += 1) n += 1;
    if (n < 20) return null;
    return k;
}

fn matchXaiKey(text: []const u8, i: usize) ?usize {
    return matchPrefixed(text, i, "xai-", 40, 255, isAlnum);
}

fn matchGroqKey(text: []const u8, i: usize) ?usize {
    return matchPrefixed(text, i, "gsk_", 40, 255, isAlnum);
}

fn matchSendgridKey(text: []const u8, i: usize) ?usize {
    if (!boundaryBefore(text, i)) return null;
    if (!startsWith(text, i, "SG.")) return null;
    var k = i + 3;
    var n: usize = 0;
    while (k < text.len and (isAlnum(text[k]) or text[k] == '_' or text[k] == '-')) : (k += 1) n += 1;
    if (n < 20 or k >= text.len or text[k] != '.') return null;
    k += 1;
    n = 0;
    while (k < text.len and (isAlnum(text[k]) or text[k] == '_' or text[k] == '-')) : (k += 1) n += 1;
    if (n < 20) return null;
    return k;
}

fn matchReplicateToken(text: []const u8, i: usize) ?usize {
    return matchPrefixed(text, i, "r8_", 30, 255, isAlnum);
}

fn matchDigitalOceanToken(text: []const u8, i: usize) ?usize {
    if (!boundaryBefore(text, i)) return null;
    var k: usize = undefined;
    if (startsWith(text, i, "dop_v1_")) {
        k = i + 7;
    } else if (startsWith(text, i, "doo_v1_") or startsWith(text, i, "dor_v1_")) {
        k = i + 7;
    } else return null;
    var n: usize = 0;
    while (k < text.len and n < 64 and isHex(text[k])) : (k += 1) n += 1;
    if (n != 64) return null;
    if (!boundaryAfter(text, k)) return null;
    return k;
}

fn matchEthereumKey(text: []const u8, i: usize) ?usize {
    if (!boundaryBefore(text, i)) return null;
    if (!startsWith(text, i, "0x")) return null;
    var k = i + 2;
    var n: usize = 0;
    while (k < text.len and n < 64 and isHex(text[k])) : (k += 1) n += 1;
    if (n != 64) return null;
    if (!boundaryAfter(text, k)) return null;
    return k;
}

fn matchSeedWord(text: []const u8, i: usize) ?usize {
    if (i > 0 and isNameChar(text[i - 1])) return null;
    const words = [_][]const u8{ "mnemonic", "seed_phrase", "seed-phrase", "seedphrase", "recovery_phrase", "recovery-phrase", "recoveryphrase", "wallet_seed", "wallet-seed", "walletseed" };
    var matched: ?usize = null;
    for (words) |w| {
        if (startsWithIgnoreCase(text, i, w)) {
            matched = i + w.len;
            break;
        }
    }
    var k = matched orelse return null;
    while (k < text.len and isSpace(text[k])) : (k += 1) {}
    if (k >= text.len or (text[k] != ':' and text[k] != '=')) return null;
    k += 1;
    while (k < text.len and isSpace(text[k])) : (k += 1) {}
    if (k < text.len and (text[k] == '"' or text[k] == '\'')) k += 1;
    var words_n: usize = 0;
    while (words_n < 24) {
        const start = k;
        var wl: usize = 0;
        while (k < text.len and isLower(text[k]) and wl < 12) : (k += 1) wl += 1;
        if (wl < 3) {
            k = start;
            break;
        }
        // must be followed by whitespace or end/quote
        if (k < text.len and !isSpace(text[k]) and text[k] != '"' and text[k] != '\'') {
            k = start;
            break;
        }
        words_n += 1;
        var ws = k;
        while (ws < text.len and isSpace(text[ws])) : (ws += 1) {}
        if (ws == k) break;
        k = ws;
    }
    if (words_n < 12) return null;
    if (k < text.len and (text[k] == '"' or text[k] == '\'')) k += 1;
    return k;
}

fn containsSecretWord(name: []const u8) bool {
    const words = [_][]const u8{ "api_key", "api-key", "apikey", "secret", "token", "passwd", "password", "private_key", "private-key", "privatekey", "authorization", "mnemonic", "seed_phrase", "seed-phrase", "seedphrase", "recovery_phrase", "recovery-phrase", "recoveryphrase" };
    var lower_buf: [256]u8 = undefined;
    if (name.len > lower_buf.len) return false;
    const lower = std.ascii.lowerString(&lower_buf, name);
    for (words) |w| {
        var pos: usize = 0;
        while (std.mem.indexOfPos(u8, lower, pos, w)) |at| {
            if (at <= 64 and lower.len - (at + w.len) <= 64) return true;
            pos = at + 1;
        }
    }
    return false;
}

const Assignment = struct {
    start: usize,
    value_start: usize,
    end: usize,
    quote: u8,
};

fn matchAssignment(text: []const u8, i: usize) ?Assignment {
    if (i > 0 and isNameChar(text[i - 1])) return null;
    var k = i;
    var q1: u8 = 0;
    if (k < text.len and (text[k] == '"' or text[k] == '\'')) {
        q1 = text[k];
        k += 1;
    }
    const name_start = k;
    while (k < text.len and isNameChar(text[k])) : (k += 1) {}
    const name = text[name_start..k];
    if (name.len == 0 or !containsSecretWord(name)) return null;
    if (q1 != 0) {
        if (k >= text.len or text[k] != q1) return null;
        k += 1;
    }
    while (k < text.len and isSpace(text[k])) : (k += 1) {}
    if (k >= text.len or (text[k] != ':' and text[k] != '=')) return null;
    k += 1;
    while (k < text.len and isSpace(text[k])) : (k += 1) {}
    if (k >= text.len) return null;
    const value_start = k;
    var quote: u8 = 0;
    if (text[k] == '"' or text[k] == '\'') {
        quote = text[k];
        k += 1;
        while (k < text.len) : (k += 1) {
            if (text[k] == '\\' and k + 1 < text.len) {
                k += 1;
                continue;
            }
            if (text[k] == quote) break;
        }
        if (k >= text.len) return null;
        k += 1;
    } else {
        var n: usize = 0;
        while (k < text.len and !isSpace(text[k]) and text[k] != '"' and text[k] != '\'') : (k += 1) n += 1;
        if (n < 8) return null;
    }
    return .{ .start = i, .value_start = value_start, .end = k, .quote = quote };
}

fn applyPattern(alloc: std.mem.Allocator, text: []const u8, comptime matcher: Matcher, comptime label: []const u8) ![]u8 {
    var out = std.ArrayList(u8).empty;
    errdefer out.deinit(alloc);
    var i: usize = 0;
    while (i < text.len) {
        if (matcher(text, i)) |e| {
            if (e > i) {
                try out.appendSlice(alloc, "[REDACTED:" ++ label ++ "]");
                i = e;
                continue;
            }
        }
        try out.append(alloc, text[i]);
        i += 1;
    }
    return out.toOwnedSlice(alloc);
}

fn applyAssignment(alloc: std.mem.Allocator, text: []const u8) ![]u8 {
    var out = std.ArrayList(u8).empty;
    errdefer out.deinit(alloc);
    var i: usize = 0;
    while (i < text.len) {
        if (matchAssignment(text, i)) |m| {
            try out.appendSlice(alloc, text[m.start..m.value_start]);
            if (m.quote != 0) try out.append(alloc, m.quote);
            try out.appendSlice(alloc, "[REDACTED:secret]");
            if (m.quote != 0) try out.append(alloc, m.quote);
            i = m.end;
            continue;
        }
        try out.append(alloc, text[i]);
        i += 1;
    }
    return out.toOwnedSlice(alloc);
}

pub fn redactSecrets(alloc: std.mem.Allocator, text: []const u8) ![]u8 {
    var cur = try alloc.dupe(u8, text);
    const steps = [_]struct { matcher: Matcher, label: []const u8 }{
        .{ .matcher = matchPrivateKey, .label = "private_key" },
        .{ .matcher = matchAnthropicKey, .label = "anthropic_key" },
        .{ .matcher = matchOpenrouterKey, .label = "openrouter_key" },
        .{ .matcher = matchApiKey, .label = "api_key" },
        .{ .matcher = matchGoogleApiKey, .label = "google_api_key" },
        .{ .matcher = matchStripeSecret, .label = "stripe_secret" },
        .{ .matcher = matchGithubToken, .label = "github_token" },
        .{ .matcher = matchGitlabToken, .label = "gitlab_token" },
        .{ .matcher = matchAwsKeyId, .label = "aws_key_id" },
        .{ .matcher = matchSlackToken, .label = "slack_token" },
        .{ .matcher = matchJwt, .label = "jwt" },
        .{ .matcher = matchUrlCredentials, .label = "url_credentials" },
        .{ .matcher = matchBasicAuth, .label = "basic_auth" },
        .{ .matcher = matchHfToken, .label = "hf_token" },
        .{ .matcher = matchDiscordWebhook, .label = "discord_webhook" },
        .{ .matcher = matchBearer, .label = "bearer" },
        .{ .matcher = matchNpmToken, .label = "npm_token" },
        .{ .matcher = matchPypiToken, .label = "pypi_token" },
        .{ .matcher = matchXaiKey, .label = "xai_key" },
        .{ .matcher = matchGroqKey, .label = "groq_key" },
        .{ .matcher = matchSendgridKey, .label = "sendgrid_key" },
        .{ .matcher = matchReplicateToken, .label = "replicate_token" },
        .{ .matcher = matchDigitalOceanToken, .label = "digitalocean_token" },
        .{ .matcher = matchEthereumKey, .label = "ethereum_private_key" },
        .{ .matcher = matchSeedWord, .label = "seed_phrase" },
    };
    inline for (steps) |st| {
        const next = try applyPattern(alloc, cur, st.matcher, st.label);
        alloc.free(cur);
        cur = next;
    }
    const final = try applyAssignment(alloc, cur);
    alloc.free(cur);
    return final;
}

pub fn hasCredential(alloc: std.mem.Allocator, text: []const u8) bool {
    const red = redactSecrets(alloc, text) catch return false;
    defer alloc.free(red);
    return !std.mem.eql(u8, red, text);
}

test "redacts common token formats" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const anth = "sk-" ++ "ant-" ++ "abcdefghijklmnopqrstuvwxyz123456";
    const gh = "ghp" ++ "_" ++ "abcdefghijklmnopqrstuvwxyz0123456789";
    const aws = "AKIA" ++ "IOSFODNN7EXAMPLE";
    const cases = [_]struct { in: []const u8, out: []const u8 }{
        .{ .in = "key " ++ anth, .out = "key [REDACTED:anthropic_key]" },
        .{ .in = "token " ++ gh, .out = "token [REDACTED:github_token]" },
        .{ .in = "aws " ++ aws ++ " end", .out = "aws [REDACTED:aws_key_id] end" },
        .{ .in = "Authorization: Bearer abcdefghijklmnopqrstuvwxyz", .out = "Authorization: [REDACTED:secret]" },
        .{ .in = "see https://user:secretpass@example.com/x", .out = "see [REDACTED:url_credentials]example.com/x" },
    };
    for (cases) |c| {
        const r = try redactSecrets(a, c.in);
        try std.testing.expectEqualStrings(c.out, r);
    }
}

test "redacts secret assignments and env content" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const anth = "sk-" ++ "ant-" ++ "abcdefghijklmnopqrstuvwxyz";
    const r1 = try redactSecrets(a, "ma cle est " ++ anth ++ " et password=hunter2hunter2");
    try std.testing.expect(std.mem.indexOf(u8, r1, "sk-ant-") == null);
    try std.testing.expect(std.mem.indexOf(u8, r1, "hunter2hunter2") == null);
    try std.testing.expect(std.mem.indexOf(u8, r1, "[REDACTED:secret]") != null);
    const r2 = try redactSecrets(a, "DB_PASSWORD=MOTDEPASSE-FACTICE-42\nHOST=localhost");
    try std.testing.expect(std.mem.indexOf(u8, r2, "MOTDEPASSE-FACTICE-42") == null);
    try std.testing.expect(std.mem.indexOf(u8, r2, "HOST=localhost") != null);
    const r3 = try redactSecrets(a, "normal text without secrets");
    try std.testing.expectEqualStrings("normal text without secrets", r3);
}

test "jwt and pem blocks" {
    var arena = std.heap.ArenaAllocator.init(std.testing.allocator);
    defer arena.deinit();
    const a = arena.allocator();
    const jwt = "eyJ" ++ "hbGciOiJub25lIn0." ++ "eyJzdWIiOiJ1c2VyLTEyMyJ9." ++ "c2lnbmF0dXJl";
    const r = try redactSecrets(a, jwt);
    try std.testing.expectEqualStrings("[REDACTED:jwt]", r);
    const pem = "-----BEGIN " ++ "PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END " ++ "PRIVATE KEY-----";
    const rp = try redactSecrets(a, pem);
    try std.testing.expectEqualStrings("[REDACTED:private_key]", rp);
}
