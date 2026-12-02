/**
 * Local email/password sign-in (this app's Better Auth DB — not the broker).
 *
 * Off by default. To enable: set `emailAndPasswordEnabled` to `true` below,
 * then build sign-up / sign-in forms with `authClient.signUp.email` /
 * `authClient.signIn.email` from `@/lib/auth/client` (see the auth skill).
 * Do not edit `server.ts` — it already spreads this flag into Better Auth.
 */
/** When true, email/password sign-up and sign-in are enabled. */
export const emailAndPasswordEnabled = true;
