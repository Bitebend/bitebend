import { useEffect } from "react";
import { useLocation } from "wouter";
import {
  Menu,
  X,
  Compass,
  Clock,
  Receipt,
  History,
  QrCode,
  AlertTriangle,
  UtensilsCrossed,
} from "lucide-react";
import { useCustomerNavigation, useOptionalCustomerNavigation } from "@/context/CustomerNavigationContext";

const C = {
  orange: "#ea580c",
  orangeBg: "#fff7ed",
  orangeBorder: "#fed7aa",
  card: "#ffffff",
  bg: "#faf9f6",
  border: "#ede8e3",
  ink: "#1a0a00",
  muted: "#6b7280",
  mutedBg: "#f5f0eb",
  red: "#dc2626",
} as const;

interface SidebarMenuButtonProps {
  variant?: "light" | "tinted";
}

export function SidebarMenuButton({ variant = "light" }: SidebarMenuButtonProps) {
  const nav = useOptionalCustomerNavigation();
  if (!nav) return null;

  const isTinted = variant === "tinted";

  return (
    <button
      type="button"
      onClick={nav.openSidebar}
      aria-label="Open navigation menu"
      title="Open navigation menu"
      style={{
        width: "36px",
        height: "36px",
        borderRadius: "10px",
        border: isTinted ? "1px solid rgba(255,255,255,0.28)" : `1px solid ${C.border}`,
        backgroundColor: isTinted ? "rgba(255,255,255,0.16)" : C.mutedBg,
        color: isTinted ? "#ffffff" : C.ink,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        cursor: "pointer",
        flexShrink: 0,
      }}
    >
      <Menu style={{ width: "18px", height: "18px" }} />
    </button>
  );
}

interface NavItemConfig {
  label: string;
  description: string;
  path: string;
  icon: typeof Compass;
}

const NAV_ITEMS: NavItemConfig[] = [
  {
    label: "Discover Restaurants",
    description: "Find nearby Bitebend dining venues",
    path: "/",
    icon: Compass,
  },
  {
    label: "Current Orders",
    description: "Active orders & unpaid bills",
    path: "/current-orders",
    icon: Clock,
  },
  {
    label: "Recent Orders",
    description: "Latest 10 completed orders",
    path: "/recent-orders",
    icon: Receipt,
  },
  {
    label: "Order History",
    description: "Full archive of past orders",
    path: "/order-history",
    icon: History,
  },
  {
    label: "Scan QR",
    description: "Scan a table or counter QR code",
    path: "/scanner",
    icon: QrCode,
  },
];

function isPathActive(currentLocation: string, targetPath: string): boolean {
  const cleanCurrent = currentLocation.split("?")[0].replace(/\/+$/, "") || "/";
  const cleanTarget = targetPath.replace(/\/+$/, "") || "/";
  return cleanCurrent === cleanTarget;
}

