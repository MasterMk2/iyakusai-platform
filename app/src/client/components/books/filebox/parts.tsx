import { yen } from '../../../../shared/books';
import type { FileboxItemView } from '../../../../shared/books-filebox';

// The pictures and the one line of a file of 証憑, shared by its screen (FileboxSection) and the entry forms that pick a
// file from it (FileboxPick, 2026-12-05). Moved here from FileboxSection unchanged.

export const fileUrl = (item: FileboxItemView) => `/api/books/receipts/${encodeURIComponent(item.file.id)}`;
export const isPdf = (item: FileboxItemView) => item.file.type === 'application/pdf';

/**
 * What a card shows: the file's own fields, and where one is empty on an attached file, the journal's or transaction's
 * (a file put in by the import API often has no memo; its 摘要 is on the journal).
 */
export function shownOf(item: FileboxItemView): { date: string | null; amountYen: number | null; partner: string; memo: string } {
  const on = item.attached;
  return {
    date: item.docDate ?? on?.date ?? null,
    amountYen: item.amountYen ?? on?.amountYen ?? null,
    partner: item.partner || on?.counterparty || '',
    memo: item.memo || on?.memo || '',
  };
}

/** One line of what is known about a file ("未入力" when nothing is). */
export function summaryOf(item: FileboxItemView): string {
  const s = shownOf(item);
  const parts = [s.date, s.amountYen !== null ? yen(s.amountYen) : null, s.partner || null].filter(Boolean);
  return parts.length > 0 ? parts.join('・') : '日付・金額は未入力';
}

export function Thumb({ item, large = false, drawn }: { item: FileboxItemView; large?: boolean; drawn?: string }) {
  if (isPdf(item)) {
    // The list: the first page when there is a picture of it (drawn just now on this screen, or kept), marked PDF.
    const picture = large ? null : (drawn ?? item.thumbUrl);
    if (picture) {
      return (
        <>
          <img src={picture} alt="" loading="lazy" />
          <span className="filebox-pdf-tag">PDF</span>
        </>
      );
    }
    return (
      <span className={`filebox-pdf ${large ? 'large' : ''}`} aria-hidden={!large}>
        <span className="filebox-pdf-mark">PDF</span>
        <span className="filebox-pdf-name">{item.file.name}</span>
      </span>
    );
  }
  return <img src={large ? fileUrl(item) : (item.thumbUrl ?? fileUrl(item))} alt={large ? `${item.file.name}（証憑の写真）` : ''} loading="lazy" />;
}
