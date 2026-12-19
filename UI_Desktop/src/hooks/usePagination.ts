/** usePagination.ts - Pagination hook */

import { useState, useMemo, useEffect } from 'react';

export interface PaginationOptions {
  pageSize?: number;
  initialPage?: number;
}

export function usePagination<T>(items: T[], options: PaginationOptions = {}) {
  const { pageSize = 20, initialPage = 1 } = options;
  const [currentPage, setCurrentPage] = useState(initialPage);

  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const safePage = Math.max(1, Math.min(currentPage, totalPages));

  useEffect(() => {
    if (currentPage > totalPages) {
      setCurrentPage(totalPages);
    } else if (currentPage < 1) {
      setCurrentPage(1);
    }
  }, [currentPage, totalPages]);

  const startIndex = (safePage - 1) * pageSize;
  const endIndex = startIndex + pageSize;

  const paginatedItems = useMemo(() => {
    return items.slice(startIndex, endIndex);
  }, [items, startIndex, endIndex]);

  const goToPage = (page: number) => {
    const validPage = Math.max(1, Math.min(page, totalPages));
    setCurrentPage(validPage);
  };

  const nextPage = () => {
    if (safePage < totalPages) {
      setCurrentPage(prev => Math.min(prev + 1, totalPages));
    }
  };

  const prevPage = () => {
    if (safePage > 1) {
      setCurrentPage(prev => Math.max(prev - 1, 1));
    }
  };

  return {
    currentPage: safePage,
    totalPages,
    pageSize,
    paginatedItems,
    totalItems: items.length,
    goToPage,
    nextPage,
    prevPage,
    hasNextPage: safePage < totalPages,
    hasPrevPage: safePage > 1,
  };
}

