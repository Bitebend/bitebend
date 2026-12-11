import { Switch, Route, Router as WouterRouter, useLocation } from "wouter";
import { Toaster } from "@/components/ui/toaster";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { LocationProvider } from "@/context/LocationContext";
import { CustomerNavigationProvider } from "@/context/CustomerNavigationContext";
import { CustomerSidebar } from "@/components/navigation/CustomerSidebar";

import MenuPage from "@/pages/MenuPage";
import OrderHistoryPage from "@/pages/OrderHistoryPage";
import DiscoveryHomePage from "@/pages/DiscoveryHomePage";
import HomePage from "@/pages/HomePage";
import ScannerPage from "@/pages/ScannerPage";
import NotFound from "@/pages/not-found";

/* ─────────────────────────────────────────────────────────────
   Route Logger
───────────────────────────────────────────────────────────── */

function LocationLogger() {
  const [location] = useLocation();

  if (import.meta.env.DEV) {
    console.log("[route]", location);
  }

  return null;
}

/* ─────────────────────────────────────────────────────────────
   Route Wrapper Components
───────────────────────────────────────────────────────────── */

function CurrentOrdersRoute() {
  return <OrderHistoryPage routeSection="current" />;
}

function RecentOrdersRoute() {
  return <OrderHistoryPage routeSection="recent" />;
}

function FullOrderHistoryRoute() {
  return <OrderHistoryPage routeSection="history" />;
}

function MyOrdersRoute() {
  return <OrderHistoryPage />;
}

/* ─────────────────────────────────────────────────────────────
   Router
───────────────────────────────────────────────────────────── */

export function Router() {
  return (
    <LocationProvider>
      <CustomerNavigationProvider>
        <LocationLogger />
        <CustomerSidebar />

        <Switch>
          {/* Reserved static routes — must precede parameterized /:restaurantId routes */}
          <Route path="/current-orders/" component={CurrentOrdersRoute} />
          <Route path="/current-orders" component={CurrentOrdersRoute} />

          <Route path="/recent-orders/" component={RecentOrdersRoute} />
          <Route path="/recent-orders" component={RecentOrdersRoute} />

          <Route path="/order-history/" component={FullOrderHistoryRoute} />
          <Route path="/order-history" component={FullOrderHistoryRoute} />

          <Route path="/my-orders/" component={MyOrdersRoute} />
          <Route path="/my-orders" component={MyOrdersRoute} />

          <Route path="/scanner/" component={ScannerPage} />
          <Route path="/scanner" component={ScannerPage} />

          <Route path="/restaurant/" component={HomePage} />
          <Route path="/restaurant" component={HomePage} />

          <Route path="/hotel/" component={MenuPage} />
          <Route path="/hotel" component={MenuPage} />

          <Route path="/menu/" component={MenuPage} />
          <Route path="/menu" component={MenuPage} />

          {/* Restaurant Discovery Home at menu.bitebend.in/ */}
          <Route path="/" component={DiscoveryHomePage} />

          {/* Canonical Option B Hotel QR routes */}
          <Route path="/hotel/:restaurantId/table/:tableId/" component={MenuPage} />
          <Route path="/hotel/:restaurantId/table/:tableId" component={MenuPage} />

          <Route path="/hotel/:restaurantId/" component={MenuPage} />
          <Route path="/hotel/:restaurantId" component={MenuPage} />

          {/* Local dev / unified-domain compatibility routes for /menu/hotel/* */}
          <Route path="/menu/hotel/:restaurantId/table/:tableId/" component={MenuPage} />
          <Route path="/menu/hotel/:restaurantId/table/:tableId" component={MenuPage} />

          <Route path="/menu/hotel/:restaurantId/" component={MenuPage} />
          <Route path="/menu/hotel/:restaurantId" component={MenuPage} />

          {/* QR Menu routes — bypass Discovery Home directly into restaurant flow */}
          <Route path="/menu/:restaurantId/table/:tableId/" component={MenuPage} />
          <Route path="/menu/:restaurantId/table/:tableId" component={MenuPage} />

          <Route path="/menu/:restaurantId/" component={MenuPage} />
          <Route path="/menu/:restaurantId" component={MenuPage} />

          {/* Legacy QR routes kept for backward compatibility */}
          <Route path="/:restaurantId/table/:tableId/" component={MenuPage} />
          <Route path="/:restaurantId/table/:tableId" component={MenuPage} />

          <Route path="/:restaurantId/" component={MenuPage} />
          <Route path="/:restaurantId" component={MenuPage} />

          {/* Fallback */}
          <Route component={NotFound} />
        </Switch>
      </CustomerNavigationProvider>
    </LocationProvider>
  );
}

/* ─────────────────────────────────────────────────────────────
   App Root
───────────────────────────────────────────────────────────── */

function App() {
  return (
    <ErrorBoundary>
      <WouterRouter base="/">
        <Router />
      </WouterRouter>

      <Toaster />
    </ErrorBoundary>
  );
}

export default App;
