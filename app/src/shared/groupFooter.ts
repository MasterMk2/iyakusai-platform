// The note Google Groups adds under every message it passes on (2026-12-03): "--" and then "このメールは Google グループの
// グループ「…」の登録者に送られています。" (or "…に登録しているユーザーに…", or English), how to leave the group and the
// link to the discussion, sometimes wrapped over several lines, and inside earlier quoted mail with "> " or ">> ".
// It says nothing to the person answered, so a reply does not quote it and the Bot is not given it.

// Quote marks may be full-width or spaced out ("> ＞       --"); [\s\S]: a line may hold U+2028 and the like, which
// "." does not match (real mail has them).
const QUOTE = /^(?:[>＞]\s*)*([\s\S]*)$/;
const FOOTER_START = /^(このメールは Google グループのグループ|You received this message because you are subscribed to the Google Groups)/;
/**
 * The lines of the note, wrapped or not: its sentences, its links to groups.google.com and its +unsubscribe address.
 * A line that is none of these ends it (and is kept).
 */
const FOOTER_LINE = /^(このメールは Google グループ|このグループから退会|このディスカッションを表示|その他のオプション|にメールを送信|にアクセスして|<?https?:\/\/groups\.google\.com\/|You received this message|To unsubscribe|To view this discussion|To post to this group|For more options|Visit this group|"[^"]*" group\.|[^\s@]+\+unsubscribe@[^\s@]+\.?$)/;
/** The note is at most this many lines after its "--" (the longest seen is 7, with wrapped lines). */
const MAX_LINES = 9;

/** A line without its quote marks and the spaces around it. */
const content = (line: string) => (QUOTE.exec(line)?.[1] ?? line).trim();

/**
 * The text without the Google Groups notes: each "--" line followed by the note's first sentence, with the lines of the
 * note after it (at most MAX_LINES). The quote depth is not compared: clients that wrap deep quotes leave the note's
 * lines at other depths. A sender's own "-- " signature is kept, and so is any line that is not part of the note.
 * Blank lines left at the end are dropped; line breaks come back as "\n". Measured on the committee's 2,789 messages with
 * the note (2026-01〜11): it went from 2,779; every line removed was one of the note's (the "--", its sentences, the
 * wrapped rest, its groups.google.com links) or a blank one at the end. The 10 left have the note without its "--".
 */
export function withoutGroupFooter(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const kept: string[] = [];
  let removed = false;
  for (let i = 0; i < lines.length; i++) {
    if (content(lines[i]!) === '--' && i + 1 < lines.length && FOOTER_START.test(content(lines[i + 1]!))) {
      let j = i + 1;
      while (j < lines.length && j - i <= MAX_LINES && FOOTER_LINE.test(content(lines[j]!))) j++;
      removed = true;
      i = j - 1;
      continue;
    }
    kept.push(lines[i]!);
  }
  if (!removed) return lines.join('\n');
  // The quoted empty lines (">") and blank lines the note leaves at the end.
  while (kept.length > 0 && content(kept[kept.length - 1]!) === '') kept.pop();
  return kept.join('\n');
}
