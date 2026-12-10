/** Local checkpoints sometimes put thinking inline in content rather than in a reasoning field. Keep it out of
 * the answer, both in a one-shot reply and in a stream whose `<think>` tag arrives across several deltas. */
export function stripInlineThink(text: string): { text: string; reasoning?: string } {
  const closed = /^\s*<think>([\s\S]*?)<\/think>/.exec(text);
  if (closed) return { text: text.slice(closed[0].length).trimStart(), reasoning: closed[1] };
  const open = /^\s*<think>/.exec(text);
  return open ? { text: "", reasoning: text.slice(open[0].length) } : { text };
}

export function inlineThinkFilter(localModel: boolean): { visible(delta: string): string; flush(): string } {
  let open = false, pending = "";
  return {
    visible(delta) {
      if (!localModel) return delta;
      let out = "", s = pending + delta;
      pending = "";
      while (s.length) {
        if (open) {
          const end = s.indexOf("</think>");
          if (end < 0) { pending = s.slice(-Math.min(s.length, 7)); break; }
          s = s.slice(end + 8); open = false;
        } else {
          const start = s.indexOf("<think>");
          if (start === 0) { s = s.slice(7); open = true; }
          else if (start > 0) { out += s.slice(0, start); s = s.slice(start); }
          else { const keep = Math.min(s.length, 6); out += s.slice(0, s.length - keep); pending = s.slice(s.length - keep); break; }
        }
      }
      return out;
    },
    flush() { const held = !open && pending ? pending : ""; pending = ""; return held; },
  };
}
