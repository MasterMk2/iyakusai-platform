import { useState } from 'react';
import type { BooksMe } from '../../../../shared/books';
import { DepositsPane } from '../DepositsPane';

// 入金から記帳、切り替えのあと (版 '2', P1-6): the same pane as before the switch, on the single-entry book's routes.

export function DepositsLedgerSection({ me, onChanged }: { me: BooksMe; onChanged: () => void }) {
  const [notice, setNotice] = useState<string | null>(null);
  return (
    <section className="books-section" data-testid="deposits-ledger">
      {notice && (
        <p className="status" role="status">
          {notice}
        </p>
      )}
      <DepositsPane
        canEdit={me.canEdit}
        base="/api/books/ledger/deposits"
        ledger
        onBooked={(text) => {
          setNotice(text);
          onChanged();
        }}
      />
    </section>
  );
}
