import { ChevronLeft, ChevronRight } from 'lucide-react';

type Props = {
  /** Used in test ids, e.g. "languages". */
  id: string;
  label: string;
  page: number;
  pageSize: number;
  onPageSize: (size: number) => void;
  onPrevious: () => void;
  onNext: () => void;
  previousDisabled: boolean;
  nextDisabled: boolean;
  disabled?: boolean;
};

/** The one pager every admin table uses: rows per page on the left, arrows and page number on the right. */
export function TablePager({ id, label, page, pageSize, onPageSize, onPrevious, onNext, previousDisabled, nextDisabled, disabled }: Props) {
  return (
    <nav className="aw-pager aw-pager--simple" aria-label={label}>
      <label className="aw-page-size">
        Rows per page
        <select value={pageSize} disabled={disabled} data-testid={`select-${id}-page-size`} onChange={(e) => onPageSize(Number(e.target.value))}>
          {[10, 20, 50, 100].map((size) => <option key={size} value={size}>{size}</option>)}
        </select>
      </label>
      <div className="aw-pager-arrows">
        <button type="button" className="aw-btn" disabled={previousDisabled} aria-label="Previous page" onClick={onPrevious} data-testid={`button-prev-${id}`}>
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
        <span className="aw-page-number" data-testid={`text-${id}-page`} aria-live="polite">
          <span className="visually-hidden">Page </span>{page}
        </span>
        <button type="button" className="aw-btn" disabled={nextDisabled} aria-label="Next page" onClick={onNext} data-testid={`button-next-${id}`}>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      </div>
    </nav>
  );
}
