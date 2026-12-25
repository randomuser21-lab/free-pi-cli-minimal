import { describe, expect, test } from "bun:test";
import { scanCryptoSpans } from "../src/secret-bip39";
import { hasCredential, redactSecrets } from "../src/vendor/shared/secret-patterns";

describe("crypto key and recovery-phrase detection", () => {
  test("detects well-known provider keys and assignments", () => {
    const cases = [
      "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789",
      "sk-or-v1-0123456789abcdef0123456789abcdef0123456789abcdef",
      "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789",
      `AIza${"a".repeat(35)}`,
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "github_pat_abcdefghijklmnopqrstuv_0123456789abcdefghijklmnop",
      "AKIAIOSFODNN7EXAMPLE",
      "xoxb-1234567890-abcdefghij",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnopqrstuvwxyz0123456789",
      `hf_${"a".repeat(34)}`,
      "Basic dXNlcm5hbWU6cGFzc3dvcmQ=",
      "https://user:password@example.test/path",
      "api_key = 'super secret value'",
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY-----",
    ];
    for (const value of cases) {
      expect(hasCredential(value), value).toBe(true);
      expect(redactSecrets(value), value).not.toBe(value);
      expect(redactSecrets(value), value).not.toContain("password@");
    }
    expect(hasCredential("a plain sentence about coding")).toBe(false);
    expect(redactSecrets("a plain sentence about coding")).toBe("a plain sentence about coding");
  });

  test("scanCryptoSpans detects xprv, mnemonic context and EVM keys, not ordinary prose", () => {
    const xprv =
      "xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi";
    expect(scanCryptoSpans(`key ${xprv}`).some((s) => s.type.includes("xprv") || s.type.includes("bip32"))).toBe(true);
    const phrase = `seed phrase:\n${"abandon ".repeat(11)}about`;
    const redacted = redactSecrets(`${phrase} -- TRAILING PROSE 123 stays here.`);
    expect(redacted).toContain("[REDACTED:seed_phrase]");
    expect(redacted).toContain("-- TRAILING PROSE 123 stays here.");
    expect(scanCryptoSpans(phrase).some((s) => s.type.includes("seed_phrase") || s.type.includes("mnemonic"))).toBe(
      true,
    );
    const evm = `private key: 0x${"1".repeat(64)}`;
    expect(scanCryptoSpans(evm).some((s) => s.type.includes("evm"))).toBe(true);
    expect(scanCryptoSpans("the quick brown fox jumps over the lazy dog and keeps running today")).toEqual([]);
    expect(scanCryptoSpans("commit 0123456789abcdef0123456789abcdef01234567")).toEqual([]);
  });
});
