// Non-schema shared constants. Kept out of api.ts so importing headers/limits does not pull in zod.
export const GRAVITY_CONTEXT_HEADER = "x-gravity-context";
export const AD_TOKEN_HEADER = "x-freepi-ad-token";
export const GRAVITY_CONTEXT_MAX_BYTES = 8192;
export const AD_CONTEXT_HEADER = "x-ad-context";
export const AD_CONTEXT_MAX_CHARS = 1000;
export const AD_CONTEXT_OPT_OUT = "none";
