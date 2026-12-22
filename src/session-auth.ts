/** In-process JWT/guest flag so /login can keep the same conversation. */
export interface SessionAuth {
  getJwt: () => string;
  isGuest: () => boolean;
  becomeSignedIn: (token: string) => void;
  /** Runs after becomeSignedIn (meter refresh, Gravity pixel reset) with the new token. */
  setOnSignedIn: (fn: (token: string) => void) => void;
}

export function createSessionAuth(initial: { jwt: string; guest: boolean }): SessionAuth {
  let jwt = initial.jwt;
  let guest = initial.guest;
  let onSignedIn: ((token: string) => void) | undefined;
  return {
    getJwt: () => jwt,
    isGuest: () => guest,
    becomeSignedIn(token: string) {
      jwt = token;
      guest = false;
      onSignedIn?.(token);
    },
    setOnSignedIn(fn) {
      onSignedIn = fn;
    },
  };
}
