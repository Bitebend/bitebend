import React, { createContext, useContext, useState, useCallback, useMemo } from "react";
import { useLocation } from "wouter";

import type { SegmentedOrdersResponse } from "@/pages/OrderHistoryPage";

export interface CartGuardState {
  itemCount: number;
  restaurantName?: string;
}

export interface PendingNavigationConfirm {
  target: string;
  itemCount: number;
  restaurantName?: string;
}

export interface OrderLookupCache {
  phone: string;
  historyPage: number;
  segmented: SegmentedOrdersResponse;
}

export interface CustomerNavigationContextType {
  isSidebarOpen: boolean;
  openSidebar: () => void;
  closeSidebar: () => void;
  cartGuard: CartGuardState | null;
  setCartGuard: (guard: CartGuardState | null) => void;
  pendingConfirm: PendingNavigationConfirm | null;
  requestNavigate: (target: string) => void;
  confirmDiscardNavigation: () => void;
  cancelDiscardNavigation: () => void;
  orderLookupPhone: string | null;
  setOrderLookupPhone: (phone: string | null) => void;
  orderLookupCache: OrderLookupCache | null;
  setOrderLookupCache: (cache: OrderLookupCache | null) => void;
}

const CustomerNavigationContext = createContext<CustomerNavigationContextType | null>(null);

function normalizePathname(pathWithQuery: string): string {
  const qIdx = pathWithQuery.indexOf("?");
  const raw = qIdx === -1 ? pathWithQuery : pathWithQuery.slice(0, qIdx);
  if (raw.length > 1 && raw.endsWith("/")) {
    return raw.slice(0, -1);
  }
  return raw || "/";
}

export const CustomerNavigationProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const [location, setLocation] = useLocation();
  const [isSidebarOpen, setIsSidebarOpen] = useState(false);
  const [cartGuard, setCartGuardState] = useState<CartGuardState | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<PendingNavigationConfirm | null>(null);
  const [orderLookupPhone, setOrderLookupPhone] = useState<string | null>(null);
  const [orderLookupCache, setOrderLookupCache] = useState<OrderLookupCache | null>(null);

  const openSidebar = useCallback(() => {
    setIsSidebarOpen(true);
  }, []);

  const closeSidebar = useCallback(() => {
    setIsSidebarOpen(false);
  }, []);

  const setCartGuard = useCallback((guard: CartGuardState | null) => {
    setCartGuardState((prev) => {
      if (
        prev?.itemCount === guard?.itemCount &&
        prev?.restaurantName === guard?.restaurantName
      ) {
        return prev;
      }
      return guard;
    });
  }, []);

  const requestNavigate = useCallback(
    (target: string) => {
      const currentPath = normalizePathname(location);
      const targetPath = normalizePathname(target);

      if (targetPath === currentPath) {
        setIsSidebarOpen(false);
        return;
      }

      if (cartGuard && cartGuard.itemCount > 0) {
        setIsSidebarOpen(false);
        setPendingConfirm({
          target,
          itemCount: cartGuard.itemCount,
          restaurantName: cartGuard.restaurantName,
        });
        return;
      }

      setIsSidebarOpen(false);
      setLocation(target);
    },
    [location, cartGuard, setLocation],
  );

  const confirmDiscardNavigation = useCallback(() => {
    if (!pendingConfirm) return;
    const target = pendingConfirm.target;
    setPendingConfirm(null);
    setCartGuardState(null);
    setLocation(target);
  }, [pendingConfirm, setLocation]);

  const cancelDiscardNavigation = useCallback(() => {
    setPendingConfirm(null);
  }, []);

  const value = useMemo(
    () => ({
      isSidebarOpen,
      openSidebar,
      closeSidebar,
      cartGuard,
      setCartGuard,
      pendingConfirm,
      requestNavigate,
      confirmDiscardNavigation,
      cancelDiscardNavigation,
      orderLookupPhone,
      setOrderLookupPhone,
      orderLookupCache,
      setOrderLookupCache,
    }),
    [
      isSidebarOpen,
      openSidebar,
      closeSidebar,
      cartGuard,
      setCartGuard,
      pendingConfirm,
      requestNavigate,
      confirmDiscardNavigation,
      cancelDiscardNavigation,
      orderLookupPhone,
      orderLookupCache,
    ],
  );

  return (
    <CustomerNavigationContext.Provider value={value}>
      {children}
    </CustomerNavigationContext.Provider>
  );
};

export function useCustomerNavigation(): CustomerNavigationContextType {
  const ctx = useContext(CustomerNavigationContext);
  if (!ctx) {
    throw new Error("useCustomerNavigation must be used within a CustomerNavigationProvider");
  }
  return ctx;
}

export function useOptionalCustomerNavigation(): CustomerNavigationContextType | null {
  return useContext(CustomerNavigationContext);
}
