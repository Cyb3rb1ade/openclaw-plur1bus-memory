/** Parse a JSON reply which is fenced, so that a chat client shows stored text unchanged. */
export function fencedJson(text) {
  const body = /^(`{3,})\n([\s\S]*)\n\1$/.exec(text)?.[2];
  if (body === undefined) throw new Error(`not a fenced reply: ${text}`);
  return JSON.parse(body);
}
