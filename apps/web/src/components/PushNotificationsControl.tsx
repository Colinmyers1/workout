"use client";

import { useCallback, useEffect, useState } from "react";
import { Bell, BellOff, RefreshCw, Send } from "lucide-react";
import type { PushStatus } from "@/lib/types";

interface SendTestResult {
  sent: number;
  failed: number;
  pruned: number;
  skipped: boolean;
}

function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const output = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i += 1) {
    output[i] = rawData.charCodeAt(i);
  }
  return output;
}

function applicationServerKeyMatches(
  subscription: PushSubscription,
  expectedBase64Url: string
): boolean {
  const existingKey = subscription.options?.applicationServerKey;
  if (!existingKey) {
    return false;
  }
  const existingBytes = new Uint8Array(existingKey);
  const expectedBytes = urlBase64ToUint8Array(expectedBase64Url);
  if (existingBytes.length !== expectedBytes.length) {
    return false;
  }
  for (let i = 0; i < existingBytes.length; i += 1) {
    if (existingBytes[i] !== expectedBytes[i]) {
      return false;
    }
  }
  return true;
}

function isPushApiSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window
  );
}

export function PushNotificationsControl() {
  const [status, setStatus] = useState<PushStatus | null>(null);
  const [supported, setSupported] = useState<boolean>(false);
  const [subscribed, setSubscribed] = useState<boolean>(false);
  const [permission, setPermission] = useState<NotificationPermission>("default");
  const [busy, setBusy] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadState = useCallback(async () => {
    const canPush = isPushApiSupported();
    setSupported(canPush);
    if (canPush) {
      setPermission(Notification.permission);
    }

    let fetchedStatus: PushStatus | null = null;
    try {
      const res = await fetch("/api/push/vapid-key", {
        method: "GET",
        cache: "no-store",
      });
      if (!res.ok) {
        setErrorMsg("Unable to read notification status.");
        return;
      }
      fetchedStatus = (await res.json()) as PushStatus;
      setStatus(fetchedStatus);
      setErrorMsg(null);
    } catch {
      setErrorMsg("Unable to reach the server for notification status.");
      return;
    }

    if (canPush) {
      try {
        const reg = await navigator.serviceWorker.getRegistration("/");
        const existingSub = reg ? await reg.pushManager.getSubscription() : null;
        if (!existingSub) {
          setSubscribed(false);
        } else if (
          fetchedStatus.publicKey &&
          !applicationServerKeyMatches(existingSub, fetchedStatus.publicKey)
        ) {
          setSubscribed(false);
        } else {
          setSubscribed(true);
        }
      } catch {
        setSubscribed(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const handleSubscribe = useCallback(async () => {
    if (!status?.enabled || !status.configured || !status.publicKey || !supported) {
      return;
    }
    setBusy(true);
    setFeedback(null);
    setErrorMsg(null);

    try {
      const nextPermission = await Notification.requestPermission();
      setPermission(nextPermission);
      if (nextPermission !== "granted") {
        setErrorMsg("Notification permission was not granted on this device.");
        return;
      }

      const registration = await navigator.serviceWorker.register("/sw.js", {
        scope: "/",
        updateViaCache: "none",
      });
      await navigator.serviceWorker.ready;

      let subscription = await registration.pushManager.getSubscription();
      if (
        subscription &&
        !applicationServerKeyMatches(subscription, status.publicKey)
      ) {
        const staleEndpoint = subscription.endpoint;
        await fetch("/api/push/unsubscribe", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ endpoint: staleEndpoint }),
        }).catch(() => undefined);
        await subscription.unsubscribe().catch(() => false);
        subscription = null;
      }
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(status.publicKey),
        });
      }

      const json = subscription.toJSON();
      const endpoint = json.endpoint;
      const p256dh = json.keys?.p256dh;
      const auth = json.keys?.auth;
      if (!endpoint || !p256dh || !auth) {
        setErrorMsg("Browser did not return valid push subscription keys.");
        return;
      }

      const res = await fetch("/api/push/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ endpoint, keys: { p256dh, auth } }),
      });

      if (!res.ok) {
        setErrorMsg("Could not save notification subscription.");
        return;
      }

      setSubscribed(true);
      setFeedback("Zero-PHI push alerts enabled on this device.");
      await loadState();
    } catch {
      setErrorMsg("Failed to enable push notifications on this browser.");
    } finally {
      setBusy(false);
    }
  }, [loadState, status, supported]);

  const handleUnsubscribe = useCallback(async () => {
    if (!supported) {
      return;
    }
    setBusy(true);
    setFeedback(null);
    setErrorMsg(null);

    try {
      const reg = await navigator.serviceWorker.getRegistration("/");
      const subscription = reg ? await reg.pushManager.getSubscription() : null;
      if (!subscription) {
        setSubscribed(false);
        setFeedback("This device is not currently subscribed.");
        return;
      }

      const res = await fetch("/api/push/unsubscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ endpoint: subscription.endpoint }),
      });
      if (!res.ok) {
        setErrorMsg("Could not remove subscription from server.");
        return;
      }

      await subscription.unsubscribe().catch(() => false);
      setSubscribed(false);
      setFeedback("Notifications disabled for this device.");
      await loadState();
    } catch {
      setErrorMsg("Failed to disable notifications cleanly.");
    } finally {
      setBusy(false);
    }
  }, [loadState, supported]);

  const handleSendTest = useCallback(async () => {
    setBusy(true);
    setFeedback(null);
    setErrorMsg(null);

    try {
      const res = await fetch("/api/push/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        setErrorMsg("Test notification request failed.");
        return;
      }
      const data = (await res.json()) as SendTestResult;
      if (data.skipped) {
        setFeedback("Notifications are not active on the server.");
      } else if (data.sent > 0) {
        setFeedback(
          `Test sent (${data.sent} delivered${data.pruned > 0 ? `, ${data.pruned} stale removed` : ""}).`
        );
      } else if (data.pruned > 0) {
        setFeedback(`Removed ${data.pruned} expired device subscription.`);
      } else if (data.failed > 0) {
        setErrorMsg(`Delivery failed for ${data.failed} device(s).`);
      } else {
        setFeedback("No devices subscribed yet.");
      }
      await loadState();
    } catch {
      setErrorMsg("Could not send test notification.");
    } finally {
      setBusy(false);
    }
  }, [loadState]);

  const pillClass = !status
    ? "pill"
    : !status.enabled || !status.configured
      ? "pill pill-ochre"
      : subscribed
        ? "pill pill-cypress"
        : permission === "denied"
          ? "pill pill-clay"
          : "pill";

  const pillLabel = !status
    ? "Checking"
    : !status.enabled
      ? "Off"
      : !status.configured
        ? "Setup needed"
        : subscribed
          ? "Active"
          : permission === "denied"
            ? "Blocked"
            : "Ready";

  const canEnable =
    Boolean(status?.enabled && status.configured && status.publicKey) &&
    supported &&
    permission !== "denied";

  return (
    <div className="control-row" style={{ alignItems: "flex-start" }}>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <span className="control-row-title">Zero-PHI Push Alerts</span>
          <span className={pillClass}>
            <span className="pill-dot" />
            {pillLabel}
          </span>
        </div>
        <div className="control-row-sub">
          Generic lock-screen pings only — never HRV, sleep, weight, or notes.
          {status ? ` ${status.subscribedCount} device(s) connected.` : ""}
        </div>

        {!supported && status?.enabled ? (
          <div className="control-row-sub" style={{ marginTop: 4 }}>
            This browser does not expose Web Push. On iOS, add PathFit to the
            Home Screen first.
          </div>
        ) : null}

        {status?.enabled && !status.configured ? (
          <div className="control-row-sub" style={{ marginTop: 4 }}>
            Generate VAPID keys with{" "}
            <code className="mono">scripts/generate-vapid.ts</code> and store
            them in macOS Keychain.
          </div>
        ) : null}

        {status && !status.enabled ? (
          <div className="control-row-sub" style={{ marginTop: 4 }}>
            Set <code className="mono">PATHFIT_NOTIFIER=webpush</code> to turn
            on push delivery.
          </div>
        ) : null}

        {feedback ? (
          <div
            className="control-row-sub"
            role="status"
            style={{ marginTop: 6, color: "var(--cypress)" }}
          >
            {feedback}
          </div>
        ) : null}

        {errorMsg ? (
          <div
            className="form-error"
            role="alert"
            style={{ marginTop: 8, padding: "6px 10px", fontSize: 12 }}
          >
            {errorMsg}
          </div>
        ) : null}

        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            flexWrap: "wrap",
            marginTop: 10,
          }}
        >
          {subscribed ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={busy}
              onClick={() => void handleUnsubscribe()}
            >
              <BellOff size={14} aria-hidden="true" />
              Disable
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-sage btn-sm"
              disabled={busy || !canEnable}
              onClick={() => void handleSubscribe()}
            >
              <Bell size={14} aria-hidden="true" />
              Enable Alerts
            </button>
          )}

          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={busy || !status?.enabled || !status?.configured}
            onClick={() => void handleSendTest()}
          >
            {busy ? (
              <RefreshCw size={14} className="spin" aria-hidden="true" />
            ) : (
              <Send size={14} aria-hidden="true" />
            )}
            Send Test
          </button>
        </div>
      </div>
    </div>
  );
}
