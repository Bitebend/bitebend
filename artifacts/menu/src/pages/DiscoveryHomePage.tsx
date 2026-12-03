import { useLocation } from "wouter";
import { BitebendHeader } from "@/components/navigation/BitebendHeader";
import { CustomerLocationControl } from "@/components/location/CustomerLocationControl";
import { RestaurantDiscoverySection } from "@/components/discovery/RestaurantDiscoverySection";
import { Store, ShoppingBag, ArrowRight } from "lucide-react";

const C = {
  bg: "#faf9f6",
  card: "#ffffff",
  border: "#ede8e3",
  ink: "#1a0a00",
  muted: "#6b7280",
  orange: "#ea580c",
  orangeBg: "#fff7ed",
  mutedBg: "#f5f0eb",
} as const;

export default function DiscoveryHomePage() {
  const [, navigate] = useLocation();

  return (
    <div style={{ minHeight: "100dvh", backgroundColor: C.bg }}>
      <BitebendHeader showBack={false} showScanner={true} />

      <main
        style={{
          maxWidth: "680px",
          margin: "0 auto",
          padding: "20px 16px 56px",
          display: "flex",
          flexDirection: "column",
          gap: "20px",
        }}
      >
        <section style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
          <span
            style={{
              fontSize: "11px",
              fontWeight: 700,
              color: C.orange,
              textTransform: "uppercase",
              letterSpacing: "0.06em",
            }}
          >
            Bitebend Dining Discovery
          </span>
          <h1
            style={{
              margin: 0,
              fontSize: "24px",
              fontWeight: 800,
              letterSpacing: "-0.025em",
              color: C.ink,
              lineHeight: 1.2,
            }}
          >
            Discover Great Food Near You
          </h1>
          <p style={{ margin: 0, fontSize: "14px", color: C.muted, lineHeight: 1.5 }}>
            Browse eligible Bitebend partner restaurants nearby or scan a table QR code at any restaurant to order directly.
          </p>
        </section>

        <CustomerLocationControl />

        <RestaurantDiscoverySection />

        {/* Quick utilities: My Orders & Restaurant Code Lookup */}
        <section style={{ display: "flex", flexWrap: "wrap", gap: "10px" }}>
          <button
            type="button"
            onClick={() => navigate("/current-orders")}
            style={{
              flex: "1 1 200px",
              backgroundColor: C.card,
              border: `1px solid ${C.border}`,
              borderRadius: "16px",
              padding: "14px 16px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "10px",
              cursor: "pointer",
              textAlign: "left",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <ShoppingBag style={{ width: "18px", height: "18px", color: C.orange, flexShrink: 0 }} />
              <div>
                <div style={{ fontSize: "13px", fontWeight: 700, color: C.ink }}>My Orders</div>
                <div style={{ fontSize: "11px", color: C.muted }}>Current, recent &amp; order history</div>
              </div>
            </div>
            <ArrowRight style={{ width: "14px", height: "14px", color: C.muted }} />
          </button>

          <button
            type="button"
            onClick={() => navigate("/restaurant")}
            style={{
              flex: "1 1 200px",
              backgroundColor: C.card,
              border: `1px solid ${C.border}`,
              borderRadius: "16px",
              padding: "14px 16px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "10px",
              cursor: "pointer",
              textAlign: "left",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
              <Store style={{ width: "18px", height: "18px", color: C.orange, flexShrink: 0 }} />
              <div>
                <div style={{ fontSize: "13px", fontWeight: 700, color: C.ink }}>Have a Restaurant Code?</div>
                <div style={{ fontSize: "11px", color: C.muted }}>Open menu by slug or resume visit</div>
              </div>
            </div>
            <ArrowRight style={{ width: "14px", height: "14px", color: C.muted }} />
          </button>
        </section>
      </main>
    </div>
  );
}
