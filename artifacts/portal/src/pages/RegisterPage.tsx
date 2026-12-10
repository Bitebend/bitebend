import { useState, useEffect, useMemo } from "react";
import { STATE_NAMES, getDistricts } from "@/data/india-states-districts";
import { Link, useLocation } from "wouter";
import { apiFetch, setAuthToken } from "@/lib/api";
import { useAuth } from "@/contexts/AuthContext";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { SubscriptionPlan } from "@/lib/types";
import {
  Loader2, CheckCircle2, QrCode, Smartphone, BarChart3,
  ArrowRight, ArrowLeft, Users, IndianRupee, Zap, Crown, Star, Check,
  Copy, ExternalLink, AlertCircle, CreditCard, Landmark,
} from "lucide-react";
import logo from "@/assets/logo.png";
import { cn } from "@/lib/utils";
import { RestaurantLocationSection } from "@/components/location/RestaurantLocationSection";

declare global {
  interface Window {
    Razorpay: new (opts: Record<string, unknown>) => { open(): void };
  }
}

const CUISINE_TYPES = [
  { value: "north_indian", label: "North Indian" },
  { value: "south_indian", label: "South Indian" },
  { value: "chinese", label: "Chinese" },
  { value: "continental", label: "Continental" },
  { value: "italian", label: "Italian" },
  { value: "mughlai", label: "Mughlai" },
  { value: "seafood", label: "Seafood" },
  { value: "street_food", label: "Street Food" },
  { value: "multi_cuisine", label: "Multi Cuisine" },
  { value: "other", label: "Other" },
];

const PLAN_ICONS = [Zap, Star, Crown, IndianRupee];
const PLAN_COLORS = [
  "border-slate-200 hover:border-orange-300",
  "border-blue-200 hover:border-blue-400",
  "border-purple-200 hover:border-purple-400",
  "border-amber-200 hover:border-amber-400",
];
const PLAN_SELECTED_COLORS = [
  "border-orange-500 bg-orange-50",
  "border-blue-500 bg-blue-50",
  "border-purple-500 bg-purple-50",
  "border-amber-500 bg-amber-50",
];

type Step = 1 | 2 | 3;
// Sub-state within step 2
type PaymentView = "select-plan" | "upi-instructions" | "razorpay-loading";

// Demo UPI details — replace with real business UPI in production
const UPI_ID = "bitebend@upi";
const BANK_NAME = "HDFC Bank";
const ACCOUNT_NAME = "Bitebend Technologies Pvt Ltd";
const IFSC = "HDFC0001234";
const ACCOUNT_NO = "50200012345678";

