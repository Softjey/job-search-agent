/** The posting's URL with one more path segment; its query (source, referral) is kept. */
export function withPath(posting: URL, segment: string): URL {
  const url = new URL(posting);
  url.pathname = `${url.pathname.replace(/\/$/, '')}/${segment}`;
  return url;
}
