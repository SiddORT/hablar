/** A "Created details" or "Updated details" cell: who, then when. */
export function AuditCell({ by, at, when }: { by: string | null; at: string | null; when: (value: string) => string }) {
  if (!by && !at) return <td className="aw-audit">—</td>;
  return (
    <td className="aw-audit">
      {by || '—'}
      <span className="aw-sub">{at ? when(at) : '—'}</span>
    </td>
  );
}