export default function RegisterPage() {
  const { refresh } = useAuth();
  const [, navigate] = useLocation();
  const [step, setStep] = useState<Step>(1);
  const [paymentView, setPaymentView] = useState<PaymentView>("select-plan");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [plans, setPlans] = useState<SubscriptionPlan[]>([]);
  const [selectedPlan, setSelectedPlan] = useState<SubscriptionPlan | null>(null);
  const [paymentDone, setPaymentDone] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<"razorpay" | "upi">("razorpay");
  const [copied, setCopied] = useState<string | null>(null);
  const [step1Submitted, setStep1Submitted] = useState(false);
  const [termsAccepted, setTermsAccepted] = useState(false);

  const [razorpayMeta, setRazorpayMeta] = useState<{
    razorpayPaymentId: string;
    razorpayOrderId: string;
    razorpaySignature: string;
  } | null>(null);

  // Partner Referral Code handling
  const [partnerCode, setPartnerCode] = useState("");
  const [partnerInfo, setPartnerInfo] = useState<{ name: string; referralCode: string } | null>(null);
  const [validatingPartner, setValidatingPartner] = useState(false);

  // QR Display Stands
  const [standQuantity, setStandQuantity] = useState<number>(0);
  const [standPrice, setStandPrice] = useState<number>(30);

  const [form, setForm] = useState({
    name: "",
    email: "",
    password: "",
    restaurantName: "",
    restaurantPhone: "",
    restaurantAddress: "",
    restaurantLocality: "",
    restaurantCity: "",
    restaurantState: "",
    restaurantDistrict: "",
    latitude: null as number | null,
    longitude: null as number | null,
    cuisineType: "multi_cuisine",
    businessType: "restaurant" as "restaurant" | "hotel",
  });

  const districts = useMemo(() => getDistricts(form.restaurantState), [form.restaurantState]);

  const handleStateChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    setForm((f) => ({ ...f, restaurantState: e.target.value, restaurantDistrict: "" }));
  };

  // Check URL params for referral code
  useEffect(() => {
    try {
      const urlParams = new URLSearchParams(window.location.search);
      const code = urlParams.get("ref") || urlParams.get("partnerCode") || urlParams.get("partner") || urlParams.get("code") || "";
      if (code) {
        setPartnerCode(code.trim().toUpperCase());
        validateCode(code.trim().toUpperCase());
      }
    } catch {}
  }, []);

  const validateCode = async (code: string) => {
    if (!code) {
      setPartnerInfo(null);
      return;
    }
    setValidatingPartner(true);
    try {
      const res = await apiFetch<{ valid: boolean; partner?: { name: string; referralCode: string } }>(
        `/partners/validate-code/${encodeURIComponent(code)}`
      );
      if (res.valid && res.partner) {
        setPartnerInfo(res.partner);
      } else {
        setPartnerInfo(null);
      }
    } catch {
      setPartnerInfo(null);
    } finally {
      setValidatingPartner(false);
    }
  };

  useEffect(() => {
    apiFetch<SubscriptionPlan[]>("/subscription/plans").then(setPlans).catch(() => {});
    apiFetch<{ qrStandPrice?: number }>("/subscription/payment-config")
      .then((cfg) => {
        if (cfg.qrStandPrice) setStandPrice(cfg.qrStandPrice);
      })
      .catch(() => {});
  }, []);

  const set = (field: string) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setForm((f) => ({ ...f, [field]: e.target.value }));

  const step1Valid =
    form.name && form.email && form.password.length >= 6 &&
    form.restaurantName && form.restaurantPhone && form.restaurantAddress &&
    form.restaurantCity && form.restaurantState && form.restaurantDistrict;

  const copyToClipboard = async (text: string, key: string) => {
    await navigator.clipboard.writeText(text);
    setCopied(key);
    setTimeout(() => setCopied(null), 2000);
  };

  const loadRazorpay = () =>
    new Promise<void>((resolve) => {
      if (window.Razorpay) { resolve(); return; }
      const s = document.createElement("script");
      s.src = "https://checkout.razorpay.com/v1/checkout.js";
      s.onload = () => resolve();
      s.onerror = () => resolve(); // resolve even on error; we'll check window.Razorpay
      document.body.appendChild(s);
    });

  // ── Called when user clicks "Pay via Razorpay"
  const handleRazorpayPay = async () => {
    if (!selectedPlan) return;
    setError("");
    setLoading(true);
    setPaymentView("razorpay-loading");
    try {
      const orderRes = await apiFetch<{
        razorpayOrderId: string | null;
        keyId: string | null;
        amount: number;
        planName: string;
      }>("/auth/registration-order", {
        method: "POST",
        body: JSON.stringify({ planId: selectedPlan.id }),
      });

      if (!orderRes.razorpayOrderId || !orderRes.keyId) {
        // Razorpay not configured — stay on plan selection, show a clear message
        setError("Card / Net Banking payment is not yet enabled. Please use UPI or bank transfer to complete your payment.");
        setPaymentView("select-plan");
        setLoading(false);
        return;
      }

      await loadRazorpay();

      if (!window.Razorpay) {
        setError("Could not load payment gateway. Please use UPI transfer instead.");
        setPaymentView("upi-instructions");
        setPaymentMethod("upi");
        setLoading(false);
        return;
      }

      await new Promise<void>((resolve, reject) => {
        const rzp = new window.Razorpay({
          key: orderRes.keyId,
          amount: Math.round(orderRes.amount * 100), // Razorpay requires paise; orderRes.amount is in rupees
          currency: "INR",
          name: "Bitebend",
          description: `${orderRes.planName} Plan`,
          order_id: orderRes.razorpayOrderId,
          prefill: {
            name: form.name,
            email: form.email,
            contact: form.restaurantPhone,
          },
          theme: { color: "#f97316" },
          handler: (response: {
            razorpay_payment_id: string;
            razorpay_order_id: string;
            razorpay_signature: string;
          }) => {
            setRazorpayMeta({
              razorpayPaymentId: response.razorpay_payment_id,
              razorpayOrderId: response.razorpay_order_id,
              razorpaySignature: response.razorpay_signature,
            });
            setPaymentDone(true);
            setStep(3);
            resolve();
          },
          modal: {
            ondismiss: () => {
              setPaymentView("select-plan");
              reject(new Error("Payment cancelled"));
            },
          },
        });
        rzp.open();
      });
    } catch (err) {
      if (err instanceof Error && err.message !== "Payment cancelled") {
        setError(err.message);
        setPaymentView("select-plan");
      }
    } finally {
      setLoading(false);
    }
  };

  // ── Called when user clicks "Pay via UPI"
  const handleUpiPay = () => {
    if (!selectedPlan) return;
    setPaymentMethod("upi");
    setPaymentView("upi-instructions");
  };

  // ── Called after user confirms UPI payment done
  const handleUpiConfirmed = () => {
    setPaymentDone(true);
    setStep(3);
  };

  const handleSubmit = async () => {
    setError("");
    if (!termsAccepted) {
      setError("You must accept the Terms & Conditions and Privacy Policy to continue.");
      return;
    }
    setLoading(true);
    try {
      const payload =
        form.businessType === "hotel"
          ? { ...form, cuisineType: undefined }
          : form;
      const regRes = await apiFetch<{ user: any; token?: string }>("/auth/register", {
        method: "POST",
        body: JSON.stringify({
          ...payload,
          termsAccepted: true,
          privacyAccepted: true,
          partnerCode: partnerCode.trim().toUpperCase() || undefined,
          planId: selectedPlan?.id ?? undefined,
          standQuantity: Number(standQuantity) || 0,
          ...(razorpayMeta ?? {}),
        }),
      });
      if (regRes?.token) {
        setAuthToken(regRes.token);
      }
      await refresh();
      navigate("/restaurant/dashboard");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Registration failed");
    } finally {
      setLoading(false);
    }
  };

  const upiAmount = selectedPlan ? Number(selectedPlan.price).toLocaleString("en-IN") : "";
  const upiDeepLink = selectedPlan
    ? `upi://pay?pa=${UPI_ID}&pn=${encodeURIComponent(ACCOUNT_NAME)}&am=${selectedPlan.price}&cu=INR&tn=${encodeURIComponent(`Bitebend ${selectedPlan.name} Plan`)}`
    : "#";

  const steps = [
    { n: 1, label: form.businessType === "hotel" ? "Account & Hotel" : "Account & Restaurant" },
    { n: 2, label: "Choose Plan" },
    { n: 3, label: "Confirm" },
  ];

  return (
    <div className="min-h-screen bg-gradient-to-br from-orange-50 to-amber-50 flex">
      {/* Left panel */}
      <div className="hidden lg:flex lg:w-[40%] bg-gradient-to-br from-orange-500 to-amber-500 p-12 flex-col justify-between text-white">
        <div className="flex items-center">
          <img src={logo} alt="Bitebend" className="w-44 h-auto object-contain" style={{ filter: "drop-shadow(0 1px 4px rgba(0,0,0,0.45))" }} />
        </div>
        <div>
          <h2 className="text-4xl font-bold mb-4 leading-tight">
            {form.businessType === "hotel"
              ? "Grow your hotel with QR ordering"
              : "Grow your restaurant with QR ordering"}
          </h2>
          <p className="text-orange-100 text-lg mb-10">
            Pay once, serve thousands. No commissions, no hidden fees.
          </p>
          <div className="space-y-5">
            {[
              { icon: QrCode, title: "QR-based Ordering", desc: "Customers scan and order in seconds — no app needed" },
              { icon: Smartphone, title: "WhatsApp Billing", desc: "Send itemized bills directly to customers" },
              { icon: BarChart3, title: "Live Dashboard", desc: "Track orders and revenue in real-time" },
            ].map(({ icon: Icon, title, desc }) => (
              <div key={title} className="flex items-start gap-4">
                <div className="w-10 h-10 bg-white/20 rounded-xl flex items-center justify-center shrink-0">
                  <Icon className="w-5 h-5" />
                </div>
                <div>
                  <p className="font-semibold">{title}</p>
                  <p className="text-orange-100 text-sm">{desc}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
        <p className="text-orange-100 text-sm">
          {form.businessType === "hotel"
            ? "Trusted by hotels & hospitality teams across India"
            : "Trusted by restaurants across India"}
        </p>
      </div>

      {/* Right panel */}
      <div className="flex-1 flex items-start justify-center p-6 overflow-auto">
        <div className="w-full max-w-xl py-8">
          {/* Logo mobile */}
          <div className="lg:hidden text-center mb-6">
            <img src={logo} alt="Bitebend" className="w-44 h-auto object-contain mx-auto" />
          </div>

          {/* Step indicator */}
          <div className="flex items-center mb-8">
            {steps.map((s, i) => (
              <div key={s.n} className="flex items-center flex-1">
                <div className="flex items-center gap-2">
                  <div className={cn(
                    "w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold transition-all",
                    step > s.n
                      ? "bg-orange-500 text-white"
                      : step === s.n
                      ? "bg-orange-500 text-white ring-4 ring-orange-100"
                      : "bg-white border-2 border-slate-200 text-slate-400"
                  )}>
                    {step > s.n ? <Check className="w-4 h-4" /> : s.n}
                  </div>
                  <span className={cn(
                    "text-xs font-medium hidden sm:block",
                    step === s.n ? "text-orange-600" : "text-slate-400"
                  )}>
                    {s.label}
                  </span>
                </div>
                {i < steps.length - 1 && (
                  <div className={cn(
                    "flex-1 h-0.5 mx-2",
                    step > s.n ? "bg-orange-400" : "bg-slate-200"
                  )} />
                )}
              </div>
            ))}
          </div>

          {/* ── STEP 1: Account + Restaurant ── */}
          {step === 1 && (
            <div className="bg-white rounded-2xl shadow-xl p-8">
              <h2 className="text-2xl font-bold mb-1">Create your account</h2>
              <p className="text-slate-500 text-sm mb-6">
                {form.businessType === "hotel"
                  ? "Tell us about you and your hotel"
                  : "Tell us about you and your restaurant"}
              </p>
              <div className="space-y-4">
                <div className="grid grid-cols-2 gap-3">
                  <div className="space-y-1.5 col-span-2">
                    <Label>Your Name <span className="text-red-500">*</span></Label>
                    <Input
                      placeholder="Rahul Sharma"
                      value={form.name}
                      onChange={set("name")}
                      className={cn(step1Submitted && !form.name && "border-red-400 focus-visible:ring-red-300")}
                    />
                    {step1Submitted && !form.name && <p className="text-xs text-red-500">Name is required</p>}
                  </div>
                  <div className="space-y-1.5">
                    <Label>Email <span className="text-red-500">*</span></Label>
                    <Input
                      type="email"
                      placeholder="you@restaurant.com"
                      value={form.email}
                      onChange={set("email")}
                      className={cn(step1Submitted && !form.email && "border-red-400 focus-visible:ring-red-300")}
                    />
                    {step1Submitted && !form.email && <p className="text-xs text-red-500">Email is required</p>}
                  </div>
                  <div className="space-y-1.5">
                    <Label>Password <span className="text-red-500">*</span></Label>
                    <Input
                      type="password"
                      placeholder="Min 6 characters"
                      value={form.password}
                      onChange={set("password")}
                      className={cn(step1Submitted && form.password.length < 6 && "border-red-400 focus-visible:ring-red-300")}
                    />
                    {step1Submitted && form.password.length < 6 && (
                      <p className="text-xs text-red-500">{form.password.length === 0 ? "Password is required" : "Min 6 characters"}</p>
                    )}
                  </div>
                </div>
                <div className="border-t pt-4">
                  <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-3">
                    {form.businessType === "hotel" ? "Hotel Details" : "Restaurant Details"}
                  </p>
                  <div className="space-y-3">
                    <div className="space-y-1.5">
                      <Label>Property Type</Label>
                      <div className="grid grid-cols-2 gap-2.5">
                        {(
                          [
                            { value: "restaurant", label: "Restaurant", desc: "Dine-in & takeaway" },
                            { value: "hotel", label: "Hotel", desc: "Rooms + dining + takeaway" },
                          ] as const
                        ).map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => setForm((f) => ({ ...f, businessType: opt.value }))}
                            className={cn(
                              "p-3 rounded-xl border-2 text-left transition-all",
                              form.businessType === opt.value
                                ? "border-orange-500 bg-orange-50"
                                : "border-slate-200 hover:border-orange-200",
                            )}
                          >
                            <p className="text-sm font-bold text-slate-900">{opt.label}</p>
                            <p className="text-[11px] text-slate-500 mt-0.5">{opt.desc}</p>
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="space-y-1.5">
                      <Label>{form.businessType === "hotel" ? "Hotel Name" : "Restaurant Name"} <span className="text-red-500">*</span></Label>
                      <Input
                        placeholder={form.businessType === "hotel" ? "e.g. Grand Horizon Hotel" : "e.g. Spice Garden"}
                        value={form.restaurantName}
                        onChange={set("restaurantName")}
                        className={cn(step1Submitted && !form.restaurantName && "border-red-400 focus-visible:ring-red-300")}
                      />
                      {step1Submitted && !form.restaurantName && (
                        <p className="text-xs text-red-500">
                          {form.businessType === "hotel" ? "Hotel name is required" : "Restaurant name is required"}
                        </p>
                      )}
                    </div>
                    <div className="space-y-1.5">
                      <Label>Phone <span className="text-red-500">*</span></Label>
                      <Input
                        type="tel"
                        placeholder="98765 43210"
                        value={form.restaurantPhone}
                        onChange={set("restaurantPhone")}
                        className={cn(step1Submitted && !form.restaurantPhone && "border-red-400 focus-visible:ring-red-300")}
                      />
                      {step1Submitted && !form.restaurantPhone && <p className="text-xs text-red-500">Phone is required</p>}
                    </div>
                    <div className="grid grid-cols-2 gap-3">
                      <div className="space-y-1.5">
                        <Label>State <span className="text-red-500">*</span></Label>
                        <select
                          className={cn(
                            "flex h-10 w-full rounded-md border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            step1Submitted && !form.restaurantState ? "border-red-400 focus-visible:ring-red-300" : "border-input"
                          )}
                          value={form.restaurantState}
                          onChange={handleStateChange}
                        >
                          <option value="">Select state…</option>
                          {STATE_NAMES.map((s) => (
                            <option key={s} value={s}>{s}</option>
                          ))}
                        </select>
                        {step1Submitted && !form.restaurantState && <p className="text-xs text-red-500">State is required</p>}
                      </div>
                      <div className="space-y-1.5">
                        <Label>District <span className="text-red-500">*</span></Label>
                        <select
                          className={cn(
                            "flex h-10 w-full rounded-md border bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                            step1Submitted && !form.restaurantDistrict ? "border-red-400 focus-visible:ring-red-300" : "border-input",
                            !form.restaurantState && "opacity-50 cursor-not-allowed"
                          )}
                          value={form.restaurantDistrict}
                          onChange={set("restaurantDistrict")}
                          disabled={!form.restaurantState}
                        >
                          <option value="">{form.restaurantState ? "Select district…" : "Select state first"}</option>
                          {districts.map((d) => (
                            <option key={d} value={d}>{d}</option>
                          ))}
                        </select>
                        {step1Submitted && !form.restaurantDistrict && <p className="text-xs text-red-500">District is required</p>}
                      </div>
                    </div>
                    <div className="space-y-1.5">
                      <Label>City <span className="text-red-500">*</span></Label>
                      <Input
                        placeholder="e.g. Mumbai, Pune, Ahmedabad"
                        value={form.restaurantCity}
                        onChange={set("restaurantCity")}
                        className={cn(step1Submitted && !form.restaurantCity && "border-red-400 focus-visible:ring-red-300")}
                      />
                      {step1Submitted && !form.restaurantCity && <p className="text-xs text-red-500">City is required</p>}
                    </div>
                    <div className="space-y-1.5">
                      <Label>Address <span className="text-red-500">*</span></Label>
                      <Input
                        placeholder="123 MG Road"
                        value={form.restaurantAddress}
                        onChange={set("restaurantAddress")}
                        className={cn(step1Submitted && !form.restaurantAddress && "border-red-400 focus-visible:ring-red-300")}
                      />
                      {step1Submitted && !form.restaurantAddress && <p className="text-xs text-red-500">Address is required</p>}
                    </div>

                    {/* Restaurant Location & Locality */}
                    <RestaurantLocationSection
                      locality={form.restaurantLocality}
                      latitude={form.latitude}
                      longitude={form.longitude}
                      onLocalityChange={(loc) => setForm((f) => ({ ...f, restaurantLocality: loc }))}
                      onCoordinatesChange={({ latitude, longitude }) => setForm((f) => ({ ...f, latitude, longitude }))}
                    />
                    {form.businessType !== "hotel" && (
                      <div className="space-y-1.5">
                        <Label>Cuisine Type</Label>
                        <select
                          className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          value={form.cuisineType}
                          onChange={set("cuisineType")}
                        >
                          {CUISINE_TYPES.map((c) => (
                            <option key={c.value} value={c.value}>{c.label}</option>
                          ))}
                        </select>
                      </div>
                    )}

                    {/* Partner Referral Code */}
                    <div className="pt-2">
                      <div className="bg-amber-50/70 border border-amber-200/80 rounded-xl p-3.5 space-y-2">
                        <div className="flex items-center justify-between">
                          <Label className="text-xs font-bold text-amber-900 flex items-center gap-1.5">
                            <span>🤝 Partner Referral Code</span>
                            <span className="text-[10px] font-normal text-amber-700">(Optional)</span>
                          </Label>
                          {partnerInfo && (
                            <span className="text-[11px] font-bold text-emerald-700 bg-emerald-100 px-2 py-0.5 rounded">
                              ✓ Verified Partner
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2">
                          <Input
                            placeholder="e.g. PARTNER123"
                            value={partnerCode}
                            onChange={(e) => {
                              const val = e.target.value.toUpperCase();
                              setPartnerCode(val);
                              validateCode(val);
                            }}
                            className="bg-white font-mono text-xs uppercase"
                          />
                        </div>
                        {partnerInfo ? (
                          <p className="text-xs text-emerald-800 font-medium">
                            Onboarding via: <span className="font-bold">{partnerInfo.name}</span> ({partnerInfo.referralCode})
                          </p>
                        ) : partnerCode ? (
                          <p className="text-[11px] text-amber-700">
                            {validatingPartner ? "Checking referral code..." : "Unverified or custom code will be verified on submission."}
                          </p>
                        ) : (
                          <p className="text-[11px] text-amber-700/80">
                            If a Channel Partner introduced you to Bitebend, enter their code here.
                          </p>
                        )}
                      </div>
                    </div>

                    {/* QR Display Stands Selection */}
                    <div className="pt-2">
                      <div className="bg-slate-50 border border-slate-200/90 rounded-xl p-4 space-y-3">
                        <div className="flex items-center justify-between">
                          <Label className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                            <QrCode className="w-4 h-4 text-orange-500" />
                            <span>Physical QR Display Stands</span>
                            <span className="text-[10px] font-normal text-slate-500">(Optional)</span>
                          </Label>
                          <span className="text-xs font-semibold text-orange-700 bg-orange-100/70 border border-orange-200 px-2 py-0.5 rounded-full">
                            ₹{standPrice} / stand
                          </span>
                        </div>
                        <p className="text-xs text-slate-500">
                          Physical acrylic stands for your tables with custom QR codes. Handled & supplied by your channel partner.
                        </p>
                        <div className="grid grid-cols-2 gap-3 items-center">
                          <div>
                            <Label className="text-[11px] text-slate-600 mb-1 block">Number of Stands</Label>
                            <Input
                              type="number"
                              min={0}
                              max={500}
                              placeholder="e.g. 10"
                              value={standQuantity === 0 ? "" : standQuantity}
                              onChange={(e) => {
                                const v = parseInt(e.target.value, 10);
                                setStandQuantity(isNaN(v) || v < 0 ? 0 : v);
                              }}
                              className="bg-white text-sm"
                            />
                          </div>
                          <div className="bg-white border border-slate-200 rounded-lg p-2.5 text-center">
                            <p className="text-[10px] text-slate-400">One-time Stand Fee</p>
                            <p className="text-base font-bold text-slate-800">
                              ₹{(standQuantity * standPrice).toLocaleString("en-IN")}
                            </p>
                            <p className="text-[9px] text-amber-700 font-medium">Collected offline by partner</p>
                          </div>
                        </div>
                        {standQuantity > 0 && (
                          <div className="text-[11px] text-slate-600 bg-blue-50/70 border border-blue-200/80 rounded-lg p-2.5 flex items-start gap-2">
                            <AlertCircle className="w-3.5 h-3.5 text-blue-600 shrink-0 mt-0.5" />
                            <span>
                              <strong>Hardware note:</strong> QR stand fee (₹{(standQuantity * standPrice).toLocaleString("en-IN")}) is collected offline directly by your partner. Your online payment in the next step is strictly for your Bitebend cloud software subscription.
                            </span>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
                <Button
                  className="w-full bg-orange-500 hover:bg-orange-600 text-white h-11"
                  onClick={() => {
                    setStep1Submitted(true);
                    if (step1Valid) {
                      setStep(2);
                      setPaymentView("select-plan");
                    }
                  }}
                >
                  Next: Choose Plan <ArrowRight className="w-4 h-4 ml-2" />
                </Button>
              </div>
              <p className="text-center text-sm text-slate-500 mt-5">
                Already registered?{" "}
                <Link href="/restaurant/auth" className="text-orange-500 font-medium hover:underline">Sign in</Link>
              </p>
            </div>
          )}

          {/* ── STEP 2: Choose Plan ── */}
          {step === 2 && (
            <div className="space-y-4">

              {/* 2A: Plan selection + method choice */}
              {paymentView === "select-plan" && (
                <div className="bg-white rounded-2xl shadow-xl p-8">
                  <h2 className="text-2xl font-bold mb-1">Choose a plan</h2>
                  <p className="text-slate-500 text-sm mb-6">
                    Pay based on how many customers you serve. Recharge anytime when you run out.
                  </p>

                  {plans.length === 0 ? (
                    <div className="flex items-center justify-center py-12">
                      <Loader2 className="w-6 h-6 animate-spin text-orange-400" />
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mb-6">
                      {plans.map((plan, i) => {
                        const Icon = PLAN_ICONS[i % PLAN_ICONS.length];
                        const selected = selectedPlan?.id === plan.id;
                        return (
                          <button
                            key={plan.id}
                            onClick={() => setSelectedPlan(plan)}
                            className={cn(
                              "text-left p-4 rounded-xl border-2 transition-all",
                              selected
                                ? PLAN_SELECTED_COLORS[i % PLAN_SELECTED_COLORS.length]
                                : PLAN_COLORS[i % PLAN_COLORS.length]
                            )}
                          >
                            <div className="flex items-center justify-between mb-2">
                              <div className="flex items-center gap-2">
                                <Icon className="w-4 h-4 text-orange-500" />
                                <span className="font-bold text-sm">{plan.name}</span>
                              </div>
                              {selected && <Check className="w-4 h-4 text-orange-500" />}
                            </div>
                            <p className="text-2xl font-bold mb-0.5">
                              ₹{Number(plan.price).toLocaleString("en-IN")}
                            </p>
                            <p className="text-xs text-slate-500 flex items-center gap-1 mb-1">
                              <Users className="w-3 h-3" />
                              {plan.customerLimit === 999999 ? "Unlimited" : plan.customerLimit.toLocaleString()} customers
                            </p>
                            {plan.description && (
                              <p className="text-xs text-slate-400">{plan.description}</p>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {selectedPlan && (
                    <div className="space-y-3">
                      {standQuantity > 0 && (
                        <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 text-xs space-y-2">
                          <div className="flex justify-between text-slate-600">
                            <span>Bitebend Cloud Subscription ({selectedPlan.name}):</span>
                            <span className="font-semibold text-slate-800">₹{Number(selectedPlan.price).toLocaleString("en-IN")}</span>
                          </div>
                          <div className="flex justify-between text-slate-600">
                            <span>Physical QR Display Stands ({standQuantity} × ₹{standPrice}):</span>
                            <span className="font-semibold text-slate-800">₹{(standQuantity * standPrice).toLocaleString("en-IN")} <span className="text-[10px] text-amber-600 font-normal">(offline)</span></span>
                          </div>
                          <div className="border-t border-slate-200 pt-1.5 flex justify-between font-bold text-slate-900">
                            <span>Pay Online Now:</span>
                            <span className="text-orange-600 text-sm">₹{Number(selectedPlan.price).toLocaleString("en-IN")}</span>
                          </div>
                          <p className="text-[10px] text-slate-500">
                            Only the software subscription is charged online. The QR stand charge is collected offline by your onboarding partner.
                          </p>
                        </div>
                      )}
                      <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide">
                        How would you like to pay?
                      </p>
                      <div className="grid grid-cols-2 gap-3">
                        {/* Razorpay button */}
                        <button
                          onClick={handleRazorpayPay}
                          disabled={loading}
                          className="flex flex-col items-center gap-2 py-4 px-3 rounded-xl border-2 border-slate-200 hover:border-orange-400 hover:bg-orange-50 transition-all group"
                        >
                          <div className="w-10 h-10 bg-gradient-to-br from-blue-500 to-blue-700 rounded-xl flex items-center justify-center">
                            <CreditCard className="w-5 h-5 text-white" />
                          </div>
                          <div className="text-center">
                            <p className="font-semibold text-sm">Card / Net Banking</p>
                            <p className="text-xs text-slate-400">Pay instantly via Razorpay</p>
                          </div>
                          {loading ? (
                            <Loader2 className="w-4 h-4 animate-spin text-orange-500" />
                          ) : (
                            <span className="text-xs font-bold text-orange-600 group-hover:underline">
                              ₹{Number(selectedPlan.price).toLocaleString("en-IN")} →
                            </span>
                          )}
                        </button>

                        {/* UPI button */}
                        <button
                          onClick={handleUpiPay}
                          className="flex flex-col items-center gap-2 py-4 px-3 rounded-xl border-2 border-slate-200 hover:border-green-400 hover:bg-green-50 transition-all group"
                        >
                          <div className="w-10 h-10 bg-gradient-to-br from-green-500 to-emerald-600 rounded-xl flex items-center justify-center">
                            <Smartphone className="w-5 h-5 text-white" />
                          </div>
                          <div className="text-center">
                            <p className="font-semibold text-sm">UPI / Bank Transfer</p>
                            <p className="text-xs text-slate-400">GPay, PhonePe, NEFT</p>
                          </div>
                          <span className="text-xs font-bold text-green-600 group-hover:underline">
                            ₹{Number(selectedPlan.price).toLocaleString("en-IN")} →
                          </span>
                        </button>
                      </div>

                      {error && (
                        <div className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-700 rounded-lg px-4 py-2.5 text-sm">
                          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                          {error}
                        </div>
                      )}
                    </div>
                  )}

                  <button
                    className="mt-5 w-full text-center text-xs text-slate-400 hover:text-slate-600"
                    onClick={() => { setSelectedPlan(null); setStep(3); }}
                  >
                    Skip payment — set up menu first, subscribe later to go live
                  </button>
                </div>
              )}

              {/* 2B: Razorpay loading state */}
              {paymentView === "razorpay-loading" && (
                <div className="bg-white rounded-2xl shadow-xl p-10 text-center">
                  <div className="w-16 h-16 bg-orange-100 rounded-full flex items-center justify-center mx-auto mb-4">
                    <Loader2 className="w-8 h-8 animate-spin text-orange-500" />
                  </div>
                  <h3 className="text-xl font-bold mb-2">Opening payment gateway…</h3>
                  <p className="text-slate-500 text-sm">
                    Please wait while we connect to Razorpay. The payment window will open shortly.
                  </p>
                  <button
                    className="mt-6 text-xs text-slate-400 hover:text-slate-600"
                    onClick={() => { setPaymentView("select-plan"); setLoading(false); }}
                  >
                    Cancel and go back
                  </button>
                </div>
              )}

              {/* 2C: UPI payment instructions */}
              {paymentView === "upi-instructions" && selectedPlan && (
                <div className="bg-white rounded-2xl shadow-xl p-8 space-y-5">
                  <div>
                    <h2 className="text-2xl font-bold mb-1">Pay via UPI / Bank Transfer</h2>
                    <p className="text-slate-500 text-sm">
                      Transfer <span className="font-bold text-slate-800">
                        ₹{Number(selectedPlan.price).toLocaleString("en-IN")}
                      </span> to complete your <span className="font-semibold">{selectedPlan.name}</span> plan subscription.
                    </p>
                  </div>

                  {/* Amount banner */}
                  <div className="bg-orange-50 border border-orange-200 rounded-xl px-5 py-4 flex items-center justify-between">
                    <div>
                      <p className="text-xs text-orange-500 font-semibold uppercase tracking-wide">Amount to Pay</p>
                      <p className="text-3xl font-bold text-orange-600">₹{upiAmount}</p>
                    </div>
                    <div className="text-right">
                      <p className="text-xs text-slate-500">{selectedPlan.name} Plan</p>
                      <p className="text-xs text-slate-400">{selectedPlan.customerLimit === 999999 ? "Unlimited" : selectedPlan.customerLimit.toLocaleString()} customers</p>
                    </div>
                  </div>

                  {/* UPI Option */}
                  <div className="border border-slate-200 rounded-xl p-4 space-y-3">
                    <div className="flex items-center gap-2 mb-1">
                      <div className="w-7 h-7 bg-green-100 rounded-lg flex items-center justify-center">
                        <Smartphone className="w-4 h-4 text-green-600" />
                      </div>
                      <p className="font-semibold text-sm">UPI Payment</p>
                      <span className="ml-auto text-xs bg-green-100 text-green-700 px-2 py-0.5 rounded-full font-medium">Recommended</span>
                    </div>

                    <div className="flex items-center justify-between bg-slate-50 rounded-lg px-3 py-2.5">
                      <div>
                        <p className="text-xs text-slate-400">UPI ID</p>
                        <p className="font-mono font-semibold text-sm">{UPI_ID}</p>
                      </div>
                      <button
                        onClick={() => copyToClipboard(UPI_ID, "upi")}
                        className="flex items-center gap-1 text-xs text-orange-500 hover:text-orange-700 font-medium"
                      >
                        {copied === "upi" ? <><Check className="w-3.5 h-3.5" /> Copied</> : <><Copy className="w-3.5 h-3.5" /> Copy</>}
                      </button>
                    </div>

                    <button
                      onClick={() => { window.location.href = upiDeepLink; }}
                      className="flex items-center justify-center gap-2 w-full py-2.5 rounded-lg bg-green-600 hover:bg-green-700 text-white text-sm font-semibold transition-colors"
                    >
                      <ExternalLink className="w-4 h-4" />
                      Open in GPay / PhonePe / Paytm
                    </button>
                    <p className="text-xs text-slate-400 text-center">
                      Works on mobile. On desktop, copy the UPI ID and pay manually from your app.
                    </p>
                  </div>

                  {/* Bank Transfer Option */}
                  <div className="border border-slate-200 rounded-xl p-4 space-y-3">
                    <div className="flex items-center gap-2 mb-1">
                      <div className="w-7 h-7 bg-blue-100 rounded-lg flex items-center justify-center">
                        <Landmark className="w-4 h-4 text-blue-600" />
                      </div>
                      <p className="font-semibold text-sm">Bank Transfer / NEFT / RTGS</p>
                    </div>

                    {[
                      { label: "Bank Name", value: BANK_NAME, key: "bank" },
                      { label: "Account Name", value: ACCOUNT_NAME, key: "accname" },
                      { label: "Account Number", value: ACCOUNT_NO, key: "accno" },
                      { label: "IFSC Code", value: IFSC, key: "ifsc" },
                    ].map(({ label, value, key }) => (
                      <div key={key} className="flex items-center justify-between bg-slate-50 rounded-lg px-3 py-2">
                        <div>
                          <p className="text-xs text-slate-400">{label}</p>
                          <p className="font-mono text-sm font-medium">{value}</p>
                        </div>
                        <button
                          onClick={() => copyToClipboard(value, key)}
                          className="flex items-center gap-1 text-xs text-orange-500 hover:text-orange-700 font-medium"
                        >
                          {copied === key ? <><Check className="w-3.5 h-3.5" /> Copied</> : <><Copy className="w-3.5 h-3.5" /> Copy</>}
                        </button>
                      </div>
                    ))}
                  </div>

                  {/* Note */}
                  <div className="flex items-start gap-2 bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 text-sm text-amber-800">
                    <AlertCircle className="w-4 h-4 mt-0.5 shrink-0 text-amber-500" />
                    <p>
                      After making the payment, click <strong>"I've Paid"</strong> below to continue. Our admin will verify and activate your plan within 2 hours.
                    </p>
                  </div>

                  <Button
                    className="w-full bg-orange-500 hover:bg-orange-600 text-white h-11 text-base font-semibold"
                    onClick={handleUpiConfirmed}
                  >
                    <CheckCircle2 className="w-5 h-5 mr-2" />
                    I've Paid — Continue
                  </Button>
                </div>
              )}

              <button
                onClick={() => {
                  if (paymentView !== "select-plan") {
                    setPaymentView("select-plan");
                    setError("");
                  } else {
                    setStep(1);
                  }
                }}
                className="flex items-center gap-1 text-sm text-slate-500 hover:text-slate-700"
              >
                <ArrowLeft className="w-4 h-4" /> Back
              </button>
            </div>
          )}

          {/* ── STEP 3: Confirm & Create Account ── */}
          {step === 3 && (
            <div className="space-y-4">
              <div className="bg-white rounded-2xl shadow-xl p-8">
                <h2 className="text-2xl font-bold mb-1">Almost done!</h2>
                <p className="text-slate-500 text-sm mb-6">Review your details and create your account</p>

                <div className="bg-slate-50 rounded-xl p-4 space-y-2 mb-6 text-sm">
                  <div className="flex justify-between">
                    <span className="text-slate-500">Name</span>
                    <span className="font-medium">{form.name}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">Email</span>
                    <span className="font-medium">{form.email}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">Property Type</span>
                    <span className="font-medium capitalize">{form.businessType}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">{form.businessType === "hotel" ? "Hotel" : "Restaurant"}</span>
                    <span className="font-medium">{form.restaurantName}</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-slate-500">City</span>
                    <span className="font-medium">{form.restaurantCity}</span>
                  </div>
                  <div className="flex justify-between border-t border-slate-200 pt-2 mt-2">
                    <span className="text-slate-500">Plan</span>
                    <span className={cn("font-semibold", selectedPlan ? "text-orange-600" : "text-slate-400")}>
                      {selectedPlan
                        ? `${selectedPlan.name} — ₹${Number(selectedPlan.price).toLocaleString("en-IN")}`
                        : "No plan — subscribe later"}
                    </span>
                  </div>
                  {selectedPlan && (
                    <div className="flex justify-between">
                      <span className="text-slate-500">Payment</span>
                      <span className={cn(
                        "font-medium text-xs",
                        razorpayMeta ? "text-green-600" : "text-yellow-600"
                      )}>
                        {razorpayMeta
                          ? `✓ Paid via Razorpay (${razorpayMeta.razorpayPaymentId})`
                          : "⏳ UPI transfer — pending admin confirmation"}
                      </span>
                    </div>
                  )}
                  {standQuantity > 0 && (
                    <div className="flex justify-between border-t border-slate-200 pt-2">
                      <span className="text-slate-500">QR Display Stands</span>
                      <span className="font-semibold text-slate-700">
                        {standQuantity} stands (₹{(standQuantity * standPrice).toLocaleString("en-IN")} offline)
                      </span>
                    </div>
                  )}
                </div>

                <label className="flex items-start gap-2.5 cursor-pointer mb-4">
                  <input
                    type="checkbox"
                    checked={termsAccepted}
                    onChange={(e) => {
                      setTermsAccepted(e.target.checked);
                      if (e.target.checked) setError("");
                    }}
                    className="mt-0.5 w-4 h-4 rounded border-slate-300 text-orange-500 accent-orange-500 cursor-pointer shrink-0"
                  />
                  <span className="text-xs text-slate-600 leading-relaxed">
                    I agree to the{" "}
                    <a
                      href="/portal/terms"
                      target="_blank"
                      rel="noreferrer"
                      className="text-orange-600 font-semibold hover:underline"
                    >
                      Terms &amp; Conditions
                    </a>
                    {" "}and{" "}
                    <a
                      href="/portal/privacy-policy"
                      target="_blank"
                      rel="noreferrer"
                      className="text-orange-600 font-semibold hover:underline"
                    >
                      Privacy Policy
                    </a>
                  </span>
                </label>

                {error && (
                  <div className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-700 rounded-lg px-4 py-2.5 text-sm mb-4">
                    <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                    {error}
                  </div>
                )}

                <Button
                  className="w-full bg-orange-500 hover:bg-orange-600 text-white h-11 text-base font-semibold"
                  disabled={loading || !termsAccepted}
                  onClick={handleSubmit}
                >
                  {loading
                    ? <Loader2 className="w-5 h-5 animate-spin mr-2" />
                    : <CheckCircle2 className="w-5 h-5 mr-2" />}
                  Create Account & Go Live
                </Button>
              </div>

              <button
                onClick={() => { setStep(2); setPaymentView("select-plan"); setError(""); }}
                className="flex items-center gap-1 text-sm text-slate-500 hover:text-slate-700"
              >
                <ArrowLeft className="w-4 h-4" /> Back
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
