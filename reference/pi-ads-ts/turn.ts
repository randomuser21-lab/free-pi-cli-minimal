// One ad request per user message. A fresh random id names each user message (its "turn"); the same id rides on that turn's
// /ads/next call and on every completion request the turn makes (tool-call follow-ups), as x-turn-id.
// Module state, not per-extension, so every hook in this process reports the current turn.

import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { AD_CONTEXT_HEADER, AD_CONTEXT_OPT_OUT, AD_TOKEN_HEADER } from "@freepi/shared/constants";
import { isFreePiRequest } from "./byo";

export const TURN_HEADER = "x-turn-id";
let current: string | undefined;
/** The current run started on the user's own key. Its free-pi requests (a mid-run switch) carry x-ad-context: none. */
let byoRun = false;

/** click_token of the ad just rendered, not yet sent on a completion (#1931). Sent once, then cleared. */
let renderedAdToken: string | undefined;
export const noteRenderedAd = (clickToken: string): void => void (renderedAdToken = clickToken);

/** The token to send on this request, once. */
export function takeRenderedAdToken(): string | undefined {
  const t = renderedAdToken;
  renderedAdToken = undefined;
  return t;
}

export function startTurn(): string {
  current = crypto.randomUUID();
  return current;
}
export const currentTurnId = (): string | undefined => current;
export const setByoRun = (on: boolean): void => void (byoRun = on);

/** Adds x-turn-id to every free-pi model request of the session it is registered in. */
export function createTurnHeaderExtension(): InlineExtension {
  return {
    name: "free-pi-turn-header",
    factory(pi: ExtensionAPI) {
      pi.on("before_provider_headers", (event) => {
        if (!isFreePiRequest()) return;
        if (current) event.headers[TURN_HEADER] = current;
        const adToken = takeRenderedAdToken();
        if (adToken) event.headers[AD_TOKEN_HEADER] = adToken;
        // The request may belong to a run started on the user's own key: the server keeps nothing of it for ads.
        if (byoRun) event.headers[AD_CONTEXT_HEADER] = AD_CONTEXT_OPT_OUT;
      });
    },
  };
}
