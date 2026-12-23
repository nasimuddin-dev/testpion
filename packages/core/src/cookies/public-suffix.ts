/**
 * Whether a domain is one that many owners share (`co.uk`, `github.io`): a cookie for all of it would reach every site
 * under it, so a server may not set one (RFC 6265 §5.3, step 5). The full Public Suffix List has about 10,000 entries and
 * changes weekly; this is the part that matters to somebody testing APIs: the second levels countries sell names under,
 * and the hosts where anybody can put an application. A suffix that is not here behaves as before (the cookie is kept).
 */

/** Second levels under a country's domain: `co.uk`, `com.au`, `gov.in`. */
const SECOND_LEVEL = new Set(['ac', 'co', 'com', 'edu', 'gob', 'gouv', 'gov', 'go', 'govt', 'ltd', 'me', 'mil', 'ne', 'net', 'nhs', 'nom', 'or', 'org', 'plc', 'sch']);
/** Countries that sell names directly too: these second levels are somebody's own domain there, not shared ones. */
const DIRECT_ONLY = new Set(['de', 'eu', 'nl', 'ch', 'dk', 'fi', 'cz', 'ca', 'us', 'io', 'ai', 'me', 'tv', 'cc', 'co', 'be', 'lu', 'li', 'sk']);

/** Hosting domains whose subdomains belong to different customers. */
const SHARED_HOSTS = new Set([
  'amplifyapp.com',
  'appspot.com',
  'azurestaticapps.net',
  'azurewebsites.net',
  'blogspot.com',
  'cloudapp.azure.com',
  'cloudapp.net',
  'cloudfront.net',
  'deno.dev',
  'elasticbeanstalk.com',
  'firebaseapp.com',
  'fly.dev',
  'github.io',
  'gitlab.io',
  'glitch.me',
  'herokuapp.com',
  'loca.lt',
  'netlify.app',
  'ngrok-free.app',
  'ngrok-free.dev',
  'ngrok.app',
  'ngrok.dev',
  'ngrok.io',
  'onrender.com',
  'pages.dev',
  'repl.co',
  'replit.app',
  'run.app',
  's3.amazonaws.com',
  'surge.sh',
  'trycloudflare.com',
  'up.railway.app',
  'vercel.app',
  'web.app',
  'workers.dev',
]);

export function isPublicSuffix(domain: string): boolean {
  const d = domain.toLowerCase().replace(/^\.|\.$/g, '');
  if (SHARED_HOSTS.has(d)) return true;
  const labels = d.split('.');
  if (labels.length === 1) return true;
  return labels.length === 2 && /^[a-z]{2}$/.test(labels[1]!) && !DIRECT_ONLY.has(labels[1]!) && SECOND_LEVEL.has(labels[0]!);
}
