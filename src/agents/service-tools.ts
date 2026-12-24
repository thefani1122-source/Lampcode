/**
 * Lookup tools for services that work ONLY with the user's stored credential.
 *
 * Each of these six returns one sentence — "X is not connected, ask the user
 * to connect it" — when `serviceCredentials` holds nothing for its service
 * (`credsFor` in tools/rest-queries.ts). Offering them anyway cost every
 * request their schemas (about 5,400 chars, measured 2026-12-24 on a
 * frontend-only build with nothing connected) and offered the model six
 * tools that could only fail. They are offered when their service is
 * connected, and only then.
 *
 * Deliberately NOT here: github_query, vercel_query and supabase_query, whose
 * credentials can come from other places (an MCP connection, an OAuth token),
 * and integrations_status, which is how the model learns what IS connected.
 * A tool missing from this list is offered as before — the list only removes.
 */

export const CREDENTIAL_ONLY_SERVICE_TOOLS: Readonly<Record<string, string>> = {
  shopify_query: "shopify",
  wordpress_query: "wordpress",
  twilio_query: "twilio",
  sendgrid_query: "sendgrid",
  mailchimp_query: "mailchimp",
  netlify_query: "netlify",
};

export function serviceConnected(
  creds: Record<string, Record<string, string> | undefined> | undefined,
  slug: string,
): boolean {
  const c = creds?.[slug];
  return c !== undefined && Object.keys(c).length > 0;
}

/** Drops the credential-only lookups whose service has no credential here. */
export function dropUnconnectedServiceTools<T extends { name: string }>(
  defs: readonly T[],
  creds: Record<string, Record<string, string> | undefined> | undefined,
): T[] {
  return defs.filter((d) => {
    const slug = CREDENTIAL_ONLY_SERVICE_TOOLS[d.name];
    return slug === undefined || serviceConnected(creds, slug);
  });
}
