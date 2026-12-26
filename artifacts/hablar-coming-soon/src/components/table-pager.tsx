import { ChevronLeft, ChevronRight } from 'lucide-react';
import { ThemedSelect } from '@/components/themed-select';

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

const PAGE_SIZES = [10, 20, 50, 100].map((size) => ({ value: String(size), label: String(size) }));

/** The one pager every admin table uses: rows per page on the left, arrows and page number on the right. */
export function TablePager({ id, label, page, pageSize, onPageSize, onPrevious, onNext, previousDisabled, nextDisabled, disabled }: Props) {
  return (
    <nav className="aw-pager aw-pager--simple" aria-label={label}>
      <div className="aw-page-size">
        <label htmlFor={`${id}-page-size`}>Rows per page</label>
        <ThemedSelect id={`${id}-page-size`} value={String(pageSize)} disabled={disabled} data-testid={`select-${id}-page-size`}
          options={PAGE_SIZES} onChange={(size) => onPageSize(Number(size))} />
      </div>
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
