/**
 * Who a bearer token belongs to — the ONE question the HTTP and socket auth
 * both ask, answered by Supabase on the web.
 *
 * `src/cli/serve.ts` installs a second answer for the desktop window's engine:
 * a token minted once per launch, compared in constant time, belonging to the
 * person whose machine this is. Every route and socket handler stays exactly
 * as the web runs it; only who vouches for the token changes. Absent an
 * installed verifier, nothing here differs from before 2026-12-25.
 */
import { getSupabaseAdmin } from "./supabase-server.js";

/** The fields of a Supabase `User` the auth middlewares read. */
export interface VerifiedUser {
  readonly id: string;
  readonly email?: string | undefined;
  readonly user_metadata?: Record<string, unknown> | undefined;
  readonly email_confirmed_at?: string | null | undefined;
  readonly created_at: string;
}

export type TokenVerifier = (token: string) => Promise<VerifiedUser | null>;

const supabaseVerifier: TokenVerifier = async (token) => {
  const { data: { user }, error } = await getSupabaseAdmin().auth.getUser(token);
  if (error || !user) return null;
  return user as VerifiedUser;
};

let installed: TokenVerifier | null = null;

export function setTokenVerifier(verifier: TokenVerifier): () => void {
  const previous = installed;
  installed = verifier;
  return () => {
    installed = previous;
  };
}

/** Null for a token nobody vouches for. Throws only when the verifier itself
 *  could not run, which every caller already treats as a refusal. */
export function verifyAccessToken(token: string): Promise<VerifiedUser | null> {
  return (installed ?? supabaseVerifier)(token);
}
