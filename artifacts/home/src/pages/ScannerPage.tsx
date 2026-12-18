import { useState, useEffect, useRef, useCallback } from "react";
import { useLocation } from "wouter";
import {
  QrCode,
  ArrowRight,
  ExternalLink,
  RefreshCw,
  AlertCircle,
  CheckCircle2,
  ShieldAlert,
  Loader2,
  Keyboard,
  X,
  Copy,
  Check,
} from "lucide-react";
import jsQR from "jsqr";
import { BitebendHeader } from "@/components/navigation/BitebendHeader";

const C = {
  bg: "#faf9f6",
  card: "#ffffff",
  border: "#ede8e3",
  ink: "#1a0a00",
  muted: "#6b7280",
  orange: "#ea580c",
  orangeBg: "#fff7ed",
  emerald: "#059669",
  emeraldBg: "#ecfdf5",
} as const;

type CameraState =
  | "initializing"
  | "active"
  | "detected"
  | "permission_denied"
  | "unsupported"
  | "error";

interface DetectedPayload {
  raw: string;
  url: string;
}

/**
 * Validates and resolves any scanned/entered QR payload into a safe http/https destination URL.
 * Preserves full Bitebend URL structure, query parameters, and hotel/restaurant route context
 * while rejecting unsafe schemes such as javascript:, data:, vbscript:, or file:.
 */
function resolveSafeQrDestination(
  rawCode: string,
): { ok: true; url: string } | { ok: false; error: string } {
  const clean = rawCode.trim();
  if (!clean) {
    return { ok: false, error: "QR code is empty." };
  }

  // Reject protocol-relative URLs (//host/...) that could spoof hosts
  if (clean.startsWith("//")) {
    return { ok: false, error: "Unsupported QR link format." };
  }

  // Detect any explicit URI scheme
  const schemeMatch = clean.match(/^([a-zA-Z][a-zA-Z\d+\-.]*):/);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== "http" && scheme !== "https") {
      return {
        ok: false,
        error: "Unsupported or unsafe QR link. Only http:// and https:// links are allowed.",
      };
    }
    try {
      const parsed = new URL(clean);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { ok: false, error: "Unsupported QR URL protocol." };
      }
      return { ok: true, url: clean };
    } catch {
      return { ok: false, error: "Invalid QR destination URL." };
    }
  }

  // Relative path or restaurant/hotel slug -> canonical menu.bitebend.in URL
  const normalized = clean.replace(/^\/+/, "");
  if (!normalized || /[\s<>"'`]/.test(normalized)) {
    return { ok: false, error: "Invalid menu or room QR code." };
  }
  const canonicalUrl = `https://menu.bitebend.in/${normalized}`;
  try {
    const parsed = new URL(canonicalUrl);
    if (parsed.protocol !== "https:") {
      return { ok: false, error: "Invalid destination URL." };
    }
    return { ok: true, url: canonicalUrl };
  } catch {
    return { ok: false, error: "Invalid menu or room QR code." };
  }
}

function isSafeHttpUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export default function ScannerPage() {
  const [, navigate] = useLocation();
  const [manualCode, setManualCode] = useState("");
  const [manualError, setManualError] = useState("");
  const [showManualInput, setShowManualInput] = useState(false);
  const [cameraState, setCameraState] = useState<CameraState>("initializing");
  const [errorMessage, setErrorMessage] = useState("");
  const [detectedResult, setDetectedResult] = useState<DetectedPayload | null>(null);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "error">("idle");
  const [copyFeedbackMessage, setCopyFeedbackMessage] = useState("");
  const [openErrorMessage, setOpenErrorMessage] = useState("");

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const animFrameRef = useRef<number | null>(null);
  const isMountedRef = useRef<boolean>(true);
  const isScanningPausedRef = useRef<boolean>(false);

  // Stop active video tracks to release camera hardware
  const stopCameraTracks = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          /* ignore */
        }
      });
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  // Handle successful QR detection (remains on scan result screen; never auto-redirects)
  const handleQrDetected = useCallback(
    (raw: string) => {
      const resolved = resolveSafeQrDestination(raw);
      isScanningPausedRef.current = true;
      if (animFrameRef.current !== null) {
        cancelAnimationFrame(animFrameRef.current);
        animFrameRef.current = null;
      }

      if (!resolved.ok) {
        setErrorMessage(resolved.error);
        setDetectedResult(null);
        setCopyStatus("idle");
        setCopyFeedbackMessage("");
        setOpenErrorMessage("");
        setCameraState("error");
        stopCameraTracks();
        return;
      }

      // Haptic feedback if supported by device
      if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
        try {
          navigator.vibrate(80);
        } catch {
          /* ignore */
        }
      }

      setErrorMessage("");
      setCopyStatus("idle");
      setCopyFeedbackMessage("");
      setOpenErrorMessage("");
      setDetectedResult({ raw, url: resolved.url });
      setCameraState("detected");

      // Stop camera hardware after capture
      stopCameraTracks();
    },
    [stopCameraTracks],
  );

  // Core scanning frame-loop
  const startScanningLoop = useCallback(() => {
    const scanFrame = () => {
      if (!isMountedRef.current || isScanningPausedRef.current) return;

      const video = videoRef.current;
      const canvas = canvasRef.current;

      if (video && canvas && video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          const ctx = canvas.getContext("2d", { willReadFrequently: true });

          if (ctx) {
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            try {
              const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
              const qr = jsQR(imageData.data, imageData.width, imageData.height, {
                inversionAttempts: "dontInvert",
              });

              if (qr && qr.data && qr.data.trim()) {
                handleQrDetected(qr.data);
                return; // Stop animation loop once code is captured
              }
            } catch {
              /* Ignore temporary canvas read glitches */
            }
          }
        }
      }

      animFrameRef.current = requestAnimationFrame(scanFrame);
    };

    animFrameRef.current = requestAnimationFrame(scanFrame);
  }, [handleQrDetected]);

  // Request camera and initialize video stream
  const startCamera = useCallback(async () => {
    if (!isMountedRef.current) return;

    // Check secure context and API availability
    if (typeof window !== "undefined" && window.isSecureContext === false && window.location.hostname !== "localhost") {
      setCameraState("unsupported");
      setErrorMessage("Camera access requires a secure connection (HTTPS). Please open this site over HTTPS.");
      return;
    }

    if (!navigator?.mediaDevices?.getUserMedia) {
      setCameraState("unsupported");
      setErrorMessage("Camera access is not supported by your current browser. You can enter your restaurant code manually below.");
      return;
    }

    // Cancel any existing loop & tracks
    if (animFrameRef.current !== null) {
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }
    stopCameraTracks();

    setCameraState("initializing");
    setErrorMessage("");
    setDetectedResult(null);
    isScanningPausedRef.current = false;

    let mediaStream: MediaStream;

    // Strategy 1: Prefer environment (rear) camera on mobile
    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: "environment" },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      });
    } catch {
      // Strategy 2: Graceful fallback to any available camera (desktop webcam, front cam, etc.)
      try {
        mediaStream = await navigator.mediaDevices.getUserMedia({
          video: true,
          audio: false,
        });
      } catch (err: unknown) {
        if (!isMountedRef.current) return;
        const e = err as { name?: string; message?: string };
        if (e.name === "NotAllowedError" || e.name === "PermissionDeniedError") {
          setCameraState("permission_denied");
          setErrorMessage("Camera access is blocked. Please allow camera permission in your browser or device settings and try again.");
        } else if (e.name === "NotFoundError" || e.name === "DevicesNotFoundError") {
          setCameraState("error");
          setErrorMessage("No camera device was detected on your system.");
        } else if (e.name === "NotReadableError" || e.name === "TrackStartError") {
          setCameraState("error");
          setErrorMessage("Your camera is currently in use by another app or tab. Please close other camera apps and retry.");
        } else {
          setCameraState("error");
          setErrorMessage("Camera could not be started. Please check your camera permissions and try again.");
        }
        return;
      }
    }

    // If user navigated away while permission prompt was open, stop immediately
    if (!isMountedRef.current) {
      mediaStream.getTracks().forEach((t) => t.stop());
      return;
    }

    streamRef.current = mediaStream;

    if (videoRef.current) {
      videoRef.current.srcObject = mediaStream;
      videoRef.current.setAttribute("playsinline", "true"); // Critical for iOS Safari inline playback
      videoRef.current.setAttribute("autoplay", "true");
      videoRef.current.muted = true;

      try {
        await videoRef.current.play();
      } catch {
        /* play interrupted */
      }
    }

    if (isMountedRef.current) {
      setCameraState("active");
      startScanningLoop();
    }
  }, [startScanningLoop, stopCameraTracks]);

  // Lifecycle: Automatically start on mount, clean up on unmount
  useEffect(() => {
    isMountedRef.current = true;
    void startCamera();

    return () => {
      isMountedRef.current = false;
      isScanningPausedRef.current = true;
      if (animFrameRef.current !== null) {
        cancelAnimationFrame(animFrameRef.current);
        animFrameRef.current = null;
      }
      stopCameraTracks();
    };
  }, [startCamera, stopCameraTracks]);

  // Validate manual code or direct QR URL and open the scan result screen
  const handleLaunchCode = (code: string) => {
    const clean = code.trim();
    if (!clean) return;
    const resolved = resolveSafeQrDestination(clean);
    if (!resolved.ok) {
      setManualError(resolved.error);
      return;
    }
    setManualError("");
    setShowManualInput(false);
    handleQrDetected(clean);
  };

  const handleOpenDetected = () => {
    if (!detectedResult) return;
    if (!isSafeHttpUrl(detectedResult.url)) {
      setOpenErrorMessage("Cannot open unsafe or invalid destination URL.");
      return;
    }
    setOpenErrorMessage("");
    stopCameraTracks();
    window.location.assign(detectedResult.url);
  };

  const handleCopyDetected = async () => {
    if (!detectedResult) return;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(detectedResult.url);
      } else {
        const textArea = document.createElement("textarea");
        textArea.value = detectedResult.url;
        textArea.setAttribute("readonly", "");
        textArea.style.position = "fixed";
        textArea.style.opacity = "0";
        document.body.appendChild(textArea);
        textArea.select();
        const copied = document.execCommand("copy");
        document.body.removeChild(textArea);
        if (!copied) {
          throw new Error("Clipboard copy failed");
        }
      }
      setCopyStatus("copied");
      setCopyFeedbackMessage("Link copied successfully");
    } catch {
      setCopyStatus("error");
      setCopyFeedbackMessage("Could not copy link. Please copy the URL manually.");
    }
  };

  const handleScanAgain = () => {
    setDetectedResult(null);
    setCopyStatus("idle");
    setCopyFeedbackMessage("");
    setOpenErrorMessage("");
    void startCamera();
  };

  return (
    <div
      style={{
        height: "100dvh",
        minHeight: "100dvh",
        display: "flex",
        flexDirection: "column",
        backgroundColor: "#0d0907",
        overflow: "hidden",
      }}
    >
      {/* Hidden processing canvas for jsQR analysis */}
      <canvas ref={canvasRef} style={{ display: "none" }} aria-hidden="true" />

      {/* Embedded CSS for the scanner laser animation */}
      <style>{`
        @keyframes bb-scan-sweep {
          0% { top: 6%; opacity: 0; }
          15% { opacity: 1; }
          85% { opacity: 1; }
          100% { top: 94%; opacity: 0; }
        }
        .bb-laser-beam {
          animation: bb-scan-sweep 2.2s ease-in-out infinite;
        }
      `}</style>

      {/* Header stays pinned at top with safe-area support */}
      <BitebendHeader showBack={true} backTo="/" showScanner={false} title="QR Scanner" />

      {/* Main Viewport Container: Edge-to-edge on mobile, max 640px centered on desktop */}
      <main
        style={{
          flex: 1,
          width: "100%",
          maxWidth: "640px",
          margin: "0 auto",
          position: "relative",
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
          backgroundColor: "#0d0907",
        }}
      >
        {/* Full-bleed Video Preview Container */}
        <div
          style={{
            position: "absolute",
            inset: 0,
            overflow: "hidden",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          {/* Live Video Feed */}
          <video
            ref={videoRef}
            playsInline
            muted
            autoPlay
            style={{
              position: "absolute",
              inset: 0,
              width: "100%",
              height: "100%",
              objectFit: "cover",
              display: cameraState === "active" ? "block" : "none",
            }}
          />

          {/* Active Scanning Reticle with Dimmed Vignette Overlay */}
          {cameraState === "active" && (
            <div
              style={{
                position: "absolute",
                inset: 0,
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                pointerEvents: "none",
              }}
            >
              {/* Responsive Reticle Box with 50% backdrop vignette shadow outside */}
              <div
                style={{
                  width: "min(72vw, min(290px, 38vh))",
                  height: "min(72vw, min(290px, 38vh))",
                  position: "relative",
                  borderRadius: "24px",
                  boxShadow: "0 0 0 9999px rgba(13, 9, 7, 0.52)",
                  border: "2px dashed rgba(234, 88, 12, 0.65)",
                }}
              >
                {/* 4 Corner Markers */}
                <div
                  style={{
                    position: "absolute",
                    top: "-2px",
                    left: "-2px",
                    width: "28px",
                    height: "28px",
                    borderTop: `4px solid ${C.orange}`,
                    borderLeft: `4px solid ${C.orange}`,
                    borderTopLeftRadius: "14px",
                  }}
                />
                <div
                  style={{
                    position: "absolute",
                    top: "-2px",
                    right: "-2px",
                    width: "28px",
                    height: "28px",
                    borderTop: `4px solid ${C.orange}`,
                    borderRight: `4px solid ${C.orange}`,
                    borderTopRightRadius: "14px",
                  }}
                />
                <div
                  style={{
                    position: "absolute",
                    bottom: "-2px",
                    left: "-2px",
                    width: "28px",
                    height: "28px",
                    borderBottom: `4px solid ${C.orange}`,
                    borderLeft: `4px solid ${C.orange}`,
                    borderBottomLeftRadius: "14px",
                  }}
                />
                <div
                  style={{
                    position: "absolute",
                    bottom: "-2px",
                    right: "-2px",
                    width: "28px",
                    height: "28px",
                    borderBottom: `4px solid ${C.orange}`,
                    borderRight: `4px solid ${C.orange}`,
                    borderBottomRightRadius: "14px",
                  }}
                />

                {/* Sweeping Laser Beam */}
                <div
                  className="bb-laser-beam"
                  style={{
                    position: "absolute",
                    left: "10px",
                    right: "10px",
                    height: "2px",
                    backgroundColor: C.orange,
                    boxShadow: `0 0 12px 3px ${C.orange}, 0 0 24px 6px rgba(234, 88, 12, 0.45)`,
                  }}
                />
              </div>

              {/* Floating Instruction Pill directly below the reticle */}
              <div
                style={{
                  marginTop: "20px",
                  padding: "8px 16px",
                  borderRadius: "20px",
                  backgroundColor: "rgba(13, 9, 7, 0.75)",
                  backdropFilter: "blur(8px)",
                  WebkitBackdropFilter: "blur(8px)",
                  border: "1px solid rgba(255, 255, 255, 0.12)",
                  color: "#ffffff",
                  fontSize: "13px",
                  fontWeight: 600,
                  letterSpacing: "-0.01em",
                  textAlign: "center",
                  maxWidth: "85%",
                }}
              >
                Point camera at any Bitebend QR code
              </div>
            </div>
          )}

          {/* State: Initializing / Requesting Permission */}
          {cameraState === "initializing" && (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: "14px",
                color: "#ffffff",
                padding: "24px",
                textAlign: "center",
              }}
            >
              <Loader2 style={{ width: "42px", height: "42px", color: C.orange }} className="animate-spin" />
              <div style={{ fontSize: "16px", fontWeight: 700 }}>Starting camera...</div>
              <div style={{ fontSize: "13px", color: "#9ca3af", maxWidth: "260px", lineHeight: 1.4 }}>
                Please allow camera access when prompted by your browser
              </div>
            </div>
          )}

          {/* State: QR Detected Full-Screen Overlay Card */}
          {cameraState === "detected" && detectedResult && (
            <div
              data-testid="qr-detected-screen"
              style={{
                position: "absolute",
                inset: 0,
                backgroundColor: "rgba(13, 9, 7, 0.95)",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                padding: "20px",
                overflowY: "auto",
                zIndex: 30,
              }}
            >
              <div
                style={{
                  width: "100%",
                  maxWidth: "460px",
                  boxSizing: "border-box",
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  gap: "16px",
                  textAlign: "center",
                  padding: "24px 20px",
                  borderRadius: "20px",
                  backgroundColor: "rgba(255, 255, 255, 0.05)",
                  border: "1px solid rgba(255, 255, 255, 0.12)",
                }}
              >
                <div
                  style={{
                    width: "56px",
                    height: "56px",
                    borderRadius: "50%",
                    backgroundColor: C.emeraldBg,
                    border: "2px solid #a7f3d0",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                  }}
                >
                  <CheckCircle2 style={{ width: "30px", height: "30px", color: C.emerald }} />
                </div>

                <div style={{ width: "100%", minWidth: 0 }}>
                  <div style={{ fontSize: "20px", fontWeight: 800, color: "#ffffff", letterSpacing: "-0.02em" }}>
                    QR Code Detected!
                  </div>
                  <div
                    style={{
                      fontSize: "12px",
                      color: "#9ca3af",
                      marginTop: "6px",
                      marginBottom: "8px",
                    }}
                  >
                    Destination URL
                  </div>
                  <div
                    data-testid="qr-detected-url"
                    style={{
                      width: "100%",
                      boxSizing: "border-box",
                      fontSize: "13px",
                      lineHeight: 1.5,
                      color: "#f3f4f6",
                      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
                      wordBreak: "break-all",
                      overflowWrap: "anywhere",
                      whiteSpace: "normal",
                      textAlign: "left",
                      padding: "12px 14px",
                      backgroundColor: "rgba(255, 255, 255, 0.08)",
                      borderRadius: "12px",
                      border: "1px solid rgba(255, 255, 255, 0.14)",
                    }}
                  >
                    {detectedResult.url}
                  </div>
                </div>

                <div
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    gap: "10px",
                    width: "100%",
                  }}
                >
                  <button
                    type="button"
                    data-testid="qr-open-link-btn"
                    onClick={handleOpenDetected}
                    style={{
                      flex: "1 1 150px",
                      minHeight: "46px",
                      padding: "10px 16px",
                      borderRadius: "12px",
                      backgroundColor: C.orange,
                      color: "#ffffff",
                      border: "none",
                      fontSize: "14px",
                      fontWeight: 700,
                      cursor: "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: "8px",
                      boxShadow: "0 2px 10px rgba(234, 88, 12, 0.35)",
                    }}
                  >
                    <span>Open Link</span>
                    <ExternalLink style={{ width: "16px", height: "16px", flexShrink: 0 }} />
                  </button>
                  <button
                    type="button"
                    data-testid="qr-copy-link-btn"
                    onClick={() => void handleCopyDetected()}
                    style={{
                      flex: "1 1 150px",
                      minHeight: "46px",
                      padding: "10px 16px",
                      borderRadius: "12px",
                      backgroundColor:
                        copyStatus === "copied"
                          ? "rgba(5, 150, 105, 0.22)"
                          : "rgba(255, 255, 255, 0.14)",
                      color: copyStatus === "copied" ? "#a7f3d0" : "#ffffff",
                      border:
                        copyStatus === "copied"
                          ? "1px solid rgba(167, 243, 208, 0.45)"
                          : "1px solid rgba(255, 255, 255, 0.2)",
                      fontSize: "14px",
                      fontWeight: 700,
                      cursor: "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: "8px",
                    }}
                  >
                    {copyStatus === "copied" ? (
                      <Check style={{ width: "16px", height: "16px", flexShrink: 0 }} />
                    ) : (
                      <Copy style={{ width: "16px", height: "16px", flexShrink: 0 }} />
                    )}
                    <span>{copyStatus === "copied" ? "Copied" : "Copy Link"}</span>
                  </button>
                </div>

                {copyFeedbackMessage && (
                  <div
                    role={copyStatus === "error" ? "alert" : "status"}
                    data-testid="qr-copy-feedback"
                    style={{
                      width: "100%",
                      boxSizing: "border-box",
                      padding: "9px 12px",
                      borderRadius: "10px",
                      fontSize: "13px",
                      fontWeight: 600,
                      lineHeight: 1.4,
                      backgroundColor:
                        copyStatus === "copied"
                          ? "rgba(5, 150, 105, 0.18)"
                          : "rgba(239, 68, 68, 0.18)",
                      color: copyStatus === "copied" ? "#a7f3d0" : "#fecaca",
                      border:
                        copyStatus === "copied"
                          ? "1px solid rgba(167, 243, 208, 0.35)"
                          : "1px solid rgba(248, 113, 113, 0.4)",
                    }}
                  >
                    {copyFeedbackMessage}
                  </div>
                )}

                {openErrorMessage && (
                  <div
                    role="alert"
                    style={{
                      width: "100%",
                      boxSizing: "border-box",
                      padding: "9px 12px",
                      borderRadius: "10px",
                      fontSize: "13px",
                      fontWeight: 600,
                      backgroundColor: "rgba(239, 68, 68, 0.18)",
                      color: "#fecaca",
                      border: "1px solid rgba(248, 113, 113, 0.4)",
                    }}
                  >
                    {openErrorMessage}
                  </div>
                )}

                <button
                  type="button"
                  onClick={handleScanAgain}
                  style={{
                    width: "100%",
                    height: "42px",
                    padding: "0 16px",
                    borderRadius: "12px",
                    backgroundColor: "rgba(255, 255, 255, 0.08)",
                    color: "#e5e7eb",
                    border: "1px solid rgba(255, 255, 255, 0.14)",
                    fontSize: "13px",
                    fontWeight: 600,
                    cursor: "pointer",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: "6px",
                  }}
                >
                  <RefreshCw style={{ width: "14px", height: "14px" }} />
                  <span>Rescan</span>
                </button>
              </div>
            </div>
          )}

          {/* State: Permission Denied */}
          {cameraState === "permission_denied" && (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: "14px",
                color: "#ffffff",
                padding: "28px",
                textAlign: "center",
                zIndex: 25,
              }}
            >
              <ShieldAlert style={{ width: "46px", height: "46px", color: "#f87171" }} />
              <div style={{ fontSize: "17px", fontWeight: 700 }}>Camera access is blocked</div>
              <div style={{ fontSize: "13px", color: "#9ca3af", maxWidth: "280px", lineHeight: 1.5 }}>
                Please enable camera permission in your browser settings and try again.
              </div>
              <div style={{ display: "flex", gap: "10px", marginTop: "6px", flexWrap: "wrap", justifyContent: "center" }}>
                <button
                  onClick={() => void startCamera()}
                  style={{
                    padding: "10px 18px",
                    borderRadius: "12px",
                    backgroundColor: C.orange,
                    color: "#ffffff",
                    border: "none",
                    fontSize: "13px",
                    fontWeight: 700,
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  <RefreshCw style={{ width: "14px", height: "14px" }} />
                  <span>Try Again</span>
                </button>
                <button
                  onClick={() => setShowManualInput(true)}
                  style={{
                    padding: "10px 18px",
                    borderRadius: "12px",
                    backgroundColor: "rgba(255, 255, 255, 0.12)",
                    color: "#ffffff",
                    border: "1px solid rgba(255, 255, 255, 0.15)",
                    fontSize: "13px",
                    fontWeight: 600,
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  <Keyboard style={{ width: "14px", height: "14px" }} />
                  <span>Enter Code</span>
                </button>
              </div>
            </div>
          )}

          {/* State: Unsupported or Error */}
          {(cameraState === "unsupported" || cameraState === "error") && (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                gap: "14px",
                color: "#ffffff",
                padding: "28px",
                textAlign: "center",
                zIndex: 25,
              }}
            >
              <AlertCircle style={{ width: "46px", height: "46px", color: "#fbbf24" }} />
              <div style={{ fontSize: "17px", fontWeight: 700 }}>
                {cameraState === "unsupported" ? "Camera Not Supported" : "Camera Error"}
              </div>
              <div style={{ fontSize: "13px", color: "#9ca3af", maxWidth: "280px", lineHeight: 1.5 }}>
                {errorMessage || "Camera could not be started on this device."}
              </div>
              <div style={{ display: "flex", gap: "10px", marginTop: "6px", flexWrap: "wrap", justifyContent: "center" }}>
                <button
                  onClick={() => void startCamera()}
                  style={{
                    padding: "10px 18px",
                    borderRadius: "12px",
                    backgroundColor: "rgba(255, 255, 255, 0.15)",
                    color: "#ffffff",
                    border: "1px solid rgba(255, 255, 255, 0.2)",
                    fontSize: "13px",
                    fontWeight: 700,
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  <RefreshCw style={{ width: "14px", height: "14px" }} />
                  <span>Retry</span>
                </button>
                <button
                  onClick={() => setShowManualInput(true)}
                  style={{
                    padding: "10px 18px",
                    borderRadius: "12px",
                    backgroundColor: C.orange,
                    color: "#ffffff",
                    border: "none",
                    fontSize: "13px",
                    fontWeight: 700,
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  <Keyboard style={{ width: "14px", height: "14px" }} />
                  <span>Enter Code Manually</span>
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Docked Bottom Controls Bar */}
        <div
          style={{
            position: "absolute",
            bottom: 0,
            left: 0,
            right: 0,
            zIndex: 20,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            padding: "16px 20px",
            paddingBottom: "max(env(safe-area-inset-bottom, 16px), 20px)",
            background: "linear-gradient(to top, rgba(13, 9, 7, 0.9) 0%, rgba(13, 9, 7, 0.5) 60%, transparent 100%)",
          }}
        >
          {cameraState === "active" && (
            <button
              onClick={() => setShowManualInput(true)}
              style={{
                height: "38px",
                padding: "0 18px",
                borderRadius: "19px",
                backgroundColor: "rgba(255, 255, 255, 0.15)",
                backdropFilter: "blur(10px)",
                WebkitBackdropFilter: "blur(10px)",
                color: "#ffffff",
                border: "1px solid rgba(255, 255, 255, 0.25)",
                fontSize: "13px",
                fontWeight: 600,
                display: "inline-flex",
                alignItems: "center",
                gap: "8px",
                cursor: "pointer",
                boxShadow: "0 4px 12px rgba(0, 0, 0, 0.3)",
              }}
            >
              <Keyboard style={{ width: "15px", height: "15px" }} />
              <span>Enter code manually</span>
            </button>
          )}
        </div>

        {/* Expandable Manual Code Entry Bottom Sheet */}
        {showManualInput && (
          <div
            style={{
              position: "absolute",
              inset: 0,
              zIndex: 50,
              backgroundColor: "rgba(0, 0, 0, 0.72)",
              backdropFilter: "blur(4px)",
              WebkitBackdropFilter: "blur(4px)",
              display: "flex",
              alignItems: "flex-end",
              justifyContent: "center",
            }}
            onClick={() => setShowManualInput(false)}
          >
            <div
              style={{
                width: "100%",
                maxWidth: "520px",
                backgroundColor: C.card,
                borderTopLeftRadius: "24px",
                borderTopRightRadius: "24px",
                padding: "24px 20px",
                paddingBottom: "max(env(safe-area-inset-bottom, 20px), 24px)",
                boxShadow: "0 -8px 30px rgba(0, 0, 0, 0.35)",
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  marginBottom: "12px",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <QrCode style={{ width: "20px", height: "20px", color: C.orange }} />
                  <h2 style={{ margin: 0, fontSize: "17px", fontWeight: 700, color: C.ink }}>
                    Manual Code Entry
                  </h2>
                </div>
                <button
                  onClick={() => setShowManualInput(false)}
                  style={{
                    background: "none",
                    border: "none",
                    padding: "4px",
                    cursor: "pointer",
                    color: C.muted,
                  }}
                  aria-label="Close"
                >
                  <X style={{ width: "20px", height: "20px" }} />
                </button>
              </div>

              <p style={{ margin: "0 0 16px 0", fontSize: "13px", color: C.muted, lineHeight: 1.45 }}>
                Enter a QR URL, restaurant code, or hotel room code (e.g. <code>the-grand-bistro</code>) to preview and open the link.
              </p>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  handleLaunchCode(manualCode);
                }}
                style={{ display: "flex", gap: "8px" }}
              >
                <input
                  type="text"
                  value={manualCode}
                  onChange={(e) => {
                    setManualCode(e.target.value);
                    if (manualError) setManualError("");
                  }}
                  placeholder="e.g. https://menu.bitebend.in/... or slug"
                  autoFocus
                  style={{
                    flex: 1,
                    minWidth: 0,
                    height: "46px",
                    borderRadius: "12px",
                    border: `1px solid ${C.border}`,
                    padding: "0 14px",
                    fontSize: "14px",
                    outline: "none",
                    backgroundColor: C.bg,
                    color: C.ink,
                  }}
                />
                <button
                  type="submit"
                  disabled={!manualCode.trim()}
                  style={{
                    height: "46px",
                    padding: "0 18px",
                    borderRadius: "12px",
                    backgroundColor: manualCode.trim() ? C.orange : "#d1d5db",
                    color: "#ffffff",
                    border: "none",
                    fontSize: "14px",
                    fontWeight: 700,
                    cursor: manualCode.trim() ? "pointer" : "default",
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                    flexShrink: 0,
                  }}
                >
                  <span>Preview</span>
                  <ArrowRight style={{ width: "15px", height: "15px" }} />
                </button>
              </form>
              {manualError && (
                <p role="alert" style={{ margin: "10px 0 0 0", fontSize: "12px", color: "#dc2626", fontWeight: 500 }}>
                  {manualError}
                </p>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
