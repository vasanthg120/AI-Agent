import { FiChevronLeft, FiChevronRight } from 'react-icons/fi';
import { Button } from '@/components/ui';
import styles from './Pagination.module.css';

export interface PaginationProps {
  page: number;
  pageSize: number;
  total: number;
  itemLabel?: string;
  onPageChange: (page: number) => void;
  // Also offer "Page [n] of N", to go straight to any page.
  jump?: boolean;
}

// The one prev/next + range summary every *ListXResult (deals, quotes,
// products, ...) backend shape already returns — so this never needs to
// know anything beyond {page, pageSize, total}.
export function Pagination({ page, pageSize, total, itemLabel = 'items', onPageChange, jump = false }: PaginationProps) {
  if (total <= pageSize) return null;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className={jump ? `${styles.pagination} ${styles.spread}` : styles.pagination}>
      <span className={styles.range}>
        {(page - 1) * pageSize + 1}–{Math.min(page * pageSize, total)} of {total.toLocaleString()} {itemLabel}
      </span>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        leftIcon={<FiChevronLeft />}
        disabled={page <= 1}
        onClick={() => onPageChange(page - 1)}
      >
        Previous
      </Button>
      {jump && (
        <label className={styles.jump}>
          Page
          <select value={page} aria-label="Go to page" onChange={(e) => onPageChange(Number(e.target.value))}>
            {Array.from({ length: pages }, (_, i) => (
              <option key={i + 1} value={i + 1}>
                {i + 1}
              </option>
            ))}
          </select>
          of {pages.toLocaleString()}
        </label>
      )}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        rightIcon={<FiChevronRight />}
        disabled={page >= pages}
        onClick={() => onPageChange(page + 1)}
      >
        Next
      </Button>
    </div>
  );
}