export function CustomerSidebar() {
  const [location] = useLocation();
  const {
    isSidebarOpen,
    closeSidebar,
    pendingConfirm,
    requestNavigate,
    confirmDiscardNavigation,
    cancelDiscardNavigation,
  } = useCustomerNavigation();

  useEffect(() => {
    if (!isSidebarOpen && !pendingConfirm) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (pendingConfirm) {
          cancelDiscardNavigation();
        } else if (isSidebarOpen) {
          closeSidebar();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isSidebarOpen, pendingConfirm, closeSidebar, cancelDiscardNavigation]);

  return (
    <>
      {isSidebarOpen && (
        <div
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            zIndex: 60,
            display: "flex",
          }}
        >
          {/* Backdrop */}
          <div
            onClick={closeSidebar}
            aria-hidden="true"
            style={{
              position: "fixed",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              backgroundColor: "rgba(0, 0, 0, 0.45)",
            }}
          />

          {/* Drawer */}
          <aside
            role="navigation"
            aria-label="Customer Navigation Drawer"
            style={{
              position: "relative",
              zIndex: 61,
              width: "288px",
              maxWidth: "85vw",
              height: "100%",
              backgroundColor: C.card,
              borderRight: `1px solid ${C.border}`,
              boxShadow: "0 16px 40px rgba(0, 0, 0, 0.18)",
              display: "flex",
              flexDirection: "column",
              paddingTop: "env(safe-area-inset-top, 0px)",
              paddingBottom: "env(safe-area-inset-bottom, 16px)",
            }}
          >
            {/* Brand Header */}
            <div
              style={{
                padding: "16px",
                borderBottom: `1px solid ${C.border}`,
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "12px",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                <div
                  style={{
                    width: "32px",
                    height: "32px",
                    borderRadius: "10px",
                    backgroundColor: C.orange,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <UtensilsCrossed style={{ width: "17px", height: "17px", color: "#ffffff" }} />
                </div>
                <div>
                  <div style={{ fontSize: "16px", fontWeight: 800, color: C.ink, lineHeight: 1.15 }}>
                    Bitebend
                  </div>
                  <div style={{ fontSize: "11px", fontWeight: 600, color: C.muted }}>
                    Menu &amp; Orders
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={closeSidebar}
                aria-label="Close navigation menu"
                style={{
                  width: "32px",
                  height: "32px",
                  borderRadius: "10px",
                  backgroundColor: C.mutedBg,
                  border: "none",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  cursor: "pointer",
                  color: C.muted,
                }}
              >
                <X style={{ width: "16px", height: "16px" }} />
              </button>
            </div>

            {/* Navigation Links */}
            <nav style={{ flex: 1, overflowY: "auto", padding: "12px", display: "flex", flexDirection: "column", gap: "6px" }}>
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = isPathActive(location, item.path);
                return (
                  <button
                    key={item.path}
                    type="button"
                    onClick={() => requestNavigate(item.path)}
                    aria-current={active ? "page" : undefined}
                    style={{
                      width: "100%",
                      padding: "12px",
                      borderRadius: "14px",
                      border: `1px solid ${active ? C.orangeBorder : "transparent"}`,
                      backgroundColor: active ? C.orangeBg : "transparent",
                      display: "flex",
                      alignItems: "center",
                      gap: "12px",
                      textAlign: "left",
                      cursor: "pointer",
                    }}
                  >
                    <div
                      style={{
                        width: "36px",
                        height: "36px",
                        borderRadius: "10px",
                        backgroundColor: active ? C.orange : C.mutedBg,
                        color: active ? "#ffffff" : C.muted,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                      }}
                    >
                      <Icon style={{ width: "18px", height: "18px" }} />
                    </div>
                    <div style={{ minWidth: 0 }}>
                      <div
                        style={{
                          fontSize: "14px",
                          fontWeight: 700,
                          color: active ? C.orange : C.ink,
                          lineHeight: 1.25,
                        }}
                      >
                        {item.label}
                      </div>
                      <div style={{ fontSize: "11px", color: C.muted, marginTop: "2px" }}>
                        {item.description}
                      </div>
                    </div>
                  </button>
                );
              })}
            </nav>

            <div
              style={{
                padding: "12px 16px",
                borderTop: `1px solid ${C.border}`,
                fontSize: "11px",
                color: C.muted,
              }}
            >
              menu.bitebend.in
            </div>
          </aside>
        </div>
      )}

      {/* Non-empty cart discard confirmation modal (Decision 6) */}
      {pendingConfirm && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="cart-discard-dialog-title"
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            zIndex: 80,
            backgroundColor: "rgba(0, 0, 0, 0.55)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "16px",
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) cancelDiscardNavigation();
          }}
        >
          <div
            style={{
              backgroundColor: C.card,
              borderRadius: "20px",
              border: `1px solid ${C.border}`,
              maxWidth: "380px",
              width: "100%",
              padding: "20px",
              boxShadow: "0 20px 44px rgba(0, 0, 0, 0.25)",
              display: "flex",
              flexDirection: "column",
              gap: "14px",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <div
                style={{
                  width: "38px",
                  height: "38px",
                  borderRadius: "12px",
                  backgroundColor: C.orangeBg,
                  border: `1px solid ${C.orangeBorder}`,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                <AlertTriangle style={{ width: "20px", height: "20px", color: C.orange }} />
              </div>
              <h2
                id="cart-discard-dialog-title"
                style={{ margin: 0, fontSize: "16px", fontWeight: 700, color: C.ink }}
              >
                Discard current cart?
              </h2>
            </div>

            <p style={{ margin: 0, fontSize: "13px", color: C.muted, lineHeight: 1.5 }}>
              You have {pendingConfirm.itemCount}{" "}
              {pendingConfirm.itemCount === 1 ? "item" : "items"} in your cart
              {pendingConfirm.restaurantName ? ` at ${pendingConfirm.restaurantName}` : ""}.
              Leaving this page will discard your current cart.
            </p>

            <div style={{ display: "flex", gap: "10px", marginTop: "4px" }}>
              <button
                type="button"
                onClick={cancelDiscardNavigation}
                style={{
                  flex: 1,
                  height: "42px",
                  borderRadius: "12px",
                  border: `1px solid ${C.border}`,
                  backgroundColor: C.mutedBg,
                  color: C.ink,
                  fontSize: "13px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Stay on Menu
              </button>
              <button
                type="button"
                onClick={confirmDiscardNavigation}
                style={{
                  flex: 1,
                  height: "42px",
                  borderRadius: "12px",
                  border: "none",
                  backgroundColor: C.red,
                  color: "#ffffff",
                  fontSize: "13px",
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                Discard &amp; Leave
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
