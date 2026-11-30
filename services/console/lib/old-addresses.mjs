// Where each address the console used before the Settings page went now lives. Old addresses forward for good,
// keeping any ?query. Written as plain data so next.config.mjs and the tests read the same list.
// "base" is a page; every address below it moves with it, so /agents/x/edit lands on /settings/personality/x/edit.
export const MOVED_PAGES = [
  ["/permission-checks", "/activity/permission-checks"],
  ["/alerts", "/activity/alerts"],
  ["/your-accounts", "/settings/your-accounts"],
  ["/your-membership", "/settings/account"],
  ["/agents", "/settings/personality"],
  ["/writing-style", "/settings/writing-style"],
  ["/saved-preferences", "/settings/memory"],
  ["/deadlines", "/settings/deadlines"],
  ["/meetings", "/settings/meetings"],
  ["/integrations", "/settings/connections"],
  ["/outside-tools", "/settings/connections/outside-tools"],
  ["/general", "/settings/general"],
  ["/members", "/settings/members"],
  ["/quiet-hours-and-delivery", "/settings/quiet-hours-and-delivery"],
  ["/alert-routing", "/settings/alert-routing"],
  ["/backups", "/settings/backups"],
];

/** Two older forwards, from before the outside-tool screens were merged. They now lead straight to the new pages. */
export const OLDER_FORWARDS = [
  ["/integrations/connect-outside-tool", "/settings/connections/outside-tools/new"],
  ["/agents/:name/outside-tools", "/settings/connections/outside-tools"],
];

/** The list next.config.mjs hands to Next. The older forwards come first: they are more specific. */
export function redirects() {
  return [
    ...OLDER_FORWARDS.map(([source, destination]) => ({ source, destination, permanent: true })),
    ...MOVED_PAGES.flatMap(([from, to]) => [
      { source: from, destination: to, permanent: true },
      { source: `${from}/:path*`, destination: `${to}/:path*`, permanent: true },
    ]),
  ];
}
